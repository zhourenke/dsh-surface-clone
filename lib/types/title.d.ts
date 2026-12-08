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
import type { SessionEvent } from '@deepseek-ai/dsh-session';
/**
 * Read the latest durable title from a session log.
 * @param events - complete source log at the cut.
 * @returns the latest non-empty title, or undefined when the session has none.
 */
export declare function sourceTitleOf(events: readonly SessionEvent[]): string | undefined;
/**
 * Increment a trailing fork number while preserving half-width or full-width
 * parentheses; an unnumbered title starts with ` (1)`.
 * @param title - title to increment.
 * @returns the next title in the fork sequence.
 */
export declare function incrementedTitle(title: string): string;
/**
 * Choose the first free title in the source's fork sequence.
 * @param sourceTitle - durable source title.
 * @param taken - durable titles already used by listed sessions.
 * @returns a free title, or undefined when the source has no title.
 */
export declare function chooseCloneTitle(sourceTitle: string | undefined, taken: Iterable<string>): string | undefined;
