/**
 * Source-session admission: settle the live cut, refuse unsupported history,
 * and derive the deterministic target identity.
 *
 * @module @zhourenke/dsh-surface-clone/source
 */

import { createHash } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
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
  snapshotEvents(): readonly SessionEvent[]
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
export function snapshotLiveSource(agent: LiveAgent): SourceSnapshot {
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
  const events = agent.session.snapshotEvents()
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
 * Refuse log shapes strict mode cannot reproduce without inventing state.
 * @param header - source header.
 * @param events - complete source log.
 * @throws {SurfaceCloneError} naming the first unsupported feature.
 */
export function assertSupportedSource(header: SessionHeader, events: readonly SessionEvent[]): void {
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
  for (const event of events) {
    // Plugin event types may not be present in this package's compile-time
    // SessionEventMap, so compare the durable type string, not the union.
    const type: string = event.type
    if (type === 'image/offload') {
      throw new SurfaceCloneError(
        'UNSUPPORTED_IMAGE_OFFLOAD',
        'This session contains an image-offload decision. Re-materializing offloaded images would change the visible context, so strict mode refuses this session.',
      )
    }
    if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      throw new SurfaceCloneError(
        'UNSUPPORTED_PTC',
        'This session uses programmatic tool dispatch (PTC). Its dispatch records are not reproduced by this release.',
      )
    }
    if (type === 'tool/result') {
      const resultEvent = event as Extract<SessionEvent, { type: 'tool/result' }>
      if (resultEvent.data.error?.code === 'TOOL_NOT_STARTED') {
        throw new SurfaceCloneError(
          'UNSUPPORTED_TOOL_REPAIR',
          'This session contains a fork-generated TOOL_NOT_STARTED repair result. Strict mode refuses to fabricate its tool call.',
        )
      }
    }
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
    requestHeader: latestMatching(events, 'request/header'),
  }
}

/**
 * Derive the deterministic target id for one source cut.
 *
 * Re-running the command at the same cut reuses the same session id, so a
 * retry after a lost result cannot create a second stored session. A later cut
 * (the source log grew) produces a different id automatically.
 * @param sourceId - source session identity.
 * @param events - exact source log at the cut.
 * @returns the target identity.
 */
export function cloneTargetId(sourceId: SessionIdType, events: readonly SessionEvent[]): SessionIdType {
  const last = events[events.length - 1]
  const fingerprint = `dsh-surface-clone:v1:${String(sourceId)}:${events.length}:${last?.time ?? 0}`
  const digest = createHash('sha256').update(fingerprint).digest()
  // Shape the deterministic digest as a UUID v4 so the target id matches the
  // native `session-<uuid>` convention. The bytes are not random: the same cut
  // must keep producing the same id for retry reuse.
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  return SessionId(`session-${uuid}`)
}
