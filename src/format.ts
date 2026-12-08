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
 * Multi-line statistics for a planned or written clone.
 * @param stats - plan statistics.
 * @returns one labelled line per observed value.
 */
export function formatStats(stats: CloneStats): string {
  return [
    `Visible surface nodes: ${stats.sourceSurfaceNodeCount}`,
    `Output events: ${stats.outputEventCount}`,
    `Tool calls: ${stats.toolCallCount}`,
    `Tool results: ${stats.toolResultCount} (${formatBytes(stats.toolResultBytes)})`,
    `Source events omitted: ${stats.sourceDroppedEventCount}`,
    ...(stats.toolRepairCount > 0 ? [`Repaired tool calls: ${stats.toolRepairCount}`] : []),
    ...(stats.ptcDispatchCount > 0 ? [`Programmatic sub-calls: ${stats.ptcDispatchCount}`] : []),
    ...(stats.checkpointCount > 0 ? [`Compaction checkpoints: ${stats.checkpointCount}`] : []),
    ...(stats.developerMessageCount > 0 ? [`Tool-change messages: ${stats.developerMessageCount}`] : []),
    ...(stats.requestHeaderCount > 1 ? [`Historical request headers: ${stats.requestHeaderCount}`] : []),
  ].join('\n')
}

/** Supported command forms. */
export const USAGE = [
  'Usage:',
  '  /surface-clone            Create or reuse the clone of the current cut',
  '  /surface-clone preview    Show the plan without writing',
  '  /surface-clone apply      Create or reuse the clone',
  '  /surface-clone attach <session-id>',
].join('\n')

/**
 * Preview text for an unwritten plan.
 * @param targetId - deterministic target identity.
 * @param title - title the new clone would receive, when known.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export function previewText(targetId: string, title: string | undefined, stats: CloneStats): string {
  return [
    'Preview only; nothing was written.',
    `Target: ${targetId}`,
    ...(title === undefined ? [] : [`Title: ${title}`]),
    formatStats(stats),
  ].join('\n')
}

/**
 * Success text for a newly written clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param title - durable clone title, when one was written.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export function createdText(
  id: string,
  workspaceTitle: string,
  title: string | undefined,
  stats: CloneStats,
): string {
  return [
    `Created ${id}`,
    `Workspace: ${JSON.stringify(workspaceTitle)}`,
    ...(title === undefined ? [] : [`Title: ${title}`]),
    formatStats(stats),
  ].join('\n')
}

/**
 * Success text for a reused clone.
 * @param id - stored target id.
 * @param workspaceTitle - owning workspace title.
 * @param title - stored clone title, when known.
 * @param stats - plan statistics.
 * @returns a command result body.
 */
export function reusedText(
  id: string,
  workspaceTitle: string,
  title: string | undefined,
  stats: CloneStats,
): string {
  return [
    `${id} already existed for this source cut and is attached to the workspace.`,
    `Workspace: ${JSON.stringify(workspaceTitle)}`,
    ...(title === undefined ? [] : [`Title: ${title}`]),
    formatStats(stats),
  ].join('\n')
}

/**
 * Success text for an attachment-only retry.
 * @param id - attached target id.
 * @param workspaceTitle - owning workspace title.
 * @returns a command result body.
 */
export function attachedText(id: string, workspaceTitle: string): string {
  return [
    `Attached ${id}`,
    `Workspace: ${JSON.stringify(workspaceTitle)}`,
  ].join('\n')
}

/**
 * Recover an unrecognized slash line as an ordinary user message.
 *
 * The full line is repeated in the body so the user can copy it even if the
 * forwarding itself fails, and so the command card is expandable instead of a
 * truncated one-liner.
 * @param line - exact submitted line.
 * @returns a command result body.
 */
export function recoveredText(line: string, sent = true): string {
  return [
    'This is not a recognized /surface-clone form.',
    sent
      ? 'The complete line was kept and sent as an ordinary user message:'
      : 'The complete line is preserved below; copy it and send it again as an ordinary message:',
    '---',
    line,
    '---',
    USAGE,
  ].join('\n')
}

/**
 * Wrap a failure so its card is expandable and the first line stays a summary.
 * @param message - failure detail.
 * @returns a command result body.
 */
export function failedText(message: string): string {
  return ['Surface clone failed:', message].join('\n')
}
