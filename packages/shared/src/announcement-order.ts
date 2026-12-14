/**
 * Durable announcement coordinates shared by the agent event fan-out and the
 * renderer/history writers. A coordinate is written once: later frames of the
 * same logical row may omit it (older producers do), but they must never clear
 * or replace the stored one.
 */

import type { AgentEventEnvelope, UiMessage } from "./types.js";

function positiveOrder(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

export function announceOrderFromEnvelope(
  envelope: Pick<AgentEventEnvelope, "announceOrder">,
): number | undefined {
  return positiveOrder(envelope.announceOrder) ? envelope.announceOrder : undefined;
}

/** Stamp the coordinate carried by one event onto a row derived from it. */
export function tagMessageAnnounceOrder(
  message: UiMessage,
  envelope: Pick<AgentEventEnvelope, "announceOrder">,
): UiMessage {
  const order = announceOrderFromEnvelope(envelope);
  if (order === undefined || positiveOrder(message.announceOrder)) {
    return message;
  }
  return { ...message, announceOrder: order };
}

/**
 * Keep an existing coordinate when a later event carries no coordinate — or a
 * conflicting one. The stored stamp is write-once, so a replay that arrives
 * with a different positive value must not overwrite the row's position.
 */
export function preserveAnnounceOrder(
  next: UiMessage,
  previous: Pick<UiMessage, "announceOrder"> | undefined,
): UiMessage {
  if (!positiveOrder(previous?.announceOrder) || next.announceOrder === previous.announceOrder) {
    return next;
  }
  return { ...next, announceOrder: previous.announceOrder };
}

/**
 * The one announcement-coordinate ordering for every renderer consumer.
 *
 * The host's canonical rank sorts physical rows by
 * `(announceOrder ?? physicalPosition + 1, physicalPosition)`. In a renderer
 * window the physical position is the window-local index, so this comparator
 * is the window-local form of that key. Two documented deviations keep a
 * mixed window from being misread as a complete coordinate:
 *
 * - {@link sortMessagesByAnnouncementOrder} sorts only when every row is
 *   stamped; a window with any coordinateless row keeps its incoming array
 *   order verbatim (the host's order for native/remote/legacy rows).
 * - {@link insertMessageByAnnouncementOrder} never moves a stamped row
 *   across a coordinateless row; coordinateless rows are barriers that keep
 *   their relative order, and a coordinateless insert appends at the tail.
 *
 * On a fully stamped window both helpers reproduce the host's canonical
 * order exactly (ties keep array order), which is the case every live and
 * reloaded desktop row now takes.
 */
export function compareMessagesByAnnouncementOrder(
  left: Pick<UiMessage, "announceOrder">,
  right: Pick<UiMessage, "announceOrder">,
  leftIndex: number,
  rightIndex: number,
): number {
  const leftOrder = positiveOrder(left.announceOrder)
    ? left.announceOrder
    : leftIndex + 1;
  const rightOrder = positiveOrder(right.announceOrder)
    ? right.announceOrder
    : rightIndex + 1;
  return leftOrder - rightOrder || leftIndex - rightIndex;
}

/** Order a window by the shared coordinate; a mixed window is kept verbatim. */
export function sortMessagesByAnnouncementOrder<T extends UiMessage>(
  messages: readonly T[],
): T[] {
  if (messages.length < 2) return [...messages];
  if (messages.some((message) => !positiveOrder(message.announceOrder))) {
    return [...messages];
  }
  return messages
    .map((message, index) => ({ message, index }))
    .sort((left, right) =>
      compareMessagesByAnnouncementOrder(left.message, right.message, left.index, right.index))
    .map(({ message }) => message);
}

/**
 * Insert one row by its coordinate into an already ordered array. Scanning
 * stops at the first tail row that is coordinateless or carries a coordinate
 * no larger than the insert's, so arrival order survives everywhere the
 * coordinate does not speak.
 *
 * Guard for a missed allocator seed: coordinates are unique per session, so
 * an inserted row that duplicates an existing row's coordinate while being
 * created after the current tail is a reused number from an unseeded
 * allocator, not a late completion taking its old slot. Such a row appends
 * at the tail instead of beneath durable history. A non-duplicating
 * coordinate keeps the coordinate slot (the withheld-completion and
 * steering cases), and the comparator/sort semantics are unchanged. In a
 * sparse/paged window the guard does not fire when the reused coordinate's
 * original row is outside the window; the allocator seed is the primary
 * defense there.
 */
export function insertMessageByAnnouncementOrder<T extends UiMessage>(
  messages: readonly T[],
  message: T,
): T[] {
  const order = positiveOrder(message.announceOrder) ? message.announceOrder : undefined;
  if (order === undefined) return [...messages, message];
  const tail = messages.at(-1);
  if (
    tail &&
    typeof tail.createdAt === "string" &&
    typeof message.createdAt === "string" &&
    message.createdAt > tail.createdAt &&
    messages.some((row) => row.announceOrder === order)
  ) {
    return [...messages, message];
  }
  let at = messages.length;
  while (at > 0) {
    const previous = messages[at - 1].announceOrder;
    if (!positiveOrder(previous) || previous <= order) break;
    at -= 1;
  }
  if (at === messages.length) return [...messages, message];
  const next = [...messages];
  next.splice(at, 0, message);
  return next;
}
