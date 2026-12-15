/**
 * Source-session admission: settle the live cut and refuse unsupported history.
 *
 * The deterministic target identity is derived by the planner from the planned
 * clone itself, not from this snapshot.
 *
 * @module @zhourenke/dsh-surface-clone/source
 */

import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import { SurfaceCloneError } from './errors.js'

/**
 * The tool-declaration history a session projects into its next request.
 *
 * `tools` is the declaration series baseline and `updates` are the developer
 * messages that introduced later definitions. The host folds this from request
 * headers and developer messages; a clone that reproduces it presents the same
 * tool catalog to the model on continuation.
 */
export interface ToolHistorySnapshot {
  readonly tools: readonly unknown[]
  readonly updates: readonly {
    readonly messageId: string
    readonly additions: readonly unknown[]
  }[]
}

/** The narrow live-session face this plugin reads. */
export interface LiveSession {
  readonly id: SessionIdType
  readonly header: SessionHeader
  /** Next event sequence number (the log length). */
  readonly seq: number
  /** Immutable snapshot of the complete contiguous log. */
  readEvents(): Promise<readonly SessionEvent[]>
  /** Current model-visible messages. */
  deriveMessages(): Message[]
  /** Folded tool-declaration history, when this host exposes it. */
  toolHistory?(): ToolHistorySnapshot
}

/** The narrow live-agent face this plugin reads. */
export interface LiveAgent {
  /** `idle` means no driver is active. */
  readonly status: 'idle' | 'running'
  /** Durable pending input owned by the driver. */
  readonly inbox: {
    readonly nextTurn: readonly unknown[]
    readonly nextStep: readonly unknown[]
  }
  /** The session this agent drives. */
  readonly session: LiveSession
  /** Queue an ordinary follow-up turn; used to recover a rejected command line. */
  readonly followup?: (message: UserMessage) => void
}

/** One exact source cut: header, raw log, and its derived messages. */
export interface SourceSnapshot {
  readonly id: SessionIdType
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
  readonly messages: readonly Message[]
  /** Folded tool history, when the live session exposes it. */
  readonly toolHistory?: ToolHistorySnapshot
}

/**
 * Capture one exact live cut after proving the agent is settled.
 *
 * The check order matters for the user: a running turn is reported before its
 * pending inbox, and a pending inbox is reported before any log inspection.
 * @param agent - receiving live agent.
 * @returns the exact source cut.
 * @throws {SurfaceCloneError} when the agent is running or still owns pending input.
 */
export async function snapshotLiveSource(agent: LiveAgent): Promise<SourceSnapshot> {
  if (agent.status !== 'idle') {
    throw new SurfaceCloneError(
      'SOURCE_BUSY',
      'The source session is still running a turn. Wait for the turn to finish, then run the command again.',
    )
  }
  if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) {
    throw new SurfaceCloneError(
      'SOURCE_INBOX_NOT_EMPTY',
      `The source session still has ${agent.inbox.nextTurn.length + agent.inbox.nextStep.length} queued message(s). Send or clear them before cloning.`,
    )
  }
  const events = await agent.session.readEvents()
  const toolHistory = agent.session.toolHistory?.()
  return {
    id: agent.session.id,
    header: agent.session.header,
    events,
    messages: agent.session.deriveMessages(),
    ...(toolHistory === undefined ? {} : { toolHistory }),
  }
}

/**
 * Refuse a source that cannot become an independent top-level session.
 *
 * Everything else is decided per surface node by the planner: a log-only record
 * whose visible node is copied (image offload marks, PTC sub-call dispatch,
 * repaired tool results) travels with that node, and one whose node is shadowed
 * is left behind with the rest of the omitted history.
 * @param header - source header.
 * @throws {SurfaceCloneError} naming the first unsupported feature.
 */
export function assertSupportedSource(header: SessionHeader): void {
  if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
    throw new SurfaceCloneError(
      'SOURCE_SUBAGENT',
      'This is a subagent session. Only top-level sessions can be cloned into an independent session.',
    )
  }
  if (header.cwd === undefined || header.cwd.length === 0) {
    throw new SurfaceCloneError(
      'SOURCE_CWD_MISSING',
      'The source session has no working directory, so the clone could not be attached to a workspace.',
    )
  }
}

/**
 * Prove the source log is settled: no open turn, step, or compaction.
 * @param events - complete source log.
 * @throws {SurfaceCloneError} naming the open boundary.
 */
export function assertSettledSource(events: readonly SessionEvent[]): void {
  let openTurn: number | undefined
  let openStep: number | undefined
  let openCompaction: string | undefined
  for (const event of events) {
    const type: string = event.type
    if (type === 'turn/start') {
      const turn = (event.data as { turn: number }).turn
      if (openTurn !== undefined) {
        throw new SurfaceCloneError('SOURCE_OPEN_TURN', `The source log opens turn ${turn} while turn ${openTurn} is still open.`)
      }
      openTurn = turn
      openStep = undefined
    } else if (type === 'turn/end') {
      openTurn = undefined
      openStep = undefined
    } else if (type === 'step/start') {
      openStep = (event.data as { step: number }).step
    } else if (type === 'step/end') {
      openStep = undefined
    } else if (type === 'compaction/start') {
      openCompaction = String((event.data as { compactionId?: unknown }).compactionId)
    } else if (type === 'compaction/end' || type === 'session/end-seed') {
      openCompaction = undefined
    }
  }
  if (openStep !== undefined) {
    throw new SurfaceCloneError(
      'SOURCE_OPEN_STEP',
      `The source log ends inside step ${openStep ?? '?'}. Wait for the step to settle, then clone again.`,
    )
  }
  if (openTurn !== undefined) {
    throw new SurfaceCloneError(
      'SOURCE_OPEN_TURN',
      `The source log ends inside turn ${openTurn}. Wait for the turn to settle, then clone again.`,
    )
  }
  if (openCompaction !== undefined) {
    throw new SurfaceCloneError(
      'SOURCE_OPEN_COMPACTION',
      `The source log ends inside compaction ${openCompaction}. Wait for compaction to finish, then clone again.`,
    )
  }
}

/** Latest event of one type without requiring compile-time knowledge of plugin event types. */
export function latestMatching(events: readonly SessionEvent[], type: string): SessionEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event !== undefined && event.type === type) return event
  }
  return undefined
}

/** Effective durable state that a continuation needs beyond the message surface. */
export interface EffectiveState {
  /** Latest explicit model selection, if any. */
  readonly modelSelection?: SessionEvent
  /** Latest selected agent preset, if any. */
  readonly agentPreset?: SessionEvent
  /** Latest working-directory change, if any. */
  readonly workingDirectory?: SessionEvent
  /** Latest recorded permission-preset identity, if any. */
  readonly permissionPreset?: SessionEvent
  /** Latest recorded sandbox (file policy) mode, if any. */
  readonly sandboxMode?: SessionEvent
  /** Latest recorded approval policy, if any. */
  readonly approvalPolicy?: SessionEvent
  /** Latest agent-team collaboration switch, if any. */
  readonly teamMode?: SessionEvent
  /** Latest plan-mode switch, if any. */
  readonly planMode?: SessionEvent
  /** Latest request header in force. */
  readonly requestHeader?: SessionEvent
}

/**
 * Collect effective log-only state that must travel with the visible surface.
 * @param events - complete source log.
 * @returns the latest state events.
 */
export function effectiveState(events: readonly SessionEvent[]): EffectiveState {
  return {
    modelSelection: latestMatching(events, 'model/selection'),
    agentPreset: latestMatching(events, 'agent-preset/selected'),
    workingDirectory: latestMatching(events, 'working-directory/change'),
    permissionPreset: latestMatching(events, 'permission/preset'),
    sandboxMode: latestMatching(events, 'sandbox/mode'),
    approvalPolicy: latestMatching(events, 'approval/policy'),
    teamMode: latestMatching(events, 'team/mode'),
    planMode: latestMatching(events, 'plan/mode'),
    requestHeader: latestMatching(events, 'request/header'),
  }
}

/**
 * Durable session-scoped switches the user set on a session.
 *
 * These are settings, not history: the host folds them from the log to decide
 * how the session runs, and every projection that reads them defaults to the
 * deployment's composition default when the log carries no record. A clone is a
 * new root session, so nothing is inherited implicitly — without these records
 * the clone silently runs under the composition default instead of the setting
 * the source was actually using.
 */
export interface SessionSettings {
  /** Last permission-preset identity the session recorded. */
  readonly preset?: string
  /** Effective file policy recorded for the session. */
  readonly sandbox?: string
  /** Effective approval policy recorded for the session. */
  readonly approval?: string
  /** Agent-team collaboration switch. */
  readonly teamEnabled?: boolean
  /** Plan-mode switch. */
  readonly planActive?: boolean
}

/** Read one string member of an event payload without trusting its type. */
function payloadString(event: SessionEvent, key: string): string | undefined {
  const value = (event.data as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Read one boolean member of an event payload without trusting its type. */
function payloadBoolean(event: SessionEvent, key: string): boolean | undefined {
  const value = (event.data as Record<string, unknown>)[key]
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Read the session-scoped switches recorded in a log.
 * @param events - a source cut, or a planned or stored clone log.
 * @returns the switches the log actually carries; absent switches stay absent.
 */
export function sessionSettingsOf(events: readonly SessionEvent[]): SessionSettings {
  const state = effectiveState(events)
  const preset = state.permissionPreset === undefined ? undefined : payloadString(state.permissionPreset, 'preset')
  const sandbox = state.sandboxMode === undefined ? undefined : payloadString(state.sandboxMode, 'mode')
  const approval = state.approvalPolicy === undefined ? undefined : payloadString(state.approvalPolicy, 'policy')
  const team = state.teamMode === undefined ? undefined : payloadBoolean(state.teamMode, 'enabled')
  const plan = state.planMode === undefined ? undefined : payloadBoolean(state.planMode, 'active')
  return {
    ...(preset === undefined ? {} : { preset }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(approval === undefined ? {} : { approval }),
    ...(team === undefined ? {} : { teamEnabled: team }),
    ...(plan === undefined ? {} : { planActive: plan }),
  }
}
