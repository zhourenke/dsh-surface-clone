/**
 * `/surface-clone` — rebuild the current model-visible surface as a new,
 * independent V4 session without a model call.
 *
 * One settled source cut becomes one dense target log: the visible system,
 * user, assistant, tool-call, and tool-result records keep their original
 * identity and content, while shadowed history, attempts, retries, permissions,
 * and run state stay behind. A running turn, pending inbox, open compaction,
 * unsupported projection, or incomplete tool pair is refused loudly.
 *
 * @module @zhourenke/dsh-surface-clone
 */

import { isDeepStrictEqual } from 'node:util'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import { assertAttachments } from './attachments.js'
import type { AttachmentCheckerLike } from './attachments.js'
import { attachExistingClone, createSurfaceClone } from './clone.js'
import type { ColdProjectionLike, CloneDependencies, ProjectionCacheLike } from './clone.js'
import { SurfaceCloneError, errorText } from './errors.js'
import {
  USAGE,
  attachedText,
  createdText,
  failedText,
  previewText,
  recoveredText,
  reusedText,
} from './format.js'
import { planSurfaceClone } from './plan.js'
import type { ClonePlan } from './plan.js'
import { preflightPlan } from './preflight.js'
import { cloneTargetId, snapshotLiveSource } from './source.js'
import type { LiveAgent } from './source.js'
import { sourceTitleOf } from './title.js'

export { SurfaceCloneError } from './errors.js'
export type { SurfaceCloneErrorCode } from './errors.js'
export { assertAttachments } from './attachments.js'
export type { AttachmentCheckerLike } from './attachments.js'
export { attachExistingClone, createSurfaceClone } from './clone.js'
export type {
  ColdProjectionLike,
  CloneDependencies,
  CloneRequest,
  CloneResult,
  ProjectionCacheLike,
  WorkspaceRegistryLike,
} from './clone.js'
export { planSurfaceClone } from './plan.js'
export type { ClonePlan, CloneStats, PlanInput } from './plan.js'
export { preflightPlan, verifyStoredClone } from './preflight.js'
export { cloneTargetId, snapshotLiveSource } from './source.js'
export type { ToolHistorySnapshot } from './source.js'

/** Plugin identity used by the bundle patch. */
export const name = 'surface-clone'

/** Host services that must be ready before the command can be registered. */
export const inject = ['commands', 'sessions', 'sessionPersistence', 'workspaceRegistry']

/** Command name without the leading slash. */
const COMMAND_NAME = 'surface-clone'

/** Narrow durable-title lookup faces; both services are optional on a profile. */
interface SessionQueryTitleFace {
  listSessions(signal?: AbortSignal): Promise<readonly { header: SessionHeader }[]>
}
interface ProjectionCacheTitleFace {
  cachedSnapshot(
    meta: SessionHeader,
    keys?: readonly string[],
  ): { values: { title?: unknown } } | undefined
}

/** The registry's summary key set: units that opt out of list rows are absent. */
interface SummaryKeysFace {
  summaryKeys(): ReadonlySet<string>
}

/** Blankness and last-prompt recency for one Session log. */
interface ListMetadata {
  readonly blank: boolean
  readonly lastPromptAt: number | null
}

/**
 * Fold the list metadata from a complete session log.
 * @param events - the stored target log in seq order.
 * @returns whether the log holds no turn, and the latest human prompt time.
 */
function listMetadataOf(events: readonly SessionEvent[]): ListMetadata {
  let blank = true
  let lastPromptAt: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') blank = false
    if (event.type === 'user/message' && event.data.source.kind === 'user') lastPromptAt = event.time
  }
  return { blank, lastPromptAt }
}

/**
 * Read the list metadata the projection block carries.
 * @param values - client values served by the cache, or undefined.
 * @returns the metadata, or undefined when the block does not carry a valid one.
 */
function metadataOf(values: Readonly<Record<string, unknown>> | undefined): ListMetadata | undefined {
  const metadata = values?.sessionListMetadata as { blank?: unknown; lastPromptAt?: unknown } | undefined
  if (typeof metadata?.blank !== 'boolean') return undefined
  if (metadata.lastPromptAt !== null && typeof metadata.lastPromptAt !== 'number') return undefined
  return { blank: metadata.blank, lastPromptAt: metadata.lastPromptAt }
}

/**
 * Keep only the values a list row is allowed to carry.
 * @param values - every client value the cache served for this log.
 * @param keys - the registry's summary key set.
 * @returns the served subset, or undefined when none of the keys is served.
 */
function pickSummaryValues(
  values: Readonly<Record<string, unknown>>,
  keys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const picked: Record<string, unknown> = {}
  for (const key of keys) {
    if (Object.hasOwn(values, key)) picked[key] = values[key]
  }
  return Object.keys(picked).length === 0 ? undefined : picked
}

/**
 * Collect durable titles already used by listed sessions.
 *
 * The projection cache is the cheap title read; a missing cache or a failed
 * scan degrades to "no taken titles", which only affects the fork sequence and
 * never the clone itself.
 * @param ctx - host context.
 * @returns known durable titles.
 */
async function collectTakenTitles(ctx: Context, signal?: AbortSignal): Promise<readonly string[]> {
  const query = ctx.get('sessionQuery') as SessionQueryTitleFace | undefined
  const cache = ctx.get('sessionProjectionCache') as ProjectionCacheTitleFace | undefined
  if (query?.listSessions === undefined || cache?.cachedSnapshot === undefined) return []
  try {
    const records = await query.listSessions(signal)
    const titles: string[] = []
    for (const record of records) {
      const title = cache.cachedSnapshot(record.header, ['title'])?.values.title
      if (typeof title === 'string' && title.trim().length > 0) titles.push(title)
    }
    return titles
  } catch (error) {
    ctx.logger.warn(`surface-clone: could not read existing titles: ${errorText(error)}`)
    return []
  }
}

/** Publish the cold row through the Web session controller's existing event. */
function publishSession(
  ctx: Context,
  header: SessionHeader,
  events: readonly SessionEvent[],
  block: ColdProjectionLike | undefined,
): void {
  // Live sessions already have their own publisher, including running state.
  if (ctx.sessions.get(header.id) !== undefined) return

  // The cache block is the list's own cold view of this log, so its values and
  // watermark are announced unchanged. A block that is missing, or whose keys
  // the summary set does not recognise, degrades to what this log proves.
  const keys = (ctx.get('sessionProjections') as SummaryKeysFace | undefined)?.summaryKeys()
  const served = block === undefined || keys === undefined ? undefined : pickSummaryValues(block.values, keys)
  const metadata = metadataOf(served) ?? listMetadataOf(events)
  const title = served === undefined ? sourceTitleOf(events) : undefined
  const projections = served === undefined || block === undefined
    ? {
        kind: 'cached' as const,
        asOfSeq: events.at(-1)?.seq ?? -1,
        values: {
          sessionListMetadata: metadata,
          ...(title === undefined ? {} : { title }),
        },
      }
    : { kind: 'cached' as const, asOfSeq: block.asOfSeq, values: served }
  const summary = {
    sessionId: header.id,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    updatedAt: Math.max(header.createdAt, metadata.lastPromptAt ?? 0),
    agentAvailable: false,
    formatStatus: 'current' as const,
    running: false,
    blank: metadata.blank,
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    projections,
  }
  // The Web controller is optional. Its event contract is structural and the
  // host gateway applies the same session access rules as for native forks.
  const notification = 'api-session/added'
  const emit = ctx.emit as (event: typeof notification, row: typeof summary) => void
  emit.call(ctx, notification, summary)
}

/** Collect the host services used by one command invocation. */
function dependenciesOf(ctx: Context): CloneDependencies {
  return {
    persistence: ctx.sessionPersistence,
    workspaceRegistry: ctx.workspaceRegistry,
    projections: ctx.sessions.messageProjections,
    projectionCache: ctx.get('sessionProjectionCache') as ProjectionCacheLike | undefined,
    publishSession: (header, events, projections) => publishSession(ctx, header, events, projections),
    attachments: ctx.get('attachments') as AttachmentCheckerLike | undefined,
    titleReader: { list: (signal) => collectTakenTitles(ctx, signal) },
    logger: ctx.logger,
  }
}

/** Plan one live cut without writing anything, for `preview` and preflight. */
function planLiveCut(ctx: Context, agent: LiveAgent): ClonePlan {
  const source = snapshotLiveSource(agent)
  const cutTime = source.events[source.events.length - 1]?.time ?? Date.now()
  const plan = planSurfaceClone({
    sourceId: source.id,
    sourceHeader: source.header,
    sourceEvents: source.events,
    projections: ctx.sessions.messageProjections,
    targetId: cloneTargetId(source.id, source.events),
    createdAt: cutTime,
    now: cutTime,
    ...(source.toolHistory === undefined ? {} : { sourceToolHistory: source.toolHistory }),
  })
  if (!isDeepStrictEqual(plan.sourceMessages, source.messages)) {
    throw new SurfaceCloneError(
      'SOURCE_PROJECTION_MISMATCH',
      'The installed message projections derive a different surface than the live source session reports. Nothing was written.',
    )
  }
  assertAttachments(plan.sourceMessages, ctx.get('attachments') as AttachmentCheckerLike | undefined)
  preflightPlan(plan)
  return plan
}

/** Parse `attach <id>` without accepting extra words. */
function parseAttach(rawInput: string): string | undefined {
  const match = /^attach(?:\s+(.+))?$/u.exec(rawInput.trim())
  if (match === null) return undefined
  return (match[1] ?? '').trim()
}

/** Execute one `/surface-clone` invocation. */
async function execute(ctx: Context, invocation: CommandInvocation): Promise<CommandResult> {
  const raw = invocation.rawInput.trim()
  const agent = invocation.agent as unknown as LiveAgent
  try {
    const attachId = parseAttach(raw)
    if (attachId !== undefined) {
      if (attachId.length === 0) return { kind: 'error', text: USAGE }
      const attached = await attachExistingClone(dependenciesOf(ctx), SessionId(attachId), invocation.signal)
      return { kind: 'success', text: attachedText(String(attached.header.id), attached.workspace.title) }
    }
    if (raw === 'help' || raw === '?' || raw === '--help') {
      return { kind: 'success', text: USAGE }
    }
    if (raw !== '' && raw !== 'apply' && raw !== 'preview') {
      // A line that starts with `/surface-clone` but is not one of the known
      // forms is almost always a normal message the composer claimed. Sending
      // it as an ordinary follow-up preserves the user's text instead of
      // leaving only a truncated error card.
      // `rawInput` normally includes the separator whitespace. Tests and
      // programmatic callers may omit it, so restore one only when absent.
      const line = `/${COMMAND_NAME}${/^\s/u.test(invocation.rawInput) ? '' : ' '}${invocation.rawInput}`
      const followup = agent.followup
      if (followup === undefined) {
        return { kind: 'error', text: recoveredText(line, false) }
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: line }],
        source: { kind: 'user' },
      })
      setImmediate(() => {
        try {
          followup(message)
        } catch (error) {
          ctx.logger.warn(`surface-clone: could not forward the rejected line: ${errorText(error)}`)
        }
      })
      return { kind: 'success', text: recoveredText(line) }
    }
    if (raw === 'preview') {
      const plan = planLiveCut(ctx, agent)
      return { kind: 'success', text: previewText(String(plan.header.id), plan.title, plan.stats) }
    }

    const source = snapshotLiveSource(agent)
    const result = await createSurfaceClone(dependenciesOf(ctx), {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      ...(source.toolHistory === undefined ? {} : { sourceToolHistory: source.toolHistory }),
      signal: invocation.signal,
    })
    const text = result.reused
      ? reusedText(String(result.id), result.workspace.title, result.title, result.stats)
      : createdText(String(result.id), result.workspace.title, result.title, result.stats)
    return { kind: 'success', text }
  } catch (error) {
    if (invocation.signal.aborted) return { kind: 'error', text: failedText('Surface clone cancelled.') }
    if (error instanceof SurfaceCloneError) return { kind: 'error', text: failedText(error.message) }
    ctx.logger.error?.(error)
    return { kind: 'error', text: failedText(`Unexpected failure: ${errorText(error)}`) }
  }
}

/**
 * Register `/surface-clone` for the composed human-command adapters.
 * @param ctx - host context carrying commands, sessions, persistence, and workspaces.
 */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.commands.register({
      definitionId: CommandDefinitionId('@zhourenke/dsh-surface-clone'),
      name: COMMAND_NAME,
      description:
        'Rebuild the current model-visible surface as a new session without a model call, keeping native tool pairing and full visible tool output',
      // The composer only claims an argued slash line when the host command
      // advertises free-form input. Without this hint `/surface-clone preview`
      // is sent to the model as plain text.
      input: { hint: '[preview|apply|attach <session-id>]' },
      handler: (invocation) => execute(ctx, invocation),
    }),
  )
}
