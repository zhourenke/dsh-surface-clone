/**
 * Human-readable command result formatting.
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
 * One-line statistics for a planned or written clone.
 * @param stats - plan statistics.
 * @returns a compact description.
 */
export declare function formatStats(stats: CloneStats): string;
/** Supported command forms. */
export declare const USAGE = "Usage: /surface-clone [preview | apply | attach <session-id>]";
/**
 * Preview text for an unwritten plan.
 * @param targetId - deterministic target identity.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export declare function previewText(targetId: string, stats: CloneStats): string;
/**
 * Success text for a newly written clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export declare function createdText(id: string, workspaceTitle: string, stats: CloneStats): string;
/**
 * Success text for a reused clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export declare function reusedText(id: string, workspaceTitle: string, stats: CloneStats): string;
/**
 * Success text for an attachment-only retry.
 * @param id - attached target id.
 * @param workspaceTitle - owning workspace title.
 * @returns a command result body.
 */
export declare function attachedText(id: string, workspaceTitle: string): string;
