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
 * from the host transcript (`session.announceSeed`, effective max + 1) before
 * the first write of a process, so a restart does not reuse a number.
 * Concurrent writers on one data directory (e.g. Electron + pi-host on the
 * same data dir, or two pi-host processes) are an unsupported deployment:
 * there is no cross-process lock, and coordinate collisions there are the
 * deployment's responsibility, not the allocator's.
 *
 * Context-causal ordering: the raw stamp (`announceOrder`) is one dense,
 * session-global, first-frame-monotonic counter minted by the allocator
 * below — every row identity gets exactly one stamp, reused by all its later
 * frames. A generated row additionally carries `contextAnchor`: the raw
 * stamp of the user input its generation had consumed when the request was
 * frozen (resolved by the allocator from the runtime-supplied
 * `contextInputId`; see `attach`). User input rows carry no `contextAnchor`
 * — their own stamp is their anchor. The display position of a row is the
 * tuple `(contextAnchor ?? announceOrder, contextAnchor ? announceOrder : 0)`
 * compared lexicographically, so a generation's rows sort immediately after
 * the input they answered, regardless of how many rows other parties mint in
 * between. Party (`parentToolCallId`) scopes only runtime attribution; it
 * never branches the comparator. Legacy rows (no causal fields) sort by
 * their host-served effective coordinate as `(effective, 0)`; their
 * historical attribution is never guessed.
 */

import type { CanonicalPosition } from "./types/messages.js";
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
  envelope: Pick<AgentEventEnvelope, "announceOrder" | "contextAnchor">,
): UiMessage {
  const order = announceOrderFromEnvelope(envelope);
  // User input rows are their own anchor: never tag an anchor onto one.
  const anchor =
    message.role !== "user" && positiveOrder(envelope.contextAnchor)
      ? envelope.contextAnchor
      : undefined;
  const nextOrder =
    order !== undefined && !positiveOrder(message.announceOrder) ? order : message.announceOrder;
  const nextAnchor =
    anchor !== undefined && !positiveOrder(message.contextAnchor)
      ? anchor
      : message.contextAnchor;
  if (nextOrder === message.announceOrder && nextAnchor === message.contextAnchor) {
    return message;
  }
  return { ...message, announceOrder: nextOrder, contextAnchor: nextAnchor };
}

/**
 * Keep an existing coordinate pair when a later event carries no coordinate —
 * or a conflicting one. The stored stamps are write-once, so a replay that
 * arrives with a different positive value must not overwrite the row's
 * position. Each half of the pair is preserved independently.
 */
export function preserveAnnounceOrder(
  next: UiMessage,
  previous: Pick<UiMessage, "announceOrder" | "contextAnchor"> | undefined,
): UiMessage {
  let result = next;
  if (
    positiveOrder(previous?.announceOrder) &&
    result.announceOrder !== previous.announceOrder
  ) {
    result = { ...result, announceOrder: previous.announceOrder };
  }
  if (
    positiveOrder(previous?.contextAnchor) &&
    result.contextAnchor !== previous.contextAnchor
  ) {
    result = { ...result, contextAnchor: previous.contextAnchor };
  }
  return result;
}

/**
 * The structured position of one row: `(contextAnchor ?? announceOrder,
 * contextAnchor ? announceOrder : 0)`, gated on positive stamps. A
 * host-served `canonicalPosition` (present on every row of a canonical host
 * read) wins verbatim; otherwise the tuple derives from the row's own
 * `contextAnchor`/`announceOrder`. Rows with only the legacy scalar
 * `canonicalCoord` (older host reads) map to `(canonicalCoord, 0)`. Returns
 * undefined for coordinateless rows.
 */
export function positionOf(
  message: Pick<
    UiMessage,
    "announceOrder" | "canonicalCoord" | "canonicalPosition" | "contextAnchor"
  >,
): CanonicalPosition | undefined {
  const served = message.canonicalPosition;
  if (
    served &&
    positiveOrder(served.anchor) &&
    typeof served.local === "number" &&
    Number.isSafeInteger(served.local) &&
    served.local >= 0
  ) {
    return { anchor: served.anchor, local: served.local };
  }
  if (positiveOrder(message.contextAnchor) && positiveOrder(message.announceOrder)) {
    return { anchor: message.contextAnchor, local: message.announceOrder };
  }
  if (positiveOrder(message.canonicalCoord)) {
    return { anchor: message.canonicalCoord, local: 0 };
  }
  if (positiveOrder(message.announceOrder)) {
    return { anchor: message.announceOrder, local: 0 };
  }
  return undefined;
}

/**
 * The one announcement-coordinate ordering for every renderer consumer.
 *
 * The host serves each row's structured position (`canonicalPosition`:
 * `(contextAnchor ?? announceOrder, contextAnchor ? announceOrder : 0)` for
 * stamped rows, `(effectiveCoord, 0)` for legacy rows), so live rows,
 * host-read rows, and reloads all compare on the same tuple. Rows without a
 * served position derive it from the stamps they carry.
 *
 * Two documented deviations keep a mixed window from being misread as a
 * complete coordinate:
 *
 * - {@link sortMessagesByAnnouncementOrder} sorts only when every row
 *   carries a position in the key above; a window with any
 *   coordinateless row keeps its incoming array order verbatim (the
 *   host's order for native/remote/legacy rows).
 * - {@link insertMessageByAnnouncementOrder} never moves a stamped row
 *   across a coordinateless row; coordinateless rows are barriers that
 *   keep their relative order, and a coordinateless insert appends at
 *   the tail.
 *
 * On a fully stamped window both helpers reproduce the host's canonical
 * order exactly (ties keep array order), which is the case every live and
 * reloaded desktop row now takes.
 */
export function compareMessagesByAnnouncementOrder(
  left: Pick<
    UiMessage,
    "announceOrder" | "canonicalCoord" | "canonicalPosition" | "contextAnchor"
  >,
  right: Pick<
    UiMessage,
    "announceOrder" | "canonicalCoord" | "canonicalPosition" | "contextAnchor"
  >,
  leftIndex: number,
  rightIndex: number,
): number {
  const leftPosition = positionOf(left) ?? { anchor: leftIndex + 1, local: 0 };
  const rightPosition = positionOf(right) ?? { anchor: rightIndex + 1, local: 0 };
  return (
    leftPosition.anchor - rightPosition.anchor ||
    leftPosition.local - rightPosition.local ||
    leftIndex - rightIndex
  );
}

function comparePositions(left: CanonicalPosition, right: CanonicalPosition): number {
  return left.anchor - right.anchor || left.local - right.local;
}

/** Order a window by the shared coordinate; a mixed window is kept verbatim. */
export function sortMessagesByAnnouncementOrder<T extends UiMessage>(
  messages: readonly T[],
): T[] {
  if (messages.length < 2) return [...messages];
  if (messages.some((message) => positionOf(message) === undefined)) {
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
 * stops at the first tail row that is coordinateless or carries a position
 * no larger than the insert's, so arrival order survives everywhere the
 * coordinate does not speak.
 *
 * Positions are structured tuples (`canonicalPosition` when the host served
 * one, else derived from `contextAnchor`/`announceOrder`, else the legacy
 * scalar `canonicalCoord`), so a live seeded row lands past a remapped
 * suffix and a withheld row takes its effective slot. The reused-seed
 * guard below still compares raw stamps, which is where a reuse shows.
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
  const position = positionOf(message);
  const rawOrder = positiveOrder(message.announceOrder) ? message.announceOrder : undefined;
  if (position === undefined) return [...messages, message];
  const tail = messages.at(-1);
  if (
    tail &&
    typeof tail.createdAt === "string" &&
    typeof message.createdAt === "string" &&
    message.createdAt > tail.createdAt &&
    messages.some((row) => row.announceOrder === rawOrder)
  ) {
    return [...messages, message];
  }
  let at = messages.length;
  while (at > 0) {
    const previous = positionOf(messages[at - 1]);
    if (previous === undefined || comparePositions(previous, position) <= 0) break;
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
 * stamps a live session's rows: the first frame that announces a row
 * receives the next coordinate from one dense global counter, and every
 * later frame derived from that same row reuses it. Coordinates are seeded
 * from the host transcript when a session is created or opened so a restart
 * does not reuse a number. The identity map itself is process-local: it is
 * not restored across a process restart. An in-flight replay that carries a
 * durable coordinate binds that coordinate (and any causal anchor it
 * carries) to the row identity, replacing any provisional number this
 * process assigned before the replay arrived. A replay without a coordinate
 * cannot recover an old identity and is allocated a fresh coordinate after
 * the seed.
 *
 * Causal anchoring: a generation envelope carries `contextInputId` — the
 * identity (`message:<userMessageId>` for ordinary/steering input,
 * `tool:<parentToolCallId>` for a child's first generation, pointing at the
 * parent Task row's own stamp) of the input frozen for that generation. The
 * allocator resolves it against its identity map to that input's raw stamp
 * and binds the resolution as the row's `contextAnchor`. Resolution is
 * exact-once and write-once: repeated frames of one identity reuse the
 * stored stamp and anchor; an identity first stamped without an anchor
 * backfills it once when a later frame resolves one. An unresolvable
 * `contextInputId` throws — the new protocol has no fallback attribution,
 * and fabricating an anchor would silently misorder durable history.
 *
 * This is the single implementation; processes instantiate it (one allocator
 * per process, keyed internally by session id) rather than keeping their own.
 * See the single-writer invariant at the top of this module.
 */
const MAX_TRACKED_ROWS_PER_SESSION = 4096;

type StoredCoordinate = {
  order: number;
  /** Raw stamp of the consumed input this row's generation answered. */
  anchor?: number;
  /** True when the value came from a durable replay, not a local allocation. */
  durable: boolean;
  /**
   * True when `order` is a host effective coordinate (`canonicalCoord`)
   * restored by `hydrate` for a row that carries no raw announcement
   * stamp. Such a binding proves the identity exists and where it sits
   * effectively, but it is not the row's raw stamp: a replay or a fresh
   * announcement of that identity must not reuse it as a raw order.
   */
  effectiveOnly?: boolean;
};

type SessionAllocator = {
  next: number;
  /** True only after `seed` accepted a positive value for this session. */
  seeded: boolean;
  coordinates: Map<string, StoredCoordinate>;
  /**
   * Long-lived input anchors: identity → {source, resolved}. Two distinct
   * facts: `source` is the input row's own raw stamp (its announcement
   * order, reused when the row itself is re-announced after the short-lived
   * row cache evicts it), `resolved` is the context anchor a generation
   * that consumed this input binds (equal to `source` for live and
   * structured inputs; the seed frontier for an explicitly registered
   * legacy input — see `hydrate`). Unlike `coordinates` (the LRU row
   * cache, capped at `MAX_TRACKED_ROWS_PER_SESSION`) this registry is
   * never evicted, so a consumed input stays resolvable for the rest of
   * the session's in-process life however many rows follow it. Bounded
   * by the number of distinct consumed inputs, not generated rows.
   * `provisional` marks a frontier registration made from a page with no
   * era evidence either way (e.g. an open page holding only the input
   * row): it resolves, but `hasInput` reports false so the stamp
   * pipelines fetch the around-window once, where neighboring rows
   * confirm legacy (→ frontier, provisional cleared) or structured
   * (→ raw stamp) before the first generation binds.
   */
  anchors: Map<string, { source: number; resolved: number; provisional?: boolean }>;
  /**
   * Seed frontier (`announceSeed - 1`): the maximum effective coordinate
   * the host reported when this process seeded the session. It is the
   * resolved anchor only for inputs explicitly registered by `hydrate`
   * from rows that actually exist in history (see `hydrate`); it never
   * resolves an identity that was not registered.
   */
  seedFrontier: number;
};

export type AnnouncementAllocator = {
  /** Raise the next coordinate to at least `nextOrder`; never rewind. */
  seed(sessionId: string, nextOrder: number): void;
  /**
   * Return a copy of `envelope` carrying its stable coordinate. When the
   * envelope carries a `contextInputId`, the copy also carries the resolved
   * `contextAnchor` (except on user-input echoes, which never receive one).
   * Throws when `contextInputId` names an identity this allocator has not
   * stamped — see the module doc.
   */
  attach<T extends AgentEventEnvelope>(envelope: T): T;
  /**
   * Stamp one already-built message row (the headless host-runtime's
   * persistence exit, where rows are appended without an envelope first
   * frame). Identity keys follow the same rule as `attach`: a tool row keys
   * on its tool call id, any other row on its message id. A row that already
   * carries a positive coordinate is treated as a durable replay.
   *
   * `contextInputId`, when given, is resolved exactly as on the envelope
   * path and binds the row's `contextAnchor` (never on a user row). An
   * unresolvable id throws.
   *
   * Gate: for a session that was never seeded successfully, a row without
   * an existing positive coordinate is returned unstamped (unless it is
   * already known to the identity map, or carries an unresolvable
   * `contextInputId`, which throws). Stamping one from an unseeded counter
   * (starting at 1) would write a small reused number that host-core's
   * write-once rule then preserves and its max+1 fallback no longer sees —
   * a durable misorder. Leaving the coordinate absent lets host-core assign
   * max+1 at append time, which is correctly ordered. `attach` has no such
   * gate: Electron's envelope path keeps its existing semantics.
   */
  stampMessage(sessionId: string, message: UiMessage, contextInputId?: string): UiMessage;
  /** Exposed for focused tests and diagnostics only. */
  peek(sessionId: string, identity: string): number | undefined;
  /**
   * Whether `seed` ever accepted a positive value for this session. The
   * unseeded state is the sanctioned legacy entry (rows pass through
   * unstamped and host-core's append fallback orders them); callers that
   * catch a resolution failure use this to tell that entry apart from a
   * protocol failure on a seeded session, which must surface, not degrade.
   */
  isSeeded(sessionId: string): boolean;
  /**
   * Whether `contextInputId` currently resolves (long-lived anchor
   * registry or row cache). Callers use this to decide whether a
   * host lookup by id is needed before stamping; a false result on a
   * seeded session is a miss the lookup may cure, after which the
   * stamp still throws if the identity remains unknown.
   */
  hasInput(sessionId: string, contextInputId: string): boolean;
  /**
   * Restore durable identity mappings for a session after a process
   * restart, from rows previously served by the host. A bare `seed` only
   * raises the mint counter; it does not rebuild these mappings, so the
   * first generation after a restart that resumes an already-consumed
   * input (e.g. an internal continuation with no new user row) would name
   * a `contextInputId` this process never stamped. Eager hydration from
   * rows already in hand is best-effort; any input it misses is fetched
   * by id on demand (`ensureAnnouncementInputHydrated`) before the first
   * stamp that needs it, so no whole-history walk is required up front.
   *
   * Registration is per input and explicit: only user/tool rows that
   * actually exist in the hydrated rows register. An input with evidence
   * of structured attribution (a `contextAnchor` on the row itself, or
   * another row anchored at this input's raw stamp) resolves to its raw
   * stamp. A legacy input with no such evidence — every legacy row's
   * effective position is already fixed, so anchoring new output at its
   * raw stamp would sort above its own historical replies — resolves to
   * the seed frontier recorded by `seed`. A row with no raw stamp but a
   * host effective coordinate still registers its identity as
   * effective-only. Identity coordinates themselves always keep their
   * raw stamp; the resolved anchor is a separate fact. An identity that
   * was never registered stays unresolvable and throws — legacy history
   * is not a blanket authorization for unknown ids.
   */
  hydrate(
    sessionId: string,
    rows: readonly Pick<
      UiMessage,
      "id" | "role" | "toolCallId" | "announceOrder" | "contextAnchor" | "canonicalCoord"
    >[],
  ): void;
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

/** Whether an envelope announces a user input row (its own stamp is its anchor). */
function envelopeIsUserEcho(envelope: AgentEventEnvelope): boolean {
  const event = envelope.event;
  if (
    event.type === "message_start" ||
    event.type === "message_update" ||
    event.type === "message_end" ||
    event.type === "user_message_persisted"
  ) {
    return event.message?.role === "user";
  }
  return false;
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
      state = {
        next: 1,
        seeded: false,
        coordinates: new Map(),
        anchors: new Map(),
        seedFrontier: 0,
      };
      sessions.set(sessionId, state);
    }
    return state;
  };
  const remember = (state: SessionAllocator, identity: string, coordinate: StoredCoordinate) => {
    state.coordinates.delete(identity);
    state.coordinates.set(identity, coordinate);
    while (state.coordinates.size > maxTrackedRows) {
      const oldest = state.coordinates.keys().next().value;
      if (oldest === undefined) break;
      state.coordinates.delete(oldest);
    }
  };
  /**
   * Register (or upgrade a provisional registration of) an identity's own
   * raw stamp as its anchor. A non-provisional legacy-frontier resolution
   * is never overwritten: `source` tracks the raw stamp fact while
   * `resolved` keeps the frontier fact.
   */
  const registerRawAnchor = (state: SessionAllocator, identity: string, raw: number) => {
    const existing = state.anchors.get(identity);
    if (!existing || existing.provisional) {
      state.anchors.set(identity, { source: raw, resolved: raw });
    } else if (existing.source !== raw) {
      state.anchors.set(identity, { source: raw, resolved: existing.resolved });
    }
  };
  /**
   * Resolve a frozen-input identity to the anchor a consuming generation
   * binds. The new protocol has exactly one attribution fact and this
   * allocator is where it becomes a number, so an unknown identity is a
   * protocol failure, not a missing optional: throw with the offending id
   * and session. There is no frontier fallback for an identity that was
   * never registered — legacy history grants resolution only to inputs
   * `hydrate` explicitly registered from rows that exist, and only once
   * the hydrated evidence decides the era (a provisional registration
   * from an evidence-free page must be confirmed by an around-window
   * fetch before it may bind). Resolution reads the long-lived anchor
   * registry first (never evicted); a live row-cache hit registers
   * `{source: raw, resolved: raw}` so the identity stays resolvable
   * after the row cache evicts it. An effective-only coordinate with no
   * registered anchor never resolves to the frontier here: the frontier
   * is a restart-recovery fact recorded by `hydrate`, not a live guess.
   */
  const resolveAnchor = (state: SessionAllocator, sessionId: string, contextInputId: string): number => {
    const registered = state.anchors.get(contextInputId);
    if (registered !== undefined) {
      if (registered.provisional) {
        throw new Error(
          `announcement allocator: unconfirmed provisional contextInputId "${contextInputId}" for session "${sessionId}": hydrated page carried no era evidence; fetch the around-window before binding`,
        );
      }
      if (registered.resolved <= 0) {
        throw new Error(
          `announcement allocator: unresolvable contextInputId "${contextInputId}" for session "${sessionId}": registered anchor has no positive resolution`,
        );
      }
      return registered.resolved;
    }
    const coordinate = state.coordinates.get(contextInputId);
    if (!coordinate) {
      throw new Error(
        `announcement allocator: unresolvable contextInputId "${contextInputId}" for session "${sessionId}": no stamp minted for that input identity`,
      );
    }
    if (coordinate.effectiveOnly) {
      throw new Error(
        `announcement allocator: unresolvable contextInputId "${contextInputId}" for session "${sessionId}": effective-only identity has no registered legacy anchor`,
      );
    }
    const resolved = coordinate.order;
    if (resolved <= 0) {
      throw new Error(
        `announcement allocator: unresolvable contextInputId "${contextInputId}" for session "${sessionId}": effective-only identity before any seed frontier was recorded`,
      );
    }
    state.anchors.set(contextInputId, { source: coordinate.order, resolved });
    return resolved;
  };
  /** Resolve the coordinate for one row identity. `incomingOrder` /
   * `incomingAnchor` are durable-replay values when positive. Returns the
   * coordinate to carry; `keepIncoming` reports that the incoming order is
   * already the stored durable one. */
  const coordinateFor = (
    state: SessionAllocator,
    identity: string,
    incomingOrder: unknown,
    incomingAnchor?: number,
  ): { order: number; anchor?: number; keepIncoming: boolean } => {
    const existing = state.coordinates.get(identity);
    if (positiveOrder(incomingOrder)) {
      if (existing?.durable && !existing.effectiveOnly) {
        return { order: existing.order, anchor: existing.anchor, keepIncoming: false };
      }
      state.next = Math.max(state.next, incomingOrder + 1);
      const anchor = incomingAnchor ?? existing?.anchor;
      remember(state, identity, { order: incomingOrder, anchor, durable: true });
      registerRawAnchor(state, identity, incomingOrder);
      return { order: incomingOrder, anchor, keepIncoming: true };
    }
    if (existing !== undefined) {
      const anchor = existing.anchor ?? incomingAnchor;
      if (anchor !== existing.anchor) {
        remember(state, identity, {
          order: existing.order,
          anchor,
          durable: existing.durable,
          effectiveOnly: existing.effectiveOnly,
        });
      }
      return { order: existing.order, anchor, keepIncoming: false };
    }
    const registered = state.anchors.get(identity);
    if (registered !== undefined) {
      remember(state, identity, { order: registered.source, anchor: incomingAnchor, durable: false });
      return { order: registered.source, anchor: incomingAnchor, keepIncoming: false };
    }
    const order = state.next++;
    remember(state, identity, { order, anchor: incomingAnchor, durable: false });
    registerRawAnchor(state, identity, order);
    return { order, anchor: incomingAnchor, keepIncoming: false };
  };
  const incomingAnchorFor = (
    state: SessionAllocator,
    sessionId: string,
    contextInputId: string | undefined,
    carriedAnchor: unknown,
    isUserEcho: boolean,
  ): number | undefined => {
    let resolved: number | undefined;
    if (typeof contextInputId === "string" && contextInputId.trim()) {
      resolved = resolveAnchor(state, sessionId, contextInputId);
    } else if (positiveOrder(carriedAnchor)) {
      resolved = carriedAnchor;
    }
    return isUserEcho ? undefined : resolved;
  };
  return {
    seed(sessionId, nextOrder) {
      if (!positiveOrder(nextOrder)) return;
      const state = stateFor(sessionId);
      state.seeded = true;
      if (nextOrder > state.next) state.next = nextOrder;
      // Established row coordinates and anchors are kept either way
      // (write-once); a raising seed only moves the mint floor.
      if (nextOrder - 1 > state.seedFrontier) state.seedFrontier = nextOrder - 1;
    },
    attach(envelope) {
      const identity = envelopeRowIdentity(envelope);
      if (!identity) return envelope;
      const state = stateFor(envelope.sessionId);
      const userEcho = envelopeIsUserEcho(envelope);
      const incomingAnchor = incomingAnchorFor(
        state,
        envelope.sessionId,
        envelope.contextInputId,
        envelope.contextAnchor,
        userEcho,
      );
      const { order, anchor, keepIncoming } = coordinateFor(
        state,
        identity,
        envelope.announceOrder,
        incomingAnchor,
      );
      const nextAnnounceOrder = keepIncoming ? envelope.announceOrder : order;
      const nextContextAnchor = userEcho ? undefined : anchor;
      if (
        nextAnnounceOrder === envelope.announceOrder &&
        nextContextAnchor === envelope.contextAnchor
      ) {
        return envelope;
      }
      return { ...envelope, announceOrder: nextAnnounceOrder, contextAnchor: nextContextAnchor };
    },
    stampMessage(sessionId, message, contextInputId) {
      const identity = announcementMessageKey(message);
      if (!identity) return message;
      const state = stateFor(sessionId);
      const userRow = message.role === "user";
      const incomingAnchor = incomingAnchorFor(
        state,
        sessionId,
        contextInputId,
        message.contextAnchor,
        userRow,
      );
      // Unseeded gate (see the type doc): never mint a coordinate from a
      // counter that was not seeded from the durable max. A row already
      // known to the identity map (bound earlier this process) still stamps
      // from its stored coordinate.
      if (!state.seeded && !positiveOrder(message.announceOrder)) {
        const existing = state.coordinates.get(identity);
        if (!existing && !state.anchors.has(identity)) return message;
      }
      const { order, anchor, keepIncoming } = coordinateFor(
        state,
        identity,
        message.announceOrder,
        incomingAnchor,
      );
      const nextAnnounceOrder = keepIncoming ? message.announceOrder : order;
      const nextContextAnchor = userRow ? undefined : anchor;
      if (
        nextAnnounceOrder === message.announceOrder &&
        nextContextAnchor === message.contextAnchor
      ) {
        return message;
      }
      return { ...message, announceOrder: nextAnnounceOrder, contextAnchor: nextContextAnchor };
    },
    peek(sessionId, identity) {
      return sessions.get(sessionId)?.coordinates.get(identity)?.order;
    },
    isSeeded(sessionId) {
      return sessions.get(sessionId)?.seeded ?? false;
    },
    hasInput(sessionId, contextInputId) {
      const state = sessions.get(sessionId);
      if (!state) return false;
      const registered = state.anchors.get(contextInputId);
      if (registered) return !registered.provisional;
      const coordinate = state.coordinates.get(contextInputId);
      return coordinate !== undefined && !coordinate.effectiveOnly;
    },
    hydrate(sessionId, rows) {
      if (!rows.length) return;
      const state = stateFor(sessionId);
      // Era evidence is judged over the union of this page and what the
      // allocator already knows, never over a single fetched page alone:
      // a partial page (an open page, a 1-row window) that happens not to
      // contain an input's anchored reply must not misclassify a live
      // structured input as legacy (that misclassification minted the
      // frontier anchor 10 for a steer echo stamped 8 in the window E2E).
      //
      // Evidence, per input identity I with raw stamp R (or effective
      // coordinate E when it has no raw stamp):
      //  - structured: I's own row carries a contextAnchor, or some row
      //    (in this page, or already registered) is anchored at R, or the
      //    allocator already holds I at raw resolution. Resolves to R.
      //  - legacy: the comparable row set contains successor rows of I
      //    (raw/effective position after I) and none of them anchors at
      //    R, and no row in the set anchors anywhere (an anchorless
      //    successor sequence is the legacy era's shape; a set that
      //    contains ANY contextAnchor is a structured-era set, so an
      //    unanchored input in it is merely not-yet-replied-to, not
      //    legacy). Resolves to the seed frontier.
      //  - provisional: neither — the page holds I but no successor (and
      //    no known successor) that decides the era. Registers
      //    resolved=frontier with provisional=true: `hasInput` reports
      //    false so the stamp pipelines fetch the around-window once,
      //    where the successor rows confirm legacy (provisional cleared,
      //    frontier kept) or structured (upgraded to R). A provisional
      //    registration never binds a generation (`resolveAnchor` throws).
      // Effective-only inputs (no raw stamp) register their identity
      // explicitly from the rows that exist; with successor evidence
      // they resolve at the frontier, without it they are provisional.
      const pageAnchoredStamps = new Set<number>();
      let pageHasAnyAnchor = false;
      for (const row of rows) {
        if (positiveOrder(row.contextAnchor)) {
          pageHasAnyAnchor = true;
          pageAnchoredStamps.add(row.contextAnchor);
        }
      }
      const knownAnchoredStamps = new Set<number>();
      let knownHasAnyAnchor = pageHasAnyAnchor;
      for (const reg of state.anchors.values()) {
        if (reg.resolved > 0) knownAnchoredStamps.add(reg.resolved);
        if (!reg.provisional && reg.resolved !== reg.source) knownHasAnyAnchor = true;
      }
      for (const coord of state.coordinates.values()) {
        if (positiveOrder(coord.anchor)) {
          knownHasAnyAnchor = true;
          knownAnchoredStamps.add(coord.anchor);
        }
      }
      const hasAnyAnchor = pageHasAnyAnchor || knownHasAnyAnchor;
      const anchoredStamps = new Set([...pageAnchoredStamps, ...knownAnchoredStamps]);
      // Position of every known row, for successor evidence.
      const positionOfRow = (
        row: Pick<UiMessage, "announceOrder" | "canonicalCoord" | "contextAnchor">,
      ): number | undefined =>
        positiveOrder(row.announceOrder)
          ? row.announceOrder
          : positiveOrder(row.canonicalCoord)
            ? row.canonicalCoord
            : undefined;
      const knownPositions: number[] = [];
      for (const coord of state.coordinates.values()) knownPositions.push(coord.order);
      for (const reg of state.anchors.values()) knownPositions.push(reg.source);
      for (const row of rows) {
        const pos = positionOfRow(row);
        if (pos !== undefined) knownPositions.push(pos);
      }
      for (const row of rows) {
        const identity =
          row.role === "tool" && row.toolCallId
            ? `tool:${row.toolCallId}`
            : row.id
              ? `message:${row.id}`
              : undefined;
        if (!identity) continue;
        const raw = positiveOrder(row.announceOrder) ? row.announceOrder : undefined;
        const effective = positiveOrder(row.canonicalCoord) ? row.canonicalCoord : undefined;
        if (raw === undefined && effective === undefined) continue;
        const source = raw ?? effective!;
        const rowPos = positionOfRow(row) ?? source;
        // Coordinate restore never downgrades a raw durable/live binding.
        const existingCoord = state.coordinates.get(identity);
        const existingRaw =
          existingCoord && !existingCoord.effectiveOnly ? existingCoord.order : undefined;
        if (raw === undefined && existingRaw !== undefined) {
          // effective-only restore over a known raw stamp: keep raw fact.
        } else if (
          !(existingCoord?.durable && !existingCoord.effectiveOnly && raw !== undefined && existingCoord.order !== raw)
        ) {
          remember(state, identity, {
            order: source,
            anchor: positiveOrder(row.contextAnchor) ? row.contextAnchor : existingCoord?.anchor,
            durable: true,
            effectiveOnly: raw === undefined,
          });
        }
        if (row.role !== "user" && row.role !== "tool") continue;
        const existingAnchor = state.anchors.get(identity);
        // Non-provisional registrations are never downgraded; a live raw
        // registration (resolved == source == raw) is already decisive.
        if (existingAnchor && !existingAnchor.provisional) {
          if (raw !== undefined && existingAnchor.source !== raw) {
            state.anchors.set(identity, { source: raw, resolved: existingAnchor.resolved });
          }
          continue;
        }
        if (raw !== undefined && positiveOrder(row.contextAnchor)) {
          // The input row itself is a generated (tool) row carrying its
          // own anchor: its era is structured; its own stamp is its anchor.
          state.anchors.set(identity, { source: raw, resolved: raw });
          continue;
        }
        if (raw !== undefined && anchoredStamps.has(raw)) {
          state.anchors.set(identity, { source: raw, resolved: raw });
          continue;
        }
        // Whole comparable set is anchorless legacy-era evidence when it
        // contains a generation row at all: every input in it resolves at
        // the frontier (its replies occupy fixed effective slots).
        if (
          !hasAnyAnchor &&
          rows.some((r) => r.role !== "user" && r.role !== "system")
        ) {
          state.anchors.set(identity, { source, resolved: state.seedFrontier });
          continue;
        }
        // First generation successor (assistant/tool) in the comparable
        // page set, by position. An anchorless first generation successor
        // is legacy-era evidence for THIS input (its reply exists and was
        // written without attribution) even in a mixed-history session;
        // an anchored successor aimed at another input proves the
        // structured era, so this input's own reply is simply not in the
        // page — provisional, never a frontier guess.
        let firstGenSuccessor: (typeof rows)[number] | undefined;
        let firstGenPos = Number.POSITIVE_INFINITY;
        for (const cand of rows) {
          if (cand.role === "user" || cand.role === "system") continue;
          const candPos = positionOfRow(cand);
          if (candPos === undefined || candPos <= rowPos || candPos >= firstGenPos) continue;
          firstGenPos = candPos;
          firstGenSuccessor = cand;
        }
        if (firstGenSuccessor && !positiveOrder(firstGenSuccessor.contextAnchor)) {
          state.anchors.set(identity, { source, resolved: state.seedFrontier });
          continue;
        }
        if (firstGenSuccessor) {
          // Structured-era successor anchored elsewhere: provisional
          // until an around-window shows this input's anchored reply.
          state.anchors.set(identity, {
            source: raw ?? source,
            resolved: state.seedFrontier,
            provisional: true,
          });
          continue;
        }
        // No successor evidence either way: provisional only.
        state.anchors.set(identity, {
          source: raw ?? source,
          resolved: state.seedFrontier,
          provisional: true,
        });
      }
    },
  };
}

export type AnnouncementHydrateRow = Pick<
  UiMessage,
  "id" | "role" | "toolCallId" | "announceOrder" | "contextAnchor" | "canonicalCoord"
>;

/**
 * Page shape a caller needs when it looks one history row up by id:
 * the around-window `session.get` answer narrowed to the fields
 * `hydrate` consumes.
 */
export type AnnouncementLookupPage = {
  messages?: readonly AnnouncementHydrateRow[];
};

/**
 * Resolve one consumed-input identity on demand: when the allocator
 * cannot resolve `contextInputId`, read the bounded host window around
 * the row with that id (`session.get` with `messageAround`) and
 * `hydrate` from it, so only the one input the generation actually
 * consumed is fetched — never a whole-history scan on the open path.
 * Returns true when the identity resolves afterwards. A lookup error
 * propagates to the caller; an identity that still does not resolve is
 * left for the stamp itself to throw on.
 */
export async function ensureAnnouncementInputHydrated(
  allocator: AnnouncementAllocator,
  sessionId: string,
  contextInputId: string,
  readAround: (messageId: string) => Promise<AnnouncementLookupPage>,
): Promise<boolean> {
  if (allocator.hasInput(sessionId, contextInputId)) return true;
  const prefix = "message:";
  const toolPrefix = "tool:";
  const rowId = contextInputId.startsWith(prefix)
    ? contextInputId.slice(prefix.length)
    : contextInputId.startsWith(toolPrefix)
      ? contextInputId.slice(toolPrefix.length)
      : undefined;
  if (!rowId) return false;
  const page = await readAround(rowId);
  allocator.hydrate(sessionId, page.messages ?? []);
  return allocator.hasInput(sessionId, contextInputId);
}

/** One allocator per process, shared by all sidecars and sessions. */
export const announcementAllocator = createAnnouncementAllocator();
