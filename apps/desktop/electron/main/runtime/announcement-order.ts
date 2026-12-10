/**
 * Per-session stable allocator for first-announcement coordinates.
 *
 * Electron main owns a live session's announcement order: the first frame that
 * announces a row receives the next coordinate, and every later frame derived
 * from that same row reuses it. Coordinates are seeded from the host transcript
 * when a session is created or opened so a restart does not reuse a number.
 * The identity map itself is process-local: it is not restored across a main
 * restart. An in-flight replay that carries a durable coordinate binds that
 * coordinate to the row identity, replacing any provisional number this process
 * assigned before the replay arrived. A replay without a coordinate cannot
 * recover an old identity and is allocated a fresh coordinate after the seed.
 */

import type { AgentEventEnvelope } from "@pi-desktop/shared";

const MAX_TRACKED_ROWS_PER_SESSION = 4096;

type StoredCoordinate = {
  order: number;
  /** True when the value came from a durable replay, not a local allocation. */
  durable: boolean;
};

type SessionAllocator = {
  next: number;
  coordinates: Map<string, StoredCoordinate>;
};

export type AnnouncementAllocator = {
  /** Raise the next coordinate to at least `nextOrder`; never rewind. */
  seed(sessionId: string, nextOrder: number): void;
  /** Return a copy of `envelope` carrying its stable coordinate. */
  attach<T extends AgentEventEnvelope>(envelope: T): T;
  /** Exposed for focused tests and diagnostics only. */
  peek(sessionId: string, identity: string): number | undefined;
};

function rowIdentity(envelope: AgentEventEnvelope): string | undefined {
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

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function createAnnouncementAllocator(
  maxTrackedRows = MAX_TRACKED_ROWS_PER_SESSION,
): AnnouncementAllocator {
  const sessions = new Map<string, SessionAllocator>();
  const stateFor = (sessionId: string): SessionAllocator => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { next: 1, coordinates: new Map() };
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
  return {
    seed(sessionId, nextOrder) {
      if (!positive(nextOrder)) return;
      const state = stateFor(sessionId);
      state.next = Math.max(state.next, nextOrder);
    },
    attach(envelope) {
      const identity = rowIdentity(envelope);
      if (!identity) return envelope;
      const state = stateFor(envelope.sessionId);
      const existing = state.coordinates.get(identity);
      if (positive(envelope.announceOrder)) {
        // A durable replay wins over a provisional number this process handed
        // out before the replay arrived; once a row is known to be durable its
        // first coordinate stays write-once.
        if (existing?.durable) {
          return { ...envelope, announceOrder: existing.order };
        }
        state.next = Math.max(state.next, envelope.announceOrder + 1);
        remember(state, identity, envelope.announceOrder, true);
        return envelope;
      }
      if (existing !== undefined) {
        return { ...envelope, announceOrder: existing.order };
      }
      const order = state.next++;
      remember(state, identity, order, false);
      return { ...envelope, announceOrder: order };
    },
    peek(sessionId, identity) {
      return sessions.get(sessionId)?.coordinates.get(identity)?.order;
    },
  };
}

/** One allocator per process, shared by all sidecars and sessions. */
export const announcementAllocator = createAnnouncementAllocator();
