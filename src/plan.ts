/**
 * Pure surface-clone planner: turn the current surface into a fresh, dense V4
 * event log with a legal turn/step skeleton, native tool pairing, and no
 * shadowed history.
 *
 * @module @zhourenke/dsh-surface-clone/plan
 */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  KNOWN_SESSION_EVENT_TYPES,
  SessionId,
  SessionSeq,
  deriveEventMessage,
  isSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { Message, MessageId, SystemMessage } from '@deepseek-ai/dsh-llm'
import type {
  EpochHeader,
  SessionEvent,
  SessionEventMap,
  SessionEventType,
  SessionHeader,
  SessionId as SessionIdType,
  SessionMessageProjection,
  SessionSeq as SessionSeqType,
  SurfaceEventType,
  SurfaceFoldResult,
  SurfaceOp,
} from '@deepseek-ai/dsh-session'
import { SurfaceCloneError } from './errors.js'
import {
  assertSettledSource,
  assertSupportedSource,
  effectiveState,
  sessionSettingsOf,
} from './source.js'
import type { SessionSettings, ToolHistorySnapshot } from './source.js'

/** Observable size and composition of one planned clone. */
export interface CloneStats {
  /** Events in the source log at the cut. */
  readonly sourceEventCount: number
  /** Current visible surface nodes in the source. */
  readonly sourceSurfaceNodeCount: number
  /** Source events whose content was re-emitted (message nodes, tool calls, header, effective state). */
  readonly sourceCopiedEventCount: number
  /** Source events whose content is intentionally absent from the clone. */
  readonly sourceDroppedEventCount: number
  /** Events written to the clone. */
  readonly outputEventCount: number
  /** Turns written to the clone. */
  readonly turnCount: number
  /** Steps written across all turns of the clone. */
  readonly stepCount: number
  /** Clone events with no source counterpart (turn/step skeleton, optional empty system head, title). */
  readonly synthesizedEventCount: number
  /** Native tool calls re-emitted. */
  readonly toolCallCount: number
  /** Native tool results re-emitted, with full visible content. */
  readonly toolResultCount: number
  /** UTF-8 bytes of JSON-encoded visible tool-result content. */
  readonly toolResultBytes: number
  /** Visible repaired tool results whose call never recorded a start. */
  readonly toolRepairCount: number
  /** Programmatic tool-dispatch records copied with their root call. */
  readonly ptcDispatchCount: number
  /** Compaction checkpoints preserved as ordinary user messages. */
  readonly checkpointCount: number
  /** Historical `request/header` events copied so the tool history folds identically. */
  readonly requestHeaderCount: number
  /** Model-visible developer tool-change messages copied. */
  readonly developerMessageCount: number
}

/** Complete candidate for one target session. */
export interface ClonePlan {
  /** Target V4 header. */
  readonly header: SessionHeader
  /** Dense target event log, contiguous from seq 0. */
  readonly events: readonly SessionEvent[]
  /** Exact messages the source session derives at this cut. */
  readonly sourceMessages: readonly Message[]
  /**
   * Messages the candidate must derive: `sourceMessages` in surface order, with
   * the one identity the host forces a clone to re-mint (a fork-repaired tool
   * result) replaced by the identity the candidate writes.
   */
  readonly targetMessages: readonly Message[]
  /** Source surface fold used to build the candidate. */
  readonly sourceSurface: SurfaceFoldResult
  /** Source tool history the candidate must reproduce, when one was supplied. */
  readonly sourceToolHistory?: ToolHistorySnapshot
  /** Latest source request envelope, when the source has one. */
  readonly sourceRequestHeader?: EpochHeader
  /** Durable title appended to the target, when one is planned. */
  readonly title?: string
  /** Session-scoped switches carried into the target. */
  readonly settings: SessionSettings
  /** Plan statistics. */
  readonly stats: CloneStats
}

/** Inputs for planning one clone. */
export interface PlanInput {
  /** Source session identity. */
  readonly sourceId: SessionIdType
  /** Source header at the cut. */
  readonly sourceHeader: SessionHeader
  /** Complete contiguous source log at the cut. */
  readonly sourceEvents: readonly SessionEvent[]
  /** Installed message projections used to derive the current surface. */
  readonly projections: readonly SessionMessageProjection[]
  /** Target creation timestamp. */
  readonly createdAt: number
  /** Timestamp basis for the log-only title; defaults to `createdAt`. */
  readonly now?: number
  /** Durable title to append, usually the source title plus a fork sequence. */
  readonly title?: string
  /** Folded source tool history used to prove the candidate is equivalent. */
  readonly sourceToolHistory?: ToolHistorySnapshot
}

/**
 * Empty system head used when the source surface has no system node.
 *
 * The identity is derived from the source, not from the target, so the planned
 * events never depend on the target id: the id is a hash of those events. A
 * message id only has to be unique inside its own session, and every clone is a
 * separate session, so sharing this identity across cuts of one source is safe.
 */
function emptySystemMessage(sourceId: SessionIdType): SystemMessage {
  return {
    id: `msg-surface-clone-head-${String(sourceId)}` as unknown as MessageId,
    role: 'system',
    content: [],
    source: { kind: 'system-prompt' },
  }
}

/**
 * Derive the target id from the clone's own content.
 *
 * Hashing the planned events rather than the source log's tail is what makes
 * reuse survive the command that produced it: a `command/run`/`command/done`
 * pair, a seed marker, or any other log-only record appended after the cut
 * changes the source log without changing a single byte of the clone, and the
 * same cut must keep yielding the same target. Anything the plan does carry is
 * in the hash by construction, so a changed plan cannot silently reuse an older
 * target.
 * @param sourceId - source session identity, so identical content from two
 * sources still yields distinct targets.
 * @param cwd - working directory the target header will carry.
 * @param preset - agent preset the target header will carry, when known.
 * @param baseEvents - planned events without the log-only trailing title, which
 * is chosen from the currently taken titles and must not move the identity.
 * @returns the deterministic target identity.
 */
function targetIdOf(
  sourceId: SessionIdType,
  cwd: string,
  preset: string | undefined,
  baseEvents: readonly SessionEvent[],
): SessionIdType {
  const digest = createHash('sha256')
    .update('dsh-surface-clone:v2\n')
    .update(String(sourceId))
    .update('\n')
    .update(cwd)
    .update('\n')
    .update(preset ?? '')
    .update('\n')
    .update(JSON.stringify(baseEvents))
    .digest()
  // Shape the deterministic digest as a UUID v4 so the target id matches the
  // native `session-<uuid>` convention. The bytes are not random: the same clone
  // must keep producing the same id for retry reuse.
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return SessionId(`session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`)
}

/** Detach a JSON-safe value from the frozen source snapshot. */
function cloneJson<T>(value: T): T {
  return structuredClone(value)
}

/** UTF-8 byte length of one tool result's visible content. */
function contentBytes(message: Message): number {
  return Buffer.byteLength(JSON.stringify(message.content), 'utf8')
}

/** Identity prefixes the host writes for a repaired unanswered tool request. */
const FORKED_REPAIR_PREFIX = 'forked-tool-result-'
const INTERRUPTED_REPAIR_PREFIX = 'interrupted-tool-result-'

/** What a repaired tool result states about the call it settles. */
interface ToolRepairFact {
  /** The advertised call this result settles. */
  readonly callId: string
  /**
   * The identity embeds the result's own event sequence, which every clone
   * renumbers, so the clone must re-mint that suffix. The crash form does not
   * embed a sequence and is copied verbatim.
   */
  readonly sequenceBound: boolean
}

/** A repair scan either yields the facts or the reason it cannot be reproduced. */
type RepairScan = { readonly ok: true; readonly fact: ToolRepairFact } | { readonly ok: false; readonly reason: string }

/**
 * Recognise the durable shape of a repaired unanswered tool request.
 *
 * A fork cut or a crash inside a step leaves an advertised `tool-call` block
 * with no `tool/call` record. The host settles that request with a synthetic
 * error result whose identity names the cause, and the V4 validator accepts
 * exactly those two identities. The clone therefore has to copy the recorded
 * result instead of inventing a call; this scan proves the recorded result is
 * in one of those shapes.
 * @param event - candidate source event.
 * @returns the repair facts, undefined for an ordinary result, or the refusal reason.
 */
function scanToolRepair(event: SessionEvent): RepairScan | undefined {
  if (event.type !== 'tool/result') return undefined
  const data = event.data as {
    error?: { name?: unknown; code?: unknown }
    message?: { id?: unknown; isError?: unknown; toolCallId?: unknown; source?: { callId?: unknown } }
  }
  if (data.error?.code !== 'TOOL_NOT_STARTED') return undefined
  const refuse = (reason: string): RepairScan => ({ ok: false, reason })
  if (data.error.name !== 'ToolNotStartedError') return refuse('its error name is not ToolNotStartedError')
  if (data.message?.isError !== true) return refuse('its message is not an error message')
  if ((event as { sourceEventSeqs?: unknown }).sourceEventSeqs !== undefined) {
    return refuse('it also declares shadowed source events')
  }
  const callId = data.message.toolCallId
  if (typeof callId !== 'string' || callId.length === 0) return refuse('it names no repaired tool call')
  const id = typeof data.message.id === 'string' ? data.message.id : ''
  const forked = `${FORKED_REPAIR_PREFIX}${callId}-`
  const interrupted = `${INTERRUPTED_REPAIR_PREFIX}${callId}-`
  const prefix = id.startsWith(forked) ? forked : id.startsWith(interrupted) ? interrupted : undefined
  if (prefix === undefined) {
    return refuse(`its message id ${JSON.stringify(id)} is neither a fork nor a crash repair identity`)
  }
  const suffix = id.slice(prefix.length)
  if (!/^(?:0|[1-9]\d*)$/u.test(suffix) || !Number.isSafeInteger(Number(suffix))) {
    return refuse(`its message id ${JSON.stringify(id)} does not end in a safe event sequence`)
  }
  const sourceCallId = data.message.source?.callId
  if (prefix === forked && sourceCallId !== callId) {
    return refuse('its fork identity names a different call than its message source')
  }
  return { ok: true, fact: { callId, sequenceBound: prefix === forked } }
}

/**
 * Prove one root call's dispatch records form the lifecycle the V4 validator
 * expects: one start per sub-call, each settle matching a start, and every
 * started sub-call settled.
 * @param bucket - records sharing one `rootCallId`, in source order.
 * @throws {SurfaceCloneError} when a record cannot be reproduced.
 */
function assertDispatchLifecycle(bucket: readonly SessionEvent[]): void {
  const started = new Set<string>()
  const settled = new Set<string>()
  for (const event of bucket) {
    const data = event.data as { subCallId?: unknown }
    const sub = typeof data.subCallId === 'string' ? data.subCallId : undefined
    if (sub === undefined) {
      throw new SurfaceCloneError(
        'UNSUPPORTED_PTC',
        `The programmatic dispatch record at source seq ${event.seq} names no sub-call.`,
      )
    }
    if (event.type === ('tool/ptc-dispatch-start' as string)) {
      if (started.has(sub)) {
        throw new SurfaceCloneError('UNSUPPORTED_PTC', `Programmatic sub-call ${sub} starts twice in the source log.`)
      }
      started.add(sub)
    } else {
      if (!started.has(sub) || settled.has(sub)) {
        throw new SurfaceCloneError(
          'UNSUPPORTED_PTC',
          `Programmatic sub-call ${sub} settles without one matching start.`,
        )
      }
      settled.add(sub)
    }
  }
  const open = [...started].find((sub) => !settled.has(sub))
  if (open !== undefined) {
    throw new SurfaceCloneError(
      'UNSUPPORTED_PTC',
      `Programmatic sub-call ${open} has no settled record in the source log; strict mode refuses a clone that would show it as still running.`,
    )
  }
}

/** One advertised tool call awaiting the record that settles it. */
type PendingCall =
  | {
    readonly started: true
    readonly name: string
    readonly arguments: string
    readonly call: SessionEvent<'tool/call'>
  }
  | {
    readonly started: false
    readonly name: string
    readonly arguments: string
    readonly sequenceBound: boolean
  }

/**
 * Build one candidate log from the current source surface.
 *
 * The planner copies the current projected message for every surface node,
 * re-emits native `tool/call` records from their assistant blocks, and closes
 * every step/turn it opens. Shadowed history is never copied.
 * @param input - exact source cut and target identity.
 * @returns the candidate log, messages, and statistics.
 * @throws {SurfaceCloneError} when the source shape cannot be reproduced strictly.
 */
export function planSurfaceClone(input: PlanInput): ClonePlan {
  assertSupportedSource(input.sourceHeader)
  assertSettledSource(input.sourceEvents)
  // Developer tool-change messages are reproduced against historical request
  // headers. Their correctness hinges on the folded tool-declaration history,
  // so a cut that carries one is only admissible when the live session exposed
  // that history for comparison.
  const hasToolChangeMessages = input.sourceEvents.some((event) => event.type === 'developer/message')
  if (hasToolChangeMessages && input.sourceToolHistory === undefined) {
    throw new SurfaceCloneError(
      'UNSUPPORTED_TOOL_HISTORY',
      'The source session carries developer tool-change messages, but its folded tool history was not supplied, so strict mode cannot prove the clone would present the same tool catalog.',
    )
  }
  let sourceSurface: SurfaceFoldResult
  try {
    sourceSurface = foldSurface(input.sourceEvents, input.projections)
  } catch (error) {
    throw new SurfaceCloneError(
      'UNSUPPORTED_PROJECTION',
      `The source surface could not be folded with the installed message projections: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (sourceSurface.nodes.length === 0) {
    throw new SurfaceCloneError('EMPTY_SURFACE', 'The source session has no visible surface to clone.')
  }

  const nodeEvents: SessionEvent[] = []
  for (const node of sourceSurface.nodes) {
    const event = input.sourceEvents[node]
    if (event === undefined) {
      throw new SurfaceCloneError('EMPTY_SURFACE', `Surface node ${node} is outside the source log.`)
    }
    nodeEvents.push(event)
  }

  const messageAt = (event: SessionEvent): Message | null =>
    deriveEventMessage(event, sourceSurface.projectedMessages)
  const sourceMessages: Message[] = []
  // The source sequence each expected message came from, so a message whose
  // identity the clone is forced to re-mint can be replaced in place.
  const sourceMessageSeqs: number[] = []
  for (const event of nodeEvents) {
    const message = messageAt(event)
    if (message === null) continue
    sourceMessages.push(message)
    sourceMessageSeqs.push(event.seq)
  }

  // The source turn/step a surface node originally belonged to. User messages
  // carry no turn/step fields of their own, so they inherit the enclosing
  // source position. Preserving this grouping keeps the clone's turn count and
  // step boundaries aligned with the source instead of opening a new turn at
  // every mid-turn user message.
  const sourcePositions = new Map<number, { turn: number; step: number }>()
  // The source's own step boundaries carry the real wall times: a clone step
  // that reuses them keeps the model time (step start → assistant message) and
  // the turn duration truthful.
  const sourceStepStarts = new Map<string, number>()
  let positionTurn = 0
  let positionStep = 0
  for (const event of input.sourceEvents) {
    if (event.type === 'turn/start') {
      positionTurn = event.data.turn
      positionStep = 0
    } else if (event.type === 'step/start') {
      positionStep = event.data.step
      sourceStepStarts.set(`${event.data.turn}:${event.data.step}`, event.time)
    }
    if (isSurfaceEvent(event)) {
      sourcePositions.set(event.seq, { turn: positionTurn, step: positionStep })
    }
  }

  const calls = new Map<string, SessionEvent<'tool/call'>>()
  for (const event of input.sourceEvents) {
    if (event.type !== 'tool/call') continue
    if (calls.has(event.data.callId)) {
      throw new SurfaceCloneError(
        'TOOL_CALL_DUPLICATE',
        `Tool call ${String(event.data.callId)} appears more than once in the source log.`,
      )
    }
    calls.set(event.data.callId, event)
  }

  // A repaired request has no `tool/call` record at all: the recorded result is
  // the only evidence the call existed. Collect those results so an advertised
  // block can be recognised instead of reported as a missing call.
  const repairs = new Map<string, RepairScan>()
  for (const event of input.sourceEvents) {
    const scan = scanToolRepair(event)
    if (scan === undefined) continue
    const callId = (event.data as { message: { toolCallId: string } }).message.toolCallId
    if (calls.has(callId)) continue
    repairs.set(callId, scan)
  }

  // Programmatic tool dispatch records are log-only: the model never sees them,
  // but the conversation view nests them under their root call and the todo
  // history folds the ones named `todo_write`. They are keyed by `rootCallId` so
  // a nested dispatch stays with the outermost call the surface still shows; the
  // lifecycle is proved only for the records that are actually copied.
  const dispatchesByRoot = new Map<string, SessionEvent[]>()
  for (const event of input.sourceEvents) {
    const type: string = event.type
    if (type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch') continue
    const data = event.data as { rootCallId?: unknown }
    const root = typeof data.rootCallId === 'string' ? data.rootCallId : undefined
    if (root === undefined) {
      throw new SurfaceCloneError(
        'UNSUPPORTED_PTC',
        `The programmatic dispatch record at source seq ${event.seq} names no root call.`,
      )
    }
    const bucket = dispatchesByRoot.get(root)
    if (bucket === undefined) dispatchesByRoot.set(root, [event])
    else bucket.push(event)
  }

  const state = effectiveState(input.sourceEvents)
  const presetValue = (() => {
    if (state.agentPreset !== undefined) {
      const value = (state.agentPreset.data as { agentPreset?: unknown }).agentPreset
      if (typeof value === 'string' && value.length > 0) return value
    }
    return input.sourceHeader.agentPreset
  })()

  const events: SessionEvent[] = []
  const copied = new Set<number>()
  let seq = 0
  // Event times are the source's. The clone's history IS the source's history,
  // so every timing-derived view (turn duration, model time, tool time, TTFT,
  // decode speed) keeps its real value instead of measuring a synthetic
  // one-millisecond-per-event write. Skeleton events take the time of the node
  // they enclose. A positional replacement can place a later event before an
  // older one, exactly as the source's own surface does, so the timeline is not
  // otherwise reordered or clamped.
  let lastTime = 0
  const push = <T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    extra?: { surfaceOp?: SurfaceOp; sourceEventSeqs?: SessionSeqType[] },
    time?: number,
  ): SessionEvent => {
    const at = time ?? lastTime
    lastTime = at
    const event = {
      type,
      seq: SessionSeq(seq),
      time: at,
      data,
      ...(extra === undefined ? {} : extra),
    } as SessionEvent
    seq += 1
    events.push(event)
    return event
  }
  const pushSurface = <T extends SurfaceEventType>(
    type: T,
    data: SessionEventMap[T],
    time?: number,
  ): SessionEvent => push(type, data, { surfaceOp: 'append' }, time)
  const pushLogOnly = (type: string, data: unknown, time?: number): SessionEvent =>
    push(type as SessionEventType, data as never, undefined, time)

  let turn = 0
  let step = 0
  let turnOpen = false
  let stepOpen = false
  let turnsWritten = 0
  let stepsWritten = 0
  let sourceTurn: number | undefined
  let sourceStep: number | undefined
  let synthesized = 0
  const pending = new Map<string, PendingCall>()

  const openTurn = (atSourceTurn: number, at: number): void => {
    if (turnOpen) return
    turn += 1
    step = 0
    sourceTurn = atSourceTurn
    sourceStep = undefined
    push('turn/start', { turn }, undefined, at)
    turnOpen = true
    turnsWritten += 1
    synthesized += 1
  }
  const openStep = (atSourceStep: number, at: number): void => {
    if (stepOpen) return
    openTurn(sourceTurn ?? 1, at)
    step += 1
    sourceStep = atSourceStep
    push('step/start', { turn, step }, undefined, at)
    stepOpen = true
    stepsWritten += 1
    synthesized += 1
  }
  const closeStep = (): void => {
    if (!stepOpen) return
    if (pending.size > 0) {
      const [callId] = pending.keys()
      throw new SurfaceCloneError(
        'TOOL_CALL_UNRESOLVED',
        `Tool call ${String(callId)} has no settled result in the current surface; strict mode refuses to synthesize one.`,
      )
    }
    push('step/end', { turn, step })
    stepOpen = false
    synthesized += 1
  }
  const closeTurn = (): void => {
    if (stepOpen) closeStep()
    if (!turnOpen) return
    push('turn/end', { turn, reason: { kind: 'completed' } })
    turnOpen = false
    synthesized += 1
  }
  const syncPosition = (position: { readonly turn: number; readonly step: number } | undefined, at: number): void => {
    const nextTurn = position !== undefined && position.turn > 0 ? position.turn : (sourceTurn ?? 1)
    const nextStep = position !== undefined && position.step > 0 ? position.step : (sourceStep ?? 1)
    // A turn and its first step open together, so both take the source step's
    // start time; a partial turn copied from the middle of a source turn then
    // keeps the copied span's duration instead of the source turn's whole one.
    const start = (position === undefined ? undefined : sourceStepStarts.get(`${position.turn}:${position.step}`)) ?? at
    if (turnOpen && nextTurn !== sourceTurn) closeTurn()
    if (!turnOpen) openTurn(nextTurn, start)
    if (stepOpen && nextStep !== sourceStep) closeStep()
    if (!stepOpen) openStep(nextStep, start)
    flushHead()
  }

  // Effective log-only state first: it seeds the target projections before the
  // first turn. These events are read for their values, never for their time,
  // so they are anchored at the first visible event instead of dragging the
  // clock past it.
  //
  // Everything in this list is session-scoped state that the host folds from
  // the log to decide how the session runs, and every projection reading it
  // falls back to the composition default when the log carries no record. A
  // clone is a new root session with no inherited prefix, so it inherits none
  // of this implicitly: dropping the records would silently re-pin the clone to
  // the deployment default — the model the user did not pick, the permission
  // preset the source was not running under, collaboration switched off. The
  // list therefore covers the model, the agent preset, the working directory,
  // and each switch the user set on the source session.
  //
  // What stays behind is the source's own run state rather than a setting of
  // it: open turns and steps, the pending inbox, goals, jobs, schedules, team
  // members and tasks, and every approval that already happened.
  let entryTime = input.now ?? input.createdAt
  for (const event of nodeEvents) {
    if (event.time < entryTime) entryTime = event.time
    const position = sourcePositions.get(event.seq)
    if (position === undefined) continue
    const stepStart = sourceStepStarts.get(`${position.turn}:${position.step}`)
    if (stepStart !== undefined && stepStart < entryTime) entryTime = stepStart
  }
  for (const [type, event] of [
    ['model/selection', state.modelSelection],
    ['agent-preset/selected', state.agentPreset],
    ['working-directory/change', state.workingDirectory],
    ['permission/preset', state.permissionPreset],
    ['sandbox/mode', state.sandboxMode],
    ['approval/policy', state.approvalPolicy],
    ['team/mode', state.teamMode],
    ['plan/mode', state.planMode],
  ] as const) {
    if (event === undefined || !KNOWN_SESSION_EVENT_TYPES.has(type)) continue
    pushLogOnly(type, cloneJson(event.data), entryTime)
    copied.add(event.seq)
  }
  // Read back what was actually emitted: the report must describe the clone,
  // not what the source log happened to contain.
  const settings = sessionSettingsOf(events)

  // The visible system head anchors the surface but is no turn of its own: the
  // conversation view renders no message for a system prompt, so a turn holding
  // only the head shows up as an empty completed turn. The head therefore waits
  // for the first step that carries visible content and lands inside it. A
  // surface without a system node gets the empty protected head at that same
  // position instead of a turn of its own.
  const first = nodeEvents[0]
  const headFromSource = first !== undefined && first.type === 'system/message'
  let head: { message: SystemMessage; sourceSeq?: SessionSeqType; time?: number; synthetic: boolean } | undefined
  if (first === undefined || first.type !== 'system/message') {
    head = { message: emptySystemMessage(input.sourceId), synthetic: true }
  } else {
    const derived = messageAt(first)
    let message: SystemMessage = first.data.message
    if (derived !== null) {
      if (derived.role !== 'system') {
        throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A system surface node derived a non-system message.')
      }
      message = derived
    }
    head = { message: cloneJson(message), sourceSeq: first.seq, time: first.time, synthetic: false }
  }
  const flushHead = (): void => {
    if (head === undefined) return
    pushSurface('system/message', { turn, step, message: head.message })
    if (head.sourceSeq !== undefined) copied.add(head.sourceSeq)
    if (head.synthetic) synthesized += 1
    head = undefined
  }

  let toolCallCount = 0
  let toolResultCount = 0
  let toolResultBytes = 0
  let toolRepairCount = 0
  let ptcDispatchCount = 0
  let checkpointCount = 0
  let requestHeaderCount = 0
  let developerMessageCount = 0
  // Source seq → the identity the candidate writes, for a repaired result whose
  // fork identity embeds a renumbered sequence.
  const repairRewrites = new Map<number, MessageId>()
  const usedToolNames = new Set<string>()

  // Historical request headers are log-only: they never change the surface, but
  // they are what the tool-declaration history folds from. A source that carries
  // developer tool-change messages gets its current declaration series copied
  // (headers from the last reset onward), so a resumed clone presents the same
  // tool catalog to the model instead of only its latest request envelope.
  const sourceHeaders = input.sourceEvents.filter(
    (event): event is SessionEvent<'request/header'> => event.type === 'request/header',
  )
  let seriesStart = 0
  for (const [index, event] of sourceHeaders.entries()) {
    if (event.data.reason === 'series' || event.data.startsSeries === true) seriesStart = index
  }
  const referencedHeaderSeqs = new Set<number>()
  for (const event of nodeEvents) {
    if (event.type !== 'developer/message') continue
    const headerSeq = (event.data as { headerSeq?: SessionSeqType }).headerSeq
    if (headerSeq !== undefined) referencedHeaderSeqs.add(headerSeq)
  }
  // Copying an earlier header than the true series start is harmless (the later
  // reset replaces the folded state), so the last explicit series marker is a
  // safe lower bound. Headers referenced by visible developer messages are
  // always copied, even when they belong to an earlier series.
  const headersToCopy = hasToolChangeMessages
    ? sourceHeaders.filter((event, index) => index >= seriesStart || referencedHeaderSeqs.has(event.seq))
    : []
  const logIndexOf = new Map<number, number>()
  for (const [index, event] of input.sourceEvents.entries()) logIndexOf.set(event.seq, index)
  // Only the order among request headers and developer messages matters to the
  // tool-declaration fold. Surface nodes are not log-monotonic after a
  // replacement, so headers are anchored to developer messages by log position
  // instead of by surface position.
  const visibleDeveloperIndices: number[] = []
  for (const event of nodeEvents) {
    if (event.type !== 'developer/message') continue
    const index = logIndexOf.get(event.seq)
    if (index !== undefined) visibleDeveloperIndices.push(index)
  }
  visibleDeveloperIndices.sort((left, right) => left - right)
  const headersToEmit = headersToCopy.map((event) => {
    const index = logIndexOf.get(event.seq) ?? 0
    // How many visible developer messages precede this header in the log.
    let devsBefore = 0
    while (devsBefore < visibleDeveloperIndices.length && visibleDeveloperIndices[devsBefore]! < index) devsBefore += 1
    return { event, devsBefore }
  })
  const headerSeqRemap = new Map<number, SessionSeqType>()
  let headerCursor = 0
  let developersEmitted = 0
  const emitHeader = (headerEvent: SessionEvent<'request/header'>): void => {
    const data = headerEvent.data
    const copy = push('request/header', {
      header: cloneJson(data.header),
      // A clone is a new conversation: the first copied header must not claim to
      // resume a log that does not exist.
      reason: requestHeaderCount === 0 ? 'initial' : data.reason,
      ...(data.startsSeries === true ? { startsSeries: true as const } : {}),
    })
    headerSeqRemap.set(headerEvent.seq, copy.seq)
    copied.add(headerEvent.seq)
    requestHeaderCount += 1
  }
  const emitReadyHeaders = (): void => {
    while (headerCursor < headersToEmit.length) {
      const entry = headersToEmit[headerCursor]
      if (entry === undefined || entry.devsBefore > developersEmitted) break
      emitHeader(entry.event)
      headerCursor += 1
    }
  }
  const emitRequestHeader = (): void => {
    // Tool-change sources reproduce the whole declaration series instead; this
    // single-envelope fallback only serves sources without developer messages.
    if (hasToolChangeMessages || requestHeaderCount > 0) return
    const headerEvent = state.requestHeader
    if (headerEvent === undefined || !KNOWN_SESSION_EVENT_TYPES.has('request/header')) return
    const data = headerEvent.data as unknown as { header: EpochHeader }
    push('request/header', { header: cloneJson(data.header), reason: 'initial' })
    copied.add(headerEvent.seq)
    requestHeaderCount += 1
  }

  for (const event of nodeEvents) {
    // The head is deferred into the first content step, so its own node never
    // opens a turn.
    if (headFromSource && event === first) continue
    const derived = messageAt(event)
    switch (event.type) {
      case 'system/message': {
        syncPosition(sourcePositions.get(event.seq), event.time)
        emitReadyHeaders()
        let systemMessage = event.data.message
        if (derived !== null) {
          if (derived.role !== 'system') {
            throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A system surface node derived a non-system message.')
          }
          systemMessage = derived
        }
        pushSurface(
          'system/message',
          {
            turn,
            step,
            message: cloneJson(systemMessage),
          },
          event.time,
        )
        copied.add(event.seq)
        break
      }
      case 'user/message': {
        if (derived !== null && derived.role !== 'user') {
          throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A user surface node derived a non-user message.')
        }
        syncPosition(sourcePositions.get(event.seq), event.time)
        emitReadyHeaders()
        const message = cloneJson(derived ?? event.data)
        pushSurface('user/message', message, event.time)
        copied.add(event.seq)
        if ((message as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint') {
          checkpointCount += 1
        }
        break
      }
      case 'assistant/message': {
        if (derived !== null) {
          if (derived.role !== 'assistant') {
            throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'An assistant surface node derived a non-assistant message.')
          }
          if (!isDeepStrictEqual(derived, event.data.message)) {
            throw new SurfaceCloneError(
              'UNSUPPORTED_ASSISTANT_PROJECTION',
              'An installed projection rewrites assistant content that is also embedded in the provider stream. Strict mode cannot preserve both.',
            )
          }
        }
        syncPosition(sourcePositions.get(event.seq), event.time)
        emitReadyHeaders()
        emitRequestHeader()
        const message = cloneJson(derived ?? event.data.message)
        pushSurface(
          'assistant/message',
          {
            ...cloneJson(event.data),
            turn,
            step,
            message,
          },
          event.time,
        )
        copied.add(event.seq)
        for (const block of message.content) {
          if (block.type !== 'tool-call') continue
          const call = calls.get(block.id)
          if (call === undefined) {
            // A repaired request has no start record: the recorded synthetic
            // result is what proves the call existed, so the block is kept and
            // the result is copied without a `tool/call`.
            const repair = repairs.get(block.id)
            if (repair === undefined) {
              throw new SurfaceCloneError(
                'TOOL_CALL_MISSING',
                `The assistant advertised tool call ${String(block.id)} but the source log has no matching tool/call record.`,
              )
            }
            if (!repair.ok) {
              throw new SurfaceCloneError(
                'UNSUPPORTED_TOOL_REPAIR',
                `The repaired tool result for ${String(block.id)} cannot be reproduced exactly: ${repair.reason}.`,
              )
            }
            if (pending.has(block.id)) {
              throw new SurfaceCloneError('TOOL_CALL_DUPLICATE', `Tool call ${String(block.id)} was advertised twice.`)
            }
            pending.set(block.id, {
              started: false,
              name: block.name,
              arguments: block.arguments,
              sequenceBound: repair.fact.sequenceBound,
            })
            usedToolNames.add(block.name)
            continue
          }
          if (call.data.name !== block.name || call.data.arguments !== block.arguments) {
            throw new SurfaceCloneError(
              'TOOL_CALL_MISMATCH',
              `tool/call ${String(block.id)} does not match the assistant block (name or raw arguments differ).`,
            )
          }
          if (pending.has(block.id)) {
            throw new SurfaceCloneError('TOOL_CALL_DUPLICATE', `Tool call ${String(block.id)} was advertised twice.`)
          }
          // The call record is emitted when its result arrives, right before it,
          // so the pair keeps the source's own interleaving: the source records
          // one call per execution start, which can be later than the previous
          // call's result.
          pending.set(block.id, { started: true, name: call.data.name, arguments: call.data.arguments, call })
          usedToolNames.add(call.data.name)
          toolCallCount += 1
        }
        break
      }
      case 'developer/message': {
        if (derived !== null && derived.role !== 'developer') {
          throw new SurfaceCloneError(
            'UNSUPPORTED_DEVELOPER_MESSAGE',
            'A developer surface node derived a non-developer message.',
          )
        }
        syncPosition(sourcePositions.get(event.seq), event.time)
        emitReadyHeaders()
        const data = event.data as { message: SessionEventMap['developer/message']['message']; headerSeq?: SessionSeqType }
        let headerSeq: SessionSeqType | undefined
        if (data.headerSeq !== undefined) {
          headerSeq = headerSeqRemap.get(data.headerSeq)
          if (headerSeq === undefined) {
            throw new SurfaceCloneError(
              'UNSUPPORTED_DEVELOPER_MESSAGE',
              `The developer message at source seq ${event.seq} resolves its tool additions against request header ${data.headerSeq}, which this release does not copy. Strict mode refuses a tool catalog it cannot reproduce.`,
            )
          }
        }
        pushSurface(
          'developer/message',
          {
            turn,
            step,
            message: cloneJson(derived ?? data.message),
            ...(headerSeq === undefined ? {} : { headerSeq }),
          },
          event.time,
        )
        copied.add(event.seq)
        developerMessageCount += 1
        developersEmitted += 1
        break
      }
      case 'tool/result': {
        if (!stepOpen) {
          throw new SurfaceCloneError(
            'TOOL_RESULT_UNPAIRED',
            `Tool result ${String(event.data.message.toolCallId)} appears outside an open step.`,
          )
        }
        emitReadyHeaders()
        if (derived === null || derived.role !== 'tool') {
          throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A tool-result surface node derived a non-tool message.')
        }
        if (!pending.has(derived.toolCallId)) {
          throw new SurfaceCloneError(
            'TOOL_RESULT_UNPAIRED',
            `Tool result ${String(derived.toolCallId)} has no matching re-emitted tool call.`,
          )
        }
        const settled = pending.get(derived.toolCallId)
        pending.delete(derived.toolCallId)
        if (settled !== undefined && settled.started) {
          push(
            'tool/call',
            {
              turn,
              step,
              callId: derived.toolCallId,
              name: settled.name,
              arguments: settled.arguments,
            },
            undefined,
            settled.call.time,
          )
          copied.add(settled.call.seq)
          // The root call is the enclosure of every programmatic sub-dispatch, so
          // they land between the call and its result exactly as in the source.
          const bucket = dispatchesByRoot.get(derived.toolCallId)
          if (bucket !== undefined) {
            assertDispatchLifecycle(bucket)
            for (const dispatch of bucket) {
              pushLogOnly(dispatch.type, cloneJson(dispatch.data), dispatch.time)
              copied.add(dispatch.seq)
              ptcDispatchCount += 1
            }
          }
        }
        let message = cloneJson(derived)
        if (settled !== undefined && !settled.started) {
          // The repair identity is the only message identity the clone re-mints:
          // the fork form embeds the result's own sequence, and the host requires
          // a stored result to carry its own. The rewrite is recorded so the
          // expected surface states the same identity the candidate writes.
          if (settled.sequenceBound) {
            const id = message.id as string
            message = {
              ...message,
              id: `${id.slice(0, id.lastIndexOf('-') + 1)}${seq}` as unknown as MessageId,
            }
            repairRewrites.set(event.seq, message.id)
          }
          toolRepairCount += 1
        }
        const data: Record<string, unknown> = { turn, step, message }
        if (event.data.error !== undefined) data['error'] = cloneJson(event.data.error)
        if (event.data.meta !== undefined) data['meta'] = cloneJson(event.data.meta)
        pushSurface('tool/result', data as never, event.time)
        copied.add(event.seq)
        toolResultCount += 1
        toolResultBytes += contentBytes(message)
        break
      }
      default:
        throw new SurfaceCloneError(
          'UNSUPPORTED_SURFACE_EVENT',
          `Surface node type ${String(event.type)} is not supported by this release.`,
        )
    }
  }
  // A surface that carries nothing but its system head still needs one legal
  // turn for that head to live in.
  if (head !== undefined) syncPosition(undefined, head.time ?? input.now ?? input.createdAt)
  // Headers that appear after the last visible node still belong inside the
  // final turn, so flush them before the skeleton closes.
  emitReadyHeaders()
  // Single-envelope sources may have no assistant message to anchor the header
  // (for example an interrupted turn); the envelope must still be present so a
  // resumed session sees the same model configuration.
  emitRequestHeader()
  closeTurn()

  // The identity is the clone itself, hashed before the optional title: the
  // title is chosen from the currently taken ones, so it must not move the id
  // of an otherwise identical clone.
  const targetId = targetIdOf(input.sourceId, input.sourceHeader.cwd as string, presetValue, events)
  const header: SessionHeader = {
    version: 4,
    id: targetId,
    createdAt: input.createdAt,
    cwd: input.sourceHeader.cwd as string,
    isSeeded: false,
    delegationDepth: 0,
    ...(presetValue === undefined ? {} : { agentPreset: presetValue }),
  }

  if (input.title !== undefined && input.title.trim().length > 0) {
    // The title is log-only and comes last, so it never changes the surface or
    // the turn skeleton. It is a user title (empty messageSeqs), which V4
    // requires exactly for `source.kind: 'user'`.
    pushLogOnly(
      'session/title',
      {
        title: input.title,
        messageSeqs: [],
        source: { kind: 'user' },
      },
      Math.max(lastTime, input.now ?? input.createdAt),
    )
    synthesized += 1
  }

  if (usedToolNames.size > 0 && headersToCopy.length === 0 && state.requestHeader !== undefined) {
    // Single-envelope sources keep the historical guard: the clone carries only
    // the latest header, so a tool the model used must still be declared there.
    // Tool-change sources are proved by their folded history instead, where a
    // retired tool may legitimately live in an earlier declaration series.
    const headerData = state.requestHeader.data as { header?: { tools?: unknown } }
    const tools = headerData.header?.tools
    const names = new Set<string>()
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        if (typeof tool === 'object' && tool !== null && typeof (tool as { name?: unknown }).name === 'string') {
          names.add((tool as { name: string }).name)
        }
      }
    }
    const missing = [...usedToolNames].filter((name) => !names.has(name))
    if (missing.length > 0) {
      throw new SurfaceCloneError(
        'UNSUPPORTED_TOOL_HISTORY',
        `The source used historical tool(s) ${missing.map((name) => JSON.stringify(name)).join(', ')} that the latest request header no longer defines. Strict mode refuses a history whose tool definitions cannot be proven equivalent.`,
      )
    }
  }

  const stats: CloneStats = {
    sourceEventCount: input.sourceEvents.length,
    sourceSurfaceNodeCount: nodeEvents.length,
    sourceCopiedEventCount: copied.size,
    sourceDroppedEventCount: input.sourceEvents.length - copied.size,
    outputEventCount: events.length,
    turnCount: turnsWritten,
    stepCount: stepsWritten,
    synthesizedEventCount: synthesized,
    toolCallCount,
    toolResultCount,
    toolResultBytes,
    toolRepairCount,
    ptcDispatchCount,
    checkpointCount,
    requestHeaderCount,
    developerMessageCount,
  }
  // The expected surface is the source's, except for the one identity the host
  // forces a clone to mint for itself.
  const targetMessages = sourceMessages.map((message, index) => {
    const rewritten = repairRewrites.get(sourceMessageSeqs[index] ?? -1)
    return rewritten === undefined ? message : { ...message, id: rewritten }
  })
  const sourceRequestHeader = (state.requestHeader?.data as { header?: EpochHeader } | undefined)?.header
  return {
    header,
    events,
    sourceMessages,
    targetMessages,
    sourceSurface,
    ...(input.sourceToolHistory === undefined ? {} : { sourceToolHistory: input.sourceToolHistory }),
    ...(sourceRequestHeader === undefined ? {} : { sourceRequestHeader }),
    ...(input.title === undefined ? {} : { title: input.title }),
    settings,
    stats: {
      ...stats,
      outputEventCount: events.length,
      synthesizedEventCount: synthesized,
    },
  }
}
