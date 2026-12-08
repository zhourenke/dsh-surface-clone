/**
 * Clone title derivation.
 *
 * A clone is named like a native fork: the source's durable title plus a
 * trailing sequence. The source title is read from the latest `session/title`
 * event, not from UI metadata, so the result is derivable from the same log the
 * clone is built from.
 *
 * @module @zhourenke/dsh-surface-clone/title
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/**
 * Read the latest durable title from a session log.
 * @param events - complete source log at the cut.
 * @returns the latest non-empty title, or undefined when the session has none.
 */
export function sourceTitleOf(events: readonly SessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    const type: string = event.type
    if (type !== 'session/title') continue
    const title = (event.data as unknown as { title?: unknown }).title
    if (typeof title === 'string' && title.trim().length > 0) return title
  }
  return undefined
}

/**
 * Increment a trailing fork number while preserving half-width or full-width
 * parentheses; an unnumbered title starts with ` (1)`.
 * @param title - title to increment.
 * @returns the next title in the fork sequence.
 */
export function incrementedTitle(title: string): string {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
    return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  }
  const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) {
    return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
  }
  return `${title} (1)`
}

/**
 * Choose the first free title in the source's fork sequence.
 * @param sourceTitle - durable source title.
 * @param taken - durable titles already used by listed sessions.
 * @returns a free title, or undefined when the source has no title.
 */
export function chooseCloneTitle(
  sourceTitle: string | undefined,
  taken: Iterable<string>,
): string | undefined {
  if (sourceTitle === undefined || sourceTitle.trim().length === 0) return undefined
  const used = new Set(taken)
  let candidate = incrementedTitle(sourceTitle)
  while (used.has(candidate)) candidate = incrementedTitle(candidate)
  return candidate
}
