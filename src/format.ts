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

import type { CloneStats } from './plan.js'
import type { SessionSettings } from './source.js'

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
    `Turns: ${stats.turnCount}`,
    `Steps: ${stats.stepCount}`,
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
  '  /surface-clone preview    Show what applying this cut would do, without writing',
  '  /surface-clone apply      Create or reuse the clone',
  '  /surface-clone attach <session-id>',
].join('\n')

/** Every fact a clone result reports, in the order it is printed. */
export interface CloneReport {
  /** Target session identity. */
  readonly targetId: string
  /** Source session identity this cut was taken from. */
  readonly sourceId: string
  /** Workspace that owns the target, or would own it. */
  readonly workspaceTitle: string
  /** Working directory the target continues in, when its header carries one. */
  readonly cwd?: string
  /** Durable title on the target, when one exists. */
  readonly title?: string
  /** Session-scoped switches the target carries. */
  readonly settings?: SessionSettings
  /** Plan statistics. */
  readonly stats: CloneStats
}

/**
 * Lines describing how the clone will run.
 *
 * The sandbox and approval knobs are the effective facts and are printed even
 * when a preset identity exists: a knob changed after the preset was chosen
 * makes the session report a custom state, so the identity alone can mislead.
 * @param settings - switches the clone carries.
 * @returns zero or more labelled lines.
 */
function settingsLines(settings: SessionSettings | undefined): string[] {
  if (settings === undefined) return []
  const knobs: string[] = []
  if (settings.sandbox !== undefined) knobs.push(`sandbox ${settings.sandbox}`)
  if (settings.approval !== undefined) knobs.push(`approval ${settings.approval}`)
  const preset = settings.preset === undefined ? '' : `${knobs.length === 0 ? '' : ' '}(preset ${settings.preset})`
  const permission =
    knobs.length === 0
      ? (settings.preset === undefined ? undefined : `Permission: preset ${settings.preset}`)
      : `Permission: ${knobs.join(', ')}${preset}`
  return [
    ...(permission === undefined ? [] : [permission]),
    ...(settings.teamEnabled === undefined ? [] : [`Team collaboration: ${settings.teamEnabled ? 'on' : 'off'}`]),
    ...(settings.planActive === undefined ? [] : [`Plan mode: ${settings.planActive ? 'on' : 'off'}`]),
  ]
}

/**
 * Render one outcome sentence followed by the shared report body.
 * @param outcome - first line: what happened, or what would happen.
 * @param report - reported facts.
 * @returns a command result body.
 */
function reportText(outcome: string, report: CloneReport): string {
  return [
    outcome,
    `Target: ${report.targetId}`,
    `Source: ${report.sourceId}`,
    `Workspace: ${JSON.stringify(report.workspaceTitle)}`,
    ...(report.cwd === undefined ? [] : [`Working directory: ${JSON.stringify(report.cwd)}`]),
    ...(report.title === undefined ? [] : [`Title: ${report.title}`]),
    ...settingsLines(report.settings),
    formatStats(report.stats),
  ].join('\n')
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
export function previewText(report: CloneReport, reuse: boolean): string {
  return reportText(
    reuse
      ? 'Preview only; nothing was written. Applying this would reuse the session below.'
      : 'Preview only; nothing was written. Applying this would create the session below.',
    report,
  )
}

/**
 * Success text for a newly written clone.
 * @param report - reported facts.
 * @returns a command result body.
 */
export function createdText(report: CloneReport): string {
  return reportText('Created and attached the session below.', report)
}

/**
 * Success text for a reused clone.
 * @param report - reported facts.
 * @returns a command result body.
 */
export function reusedText(report: CloneReport): string {
  return reportText('Reused the session below; it already existed for this source cut.', report)
}

/**
 * Success text for an attachment-only retry.
 * @param id - attached target id.
 * @param workspaceTitle - owning workspace title.
 * @param cwd - working directory the stored session carries, when known.
 * @returns a command result body.
 */
export function attachedText(id: string, workspaceTitle: string, cwd?: string): string {
  return [
    'Attached the stored session below to its workspace.',
    `Target: ${id}`,
    `Workspace: ${JSON.stringify(workspaceTitle)}`,
    ...(cwd === undefined ? [] : [`Working directory: ${JSON.stringify(cwd)}`]),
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
