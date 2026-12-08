/**
 * Source-session admission: settle the live cut and refuse unsupported history.
 *
 * The deterministic target identity is derived by the planner from the planned
 * clone itself, not from this snapshot.
 *
 * @module @zhourenke/dsh-surface-clone/source
 */
import { SurfaceCloneError } from './errors.js';
/**
 * Capture one exact live cut after proving the agent is settled.
 *
 * The check order matters for the user: a running turn is reported before its
 * pending inbox, and a pending inbox is reported before any log inspection.
 * @param agent - receiving live agent.
 * @returns the exact source cut.
 * @throws {SurfaceCloneError} when the agent is running or still owns pending input.
 */
export function snapshotLiveSource(agent) {
    if (agent.status !== 'idle') {
        throw new SurfaceCloneError('SOURCE_BUSY', 'The source session is still running a turn. Wait for the turn to finish, then run the command again.');
    }
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) {
        throw new SurfaceCloneError('SOURCE_INBOX_NOT_EMPTY', `The source session still has ${agent.inbox.nextTurn.length + agent.inbox.nextStep.length} queued message(s). Send or clear them before cloning.`);
    }
    const events = agent.session.snapshotEvents();
    const toolHistory = agent.session.toolHistory?.();
    return {
        id: agent.session.id,
        header: agent.session.header,
        events,
        messages: agent.session.deriveMessages(),
        ...(toolHistory === undefined ? {} : { toolHistory }),
    };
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
export function assertSupportedSource(header) {
    if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
        throw new SurfaceCloneError('SOURCE_SUBAGENT', 'This is a subagent session. Only top-level sessions can be cloned into an independent session.');
    }
    if (header.cwd === undefined || header.cwd.length === 0) {
        throw new SurfaceCloneError('SOURCE_CWD_MISSING', 'The source session has no working directory, so the clone could not be attached to a workspace.');
    }
}
/**
 * Prove the source log is settled: no open turn, step, or compaction.
 * @param events - complete source log.
 * @throws {SurfaceCloneError} naming the open boundary.
 */
export function assertSettledSource(events) {
    let openTurn;
    let openStep;
    let openCompaction;
    for (const event of events) {
        const type = event.type;
        if (type === 'turn/start') {
            const turn = event.data.turn;
            if (openTurn !== undefined) {
                throw new SurfaceCloneError('SOURCE_OPEN_TURN', `The source log opens turn ${turn} while turn ${openTurn} is still open.`);
            }
            openTurn = turn;
            openStep = undefined;
        }
        else if (type === 'turn/end') {
            openTurn = undefined;
            openStep = undefined;
        }
        else if (type === 'step/start') {
            openStep = event.data.step;
        }
        else if (type === 'step/end') {
            openStep = undefined;
        }
        else if (type === 'compaction/start') {
            openCompaction = String(event.data.compactionId);
        }
        else if (type === 'compaction/end' || type === 'session/end-seed') {
            openCompaction = undefined;
        }
    }
    if (openStep !== undefined) {
        throw new SurfaceCloneError('SOURCE_OPEN_STEP', `The source log ends inside step ${openStep ?? '?'}. Wait for the step to settle, then clone again.`);
    }
    if (openTurn !== undefined) {
        throw new SurfaceCloneError('SOURCE_OPEN_TURN', `The source log ends inside turn ${openTurn}. Wait for the turn to settle, then clone again.`);
    }
    if (openCompaction !== undefined) {
        throw new SurfaceCloneError('SOURCE_OPEN_COMPACTION', `The source log ends inside compaction ${openCompaction}. Wait for compaction to finish, then clone again.`);
    }
}
/** Latest event of one type without requiring compile-time knowledge of plugin event types. */
export function latestMatching(events, type) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event !== undefined && event.type === type)
            return event;
    }
    return undefined;
}
/**
 * Collect effective log-only state that must travel with the visible surface.
 * @param events - complete source log.
 * @returns the latest state events.
 */
export function effectiveState(events) {
    return {
        modelSelection: latestMatching(events, 'model/selection'),
        agentPreset: latestMatching(events, 'agent-preset/selected'),
        workingDirectory: latestMatching(events, 'working-directory/change'),
        requestHeader: latestMatching(events, 'request/header'),
    };
}
