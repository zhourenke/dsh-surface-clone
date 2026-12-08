/**
 * Human-readable command result formatting.
 *
 * @module @zhourenke/dsh-surface-clone/format
 */

import type { CloneStats } from './plan.js'

/**
 * Format a byte count with binary units.
 * @param bytes - non-negative byte count.
 * @returns a short human-readable size.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/**
 * One-line statistics for a planned or written clone.
 * @param stats - plan statistics.
 * @returns a compact description.
 */
export function formatStats(stats: CloneStats): string {
  return [
    `${stats.sourceSurfaceNodeCount} visible node(s) -> ${stats.outputEventCount} event(s)`,
    `${stats.toolCallCount} tool call(s) / ${stats.toolResultCount} result(s) (${formatBytes(stats.toolResultBytes)})`,
    `${stats.sourceDroppedEventCount} source event(s) omitted`,
    ...(stats.checkpointCount > 0 ? [`${stats.checkpointCount} checkpoint(s)`] : []),
  ].join('; ')
}

/** Supported command forms. */
export const USAGE = 'Usage: /surface-clone [preview | apply | attach <session-id>]'

/**
 * Preview text for an unwritten plan.
 * @param targetId - deterministic target identity.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export function previewText(targetId: string, stats: CloneStats): string {
  return `Preview only; nothing was written. Target ${targetId}: ${formatStats(stats)}.`
}

/**
 * Success text for a newly written clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export function createdText(id: string, workspaceTitle: string, stats: CloneStats): string {
  return `Created ${id} in workspace "${workspaceTitle}": ${formatStats(stats)}.`
}

/**
 * Success text for a reused clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export function reusedText(id: string, workspaceTitle: string, stats: CloneStats): string {
  return `${id} already existed for this source cut and is attached to workspace "${workspaceTitle}": ${formatStats(stats)}.`
}

/**
 * Success text for an attachment-only retry.
 * @param id - attached target id.
 * @param workspaceTitle - owning workspace title.
 * @returns a command result body.
 */
export function attachedText(id: string, workspaceTitle: string): string {
  return `Attached ${id} to workspace "${workspaceTitle}".`
}
