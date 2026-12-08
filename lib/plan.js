/**
 * Pure surface-clone planner: turn the current surface into a fresh, dense V4
 * event log with a legal turn/step skeleton, native tool pairing, and no
 * shadowed history.
 *
 * @module @zhourenke/dsh-surface-clone/plan
 */
import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { KNOWN_SESSION_EVENT_TYPES, SessionSeq, deriveEventMessage, foldSurface, isSurfaceEvent, } from '@deepseek-ai/dsh-session';
import { SurfaceCloneError } from './errors.js';
import { assertSettledSource, assertSupportedSource, effectiveState, } from './source.js';
/**
 * Empty system head used when the source surface has no system node.
 *
 * The identity is derived from the deterministic target id, not minted, so a
 * retry at the same source cut produces the identical event prefix.
 */
function emptySystemMessage(targetId) {
    return {
        id: `msg-surface-clone-head-${String(targetId)}`,
        role: 'system',
        content: [],
        source: { kind: 'system-prompt' },
    };
}
/** Detach a JSON-safe value from the frozen source snapshot. */
function cloneJson(value) {
    return structuredClone(value);
}
/** UTF-8 byte length of one tool result's visible content. */
function contentBytes(message) {
    return Buffer.byteLength(JSON.stringify(message.content), 'utf8');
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
export function planSurfaceClone(input) {
    assertSupportedSource(input.sourceHeader, input.sourceEvents);
    assertSettledSource(input.sourceEvents);
    let sourceSurface;
    try {
        sourceSurface = foldSurface(input.sourceEvents, input.projections);
    }
    catch (error) {
        throw new SurfaceCloneError('UNSUPPORTED_PROJECTION', `The source surface could not be folded with the installed message projections: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (sourceSurface.nodes.length === 0) {
        throw new SurfaceCloneError('EMPTY_SURFACE', 'The source session has no visible surface to clone.');
    }
    const nodeEvents = [];
    for (const node of sourceSurface.nodes) {
        const event = input.sourceEvents[node];
        if (event === undefined) {
            throw new SurfaceCloneError('EMPTY_SURFACE', `Surface node ${node} is outside the source log.`);
        }
        nodeEvents.push(event);
    }
    const messageAt = (event) => deriveEventMessage(event, sourceSurface.projectedMessages);
    const sourceMessages = [];
    for (const event of nodeEvents) {
        const message = messageAt(event);
        if (message !== null)
            sourceMessages.push(message);
    }
    // The source turn/step a surface node originally belonged to. User messages
    // carry no turn/step fields of their own, so they inherit the enclosing
    // source position. Preserving this grouping keeps the clone's turn count and
    // step boundaries aligned with the source instead of opening a new turn at
    // every mid-turn user message.
    const sourcePositions = new Map();
    let positionTurn = 0;
    let positionStep = 0;
    for (const event of input.sourceEvents) {
        if (event.type === 'turn/start') {
            positionTurn = event.data.turn;
            positionStep = 0;
        }
        else if (event.type === 'step/start') {
            positionStep = event.data.step;
        }
        if (isSurfaceEvent(event)) {
            sourcePositions.set(event.seq, { turn: positionTurn, step: positionStep });
        }
    }
    const calls = new Map();
    for (const event of input.sourceEvents) {
        if (event.type !== 'tool/call')
            continue;
        if (calls.has(event.data.callId)) {
            throw new SurfaceCloneError('TOOL_CALL_DUPLICATE', `Tool call ${String(event.data.callId)} appears more than once in the source log.`);
        }
        calls.set(event.data.callId, event);
    }
    const state = effectiveState(input.sourceEvents);
    const presetValue = (() => {
        if (state.agentPreset !== undefined) {
            const value = state.agentPreset.data.agentPreset;
            if (typeof value === 'string' && value.length > 0)
                return value;
        }
        return input.sourceHeader.agentPreset;
    })();
    const header = {
        version: 4,
        id: input.targetId,
        createdAt: input.createdAt,
        cwd: input.sourceHeader.cwd,
        isSeeded: false,
        delegationDepth: 0,
        ...(presetValue === undefined ? {} : { agentPreset: presetValue }),
    };
    const events = [];
    const copied = new Set();
    let seq = 0;
    const baseTime = input.now ?? input.createdAt;
    const push = (type, data, extra) => {
        const event = {
            type,
            seq: SessionSeq(seq),
            time: baseTime + seq,
            data,
            ...(extra === undefined ? {} : extra),
        };
        seq += 1;
        events.push(event);
        return event;
    };
    const pushSurface = (type, data, sourceEventSeqs) => push(type, data, sourceEventSeqs === undefined ? { surfaceOp: 'append' } : { surfaceOp: 'append', sourceEventSeqs });
    const pushLogOnly = (type, data) => push(type, data);
    let turn = 0;
    let step = 0;
    let turnOpen = false;
    let stepOpen = false;
    let sourceTurn;
    let sourceStep;
    let synthesized = 0;
    const pending = new Map();
    const openTurn = (atSourceTurn) => {
        if (turnOpen)
            return;
        turn += 1;
        step = 0;
        sourceTurn = atSourceTurn;
        sourceStep = undefined;
        push('turn/start', { turn });
        turnOpen = true;
        synthesized += 1;
    };
    const openStep = (atSourceStep) => {
        if (stepOpen)
            return;
        openTurn(sourceTurn ?? 1);
        step += 1;
        sourceStep = atSourceStep;
        push('step/start', { turn, step });
        stepOpen = true;
        synthesized += 1;
    };
    const closeStep = () => {
        if (!stepOpen)
            return;
        if (pending.size > 0) {
            const [callId] = pending.keys();
            throw new SurfaceCloneError('TOOL_CALL_UNRESOLVED', `Tool call ${String(callId)} has no settled result in the current surface; strict mode refuses to synthesize one.`);
        }
        push('step/end', { turn, step });
        stepOpen = false;
        synthesized += 1;
    };
    const closeTurn = () => {
        if (stepOpen)
            closeStep();
        if (!turnOpen)
            return;
        push('turn/end', { turn, reason: { kind: 'completed' } });
        turnOpen = false;
        synthesized += 1;
    };
    const syncPosition = (position) => {
        const nextTurn = position !== undefined && position.turn > 0 ? position.turn : (sourceTurn ?? 1);
        const nextStep = position !== undefined && position.step > 0 ? position.step : (sourceStep ?? 1);
        if (turnOpen && nextTurn !== sourceTurn)
            closeTurn();
        if (!turnOpen)
            openTurn(nextTurn);
        if (stepOpen && nextStep !== sourceStep)
            closeStep();
        if (!stepOpen)
            openStep(nextStep);
    };
    // Effective log-only state first: it seeds the target projections before the
    // first turn. Permission/approval/sandbox state is deliberately NOT copied.
    for (const [type, event] of [
        ['model/selection', state.modelSelection],
        ['agent-preset/selected', state.agentPreset],
        ['working-directory/change', state.workingDirectory],
    ]) {
        if (event === undefined || !KNOWN_SESSION_EVENT_TYPES.has(type))
            continue;
        pushLogOnly(type, cloneJson(event.data));
        copied.add(event.seq);
    }
    const first = nodeEvents[0];
    if (first === undefined || first.type !== 'system/message') {
        syncPosition(undefined);
        pushSurface('system/message', { turn, step, message: emptySystemMessage(input.targetId) });
        synthesized += 1;
    }
    let headerEmitted = false;
    let toolCallCount = 0;
    let toolResultCount = 0;
    let toolResultBytes = 0;
    let checkpointCount = 0;
    const usedToolNames = new Set();
    const emitRequestHeader = () => {
        if (headerEmitted)
            return;
        headerEmitted = true;
        const headerEvent = state.requestHeader;
        if (headerEvent === undefined || !KNOWN_SESSION_EVENT_TYPES.has('request/header'))
            return;
        const data = headerEvent.data;
        push('request/header', { header: cloneJson(data.header), reason: 'initial' });
        copied.add(headerEvent.seq);
    };
    for (const event of nodeEvents) {
        const derived = messageAt(event);
        switch (event.type) {
            case 'system/message': {
                // The projected system head may come from a later source turn (for
                // example when a compaction checkpoint replaced the prompt). It is the
                // clone's first node, so it must anchor turn 1 rather than drag the
                // turn counter forward and make the older user nodes look like a
                // backward jump.
                syncPosition(event === first ? { turn: 1, step: 1 } : sourcePositions.get(event.seq));
                let systemMessage = event.data.message;
                if (derived !== null) {
                    if (derived.role !== 'system') {
                        throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A system surface node derived a non-system message.');
                    }
                    systemMessage = derived;
                }
                pushSurface('system/message', {
                    turn,
                    step,
                    message: cloneJson(systemMessage),
                });
                copied.add(event.seq);
                break;
            }
            case 'user/message': {
                if (derived !== null && derived.role !== 'user') {
                    throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A user surface node derived a non-user message.');
                }
                syncPosition(sourcePositions.get(event.seq));
                const message = cloneJson(derived ?? event.data);
                pushSurface('user/message', message);
                copied.add(event.seq);
                if (message.source?.kind === 'compact-checkpoint') {
                    checkpointCount += 1;
                }
                break;
            }
            case 'assistant/message': {
                if (derived !== null) {
                    if (derived.role !== 'assistant') {
                        throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'An assistant surface node derived a non-assistant message.');
                    }
                    if (!isDeepStrictEqual(derived, event.data.message)) {
                        throw new SurfaceCloneError('UNSUPPORTED_ASSISTANT_PROJECTION', 'An installed projection rewrites assistant content that is also embedded in the provider stream. Strict mode cannot preserve both.');
                    }
                }
                syncPosition(sourcePositions.get(event.seq));
                emitRequestHeader();
                const message = cloneJson(derived ?? event.data.message);
                pushSurface('assistant/message', {
                    ...cloneJson(event.data),
                    turn,
                    step,
                    message,
                });
                copied.add(event.seq);
                for (const block of message.content) {
                    if (block.type !== 'tool-call')
                        continue;
                    const call = calls.get(block.id);
                    if (call === undefined) {
                        throw new SurfaceCloneError('TOOL_CALL_MISSING', `The assistant advertised tool call ${String(block.id)} but the source log has no matching tool/call record.`);
                    }
                    if (call.data.name !== block.name || call.data.arguments !== block.arguments) {
                        throw new SurfaceCloneError('TOOL_CALL_MISMATCH', `tool/call ${String(block.id)} does not match the assistant block (name or raw arguments differ).`);
                    }
                    if (pending.has(block.id)) {
                        throw new SurfaceCloneError('TOOL_CALL_DUPLICATE', `Tool call ${String(block.id)} was advertised twice.`);
                    }
                    push('tool/call', {
                        turn,
                        step,
                        callId: block.id,
                        name: call.data.name,
                        arguments: call.data.arguments,
                    });
                    copied.add(call.seq);
                    pending.set(block.id, { name: call.data.name, arguments: call.data.arguments });
                    usedToolNames.add(call.data.name);
                    toolCallCount += 1;
                }
                break;
            }
            case 'tool/result': {
                if (!stepOpen) {
                    throw new SurfaceCloneError('TOOL_RESULT_UNPAIRED', `Tool result ${String(event.data.message.toolCallId)} appears outside an open step.`);
                }
                if (derived === null || derived.role !== 'tool') {
                    throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', 'A tool-result surface node derived a non-tool message.');
                }
                if (!pending.delete(derived.toolCallId)) {
                    throw new SurfaceCloneError('TOOL_RESULT_UNPAIRED', `Tool result ${String(derived.toolCallId)} has no matching re-emitted tool call.`);
                }
                const message = cloneJson(derived);
                const data = { turn, step, message };
                if (event.data.error !== undefined)
                    data['error'] = cloneJson(event.data.error);
                if (event.data.meta !== undefined)
                    data['meta'] = cloneJson(event.data.meta);
                pushSurface('tool/result', data);
                copied.add(event.seq);
                toolResultCount += 1;
                toolResultBytes += contentBytes(message);
                break;
            }
            default:
                throw new SurfaceCloneError('UNSUPPORTED_SURFACE_EVENT', `Surface node type ${String(event.type)} is not supported by this release.`);
        }
    }
    closeTurn();
    if (input.title !== undefined && input.title.trim().length > 0) {
        // The title is log-only and comes last, so it never changes the surface or
        // the turn skeleton. It is a user title (empty messageSeqs), which V4
        // requires exactly for `source.kind: 'user'`.
        pushLogOnly('session/title', {
            title: input.title,
            messageSeqs: [],
            source: { kind: 'user' },
        });
        synthesized += 1;
    }
    if (usedToolNames.size > 0 && state.requestHeader !== undefined) {
        const headerData = state.requestHeader.data;
        const tools = headerData.header?.tools;
        const names = new Set();
        if (Array.isArray(tools)) {
            for (const tool of tools) {
                if (typeof tool === 'object' && tool !== null && typeof tool.name === 'string') {
                    names.add(tool.name);
                }
            }
        }
        const missing = [...usedToolNames].filter((name) => !names.has(name));
        if (missing.length > 0) {
            throw new SurfaceCloneError('UNSUPPORTED_TOOL_HISTORY', `The source used historical tool(s) ${missing.map((name) => JSON.stringify(name)).join(', ')} that the latest request header no longer defines. Strict mode refuses a history whose tool definitions cannot be proven equivalent.`);
        }
    }
    const stats = {
        sourceEventCount: input.sourceEvents.length,
        sourceSurfaceNodeCount: nodeEvents.length,
        sourceCopiedEventCount: copied.size,
        sourceDroppedEventCount: input.sourceEvents.length - copied.size,
        outputEventCount: events.length,
        synthesizedEventCount: synthesized,
        toolCallCount,
        toolResultCount,
        toolResultBytes,
        checkpointCount,
    };
    return {
        header,
        events,
        sourceMessages,
        sourceSurface,
        ...(input.title === undefined ? {} : { title: input.title }),
        stats: {
            ...stats,
            outputEventCount: events.length,
            synthesizedEventCount: synthesized,
        },
    };
}
