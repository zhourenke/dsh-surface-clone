/**
 * Human-readable command result formatting.
 *
 * Every outcome is deliberately multi-line: the Web command card renders an
 * expandable body only when the result contains a newline. A single-line
 * summary is truncated with an ellipsis and cannot be opened, which is exactly
 * how a long rejected command line used to disappear.
 *
 * @module @zhourenke/dsh-surface-clone/format
 */
import type { CloneStats } from './plan.js';
/**
 * Format a byte count with binary units.
 * @param bytes - non-negative byte count.
 * @returns a short human-readable size.
 */
export declare function formatBytes(bytes: number): string;
/**
 * Multi-line statistics for a planned or written clone.
 * @param stats - plan statistics.
 * @returns one labelled line per observed value.
 */
export declare function formatStats(stats: CloneStats): string;
/** Supported command forms. */
export declare const USAGE: string;
/**
 * Preview text for an unwritten plan.
 * @param targetId - deterministic target identity.
 * @param title - title the new clone would receive, when known.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export declare function previewText(targetId: string, title: string | undefined, stats: CloneStats): string;
/**
 * Success text for a newly written clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param title - durable clone title, when one was written.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export declare function createdText(id: string, workspaceTitle: string, title: string | undefined, stats: CloneStats): string;
/**
 * Success text for a reused clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param title - stored clone title, when known.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export declare function reusedText(id: string, workspaceTitle: string, title: string | undefined, stats: CloneStats): string;
/**
 * Success text for an attachment-only retry.
 * @param id - attached target id.
 * @param workspaceTitle - owning workspace title.
 * @returns a command result body.
 */
export declare function attachedText(id: string, workspaceTitle: string): string;
/**
 * Recover an unrecognized slash line as an ordinary user message.
 *
 * The full line is repeated in the body so the user can copy it even if the
 * forwarding itself fails, and so the command card is expandable instead of a
 * truncated one-liner.
 * @param line - exact submitted line.
 * @returns a command result body.
 */
export declare function recoveredText(line: string, sent?: boolean): string;
/**
 * Wrap a failure so its card is expandable and the first line stays a summary.
 * @param message - failure detail.
 * @returns a command result body.
 */
export declare function failedText(message: string): string;
