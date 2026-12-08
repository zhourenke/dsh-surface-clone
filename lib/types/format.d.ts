/**
 * Human-readable command result formatting.
 *
 * Every outcome is deliberately multi-line: the Web command card renders an
 * expandable body only when the result contains a newline. A single-line
 * summary is truncated with an ellipsis and cannot be opened, which is exactly
 * how a long rejected command line used to disappear.
 *
 * A preview and a write report the same labelled field set in the same order,
 * so a preview reads as "everything apply would tell you, plus a notice that
 * nothing was written". Only the first line, the outcome, differs.
 *
 * @module @zhourenke/dsh-surface-clone/format
 */
import type { CloneStats } from './plan.js';
import type { SessionSettings } from './source.js';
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
/** Every fact a clone result reports, in the order it is printed. */
export interface CloneReport {
    /** Target session identity. */
    readonly targetId: string;
    /** Source session identity this cut was taken from. */
    readonly sourceId: string;
    /** Workspace that owns the target, or would own it. */
    readonly workspaceTitle: string;
    /** Working directory the target continues in, when its header carries one. */
    readonly cwd?: string;
    /** Durable title on the target, when one exists. */
    readonly title?: string;
    /** Session-scoped switches the target carries. */
    readonly settings?: SessionSettings;
    /** Plan statistics. */
    readonly stats: CloneStats;
}
/**
 * Text for an unwritten plan.
 *
 * The plan already carries every check the write repeats, so the only thing a
 * preview cannot know is whether a concurrent writer wins the race.
 * @param report - reported facts.
 * @param reuse - whether the target already exists for this cut.
 * @returns a command result body.
 */
export declare function previewText(report: CloneReport, reuse: boolean): string;
/**
 * Success text for a newly written clone.
 * @param report - reported facts.
 * @returns a command result body.
 */
export declare function createdText(report: CloneReport): string;
/**
 * Success text for a reused clone.
 * @param report - reported facts.
 * @returns a command result body.
 */
export declare function reusedText(report: CloneReport): string;
/**
 * Success text for an attachment-only retry.
 * @param id - attached target id.
 * @param workspaceTitle - owning workspace title.
 * @param cwd - working directory the stored session carries, when known.
 * @returns a command result body.
 */
export declare function attachedText(id: string, workspaceTitle: string, cwd?: string): string;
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
