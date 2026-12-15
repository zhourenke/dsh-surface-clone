/**
 * Detached Session construction over an in-memory log.
 *
 * A Session is no longer created from a bare event array: Session data owns the
 * log, its inherited cut, and the state cells the Session Store folds, and the
 * Store constructs the Session over that data. A clone candidate or a stored
 * clone is still one complete log, so validation builds the cheapest legal data
 * — the array-backed one, which opens no storage — and lets the host construct
 * the detached Session exactly the way it constructs a live one.
 *
 * @module @zhourenke/dsh-surface-clone/inspect
 */

import { checkSessionLog, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

/**
 * Construct one detached Session over a complete log.
 *
 * The host validates the header, the event envelopes, the sequence numbering,
 * and the inherited cut first, then replays the surface; the detached Session
 * appends the same resume marker it appends over stored data. Nothing here
 * touches storage, so the result proves what the log alone derives.
 * @param sessionData - host Session-data service, which supplies the State Map.
 * @param header - complete session header.
 * @param events - contiguous log from seq 0.
 * @param inheritedEventCount - fork-inherited prefix length.
 * @param projections - message interpreters for plugin-owned events.
 * @returns a Session that belongs to no store.
 */
export function inspectSessionLog(
  sessionData: SessionDataService,
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount: number,
  projections: readonly SessionMessageProjection[] = [],
): Session {
  const log = checkSessionLog(header.id, header, events, SessionLogOffset(inheritedEventCount), 'snapshot')
  const data = new ArraySessionData(log, sessionData)
  return Session.fromData(data, { mode: 'create', projections })
}

/** Build the detached Session one log needs, for one host Session-data service. */
export type CloneInspector = (
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount: number,
) => Session

/**
 * Bind detached construction to one service and projection set.
 * @param sessionData - host Session-data service.
 * @param projections - message interpreters for plugin-owned events.
 * @returns a constructor for candidate and stored logs.
 */
export function sessionInspector(
  sessionData: SessionDataService,
  projections: readonly SessionMessageProjection[] = [],
): CloneInspector {
  return (header, events, inheritedEventCount) =>
    inspectSessionLog(sessionData, header, events, inheritedEventCount, projections)
}
