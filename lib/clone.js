/**
 * Durable creation, read-back verification, workspace attachment, and retry.
 *
 * This layer never calls a model and never runs a tool. It reuses the official
 * cold-write path (`create → append → flush → close → cold read → attach`).
 *
 * @module @zhourenke/dsh-surface-clone/clone
 */
import { isDeepStrictEqual } from 'node:util';
import { SessionLogOffset } from '@deepseek-ai/dsh-session';
import { assertAttachments } from './attachments.js';
import { SurfaceCloneError, errorText } from './errors.js';
import { planSurfaceClone } from './plan.js';
import { preflightPlan, verifyStoredClone } from './preflight.js';
import { cloneTargetId } from './source.js';
import { chooseCloneTitle, sourceTitleOf } from './title.js';
/**
 * Read one stored clone through a read-only handle.
 * @param persistence - storage service.
 * @param id - target session.
 * @param signal - optional cancellation.
 * @returns header, inherited cut, and complete stored log.
 */
async function readStoredClone(persistence, id, signal) {
    const options = signal === undefined ? undefined : { signal };
    const handle = await persistence.open(id, 'read', options);
    try {
        const result = await handle.read(0, undefined, options);
        return {
            header: handle.header,
            inheritedEventCount: handle.inheritedEventCount,
            events: result.events,
        };
    }
    finally {
        await handle.close();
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
async function findWorkspace(dependencies, sourceId, cwd) {
    const listed = dependencies.workspaceRegistry.list().find((workspace) => workspace.sessionIds.includes(sourceId));
    if (listed !== undefined)
        return listed;
    const resolved = await dependencies.workspaceRegistry.resolveByPath(cwd);
    if (resolved !== undefined)
        return resolved;
    throw new SurfaceCloneError('ATTACH_UNKNOWN_WORKSPACE', `No workspace owns the source session or its working directory ${JSON.stringify(cwd)}. The clone was not created.`);
}
/**
 * Cold-read the stored log through the projection cache.
 *
 * The returned block is the same fold the session list performs for a cold row,
 * so publishing it verbatim keeps the announced row and the durable cache row
 * identical. A missing cache or a failed fold only costs the projection column.
 * @param dependencies - host services.
 * @param stored - stored target header, inherited cut, and complete log.
 * @returns the cold block, or undefined when the cache cannot serve it.
 */
function coldProjectionOf(dependencies, stored) {
    try {
        return dependencies.projectionCache?.coldSnapshot(stored.header, SessionLogOffset(stored.inheritedEventCount), stored.events);
    }
    catch (error) {
        dependencies.logger?.warn(`surface-clone: projection cache checkpoint failed: ${errorText(error)}`);
        return undefined;
    }
}
/**
 * Attach one stored target, naming the target id on failure so the caller can
 * retry attachment without creating a second session.
 */
async function attachTarget(dependencies, stored, workspace) {
    const { header, events } = stored;
    try {
        await workspace.attachSession(header.id);
    }
    catch (error) {
        throw new SurfaceCloneError('ATTACH_FAILED', `Stored session ${String(header.id)} but could not add it to workspace ${JSON.stringify(workspace.title)}: ${errorText(error)}. Run /surface-clone attach ${String(header.id)} to retry attachment.`, { cause: error });
    }
    const projections = coldProjectionOf(dependencies, stored);
    // Announcing the row is best-effort. The session is already durable and
    // attached, so a failing publisher must not turn a finished clone into a
    // reported failure whose retry looks like a duplicate.
    try {
        dependencies.publishSession?.(header, events, projections);
    }
    catch (error) {
        dependencies.logger?.warn(`surface-clone: session ${String(header.id)} is attached but was not published to the session list: ${errorText(error)}`);
    }
}
/** Reuse one already-stored target after proving its prefix is this exact clone. */
async function reuseStoredClone(dependencies, plan, request, workspace) {
    let stored;
    try {
        stored = await readStoredClone(dependencies.persistence, plan.header.id, request.signal);
    }
    catch (error) {
        throw new SurfaceCloneError('TARGET_UNREADABLE', `Session ${String(plan.header.id)} already exists but could not be read back: ${errorText(error)}`, { cause: error });
    }
    // Reuse verifies the surface-bearing prefix, not the optional trailing title
    // event: a racing creator may have stored the same clone without a title, and
    // a successful retry must not conflict over a log-only suffix.
    const baseEvents = plan.title === undefined ? plan.events : plan.events.slice(0, -1);
    const basePlan = {
        ...plan,
        events: baseEvents,
        title: undefined,
    };
    verifyStoredClone(basePlan, stored.header, stored.events, stored.inheritedEventCount);
    await attachTarget(dependencies, stored, workspace);
    const title = sourceTitleOf(stored.events);
    return {
        id: plan.header.id,
        header: stored.header,
        workspace,
        ...(title === undefined ? {} : { title }),
        stats: plan.stats,
        reused: true,
    };
}
/**
 * Create (or reuse) the deterministic clone of one source cut.
 *
 * Reuse is keyed by the source identity and exact cut, so a retry after a lost
 * command result cannot create a second session. A stored target is accepted
 * only when its event prefix is byte-identical to the plan.
 * @param dependencies - host services.
 * @param request - exact source cut.
 * @returns the stored target and its workspace.
 */
export async function createSurfaceClone(dependencies, request) {
    request.signal?.throwIfAborted();
    const targetId = cloneTargetId(request.sourceId, request.sourceEvents);
    // Times are derived from the source cut, not the wall clock: the same cut
    // must plan to the identical event prefix so a retry can be recognized as
    // the same clone instead of conflicting with it.
    const cutTime = request.sourceEvents[request.sourceEvents.length - 1]?.time ?? request.now ?? Date.now();
    const createdAt = request.now ?? Date.now();
    const existing = await dependencies.persistence.stat(targetId, request.signal === undefined ? undefined : { signal: request.signal });
    // A title is only chosen for a new target. Reuse must not recompute it from
    // the now-larger title set, or a retry would plan a different title event
    // than the stored target and fail its prefix check.
    let title;
    const sourceTitle = sourceTitleOf(request.sourceEvents);
    if (existing === undefined && sourceTitle !== undefined) {
        let taken = [];
        try {
            taken = (await dependencies.titleReader?.list(request.signal)) ?? [];
        }
        catch (error) {
            dependencies.logger?.warn(`surface-clone: could not read existing titles: ${errorText(error)}`);
        }
        title = chooseCloneTitle(sourceTitle, taken);
    }
    const plan = planSurfaceClone({
        sourceId: request.sourceId,
        sourceHeader: request.sourceHeader,
        sourceEvents: request.sourceEvents,
        projections: dependencies.projections,
        targetId,
        createdAt,
        // Event times are always the cut time, never the wall clock and never a
        // caller override: identical cuts must produce identical events.
        now: cutTime,
        ...(request.sourceToolHistory === undefined ? {} : { sourceToolHistory: request.sourceToolHistory }),
        ...(title === undefined ? {} : { title }),
    });
    if (!isDeepStrictEqual(plan.sourceMessages, request.sourceMessages)) {
        throw new SurfaceCloneError('SOURCE_PROJECTION_MISMATCH', 'The installed message projections derive a different surface than the live source session reports. No clone was created.');
    }
    assertAttachments(plan.sourceMessages, dependencies.attachments);
    preflightPlan(plan);
    request.signal?.throwIfAborted();
    const workspace = await findWorkspace(dependencies, request.sourceId, plan.header.cwd);
    if (existing !== undefined) {
        return reuseStoredClone(dependencies, plan, request, workspace);
    }
    let handle;
    try {
        handle = await dependencies.persistence.create(plan.header, {
            ...(request.signal === undefined ? {} : { signal: request.signal }),
            inheritedEventCount: SessionLogOffset(0),
        });
    }
    catch (error) {
        // A concurrent attempt may have won the create race. Reuse it rather than
        // reporting a failure the user would retry into a duplicate.
        const raced = await dependencies.persistence.stat(targetId).catch(() => undefined);
        if (raced !== undefined)
            return reuseStoredClone(dependencies, plan, request, workspace);
        throw new SurfaceCloneError('PERSIST_FAILED', `Could not create the target session: ${errorText(error)}`, { cause: error });
    }
    try {
        await handle.append(plan.events, request.signal === undefined ? undefined : { signal: request.signal });
        await handle.flush(request.signal === undefined ? undefined : { signal: request.signal });
    }
    catch (error) {
        throw new SurfaceCloneError('PERSIST_FAILED', `Stored session ${String(targetId)} could not be completed: ${errorText(error)}. Run /surface-clone attach ${String(targetId)} after inspecting it.`, { cause: error });
    }
    finally {
        await handle.close();
    }
    let stored;
    try {
        stored = await readStoredClone(dependencies.persistence, targetId, request.signal);
    }
    catch (error) {
        throw new SurfaceCloneError('TARGET_UNREADABLE', `Stored session ${String(targetId)} could not be read back from disk: ${errorText(error)}. Run /surface-clone attach ${String(targetId)} to retry attachment.`, { cause: error });
    }
    verifyStoredClone(plan, stored.header, stored.events, stored.inheritedEventCount);
    await attachTarget(dependencies, stored, workspace);
    return {
        id: targetId,
        header: stored.header,
        workspace,
        ...(plan.title === undefined ? {} : { title: plan.title }),
        stats: plan.stats,
        reused: false,
    };
}
/**
 * Attach an already-stored clone without creating anything.
 * @param dependencies - host services.
 * @param id - stored target session.
 * @param signal - optional cancellation.
 * @returns the stored header and its workspace.
 */
export async function attachExistingClone(dependencies, id, signal) {
    let stored;
    try {
        stored = await readStoredClone(dependencies.persistence, id, signal);
    }
    catch (error) {
        throw new SurfaceCloneError('TARGET_UNREADABLE', `Stored session ${String(id)} could not be read: ${errorText(error)}`, { cause: error });
    }
    const listed = dependencies.workspaceRegistry.list().find((workspace) => workspace.sessionIds.includes(id));
    const workspace = listed ??
        (stored.header.cwd === undefined
            ? undefined
            : await dependencies.workspaceRegistry.resolveByPath(stored.header.cwd));
    if (workspace === undefined) {
        throw new SurfaceCloneError('ATTACH_UNKNOWN_WORKSPACE', `No workspace owns the stored session or its working directory ${JSON.stringify(stored.header.cwd)}; session ${String(id)} was not attached.`);
    }
    await attachTarget(dependencies, stored, workspace);
    return { header: stored.header, workspace };
}
