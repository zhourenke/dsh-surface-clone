/**
 * Host-side preflight and read-back verification.
 *
 * Three independent host validators must accept the candidate before anything
 * is written: the Session-data structural checks (header, envelopes, sequences,
 * inherited cut, then surface replay), the detached Session the store builds
 * over that data (the fold a resumed clone would replay), and the released V4
 * artifact validator (vocabulary, lifecycle, tool pairing, and ownership). The
 * cold read back through persistence runs the same validators again, so the
 * read-back step is the real cold-read gate.
 *
 * @module @zhourenke/dsh-surface-clone/preflight
 */

import { isDeepStrictEqual } from 'node:util'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { SurfaceCloneError, errorText } from './errors.js'
import type { CloneInspector } from './inspect.js'
import type { ClonePlan } from './plan.js'

/** The format-v4 validator's own artifact shape (its header requires delegationDepth). */
type V4Artifact = Parameters<typeof restoreReleasedV4Artifact>[0]

/** Present the host Session values to the format package without copying them. */
function asV4Artifact(
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount: number,
): V4Artifact {
  return {
    header: { ...header, delegationDepth: header.delegationDepth ?? 0 },
    events,
    inheritedEventCount,
  } as unknown as V4Artifact
}

/**
 * Run every host validator on a candidate before it reaches storage.
 * @param plan - planned clone.
 * @param inspect - detached Session construction for this host.
 * @throws {SurfaceCloneError} naming the validator that refused the candidate.
 */
export function preflightPlan(plan: ClonePlan, inspect: CloneInspector): void {
  let session
  try {
    session = inspect(plan.header, plan.events, 0)
  } catch (error) {
    throw new SurfaceCloneError(
      'PREFLIGHT_SESSION_REJECTED',
      `The host Session validator rejected the candidate log: ${errorText(error)}`,
      { cause: error },
    )
  }
  const messages = session.deriveMessages()
  // `targetMessages` is the source surface with the identities the host forces a
  // clone to re-mint already resolved, so this stays an exact comparison.
  if (!isDeepStrictEqual(messages, plan.targetMessages)) {
    throw new SurfaceCloneError(
      'PREFLIGHT_MESSAGE_MISMATCH',
      `The candidate log derives ${messages.length} message(s), but the source surface has ${plan.targetMessages.length} (or their content differs).`,
    )
  }
  // A session that told the model about tool changes must fold to exactly the
  // same declaration history the source would project on its next request.
  // Compaction can shadow a tool-change message before its series restarts; a
  // candidate that silently loses such an update would change the tool catalog.
  if (plan.sourceToolHistory !== undefined && !isDeepStrictEqual(session.toolHistory(), plan.sourceToolHistory)) {
    throw new SurfaceCloneError(
      'UNSUPPORTED_TOOL_HISTORY',
      'The candidate log folds a different tool-declaration history than the source session, typically because a tool-change message in the current series was shadowed by compaction before a new request restarted the series. Strict mode refuses a clone whose next request could offer a different tool catalog. Nothing was written.',
    )
  }
  if (plan.sourceRequestHeader !== undefined && !isDeepStrictEqual(session.requestHeader(), plan.sourceRequestHeader)) {
    throw new SurfaceCloneError(
      'UNSUPPORTED_TOOL_HISTORY',
      'The candidate log ends with a different request envelope than the source session. Strict mode refuses a clone that would resume on another model configuration.',
    )
  }
  try {
    restoreReleasedV4Artifact(asV4Artifact(plan.header, plan.events, 0), KNOWN_SESSION_EVENT_TYPES)
  } catch (error) {
    throw new SurfaceCloneError(
      'PREFLIGHT_V4_REJECTED',
      `The released V4 validator rejected the candidate artifact: ${errorText(error)}`,
      { cause: error },
    )
  }
}

/**
 * Verify a stored log is exactly the planned prefix, then re-run the validators
 * over the stored representation.
 *
 * A target that has already been continued is still the same clone: its early
 * events must be byte-identical to the plan, and the full stored log must pass
 * the V4 relationships and the surface the host derives from it.
 * @param plan - planned clone.
 * @param header - stored header.
 * @param events - stored events read back from persistence.
 * @param inheritedEventCount - stored inherited prefix length.
 * @param inspect - detached Session construction for this host.
 * @returns the stored events, for diagnostics.
 */
export function verifyStoredClone(
  plan: ClonePlan,
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount: number,
  inspect: CloneInspector,
): readonly SessionEvent[] {
  if (header.id !== plan.header.id) {
    throw new SurfaceCloneError(
      'TARGET_CONFLICT',
      `Persistence returned session ${String(header.id)} for target ${String(plan.header.id)}.`,
    )
  }
  if (
    header.isSeeded !== false ||
    (header.delegationDepth ?? 0) !== 0 ||
    header.cwd !== plan.header.cwd ||
    header.agentPreset !== plan.header.agentPreset
  ) {
    throw new SurfaceCloneError(
      'TARGET_CONFLICT',
      'The stored target header does not describe this clone (seeded/depth/cwd/preset differ).',
    )
  }
  if (inheritedEventCount !== 0) {
    throw new SurfaceCloneError(
      'TARGET_CONFLICT',
      `The stored target has ${inheritedEventCount} inherited event(s); a surface clone must be an unseeded root session.`,
    )
  }
  if (events.length < plan.events.length) {
    throw new SurfaceCloneError(
      'TARGET_CONFLICT',
      `The stored target has ${events.length} event(s), fewer than the planned ${plan.events.length}.`,
    )
  }
  for (let index = 0; index < plan.events.length; index += 1) {
    if (!isDeepStrictEqual(events[index], plan.events[index])) {
      throw new SurfaceCloneError(
        'TARGET_CONFLICT',
        `The stored target diverges from the planned log at event ${index}; refusing to treat it as this clone.`,
      )
    }
  }
  try {
    restoreReleasedV4Artifact(asV4Artifact(header, events, inheritedEventCount), KNOWN_SESSION_EVENT_TYPES)
  } catch (error) {
    throw new SurfaceCloneError(
      'TARGET_UNREADABLE',
      `The stored target failed V4 validation on read-back: ${errorText(error)}`,
      { cause: error },
    )
  }
  let session
  try {
    session = inspect(header, events, inheritedEventCount)
  } catch (error) {
    throw new SurfaceCloneError(
      'TARGET_UNREADABLE',
      `The stored target failed the host Session replay on read-back: ${errorText(error)}`,
      { cause: error },
    )
  }
  const messages = session.deriveMessages()
  const tail = events.slice(plan.events.length)
  // A reused target may carry the title event this plan intentionally omitted,
  // or later continued events. A title-only tail cannot change the surface, so
  // it still gets the exact message comparison.
  const onlyTitleTail = tail.every(event => String(event.type) === 'session/title')
  if ((events.length === plan.events.length || onlyTitleTail) && !isDeepStrictEqual(messages, plan.targetMessages)) {
    throw new SurfaceCloneError(
      'TARGET_UNREADABLE',
      'The stored target derives different messages than the source surface after the disk round-trip.',
    )
  }
  return events
}
