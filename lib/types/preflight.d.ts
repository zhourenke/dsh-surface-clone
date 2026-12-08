/**
 * Host-side preflight and read-back verification.
 *
 * Two independent host validators must accept the candidate before anything is
 * written: the in-memory Session constructor (surface fold and message shape)
 * and the released V4 artifact validator (header, vocabulary, lifecycle, tool
 * pairing, and ownership). The JSONL reader runs the same relationship
 * validator on the way back, so the read-back step is the real cold-read gate.
 *
 * @module @zhourenke/dsh-surface-clone/preflight
 */
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import type { ClonePlan } from './plan.js';
/** Run both host validators on a candidate before it reaches storage. */
export declare function preflightPlan(plan: ClonePlan): void;
/**
 * Verify a stored log is exactly the planned prefix, then re-run both
 * validators over the stored representation.
 *
 * A target that has already been continued is still the same clone: its early
 * events must be byte-identical to the plan, and the full stored log must pass
 * the V4 relationships the backend already checked on read.
 * @param plan - planned clone.
 * @param header - stored header.
 * @param events - stored events read back from persistence.
 * @param inheritedEventCount - stored inherited prefix length.
 * @returns the stored events, for diagnostics.
 */
export declare function verifyStoredClone(plan: ClonePlan, header: SessionHeader, events: readonly SessionEvent[], inheritedEventCount: number): readonly SessionEvent[];
