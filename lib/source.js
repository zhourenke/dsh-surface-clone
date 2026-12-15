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
export async function snapshotLiveSource(agent) {
    if (agent.status !== 'idle') {
        throw new SurfaceCloneError('SOURCE_BUSY', 'The source session is still running a turn. Wait for the turn to finish, then run the command again.');
    }
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) {
        throw new SurfaceCloneError('SOURCE_INBOX_NOT_EMPTY', `The source session still has ${agent.inbox.nextTurn.length + agent.inbox.nextStep.length} queued message(s). Send or clear them before cloning.`);
    }
    const events = await agent.session.readEvents();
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
        permissionPreset: latestMatching(events, 'permission/preset'),
        sandboxMode: latestMatching(events, 'sandbox/mode'),
        approvalPolicy: latestMatching(events, 'approval/policy'),
        teamMode: latestMatching(events, 'team/mode'),
        planMode: latestMatching(events, 'plan/mode'),
        requestHeader: latestMatching(events, 'request/header'),
    };
}
/** Read one string member of an event payload without trusting its type. */
function payloadString(event, key) {
    const value = event.data[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
/** Read one boolean member of an event payload without trusting its type. */
function payloadBoolean(event, key) {
    const value = event.data[key];
    return typeof value === 'boolean' ? value : undefined;
}
/**
 * Read the session-scoped switches recorded in a log.
 * @param events - a source cut, or a planned or stored clone log.
 * @returns the switches the log actually carries; absent switches stay absent.
 */
export function sessionSettingsOf(events) {
    const state = effectiveState(events);
    const preset = state.permissionPreset === undefined ? undefined : payloadString(state.permissionPreset, 'preset');
    const sandbox = state.sandboxMode === undefined ? undefined : payloadString(state.sandboxMode, 'mode');
    const approval = state.approvalPolicy === undefined ? undefined : payloadString(state.approvalPolicy, 'policy');
    const team = state.teamMode === undefined ? undefined : payloadBoolean(state.teamMode, 'enabled');
    const plan = state.planMode === undefined ? undefined : payloadBoolean(state.planMode, 'active');
    return {
        ...(preset === undefined ? {} : { preset }),
        ...(sandbox === undefined ? {} : { sandbox }),
        ...(approval === undefined ? {} : { approval }),
        ...(team === undefined ? {} : { teamEnabled: team }),
        ...(plan === undefined ? {} : { planActive: plan }),
    };
}
