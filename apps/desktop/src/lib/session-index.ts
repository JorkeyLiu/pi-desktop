import type { SessionSummary } from "@pi-desktop/shared";

/**
 * Session rows resolved by id against the published session list.
 *
 * The store publishes a new array whenever the list changes, so an index can be
 * cached against the array identity and the array itself is treated as
 * immutable. Transcript rows read one session's capabilities; without this
 * index every store commit made every visible row scan the whole list.
 */
const indexes = new WeakMap<readonly SessionSummary[], Map<string, SessionSummary>>();

/**
 * The first session row with `id`, or `undefined` when the list has none —
 * the same answer a list scan gives, including duplicate ids.
 */
export function sessionSummaryById(
  sessions: readonly SessionSummary[],
  id: string | undefined,
): SessionSummary | undefined {
  if (!id) return undefined;
  let index = indexes.get(sessions);
  if (!index) {
    index = new Map<string, SessionSummary>();
    for (const session of sessions) {
      if (!index.has(session.id)) index.set(session.id, session);
    }
    indexes.set(sessions, index);
  }
  return index.get(id);
}
