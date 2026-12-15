/**
 * Durable creation, read-back verification, workspace attachment, and retry.
 *
 * This layer never calls a model and never runs a tool. It reuses the official
 * cold-write path (`create → append → flush → close → cold read → attach`) and
 * the host's own Session data to read the result back.
 *
 * @module @zhourenke/dsh-surface-clone/clone
 */

import { isDeepStrictEqual } from 'node:util'
import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { assertAttachments } from './attachments.js'
import type { AttachmentCheckerLike } from './attachments.js'
import { SurfaceCloneError, errorText } from './errors.js'
import type { CloneInspector } from './inspect.js'
import { sessionInspector } from './inspect.js'
import { planSurfaceClone } from './plan.js'
import type { ClonePlan, CloneStats } from './plan.js'
import { preflightPlan, verifyStoredClone } from './preflight.js'
import type { SessionSettings, ToolHistorySnapshot } from './source.js'
import { chooseCloneTitle, sourceTitleOf } from './title.js'

/** One cold projection block: the watermark and the whole values a list row carries. */
export interface ColdProjectionLike {
  /** Seq of the last event the values reflect, in the cache's sequence space. */
  readonly asOfSeq: number
  /** Whole client values by registered projection key. */
  readonly values: Readonly<Record<string, unknown>>
}

/** The narrow projection-registry face used for the published list row. */
export interface ProjectionReaderLike {
  /** Keys a Session summary carries. */
  summaryKeys(): ReadonlySet<string>
  /** Fold the selected units over one Session or its data view. */
  getProjections(
    subject: Session | ReadonlySessionData,
    keys?: ReadonlySet<string>,
  ): { readonly asOfSeq: number; readonly values: Readonly<Record<string, unknown>> }
}

/** The narrow projection-cache face used to make a cold row durable. */
export interface ProjectionCacheLike {
  /** Durably checkpoint every persisted state of one Session now. */
  write(session: Session): Promise<void>
}

/** The narrow workspace-registry face used for attachment. */
export interface WorkspaceRegistryLike {
  list(): readonly Workspace[]
  resolveByPath(path: string): Promise<Workspace | undefined>
}

/** The narrow durable-title face used to avoid reusing a fork sequence. */
export interface TitleReaderLike {
  /** Durable titles already used by listed sessions. */
  list(signal?: AbortSignal): Promise<readonly string[]>
}

/** Host services the operation needs. */
export interface CloneDependencies {
  /** Session data: validates a stored log and exposes its state cells. */
  readonly sessionData: SessionDataService
  /** Durable session storage. */
  readonly persistence: SessionPersistence
  /** Workspace membership registry. */
  readonly workspaceRegistry: WorkspaceRegistryLike
  /** Installed message projections for the live surface. */
  readonly projections: readonly SessionMessageProjection[]
  /** Optional projection registry, used to publish and to checkpoint the cold row. */
  readonly projectionReader?: ProjectionReaderLike
  /** Optional persisted-projection cache. */
  readonly projectionCache?: ProjectionCacheLike
  /** Publish a durable session to the current session list after workspace attachment. */
  readonly publishSession?: (
    header: SessionHeader,
    projections: ColdProjectionLike | undefined,
  ) => void
  /** Optional attachment store used to verify visible attachment references. */
  readonly attachments?: AttachmentCheckerLike
  /** Optional durable-title reader used to choose the next fork sequence. */
  readonly titleReader?: TitleReaderLike
  /** Optional diagnostic sink. */
  readonly logger?: { warn(message: string): void }
}

/** One exact source cut to write. */
export interface CloneRequest {
  /** Source session identity. */
  readonly sourceId: SessionId
  /** Source header at the cut. */
  readonly sourceHeader: SessionHeader
  /** Complete source log at the cut. */
  readonly sourceEvents: readonly SessionEvent[]
  /** Exact messages the source session derives at the cut. */
  readonly sourceMessages: readonly Message[]
  /** Folded source tool history, required when the source has developer messages. */
  readonly sourceToolHistory?: ToolHistorySnapshot
  /** Cancellation for storage work. */
  readonly signal?: AbortSignal
  /** Clock override for deterministic tests. */
  readonly now?: number
}

/** Result of a create-or-reuse operation. */
export interface CloneResult {
  /** Target session identity. */
  readonly id: SessionId
  /** Stored target header. */
  readonly header: SessionHeader
  /** Workspace the target was attached to. */
  readonly workspace: Workspace
  /** Durable title on the target, when one exists. */
  readonly title?: string
  /** Session-scoped switches the target carries. */
  readonly settings: SessionSettings
  /** Plan statistics. */
  readonly stats: CloneStats
  /** Whether an earlier attempt already stored the target. */
  readonly reused: boolean
}

/** What applying one cut would do, proved without writing anything. */
export interface ClonePreviewResult {
  /** Target session identity. */
  readonly id: SessionId
  /** Header the target already has, or would receive. */
  readonly header: SessionHeader
  /** Workspace the target belongs to, or would belong to. */
  readonly workspace: Workspace
  /** Durable title on the target, when one exists or is planned. */
  readonly title?: string
  /** Session-scoped switches the target carries, or would carry. */
  readonly settings: SessionSettings
  /** Plan statistics. */
  readonly stats: CloneStats
  /** Whether the target is already stored for this cut. */
  readonly reused: boolean
}

/** One stored target read back through the host's Session data. */
interface StoredClone {
  /** Stored header. */
  readonly header: SessionHeader
  /** Stored inherited cut. */
  readonly inheritedEventCount: number
  /** Complete stored log at the cut the read observed. */
  readonly events: readonly SessionEvent[]
  /** The host's own read-only view of that log, for projection reads. */
  readonly data: ReadonlySessionData
}

/** One planned target and the workspace it belongs to. */
interface PreparedClone {
  /** Planned candidate. */
  readonly plan: ClonePlan
  /** Workspace that owns the source, which the target joins. */
  readonly workspace: Workspace
  /** Already-stored target, when this cut was written before. */
  readonly stored?: StoredClone
}

/**
 * Read one stored clone through the host's Session data.
 *
 * The provider validates the stored header, envelopes, sequences, and inherited
 * cut before the log is handed back, so this is the cold-read gate rather than
 * a raw byte read.
 * @param dependencies - host services.
 * @param id - target session.
 * @param signal - optional cancellation.
 * @returns header, inherited cut, complete stored log, and its data view.
 * @throws {SurfaceCloneError} when the stored session cannot be read or replayed.
 */
async function readStoredClone(
  dependencies: CloneDependencies,
  id: SessionId,
  signal?: AbortSignal,
): Promise<StoredClone> {
  try {
    const data = await dependencies.sessionData.open(
      id,
      signal === undefined ? { mode: 'read' } : { mode: 'read', signal },
    )
    return {
      header: data.header,
      inheritedEventCount: data.inheritedEventCount,
      events: await data.readEvents(),
      data,
    }
  } catch (error) {
    throw new SurfaceCloneError(
      'TARGET_UNREADABLE',
      `Session ${String(id)} could not be read back: ${errorText(error)}`,
      { cause: error },
    )
  }
}

/**
 * Find the workspace that owns the source, falling back to the header cwd.
 * @param dependencies - host services.
 * @param sourceId - source session.
 * @param cwd - absolute source working directory.
 * @returns the owning workspace.
 * @throws {SurfaceCloneError} when no workspace owns the source cut.
 */
async function findWorkspace(
  dependencies: CloneDependencies,
  sourceId: SessionId,
  cwd: string,
): Promise<Workspace> {
  const listed = dependencies.workspaceRegistry.list().find((workspace) => workspace.sessionIds.includes(sourceId))
  if (listed !== undefined) return listed
  const resolved = await dependencies.workspaceRegistry.resolveByPath(cwd)
  if (resolved !== undefined) return resolved
  throw new SurfaceCloneError(
    'ATTACH_UNKNOWN_WORKSPACE',
    `No workspace owns the source session or its working directory ${JSON.stringify(cwd)}. The clone was not created.`,
  )
}

/**
 * Fold the cold projection block the session list carries for this log.
 *
 * The values come from the host's own projection registry over the stored log,
 * so the announced row states exactly what a later list read folds, with no
 * hand-written projection. A missing registry or a failed fold only costs the
 * projection column.
 * @param dependencies - host services.
 * @param stored - stored target.
 * @returns the cold block, or undefined when the registry cannot serve one.
 */
function coldProjectionOf(
  dependencies: CloneDependencies,
  stored: StoredClone,
): ColdProjectionLike | undefined {
  const reader = dependencies.projectionReader
  if (reader === undefined) return undefined
  try {
    const snapshot = reader.getProjections(stored.data, reader.summaryKeys())
    if (Object.keys(snapshot.values).length === 0) return undefined
    return { asOfSeq: snapshot.asOfSeq, values: snapshot.values }
  } catch (error) {
    dependencies.logger?.warn(`surface-clone: projection read failed for session ${String(stored.header.id)}: ${errorText(error)}`)
    return undefined
  }
}

/**
 * Store the cold checkpoint that keeps the published row durable.
 *
 * The projection cache normally checkpoints a Session when the store creates,
 * finishes a turn of, or disposes it; a clone never becomes live, so it has to
 * ask for the same checkpoint itself. A failure only costs the cached columns
 * until the session is next opened.
 * @param dependencies - host services.
 * @param stored - stored target.
 * @param inspect - detached Session construction for this host.
 */
async function checkpointProjections(
  dependencies: CloneDependencies,
  stored: StoredClone,
  inspect: CloneInspector,
): Promise<void> {
  const cache = dependencies.projectionCache
  if (cache === undefined) return
  try {
    await cache.write(inspect(stored.header, stored.events, stored.inheritedEventCount))
  } catch (error) {
    dependencies.logger?.warn(`surface-clone: projection cache checkpoint failed: ${errorText(error)}`)
  }
}

/**
 * Attach one stored target, naming the target id on failure so the caller can
 * retry attachment without creating a second session.
 * @param dependencies - host services.
 * @param stored - stored target.
 * @param workspace - workspace to attach it to.
 * @param inspect - detached Session construction for this host.
 */
async function attachTarget(
  dependencies: CloneDependencies,
  stored: StoredClone,
  workspace: Workspace,
  inspect: CloneInspector,
): Promise<void> {
  const { header } = stored
  try {
    await workspace.attachSession(header.id)
  } catch (error) {
    throw new SurfaceCloneError(
      'ATTACH_FAILED',
      `Stored session ${String(header.id)} but could not add it to workspace ${JSON.stringify(workspace.title)}: ${errorText(error)}. Run /surface-clone attach ${String(header.id)} to retry attachment.`,
      { cause: error },
    )
  }
  await checkpointProjections(dependencies, stored, inspect)
  const projections = coldProjectionOf(dependencies, stored)
  // Announcing the row is best-effort. The session is already durable and
  // attached, so a failing publisher must not turn a finished clone into a
  // reported failure whose retry looks like a duplicate.
  try {
    dependencies.publishSession?.(header, projections)
  } catch (error) {
    dependencies.logger?.warn(
      `surface-clone: session ${String(header.id)} is attached but was not published to the session list: ${errorText(error)}`,
    )
  }
}

/**
 * Read one already-stored target and prove it is this exact clone.
 *
 * Reuse verifies the surface-bearing prefix, not the optional trailing title
 * event: a racing creator may have stored the same clone without a title, and a
 * successful retry must not conflict over a log-only suffix.
 * @param dependencies - host services.
 * @param plan - planned candidate.
 * @param inspect - detached Session construction for this host.
 * @param signal - optional cancellation.
 * @returns the stored target.
 */
async function readVerifiedClone(
  dependencies: CloneDependencies,
  plan: ClonePlan,
  inspect: CloneInspector,
  signal: AbortSignal | undefined,
): Promise<StoredClone> {
  const stored = await readStoredClone(dependencies, plan.header.id, signal)
  const baseEvents = plan.title === undefined ? plan.events : plan.events.slice(0, -1)
  const basePlan: ClonePlan = {
    ...plan,
    events: baseEvents,
    title: undefined,
  }
  verifyStoredClone(basePlan, stored.header, stored.events, stored.inheritedEventCount, inspect)
  return stored
}

/**
 * Plan one clone and prove every precondition a write would need.
 *
 * Preview and creation share this path, so a successful preview is exactly the
 * set of guarantees the write repeats: the source surface folds to the
 * candidate, every host validator accepts it, attachment references resolve, a
 * workspace owns the cut, and a target already stored for this cut still
 * matches the plan event for event.
 * @param dependencies - host services.
 * @param request - exact source cut.
 * @returns the planned target, its workspace, and any stored target.
 */
async function prepareClone(
  dependencies: CloneDependencies,
  request: CloneRequest,
): Promise<PreparedClone> {
  request.signal?.throwIfAborted()
  const inspect = sessionInspector(dependencies.sessionData)
  // Times are derived from the source cut, not the wall clock: the same cut
  // must plan to the identical event prefix so a retry can be recognized as
  // the same clone instead of conflicting with it.
  const cutTime = request.sourceEvents[request.sourceEvents.length - 1]?.time ?? request.now ?? Date.now()
  const createdAt = request.now ?? Date.now()
  // The title is planned content, so it is chosen before planning; the target id
  // is derived from the plan without it. Choosing one on a reuse attempt is
  // harmless: the reuse check strips the trailing title, and a stored target
  // keeps the title it was created with.
  let title: string | undefined
  const sourceTitle = sourceTitleOf(request.sourceEvents)
  if (sourceTitle !== undefined) {
    let taken: readonly string[] = []
    try {
      taken = (await dependencies.titleReader?.list(request.signal)) ?? []
    } catch (error) {
      dependencies.logger?.warn(`surface-clone: could not read existing titles: ${errorText(error)}`)
    }
    title = chooseCloneTitle(sourceTitle, taken)
  }
  const plan = planSurfaceClone({
    sourceId: request.sourceId,
    sourceHeader: request.sourceHeader,
    sourceEvents: request.sourceEvents,
    projections: dependencies.projections,
    createdAt,
    // Event times are always the cut time, never the wall clock and never a
    // caller override: identical cuts must produce identical events.
    now: cutTime,
    ...(request.sourceToolHistory === undefined ? {} : { sourceToolHistory: request.sourceToolHistory }),
    ...(title === undefined ? {} : { title }),
  })
  if (!isDeepStrictEqual(plan.sourceMessages, request.sourceMessages)) {
    throw new SurfaceCloneError(
      'SOURCE_PROJECTION_MISMATCH',
      'The installed message projections derive a different surface than the live source session reports. No clone was created.',
    )
  }
  assertAttachments(plan.sourceMessages, dependencies.attachments)
  preflightPlan(plan, inspect)
  request.signal?.throwIfAborted()

  const workspace = await findWorkspace(dependencies, request.sourceId, plan.header.cwd as string)
  // The target id is a hash of the plan, so existence can only be checked once
  // the plan exists. A source log that grew without changing the plan keeps
  // producing this same id and therefore reuses the stored clone.
  const existing = await dependencies.persistence.stat(
    plan.header.id,
    request.signal === undefined ? undefined : { signal: request.signal },
  )
  if (existing === undefined) return { plan, workspace }
  return { plan, workspace, stored: await readVerifiedClone(dependencies, plan, inspect, request.signal) }
}

/**
 * Report what applying one source cut would do, without writing anything.
 *
 * This runs the same planning, preflight, attachment, workspace, and
 * prefix-match work as a write, so a preview fails exactly where an apply would
 * and names the same target, workspace, working directory, and title.
 * @param dependencies - host services.
 * @param request - exact source cut.
 * @returns the target that would be created or reused.
 */
export async function previewSurfaceClone(
  dependencies: CloneDependencies,
  request: CloneRequest,
): Promise<ClonePreviewResult> {
  const { plan, workspace, stored } = await prepareClone(dependencies, request)
  const title = stored === undefined ? plan.title : sourceTitleOf(stored.events)
  return {
    id: plan.header.id,
    header: stored?.header ?? plan.header,
    workspace,
    ...(title === undefined ? {} : { title }),
    settings: plan.settings,
    stats: plan.stats,
    reused: stored !== undefined,
  }
}

/**
 * Create (or reuse) the deterministic clone of one source cut.
 *
 * Reuse is keyed by the source identity and exact cut, so a retry after a lost
 * command result cannot create a second session. A stored target is accepted
 * only when its event prefix is byte-identical to the plan. Planning and every
 * precondition are shared with {@link previewSurfaceClone}; this function adds
 * only the write, the cold read-back, and the workspace attachment.
 * @param dependencies - host services.
 * @param request - exact source cut.
 * @returns the stored target and its workspace.
 */
export async function createSurfaceClone(
  dependencies: CloneDependencies,
  request: CloneRequest,
): Promise<CloneResult> {
  const prepared = await prepareClone(dependencies, request)
  const { plan, workspace } = prepared
  const inspect = sessionInspector(dependencies.sessionData)
  const targetId = plan.header.id

  /** Attach a target that is already durable and finish the reuse result. */
  const finishReuse = async (stored: StoredClone): Promise<CloneResult> => {
    await attachTarget(dependencies, stored, workspace, inspect)
    const title = sourceTitleOf(stored.events)
    return {
      id: targetId,
      header: stored.header,
      workspace,
      ...(title === undefined ? {} : { title }),
      settings: plan.settings,
      stats: plan.stats,
      reused: true,
    }
  }
  if (prepared.stored !== undefined) return finishReuse(prepared.stored)

  let handle
  try {
    handle = await dependencies.persistence.create(plan.header, {
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      inheritedEventCount: SessionLogOffset(0),
    })
  } catch (error) {
    // A concurrent attempt may have won the create race. Reuse it rather than
    // reporting a failure the user would retry into a duplicate.
    const raced = await dependencies.persistence.stat(targetId).catch(() => undefined)
    if (raced !== undefined) {
      return finishReuse(await readVerifiedClone(dependencies, plan, inspect, request.signal))
    }
    throw new SurfaceCloneError(
      'PERSIST_FAILED',
      `Could not create the target session: ${errorText(error)}`,
      { cause: error },
    )
  }

  try {
    await handle.append(plan.events, request.signal === undefined ? undefined : { signal: request.signal })
    await handle.flush(request.signal === undefined ? undefined : { signal: request.signal })
  } catch (error) {
    throw new SurfaceCloneError(
      'PERSIST_FAILED',
      `Stored session ${String(targetId)} could not be completed: ${errorText(error)}. Run /surface-clone attach ${String(targetId)} after inspecting it.`,
      { cause: error },
    )
  } finally {
    await handle.close()
  }

  const stored = await readStoredClone(dependencies, targetId, request.signal)
  verifyStoredClone(plan, stored.header, stored.events, stored.inheritedEventCount, inspect)

  await attachTarget(dependencies, stored, workspace, inspect)
  return {
    id: targetId,
    header: stored.header,
    workspace,
    ...(plan.title === undefined ? {} : { title: plan.title }),
    settings: plan.settings,
    stats: plan.stats,
    reused: false,
  }
}

/**
 * Attach an already-stored clone without creating anything.
 * @param dependencies - host services.
 * @param id - stored target session.
 * @param signal - optional cancellation.
 * @returns the stored header and its workspace.
 */
export async function attachExistingClone(
  dependencies: CloneDependencies,
  id: SessionId,
  signal?: AbortSignal,
): Promise<{ header: SessionHeader; workspace: Workspace }> {
  const stored = await readStoredClone(dependencies, id, signal)
  const listed = dependencies.workspaceRegistry.list().find((workspace) => workspace.sessionIds.includes(id))
  const workspace =
    listed ??
    (stored.header.cwd === undefined
      ? undefined
      : await dependencies.workspaceRegistry.resolveByPath(stored.header.cwd))
  if (workspace === undefined) {
    throw new SurfaceCloneError(
      'ATTACH_UNKNOWN_WORKSPACE',
      `No workspace owns the stored session or its working directory ${JSON.stringify(stored.header.cwd)}; session ${String(id)} was not attached.`,
    )
  }
  await attachTarget(dependencies, stored, workspace, sessionInspector(dependencies.sessionData))
  return { header: stored.header, workspace }
}
