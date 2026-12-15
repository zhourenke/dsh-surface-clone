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
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import type { CloneInspector } from './inspect.js';
import type { ClonePlan } from './plan.js';
/**
 * Run every host validator on a candidate before it reaches storage.
 * @param plan - planned clone.
 * @param inspect - detached Session construction for this host.
 * @throws {SurfaceCloneError} naming the validator that refused the candidate.
 */
export declare function preflightPlan(plan: ClonePlan, inspect: CloneInspector): void;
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
export declare function verifyStoredClone(plan: ClonePlan, header: SessionHeader, events: readonly SessionEvent[], inheritedEventCount: number, inspect: CloneInspector): readonly SessionEvent[];
