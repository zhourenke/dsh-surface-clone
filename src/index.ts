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
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import { assertAttachments } from './attachments.js'
import type { AttachmentCheckerLike } from './attachments.js'
import { attachExistingClone, createSurfaceClone } from './clone.js'
import type { CloneDependencies, ProjectionCacheLike } from './clone.js'
import { SurfaceCloneError, errorText } from './errors.js'
import { USAGE, attachedText, createdText, previewText, reusedText } from './format.js'
import { planSurfaceClone } from './plan.js'
import type { ClonePlan } from './plan.js'
import { preflightPlan } from './preflight.js'
import { cloneTargetId, snapshotLiveSource } from './source.js'
import type { LiveAgent } from './source.js'

export { SurfaceCloneError } from './errors.js'
export type { SurfaceCloneErrorCode } from './errors.js'
export { assertAttachments } from './attachments.js'
export type { AttachmentCheckerLike } from './attachments.js'
export { attachExistingClone, createSurfaceClone } from './clone.js'
export type { CloneDependencies, CloneRequest, CloneResult, ProjectionCacheLike, WorkspaceRegistryLike } from './clone.js'
export { planSurfaceClone } from './plan.js'
export type { ClonePlan, CloneStats, PlanInput } from './plan.js'
export { preflightPlan, verifyStoredClone } from './preflight.js'
export { cloneTargetId, snapshotLiveSource } from './source.js'

/** Plugin identity used by the bundle patch. */
export const name = 'surface-clone'

/** Host services that must be ready before the command can be registered. */
export const inject = ['commands', 'sessions', 'sessionPersistence', 'workspaceRegistry']

/** Command name without the leading slash. */
const COMMAND_NAME = 'surface-clone'

/** Collect the host services used by one command invocation. */
function dependenciesOf(ctx: Context): CloneDependencies {
  return {
    persistence: ctx.sessionPersistence,
    workspaceRegistry: ctx.workspaceRegistry,
    projections: ctx.sessions.messageProjections,
    projectionCache: ctx.get('sessionProjectionCache') as ProjectionCacheLike | undefined,
    attachments: ctx.get('attachments') as AttachmentCheckerLike | undefined,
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
      return { kind: 'error', text: `${USAGE} (unknown argument ${JSON.stringify(raw)})` }
    }
    if (raw === 'preview') {
      const plan = planLiveCut(ctx, agent)
      return { kind: 'success', text: previewText(String(plan.header.id), plan.stats) }
    }

    const source = snapshotLiveSource(agent)
    const result = await createSurfaceClone(dependenciesOf(ctx), {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      signal: invocation.signal,
    })
    const text = result.reused
      ? reusedText(String(result.id), result.workspace.title, result.stats)
      : createdText(String(result.id), result.workspace.title, result.stats)
    return { kind: 'success', text }
  } catch (error) {
    if (invocation.signal.aborted) return { kind: 'error', text: 'Surface clone cancelled.' }
    if (error instanceof SurfaceCloneError) return { kind: 'error', text: error.message }
    ctx.logger.error?.(error)
    return { kind: 'error', text: `Surface clone failed: ${errorText(error)}` }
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
