/**
 * `/surface-clone` — rebuild the current model-visible surface as a new,
 * independent V4 session without a model call.
 *
 * One settled source cut becomes one dense target log: the visible system,
 * user, assistant, tool-call, and tool-result records keep their original
 * identity and content, while shadowed history, attempts, retries, approvals the
 * source already answered, and run state stay behind. Session-scoped switches do
 * travel: a clone is a new root session that inherits nothing implicitly, so the
 * model, the agent preset, the working directory, the permission preset with its
 * sandbox and approval knobs, agent-team collaboration, and plan mode are all
 * re-recorded on the target. A running turn, pending inbox, open compaction,
 * unsupported projection, or incomplete tool pair is refused loudly.
 *
 * @module @zhourenke/dsh-surface-clone
 */
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { attachExistingClone, createSurfaceClone, previewSurfaceClone } from './clone.js';
import { SurfaceCloneError, errorText } from './errors.js';
import { USAGE, attachedText, createdText, failedText, previewText, recoveredText, reusedText, } from './format.js';
import { snapshotLiveSource } from './source.js';
export { SurfaceCloneError } from './errors.js';
export { assertAttachments } from './attachments.js';
export { attachExistingClone, createSurfaceClone, previewSurfaceClone } from './clone.js';
export { inspectSessionLog, sessionInspector } from './inspect.js';
export { planSurfaceClone } from './plan.js';
export { preflightPlan, verifyStoredClone } from './preflight.js';
export { snapshotLiveSource, sessionSettingsOf } from './source.js';
/** Plugin identity used by the bundle patch. */
export const name = 'surface-clone';
/** Host services that must be ready before the command can be registered. */
export const inject = ['commands', 'sessions', 'sessionData', 'sessionPersistence', 'workspaceRegistry'];
/** Command name without the leading slash. */
const COMMAND_NAME = 'surface-clone';
/**
 * Collect durable titles already used by listed sessions.
 *
 * The projection registry's zero-I/O read is the cheap title read; a missing
 * registry or a failed scan degrades to "no taken titles", which only affects
 * the fork sequence and never the clone itself.
 * @param ctx - host context.
 * @param signal - optional cancellation.
 * @returns known durable titles.
 */
async function collectTakenTitles(ctx, signal) {
    const query = ctx.get('sessionQuery');
    const projections = ctx.get('sessionProjections');
    if (query?.listSessions === undefined || projections?.getProjectionsFromCache === undefined)
        return [];
    try {
        const records = await query.listSessions(signal);
        const titles = [];
        for (const record of records) {
            const title = projections.getProjectionsFromCache(record.header, ['title'])?.values.title;
            if (typeof title === 'string' && title.trim().length > 0)
                titles.push(title);
        }
        return titles;
    }
    catch (error) {
        ctx.logger.warn(`surface-clone: could not read existing titles: ${errorText(error)}`);
        return [];
    }
}
/**
 * Publish the cold row through the Web session controller's existing event.
 *
 * The row states what the host's own cold list read states, in the same words:
 * the header fields, the projection block the registry folded over this log, and
 * no cell of its own. A block the registry could not serve simply leaves the
 * projection column out, exactly as a cold list row does, instead of inventing a
 * copy of the host's list metadata.
 * @param ctx - host context.
 * @param header - stored target header.
 * @param block - cold projection block, or undefined when the registry served none.
 */
function publishSession(ctx, header, block) {
    // Live sessions already have their own publisher, including running state.
    if (ctx.sessions.get(header.id) !== undefined)
        return;
    const metadata = block?.values.sessionListMetadata;
    const blank = typeof metadata?.blank === 'boolean' ? metadata.blank : false;
    const lastPromptAt = typeof metadata?.lastPromptAt === 'number' ? metadata.lastPromptAt : 0;
    const summary = {
        sessionId: header.id,
        ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
        ...(header.origin === undefined ? {} : { origin: header.origin }),
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        updatedAt: Math.max(header.createdAt, lastPromptAt),
        agentAvailable: false,
        formatStatus: 'current',
        running: false,
        blank,
        ...(block === undefined
            ? {}
            : { projections: { kind: 'cached', asOfSeq: block.asOfSeq, values: block.values } }),
    };
    // The Web controller is optional. Its event contract is structural and the
    // host gateway applies the same session access rules as for native forks.
    const notification = 'api-session/added';
    const emit = ctx.emit;
    emit.call(ctx, notification, summary);
}
/** Collect the host services used by one command invocation. */
function dependenciesOf(ctx) {
    return {
        sessionData: ctx.sessionData,
        persistence: ctx.sessionPersistence,
        workspaceRegistry: ctx.workspaceRegistry,
        projections: ctx.sessions.messageProjections,
        projectionReader: ctx.get('sessionProjections'),
        projectionCache: ctx.get('sessionProjectionCache'),
        publishSession: (header, projections) => publishSession(ctx, header, projections),
        attachments: ctx.get('attachments'),
        titleReader: { list: (signal) => collectTakenTitles(ctx, signal) },
        logger: ctx.logger,
    };
}
/** Build the shared report body from one preview or written result. */
function reportOf(sourceId, result) {
    return {
        targetId: String(result.id),
        sourceId,
        workspaceTitle: result.workspace.title,
        ...(result.header.cwd === undefined ? {} : { cwd: result.header.cwd }),
        ...(result.title === undefined ? {} : { title: result.title }),
        settings: result.settings,
        stats: result.stats,
    };
}
/** Parse `attach <id>` without accepting extra words. */
function parseAttach(rawInput) {
    const match = /^attach(?:\s+(.+))?$/u.exec(rawInput.trim());
    if (match === null)
        return undefined;
    return (match[1] ?? '').trim();
}
/** Execute one `/surface-clone` invocation. */
async function execute(ctx, invocation) {
    const raw = invocation.rawInput.trim();
    const agent = invocation.agent;
    try {
        const attachId = parseAttach(raw);
        if (attachId !== undefined) {
            if (attachId.length === 0)
                return { kind: 'error', text: USAGE };
            const attached = await attachExistingClone(dependenciesOf(ctx), SessionId(attachId), invocation.signal);
            return {
                kind: 'success',
                text: attachedText(String(attached.header.id), attached.workspace.title, attached.header.cwd),
            };
        }
        if (raw === 'help' || raw === '?' || raw === '--help') {
            return { kind: 'success', text: USAGE };
        }
        if (raw !== '' && raw !== 'apply' && raw !== 'preview') {
            // A line that starts with `/surface-clone` but is not one of the known
            // forms is almost always a normal message the composer claimed. Sending
            // it as an ordinary follow-up preserves the user's text instead of
            // leaving only a truncated error card.
            // `rawInput` normally includes the separator whitespace. Tests and
            // programmatic callers may omit it, so restore one only when absent.
            const line = `/${COMMAND_NAME}${/^\s/u.test(invocation.rawInput) ? '' : ' '}${invocation.rawInput}`;
            const followup = agent.followup;
            if (followup === undefined) {
                return { kind: 'error', text: recoveredText(line, false) };
            }
            const message = createUserMessage({
                content: [{ type: 'text', text: line }],
                source: { kind: 'user' },
            });
            setImmediate(() => {
                try {
                    followup(message);
                }
                catch (error) {
                    ctx.logger.warn(`surface-clone: could not forward the rejected line: ${errorText(error)}`);
                }
            });
            return { kind: 'success', text: recoveredText(line) };
        }
        const source = await snapshotLiveSource(agent);
        const request = {
            sourceId: source.id,
            sourceHeader: source.header,
            sourceEvents: source.events,
            sourceMessages: source.messages,
            ...(source.toolHistory === undefined ? {} : { sourceToolHistory: source.toolHistory }),
            signal: invocation.signal,
        };
        if (raw === 'preview') {
            const preview = await previewSurfaceClone(dependenciesOf(ctx), request);
            return {
                kind: 'success',
                text: previewText(reportOf(String(source.id), preview), preview.reused),
            };
        }
        const result = await createSurfaceClone(dependenciesOf(ctx), request);
        const report = reportOf(String(source.id), result);
        return { kind: 'success', text: result.reused ? reusedText(report) : createdText(report) };
    }
    catch (error) {
        if (invocation.signal.aborted)
            return { kind: 'error', text: failedText('Surface clone cancelled.') };
        if (error instanceof SurfaceCloneError)
            return { kind: 'error', text: failedText(error.message) };
        ctx.logger.error?.(error);
        return { kind: 'error', text: failedText(`Unexpected failure: ${errorText(error)}`) };
    }
}
/**
 * Register `/surface-clone` for the composed human-command adapters.
 * @param ctx - host context carrying commands, sessions, persistence, and workspaces.
 */
export function apply(ctx) {
    ctx.effect(() => ctx.commands.register({
        definitionId: CommandDefinitionId('@zhourenke/dsh-surface-clone'),
        name: COMMAND_NAME,
        description: 'Rebuild the current model-visible surface as a new session without a model call, keeping native tool pairing and full visible tool output',
        // The composer only claims an argued slash line when the host command
        // advertises free-form input. Without this hint `/surface-clone preview`
        // is sent to the model as plain text.
        input: { hint: '[preview|apply|attach <session-id>]' },
        handler: (invocation) => execute(ctx, invocation),
    }));
}
