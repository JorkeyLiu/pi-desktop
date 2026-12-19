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
 * The host serves each row's effective canonical coordinate
 * (`canonicalCoord`: stored announceOrder remapped into effective currency
 * on a mixed legacy/stamped line, else first-occurrence physical index+1).
 * When a row carries `canonicalCoord` it is the ordering key — raw
 * `announceOrder` values from different runs of a mixed line are not
 * comparable, and sorting by them would undo the host's order. Rows
 * without `canonicalCoord` (live rows, builders with no physical index)
 * fall back to `announceOrder`, then to the window-local index, exactly
 * as before.
 *
 * Two documented deviations keep a mixed window from being misread as a
 * complete coordinate:
 *
 * - {@link sortMessagesByAnnouncementOrder} sorts only when every row
 *   carries a coordinate in the key above; a window with any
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
/**
 * The ordering key of one row: its host-served effective coordinate when
 * present, else its stored announceOrder, else undefined (coordinateless).
 * A present canonicalCoord is already in effective currency, so it is used
 * verbatim even when the raw stamp disagrees.
 */
function orderKeyOf(
  message: Pick<UiMessage, "announceOrder" | "canonicalCoord">,
): number | undefined {
  if (positiveOrder(message.canonicalCoord)) return message.canonicalCoord;
  return positiveOrder(message.announceOrder) ? message.announceOrder : undefined;
}

export function compareMessagesByAnnouncementOrder(
  left: Pick<UiMessage, "announceOrder" | "canonicalCoord">,
  right: Pick<UiMessage, "announceOrder" | "canonicalCoord">,
  leftIndex: number,
  rightIndex: number,
): number {
  const leftOrder = orderKeyOf(left) ?? leftIndex + 1;
  const rightOrder = orderKeyOf(right) ?? rightIndex + 1;
  return leftOrder - rightOrder || leftIndex - rightIndex;
}

/** Order a window by the shared coordinate; a mixed window is kept verbatim. */
export function sortMessagesByAnnouncementOrder<T extends UiMessage>(
  messages: readonly T[],
): T[] {
  if (messages.length < 2) return [...messages];
  if (messages.some((message) => orderKeyOf(message) === undefined)) {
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
 * Keys are effective coordinates (`canonicalCoord` when the host served
 * one, else the stored stamp), so a live seeded row lands past a remapped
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
  const order = orderKeyOf(message);
  const rawOrder = positiveOrder(message.announceOrder) ? message.announceOrder : undefined;
  if (order === undefined) return [...messages, message];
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
    const previous = orderKeyOf(messages[at - 1]);
    if (previous === undefined || previous <= order) break;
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
 *
 * Turn-atomic minting: coordinates order rows by turn/context sequence, not
 * by first-frame arrival. When a row identity first appears on an envelope
 * carrying a `turnId`, the allocator reserves one contiguous segment for
 * that (session, turnId) — `base = next`, `next += RANGE` — and mints the
 * turn's rows from inside it (`base`, `base + 1`, ...). A segment is one
 * context generation of a durable turn, not the whole durable turn: the
 * desktop runtime keeps one turnId for an entire prompt run, across the
 * several assistant generations that run inside it, and steering delivered
 * at a turn boundary starts a new generation under that same turnId. A
 * steering user row sent while that turn is generating is exempt from the
 * segment: it mints from the global counter, which the reservation has
 * already pushed past the turn's whole segment, so the steering row sorts
 * after every row of the generation that was running when it was sent
 * (including tool rows whose first frame arrives after the steering row
 * was sent). When the first assistant generation after that delivery
 * starts (a `message_start` for a previously unseen assistant identity)
 * while the turn's steering-pending flag is set, the segment rolls: the
 * old segment is retired and a fresh one is reserved at the global tail —
 * past every steering coordinate minted meanwhile — and the flag clears.
 * Rows already stamped keep their coordinates (write-once), and later
 * frames of pre-delivery rows still reuse them. Ordinary prompt rows
 * minted without a turnId stay on the global counter and land between the
 * previous turn's segment and the next one. Overflow (a generation
 * announcing more rows than the range) reserves a continuation segment at
 * the global tail; see `segmentFor` for the degraded ordering that accepts.
 */
const MAX_TRACKED_ROWS_PER_SESSION = 4096;

/**
 * Coordinates reserved per (session, turnId) on the turn's first frame.
 *
 * Sizing: one model turn announces its assistant message(s) plus one row
 * per tool call — normally a handful, dozens in extreme parallel fan-out —
 * so 1024 leaves more than an order of magnitude of headroom while keeping
 * overflow (and its degraded ordering) a tool-heavy-turn residual.
 *
 * The unused tail of most segments is harmless: coordinates are only ever
 * compared relatively (renderer sort/insert, host canonical rank), never
 * used as dense array positions, and `seed(max + 1)` still holds because
 * the seed raises `next` past every stored stamp, gaps included. Numeric
 * inflation is bounded at 1024 per turn; exhausting the safe-integer range
 * would take ~8.8e12 turns.
 */
export const ANNOUNCEMENT_TURN_SEGMENT_RANGE = 1024;

/**
 * Turn segments tracked per session. Segments are not deleted when a turn
 * ends, so eviction is not about concurrent turns: a segment is evicted
 * once at least this many segment reservations (new turns or overflow
 * continuations) have happened since its turn last announced a frame (a
 * new-row mint or a later frame of a known row refreshes it). An evicted
 * turn that later announces a new row reserves a fresh segment at the
 * global tail, so that row can sort past a steering coordinate minted in
 * between — the same degradation class as segment overflow.
 */
const MAX_TRACKED_TURN_SEGMENTS_PER_SESSION = 64;

type TurnSegment = {
  /** Next coordinate to mint inside this segment. */
  cursor: number;
  /** Exclusive segment end (`base + ANNOUNCEMENT_TURN_SEGMENT_RANGE`). */
  end: number;
};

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
  /** Reserved turn segments by turnId, in first-frame (then use) order. */
  turnSegments: Map<string, TurnSegment>;
  /**
   * Turns whose segment must roll at the next generation start of the
   * steered party, keyed `${turnId}\0${party}` where party is the envelope's
   * `parentToolCallId` (or nested equivalent) — "" for the main session.
   * Child rows are attributed to the spawning parent turn, so the segment
   * key alone cannot tell a child's delivery from the parent's own next
   * generation; the party scope keeps each party's roll for its own first
   * post-delivery generation. Set when a steering row for that party is
   * first stamped; cleared by the roll itself, by a raising seed retiring
   * the turn's segment (see `seed`), and never by a no-op seed.
   */
  steeringPending: Set<string>;
  /**
   * Assistant identities already observed at a generation start, so a
   * repeated `message_start` for one generation cannot roll twice. The
   * stamped-coordinate map is the primary record on the `attach` path; this
   * bounded set is what the `noteAssistantGenerationStart` path (whose rows
   * are stamped later, at append) dedupes against.
   */
  notedGenerationStarts: Set<string>;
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
   *
   * When `turnId` is given, a new row of that turn mints from the turn's
   * reserved segment instead of the global counter — except a steering user
   * row (`role: "user"`, `steering: true`), which always mints globally so
   * it sorts after the generation it steered. Stamping a steering row also
   * marks that (turn, party) steering-pending; the segment rolls at the
   * party's next assistant generation start (observed via `attach` on the
   * envelope path, or `noteAssistantGenerationStart` where rows are only
   * stamped at append). Omitting `turnId` keeps the global mint, which is
   * the ordinary prompt-row position.
   */
  stampMessage(sessionId: string, message: UiMessage, turnId?: string): UiMessage;
  /**
   * Observe an assistant generation start (a `message_start` frame for a
   * new assistant identity) without stamping a row. This is the same single
   * trigger `attach` runs internally for such frames; it exists for the
   * headless host-runtime, whose persistence exit stamps rows only at
   * append (`stampMessage` at message_end) and therefore cannot see the
   * start frame through the stamping path — its event pipeline sees every
   * envelope and reports the start here instead. Semantics are identical
   * to the `attach` trigger: pending + previously unseen identity rolls
   * the turn's segment (retire + reserve at the global tail) and clears
   * the flag; anything else is a no-op. `party` is the envelope's
   * `parentToolCallId` (or nested equivalent), "" for the main session.
   * `identity` is the row identity the caller observed (`message:<id>`);
   * omit it only when the caller cannot name the generation, accepting
   * that a repeated start frame for the same generation may roll again.
   */
  noteAssistantGenerationStart(
    sessionId: string,
    turnId: string,
    identity?: string,
    party?: string,
  ): void;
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

/** A steering user row: accepted input to a running turn, not part of it. */
function isSteeringUserMessage(message: UiMessage | undefined): boolean {
  return message?.role === "user" && message.steering === true;
}

/**
 * Whether an envelope announces a steering user row (synthetic steer frames
 * are message_start/end carrying the user message). Detection reads only the
 * message's role/steering fields — never tool names or text — and covers the
 * child side too: a delegate's steering row carries `steering: true` on its
 * message alongside the envelope's `parentToolCallId`.
 */
function envelopeIsSteeringUser(envelope: AgentEventEnvelope): boolean {
  const event = envelope.event;
  if (
    event.type === "message_start" ||
    event.type === "message_update" ||
    event.type === "message_end" ||
    event.type === "user_message_persisted"
  ) {
    return isSteeringUserMessage(event.message);
  }
  return false;
}

/** Trimmed non-empty turn id, or undefined when the frame carries none. */
function segmentTurnId(turnId: string | undefined): string | undefined {
  const trimmed = typeof turnId === "string" ? turnId.trim() : "";
  return trimmed ? trimmed : undefined;
}

/**
 * The party a frame belongs to for steering-pending scoping: the parent
 * tool call that owns a delegate's rows (its nested equivalent for deeper
 * delegates), or "" for the main session. Child rows carry the spawning
 * parent turn as their turnId, so this is what separates a child's
 * delivery from the parent's own next generation under one segment.
 */
function partyKeyOf(parentToolCallId: unknown, nestedParentToolCallId: unknown): string {
  const parent = typeof parentToolCallId === "string" ? parentToolCallId.trim() : "";
  if (parent) return parent;
  return typeof nestedParentToolCallId === "string" ? nestedParentToolCallId.trim() : "";
}

function pendingKey(turnId: string, party: string): string {
  return `${turnId}\u0000${party}`;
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
        turnSegments: new Map(),
        steeringPending: new Set(),
        notedGenerationStarts: new Set(),
      };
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
  /**
   * The live segment for one turn, reserving it at the global tail on the
   * turn's first mint. Segments are allocated in first-frame order, so
   * interleaved main/child turns get disjoint segments that never interfere.
   *
   * Overflow semantics: a turn announcing more rows than the range reserves
   * a continuation segment at the then-current global tail. Coordinates in
   * the continuation can therefore sort after a steering row minted from
   * the global counter in between — the tail tool rows of an extremely
   * tool-heavy turn may land in the next turn's region. That residual is
   * accepted: it needs more than ANNOUNCEMENT_TURN_SEGMENT_RANGE rows in
   * one turn before the steering row, and no smaller-range trade-off
   * removes it without unbounded reservation.
   *
   * The map is bounded: an evicted turn that announces a new row later
   * simply reserves a fresh segment at the tail (the same degradation).
   * Eviction eligibility is counted in reservations since the turn last
   * announced any frame — see MAX_TRACKED_TURN_SEGMENTS_PER_SESSION.
   */
  const segmentFor = (state: SessionAllocator, turnId: string): TurnSegment => {
    const existing = state.turnSegments.get(turnId);
    if (existing && existing.cursor < existing.end) {
      // Refresh use order so eviction drops the longest-idle segment.
      state.turnSegments.delete(turnId);
      state.turnSegments.set(turnId, existing);
      return existing;
    }
    if (existing) state.turnSegments.delete(turnId);
    const base = state.next;
    state.next += ANNOUNCEMENT_TURN_SEGMENT_RANGE;
    const segment: TurnSegment = { cursor: base, end: base + ANNOUNCEMENT_TURN_SEGMENT_RANGE };
    state.turnSegments.set(turnId, segment);
    while (state.turnSegments.size > MAX_TRACKED_TURN_SEGMENTS_PER_SESSION) {
      const oldest = state.turnSegments.keys().next().value;
      if (oldest === undefined) break;
      state.turnSegments.delete(oldest);
    }
    return segment;
  };
  /**
   * The single segment-roll trigger: an assistant generation start for a
   * previously unseen identity, observed while its (turn, party) is
   * steering-pending. Both entry surfaces funnel here — `attach` calls it
   * for `message_start`/assistant envelopes before minting, and
   * `noteAssistantGenerationStart` calls it for callers (the headless
   * pipeline) that see the start frame but stamp rows only at append — so
   * the precondition and the roll are defined exactly once.
   *
   * The roll retires the turn's live segment and eagerly reserves a fresh
   * one at the global tail via `segmentFor`. Eager reservation matters on
   * the append path: a steering row stamped during the new generation must
   * mint globally past the whole fresh segment, and rows of the new
   * generation stamped later (at append) must land inside it. On the
   * `attach` path the same reservation precedes the mint in the same call.
   * A generation start for an already-observed identity (a later frame or a
   * replay of a pre-delivery row) never rolls: established rows keep their
   * segment and coordinate.
   * Residual (shared segment): a roll retires the whole turn segment, so another party's not-yet-stamped first frame under the same turnId lands in the fresh segment (narrow window when parties are steered in succession).
   * Residual (retry): a failure retry reusing an old identity via `message_update` never rolls; the pending flag is consumed only at the next brand-new generation.
   */
  const observeAssistantGenerationStart = (
    state: SessionAllocator,
    turnId: string,
    party: string,
    identity: string | undefined,
  ): void => {
    if (identity !== undefined) {
      const alreadyObserved =
        state.coordinates.has(identity) || state.notedGenerationStarts.has(identity);
      if (alreadyObserved) return;
      state.notedGenerationStarts.add(identity);
      while (state.notedGenerationStarts.size > maxTrackedRows) {
        const oldest = state.notedGenerationStarts.values().next().value;
        if (oldest === undefined) break;
        state.notedGenerationStarts.delete(oldest);
      }
    }
    if (!state.steeringPending.delete(pendingKey(turnId, party))) return;
    state.turnSegments.delete(turnId);
    segmentFor(state, turnId);
  };
  /** Resolve the coordinate for one row identity. `incoming` is a durable
   * replay value when positive. `turnId` is the row's turn segment key when
   * the caller resolved one (undefined = global mint: no turnId, or a
   * steering user row exempt from its turn's segment). Returns the
   * coordinate to carry. */
  const coordinateFor = (
    state: SessionAllocator,
    identity: string,
    incoming: unknown,
    turnId?: string,
  ): { order: number; keepIncoming: boolean } => {
    const existing = state.coordinates.get(identity);
    if (positiveOrder(incoming)) {
      // A durable replay wins over a provisional number this process handed
      // out before the replay arrived; once a row is known to be durable its
      // first coordinate stays write-once.
      if (existing?.durable) return { order: existing.order, keepIncoming: false };
      state.next = Math.max(state.next, incoming + 1);
      if (turnId) {
        // Keep the segment cursor from reissuing this durable value to a
        // later new row of the same turn.
        const segment = state.turnSegments.get(turnId);
        if (segment && incoming >= segment.cursor && incoming < segment.end) {
          segment.cursor = incoming + 1;
        }
      }
      remember(state, identity, incoming, true);
      return { order: incoming, keepIncoming: true };
    }
    if (existing !== undefined) {
      if (turnId) {
        // A later frame of a known row is turn activity: refresh the
        // segment's eviction recency without reserving anything new.
        const segment = state.turnSegments.get(turnId);
        if (segment) {
          state.turnSegments.delete(turnId);
          state.turnSegments.set(turnId, segment);
        }
      }
      return { order: existing.order, keepIncoming: false };
    }
    let order: number;
    if (turnId) {
      order = segmentFor(state, turnId).cursor++;
    } else {
      order = state.next++;
    }
    remember(state, identity, order, false);
    return { order, keepIncoming: false };
  };
  return {
    seed(sessionId, nextOrder) {
      if (!positiveOrder(nextOrder)) return;
      const state = stateFor(sessionId);
      state.seeded = true;
      if (nextOrder <= state.next) {
        // No-op seed: the durable max lags coordinates this process already
        // minted (single-writer normal state). Callers seed on paths with
        // no active-turn guard — every sessionGet host read in Electron
        // main, and host-runtime startTurn before its active-turn check —
        // so this fires mid-generation. Clearing segments here would push
        // the active turn's later rows past an already-minted steering
        // coordinate and break turn-atomic ordering. Keep every segment —
        // and every steering-pending flag with it, so the roll still fires
        // at the party's next generation start.
        // (The boundary nextOrder === state.next raises nothing and is a
        // no-op by the same rule.)
        return;
      }
      state.next = nextOrder;
      // Raising seed (restart/reopen ahead of this process): retire the
      // segments lying entirely behind the new floor — their turns' new
      // rows reserve a fresh segment at the seeded counter instead of
      // resuming a stale cursor below durable coordinates. A segment
      // extending past the seed value is kept (defensive: under the
      // allocator invariant next >= every segment end, so a raising seed
      // exceeds all ends and this retains nothing; if that invariant ever
      // changes, a covering segment keeps its turn-atomic guarantee).
      // Established row coordinates are kept either way (write-once).
      for (const [turnId, segment] of state.turnSegments) {
        if (segment.end <= nextOrder) state.turnSegments.delete(turnId);
      }
      // Pending-roll flags retire with their turn's segment: the fresh
      // segment the turn reserves at the seeded counter already sorts past
      // every steering coordinate minted before the seed (a raising seed
      // exceeds the old counter, hence every minted coordinate), so no
      // second reservation is owed at the next generation start. A flag
      // whose segment survives the seed (end past the new floor) is kept.
      for (const key of [...state.steeringPending]) {
        const turnId = key.slice(0, key.indexOf("\u0000"));
        if (!state.turnSegments.has(turnId)) state.steeringPending.delete(key);
      }
    },
    attach(envelope) {
      const identity = envelopeRowIdentity(envelope);
      if (!identity) return envelope;
      const state = stateFor(envelope.sessionId);
      // Steering user rows (main or child) are exempt from the turn segment
      // even when they carry the running turn's id: the global mint lands
      // past the whole reservation. Rows without a turnId mint globally.
      const steering = envelopeIsSteeringUser(envelope);
      const turnId = steering ? undefined : segmentTurnId(envelope.turnId);
      const party = partyKeyOf(envelope.parentToolCallId, envelope.nestedParentToolCallId);
      // The roll trigger, envelope path: a fresh assistant `message_start`
      // is a new generation of its party. It runs before minting so this
      // row lands in the rolled segment; a known identity never rolls.
      if (
        !steering &&
        turnId &&
        envelope.event.type === "message_start" &&
        envelope.event.message?.role === "assistant"
      ) {
        observeAssistantGenerationStart(state, turnId, party, identity);
      }
      const firstSight = !state.coordinates.has(identity);
      const { order, keepIncoming } = coordinateFor(state, identity, envelope.announceOrder, turnId);
      // First stamp of a steering row arms the roll for its (turn, party).
      // The exemption above discards the segment key for the mint itself;
      // the pending flag is keyed by the turn the envelope carried, before
      // that exemption. Later frames of the same steering row (already in
      // the identity map) must not re-arm after the roll consumed it.
      if (firstSight && steering) {
        const steeringTurnId = segmentTurnId(envelope.turnId);
        if (steeringTurnId) state.steeringPending.add(pendingKey(steeringTurnId, party));
      }
      return keepIncoming ? envelope : { ...envelope, announceOrder: order };
    },
    stampMessage(sessionId, message, turnId) {
      const identity = announcementMessageKey(message);
      if (!identity) return message;
      const state = stateFor(sessionId);
      // Unseeded gate (see the type doc): never mint a coordinate from a
      // counter that was not seeded from the durable max.
      if (!state.seeded && !positiveOrder(message.announceOrder)) return message;
      const steering = isSteeringUserMessage(message);
      const rowTurnId = steering ? undefined : segmentTurnId(turnId);
      const firstSight = !state.coordinates.has(identity);
      const { order, keepIncoming } = coordinateFor(state, identity, message.announceOrder, rowTurnId);
      // Same pending arming as the envelope path: first stamp of a steering
      // row marks its (turn, party) pending. This path cannot observe
      // generation starts (rows arrive completed), so it never rolls here;
      // the roll is observed via `noteAssistantGenerationStart`.
      if (firstSight && steering) {
        const steeringTurnId = segmentTurnId(turnId);
        if (steeringTurnId) {
          state.steeringPending.add(
            pendingKey(
              steeringTurnId,
              partyKeyOf(message.parentToolCallId, message.nestedParentToolCallId),
            ),
          );
        }
      }
      return keepIncoming ? message : { ...message, announceOrder: order };
    },
    noteAssistantGenerationStart(sessionId, turnId, identity, party) {
      const key = segmentTurnId(turnId);
      if (!key) return;
      const state = stateFor(sessionId);
      observeAssistantGenerationStart(
        state,
        key,
        typeof party === "string" ? party.trim() : "",
        identity,
      );
    },
    peek(sessionId, identity) {
      return sessions.get(sessionId)?.coordinates.get(identity)?.order;
    },
  };
}

/** One allocator per process, shared by all sidecars and sessions. */
export const announcementAllocator = createAnnouncementAllocator();
