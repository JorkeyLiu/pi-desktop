/**
 * Durable announcement coordinates shared by the agent event fan-out and the
 * renderer/history writers. A coordinate is written once: later frames of the
 * same logical row may omit it (older producers do), but they must never clear
 * or replace the stored one.
 *
 * Single-writer invariant (the premise of the allocator below): at most one
 * runtime instance owns a given session at a time in a supported deployment
 * (Electron single-instance lock, pi-host admin lock / remote forwarding to a
 * single pi-host, Rust's one-running-turn index). The allocator is seeded
 * from the host transcript (`session.announceSeed`, durable max + 1) before
 * the first write of a process, so a restart does not reuse a number.
 * Concurrent writers on one data directory (e.g. Electron + pi-host on the
 * same data dir, or two pi-host processes) are an unsupported deployment:
 * there is no cross-process lock, and coordinate collisions there are the
 * deployment's responsibility, not the allocator's.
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

/**
 * Per-session stable allocator for first-announcement coordinates.
 *
 * The owning runtime process (Electron main, or the headless host-runtime)
 * stamps a live session's rows: the first frame that announces a row receives
 * the next coordinate, and every later frame derived from that same row
 * reuses it. Coordinates are seeded from the host transcript when a session
 * is created or opened so a restart does not reuse a number. The identity
 * map itself is process-local: it is not restored across a process restart.
 * An in-flight replay that carries a durable coordinate binds that
 * coordinate to the row identity, replacing any provisional number this
 * process assigned before the replay arrived. A replay without a coordinate
 * cannot recover an old identity and is allocated a fresh coordinate after
 * the seed.
 *
 * This is the single implementation; processes instantiate it (one allocator
 * per process, keyed internally by session id) rather than keeping their own.
 * See the single-writer invariant at the top of this module.
 */
const MAX_TRACKED_ROWS_PER_SESSION = 4096;

type StoredCoordinate = {
  order: number;
  /** True when the value came from a durable replay, not a local allocation. */
  durable: boolean;
};

type SessionAllocator = {
  next: number;
  /** True only after `seed` accepted a positive value for this session. */
  seeded: boolean;
  coordinates: Map<string, StoredCoordinate>;
};

export type AnnouncementAllocator = {
  /** Raise the next coordinate to at least `nextOrder`; never rewind. */
  seed(sessionId: string, nextOrder: number): void;
  /** Return a copy of `envelope` carrying its stable coordinate. */
  attach<T extends AgentEventEnvelope>(envelope: T): T;
  /**
   * Stamp one already-built message row (the headless host-runtime's
   * persistence exit, where rows are appended without an envelope first
   * frame). Identity keys follow the same rule as `attach`: a tool row keys
   * on its tool call id, any other row on its message id. A row that already
   * carries a positive coordinate is treated as a durable replay.
   *
   * Gate: for a session that was never seeded successfully, a row without
   * an existing positive coordinate is returned unstamped. Stamping one from
   * an unseeded counter (starting at 1) would write a small reused number
   * that host-core's write-once rule then preserves and its max+1 fallback
   * no longer sees — a durable misorder. Leaving the coordinate absent lets
   * host-core assign max+1 at append time, which is correctly ordered.
   * `attach` has no such gate: Electron's envelope path keeps its existing
   * semantics.
   */
  stampMessage(sessionId: string, message: UiMessage): UiMessage;
  /** Exposed for focused tests and diagnostics only. */
  peek(sessionId: string, identity: string): number | undefined;
};

function envelopeRowIdentity(envelope: AgentEventEnvelope): string | undefined {
  const event = envelope.event;
  if (
    event.type === "tool_prepare" ||
    event.type === "tool_start" ||
    event.type === "tool_update" ||
    event.type === "tool_end"
  ) {
    return event.toolCallId ? `tool:${event.toolCallId}` : undefined;
  }
  if (
    event.type === "message_start" ||
    event.type === "message_update" ||
    event.type === "message_end" ||
    event.type === "user_message_persisted"
  ) {
    return event.message?.id ? `message:${event.message.id}` : undefined;
  }
  return undefined;
}

/** The identity key `stampMessage` allocates under; mirrors `attach`. */
export function announcementMessageKey(message: UiMessage): string | undefined {
  if (message.role === "tool" && message.toolCallId) return `tool:${message.toolCallId}`;
  return message.id ? `message:${message.id}` : undefined;
}

export function createAnnouncementAllocator(
  maxTrackedRows = MAX_TRACKED_ROWS_PER_SESSION,
): AnnouncementAllocator {
  const sessions = new Map<string, SessionAllocator>();
  const stateFor = (sessionId: string): SessionAllocator => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { next: 1, seeded: false, coordinates: new Map() };
      sessions.set(sessionId, state);
    }
    return state;
  };
  const remember = (
    state: SessionAllocator,
    identity: string,
    order: number,
    durable: boolean,
  ) => {
    state.coordinates.delete(identity);
    state.coordinates.set(identity, { order, durable });
    while (state.coordinates.size > maxTrackedRows) {
      const oldest = state.coordinates.keys().next().value;
      if (oldest === undefined) break;
      state.coordinates.delete(oldest);
    }
  };
  /** Resolve the coordinate for one row identity. `incoming` is a durable
   * replay value when positive. Returns the coordinate to carry. */
  const coordinateFor = (
    state: SessionAllocator,
    identity: string,
    incoming: unknown,
  ): { order: number; keepIncoming: boolean } => {
    const existing = state.coordinates.get(identity);
    if (positiveOrder(incoming)) {
      // A durable replay wins over a provisional number this process handed
      // out before the replay arrived; once a row is known to be durable its
      // first coordinate stays write-once.
      if (existing?.durable) return { order: existing.order, keepIncoming: false };
      state.next = Math.max(state.next, incoming + 1);
      remember(state, identity, incoming, true);
      return { order: incoming, keepIncoming: true };
    }
    if (existing !== undefined) return { order: existing.order, keepIncoming: false };
    const order = state.next++;
    remember(state, identity, order, false);
    return { order, keepIncoming: false };
  };
  return {
    seed(sessionId, nextOrder) {
      if (!positiveOrder(nextOrder)) return;
      const state = stateFor(sessionId);
      state.next = Math.max(state.next, nextOrder);
      state.seeded = true;
    },
    attach(envelope) {
      const identity = envelopeRowIdentity(envelope);
      if (!identity) return envelope;
      const state = stateFor(envelope.sessionId);
      const { order, keepIncoming } = coordinateFor(state, identity, envelope.announceOrder);
      return keepIncoming ? envelope : { ...envelope, announceOrder: order };
    },
    stampMessage(sessionId, message) {
      const identity = announcementMessageKey(message);
      if (!identity) return message;
      const state = stateFor(sessionId);
      // Unseeded gate (see the type doc): never mint a coordinate from a
      // counter that was not seeded from the durable max.
      if (!state.seeded && !positiveOrder(message.announceOrder)) return message;
      const { order, keepIncoming } = coordinateFor(state, identity, message.announceOrder);
      return keepIncoming ? message : { ...message, announceOrder: order };
    },
    peek(sessionId, identity) {
      return sessions.get(sessionId)?.coordinates.get(identity)?.order;
    },
  };
}

/** One allocator per process, shared by all sidecars and sessions. */
export const announcementAllocator = createAnnouncementAllocator();
