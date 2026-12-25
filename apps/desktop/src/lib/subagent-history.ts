import type {
  SessionDetail,
  SessionHistoryRun,
  SessionHistoryScope,
  UiMessage,
} from "@pi-desktop/shared";
import {
  delegationHistoryScope,
  isProjectedChildMessage,
  preserveAnnounceOrder,
  sortMessagesByAnnouncementOrder,
} from "@pi-desktop/shared";
import { dedupeSessionMessages, orderRowsByLiveAnnouncement, upsertLiveSessionMessage } from "./session-transcript";
import { subagentChainCallIds } from "./subagent-chain";
import { delegationIdForMessage } from "./subagent-panel";
import { isDelegationStartTool } from "./tool-display";
import { mergePageWindow, type PageWindowPage } from "./page-window";
import { preservePlanHistory } from "./plan-history";
import {
  getSessionMessageSnapshot,
  peekSessionMessageSnapshot,
  registerSessionMessageReplacements,
  type MessagePositions,
  type SessionMessageSnapshot,
} from "./session-transcript-updates";
import { buildSubagentTranscript, type SubagentTranscript } from "./subagent-transcript";
import {
  incrementalSubagentChainCallIds,
  type SubagentChainCache,
} from "./subagent-index-incremental";
import { sameChainFacts } from "./subagent-chain-facts";
import { detailsDelegationIdOf } from "./assistant-turns";
import type { SubagentOutcome } from "./subagent-topology";

/**
 * One delegate's conversation, read from its own scoped history page instead
 * of from the parent transcript window.
 *
 * The parent's history budget covers its own top-level rows only, so a delegate
 * tab cannot reconstruct its conversation from whatever happens to sit inside
 * the main page: the task chain may be older than the window, and its child
 * rows were never in it. A delegation-scoped read answers with the child rows
 * of every connected `Task` call plus the root `Task` records that identify the
 * chain, and the reader caches one of those per session and chain.
 *
 * Identity is the canonical chain id the backend echoes, never a card label or
 * a tab position: an older call id resolves to the same chain, and the entry
 * keeps the identities it was addressed by as aliases so a relocated panel
 * still finds it. `Task(resume …)` rows that arrive live are resolved onto the
 * same entry, so a continuation never strands the tab that already held the
 * chain.
 *
 * The cached page owns the chain's rows: durable pages and the live rows the
 * parent's event stream produced are both written into the entry, so replacing,
 * reducing, or removing the main transcript window cannot take a delegate's
 * conversation away. Rendering may merge the live tail again (an update that
 * lands between two publications), but the entry, not the parent viewport, is
 * the source of truth.
 */

export type SubagentHistoryStatus = "loading" | "ready" | "empty" | "error";

/** Scoped pages a session keeps before the least recently read one is dropped. */
export const SUBAGENT_HISTORY_LIMIT = 12;
/**
 * Selected child rows one local scoped page reads. Initial, latest, older and
 * newer reads all use the same row policy: the store asks for
 * `SUBAGENT_HISTORY_PAGE_SIZE` rows per read, so a chain of that many rows
 * needs one read instead of one read per hundred rows. The live tail keeps its
 * own smaller cap below.
 */
export const SUBAGENT_HISTORY_PAGE_SIZE = 500;
export const SUBAGENT_HISTORY_CONTENT_LIMIT = 64 * 1024;
/**
 * Live rows one chain may hold past its reading window. Live rows are the
 * parent's publication tail, not a physical page: they never evict a page the
 * reader is reading, so they are bounded on their own instead of sharing the
 * reading window.
 */
export const SUBAGENT_HISTORY_LIVE_TAIL_LIMIT = 100;
/** Identities one chain may be addressed by before the aliases stop growing. */
const MAX_ALIASES = 6;
/** The backend's answer for a chain it no longer knows. */
export const SUBAGENT_HISTORY_UNAVAILABLE = "Subagent transcript is no longer available.";

export type SubagentHistoryEntry = {
  sessionId: string;
  /** The identity this tab was opened with: a delegation id or an older call id. */
  tabKey: string;
  /** Canonical chain identity echoed by the backend; equals `tabKey` until known. */
  canonicalId: string;
  /** Identities already resolved onto this entry, including `tabKey`. */
  aliases: string[];
  status: SubagentHistoryStatus;
  /** Scoped child rows this entry owns, in physical order. */
  messages: UiMessage[];
  /** Root `Task` records identifying the chain, outside the reading window. */
  context: UiMessage[];
  /**
   * Physical run openings the backend stated for the same context chain.
   *
   * Chain-global facts about paging and ordering. They are not the UI prompt
   * gate: a turn is visible when one of its children is in a visible
   * projection, whether that child came from a page or from live activity.
   * An empty list on a scoped entry only means the backend served no such
   * metadata; paging still works from the page cursors.
   */
  runs: SessionHistoryRun[];
  messageStart: number;
  /** Exclusive physical end of the rows this entry holds, when the backend says. */
  messageEnd?: number;
  /**
   * The physical pages this entry's reading window holds, oldest first.
   *
   * They are one *contiguous* interval: a page joins the window only when its
   * physical range meets the side it was read for (older reads join the oldest
   * retained page, newer reads the newest), so the retained pages never state
   * two ranges as one conversation. Overlapping answers replace the earlier
   * copy of the same range, and a page that belongs somewhere else — a search
   * target or a fresh tail — starts a new window instead of being appended to
   * a distant one.
   */
  pages: PageWindowPage[];
  hasMoreBefore: boolean;
  /**
   * Whether the scope has selected rows newer than the window's newest row.
   * False means the window reaches the scope's tail, which is also the follow
   * state: only a window at the tail takes live output.
   */
  hasMoreAfter: boolean;
  /**
   * Live rows this chain routed in that no durable page has confirmed yet,
   * oldest first, always a subset of `messages`.
   *
   * A running child row exists only in the parent's live array until its tool
   * ends, so a read issued before that end cannot contain it. Keeping the
   * unconfirmed rows here is what lets every durable read put them back instead
   * of erasing a row the reader is watching. A page that names the row confirms
   * it, and the live copy retires exactly once. A call appears here once, holding
   * the state its latest live event published, so repeated publications cannot
   * grow it.
   */
  livePending: UiMessage[];
  /**
   * True while no live row arrived after the last durable read: the entry
   * matches the store, so reopening it costs nothing. A live row clears it,
   * and a durable read sets it again unless a live row arrived while that read
   * was in flight — then the answer is already stale.
   */
  finalized: boolean;
  /**
   * Whether a live row was routed in while a read of this entry was in flight.
   * The answer that read returns was captured before that row, so it cannot
   * finalize the entry; the flag is consumed by the read that sets it.
   */
  liveDuringRead?: boolean;
  /** True while a read of an already loaded entry is in flight. */
  refreshing: boolean;
  /** Search target this entry was opened to show, if any. */
  focus: { messageId: string; query: string; requestId: number } | null;
  /**
   * The search request a jump to the tail spent, stamped on the entry that
   * spend produced. It names exactly the focus the spend may clear: a stored
   * focus with a higher request id is a newer search the spend never saw, and
   * survives. Absent on every entry that has not spent a search.
   */
  consumedFocusRequestId?: number;
  /** False when the backend answered the legacy physical transcript. */
  scoped: boolean;
  /**
   * Coordinate space of `pages`, runs, and row sorting. `"announce"` means the
   * backend answered the announcement-ordered transcript, whose rows carry the
   * write-once `announceOrder` stamp; an absent value is the legacy physical
   * mode. A change of space replaces the window instead of joining cursors
   * from different spaces.
   */
  order?: "announce";
  /**
   * A newer page was requested from the window's own physical end and the
   * answer did not move past it, so automatic forward paging must stop asking
   * for the same page. The window keeps its rows and `hasMoreAfter`; the
   * explicit latest read is the way to the tail.
   */
  laterStalled?: boolean;
  /**
   * True while the chain's first durable page is still owed: a delegation read
   * answered with no session even though the parent already published the
   * chain's live `Task` dispatch, whose durable record the persistence outbox
   * has not appended yet. The live rows are the panel's source meanwhile, and
   * the dispatch settling is what retries the first durable page. A page, a
   * definitive miss, or a failed read clears it.
   */
  pendingDurable?: boolean;
  error?: string;
  /** The read a failure belongs to, so a retry repeats the same page. */
  retryDirection?: SubagentHistoryDirection;
  /** Monotonic read order, used to evict the least recently read entry. */
  touched: number;
};

/** Per-session buckets, keyed by the tab identity that opened the entry. */
export type SubagentHistoryBuckets = Record<string, Record<string, SubagentHistoryEntry>>;

/**
 * Where a page belongs relative to the window the entry holds.
 *
 * `initial` reads a chain's first durable page, `before` grows the window
 * backwards, `after` grows it forwards, `focus` starts a window around a
 * search target, and `latest` reads the scope's newest page — joining the
 * window when it is adjacent and starting a fresh tail window when it is not.
 */
export type SubagentHistoryDirection = "initial" | "before" | "after" | "focus" | "latest";

export function createSubagentHistoryEntry(
  sessionId: string,
  tabKey: string,
  touched = 0,
): SubagentHistoryEntry {
  return {
    sessionId,
    tabKey,
    canonicalId: tabKey,
    aliases: tabKey ? [tabKey] : [],
    status: "loading",
    messages: [],
    context: [],
    runs: [],
    messageStart: 0,
    pages: [],
    hasMoreBefore: false,
    hasMoreAfter: false,
    finalized: false,
    refreshing: false,
    focus: null,
    scoped: false,
    livePending: [],
    liveDuringRead: false,
    touched,
  };
}

/** The scope one entry reads: its canonical chain identity once resolved. */
export function subagentHistoryScope(entry: SubagentHistoryEntry): SessionHistoryScope {
  return delegationHistoryScope(entry.canonicalId || entry.tabKey);
}

/** Whether the entry holds anything to show yet. */
export function subagentHistoryHasRows(entry: SubagentHistoryEntry | undefined): boolean {
  return Boolean(entry && (entry.messages.length > 0 || entry.context.length > 0));
}

/**
 * The entry a tab identity resolves to: its own entry, an entry that already
 * echoed this identity as canonical, or one that recorded it as an alias.
 */
export function findSubagentHistoryEntry(
  buckets: SubagentHistoryBuckets,
  sessionId: string,
  tabKey: string,
): SubagentHistoryEntry | undefined {
  const bucket = buckets[sessionId];
  if (!bucket || !tabKey) return undefined;
  const direct = bucket[tabKey];
  if (direct) return direct;
  return Object.values(bucket).find(
    (entry) => entry.canonicalId === tabKey || entry.aliases.includes(tabKey),
  );
}

/** Add one resolved identity to the alias list, bounded and deduplicated. */
export function aliasesWith(aliases: readonly string[], next: string | undefined): string[] {
  if (!next || aliases.includes(next)) return [...aliases];
  return [...aliases, next].slice(-MAX_ALIASES);
}

/**
 * Chronological history order for physical (non-announce) reads.
 *
 * Canonical reads never use creation time: their one position fact is the
 * host's rank coordinate (see `orderCanonicalRows`).
 */
function orderedRows(rows: readonly UiMessage[]): UiMessage[] {
  if (rows.length < 2) return [...rows];
  const indexed = rows.map((row, index) => ({ row, index }));
  const arrival = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (!arrival.has(row.id)) arrival.set(row.id, index);
  }
  indexed.sort((left, right) => {
    const leftAt = left.row.createdAt;
    const rightAt = right.row.createdAt;
    if (leftAt !== rightAt) {
      if (!leftAt) return 1;
      if (!rightAt) return -1;
      return leftAt < rightAt ? -1 : 1;
    }
    return (arrival.get(left.row.id) ?? 0) - (arrival.get(right.row.id) ?? 0);
  });
  return indexed.map(({ row }) => row);
}

/**
 * Canonical ranks are zero-based cursor coordinates (unlike the one-based
 * `announceOrder` row stamp), so rank zero is a valid first position.
 */
function canonicalRank(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Order one announce view by its single coordinate: the write-once
 * announcement stamp every desktop row carries.
 *
 * The host's canonical rank is a deterministic sort derivation of this same
 * stamp, so sorting by it reproduces the host's order for the rows a page
 * selected without re-deriving any rank in the renderer. When every row is
 * stamped, a stable sort places them (ties keep array order). When any row is
 * unstamped the view has no complete coordinate, so it keeps the incoming
 * array order: that is the host's own order for native, remote, and pre-stamp
 * legacy rows. No position is interpolated from a page cursor or a page-local
 * index, and there is no second sorter.
 */
function orderCanonicalRows(rows: readonly UiMessage[]): UiMessage[] {
  // The shared comparator is the one ordering authority: this view adds no
  // sorter of its own. A window with any unstamped row keeps array order.
  return sortMessagesByAnnouncementOrder(rows);
}

/**
 * The one live-replacement row transformation.
 *
 * Exactly the replacement branch of `upsertLiveSessionMessage`: a live frame
 * landing on a row the view already holds keeps the held row's announcement
 * coordinate and plan-history revision. Sharing this transform (instead of
 * re-deriving it) is what lets the batch and patch paths below produce the
 * row the per-row upsert path would have produced, byte for byte.
 */
export function preserveLiveReplacement(next: UiMessage, previous: UiMessage): UiMessage {
  return preservePlanHistory(preserveAnnounceOrder(next, previous), previous);
}

/**
 * One pending-set version of a row, at its first-appearance position.
 *
 * A delta against the held pending set: a row the set already holds keeps its
 * position and follows the settled-stands rule (a settled version is never
 * downgraded by an unsettled replay); a row the set does not hold appends in
 * publication order. Reading stays within the pending set and the incoming
 * rows — the held transcript is never re-walked.
 */
function patchPendingRows(
  held: readonly UiMessage[],
  incoming: readonly UiMessage[],
): UiMessage[] {
  if (!incoming.length) return held as UiMessage[];
  const positions = new Map<string, number>();
  held.forEach((row, index) => {
    if (!positions.has(row.id)) positions.set(row.id, index);
  });
  let next: UiMessage[] | undefined;
  const mutable = () => (next ??= [...held]);
  for (const row of incoming) {
    const at = positions.get(row.id);
    if (at === undefined) {
      positions.set(row.id, (next ?? held).length);
      mutable().push(row);
      continue;
    }
    const current = (next ?? held)[at];
    if (isSettledChildRow(current) && !isSettledChildRow(row)) continue;
    mutable()[at] = row;
  }
  return next ?? (held as UiMessage[]);
}

/**
 * The pending set after one live frame, and any settled advance it owes.
 *
 * A finalized entry has confirmed every row it held before the frame, so a
 * pending row naming one of those ids is a durable replay, not an owed row:
 * the snapshot owner's positions answer that by id instead of identity
 * against the patched copy. A held pending row the frame did not carry may
 * still be the newest version of a row the held copy shows unsettled; when
 * it settled, it advances the copy through the same upsert the frame used.
 * Both touches stay within the pending set and the incoming rows.
 */
function pendingAfterLive(
  entry: SubagentHistoryEntry,
  messages: UiMessage[],
  accepted: readonly UiMessage[],
): { messages: UiMessage[]; livePending: UiMessage[] } {
  const held = entry.livePending ?? [];
  let out = messages;
  if (held.length) {
    const acceptedIds = new Set(accepted.map((row) => row.id));
    for (const row of held) {
      if (acceptedIds.has(row.id)) continue;
      const snapshot = peekSessionMessageSnapshot(out);
      const at = snapshot?.unique ? snapshot.positions.get(row.id) : undefined;
      const current = at === undefined ? undefined : out[at];
      if (current && isSettledChildRow(row) && !isSettledChildRow(current)) {
        out = upsertLiveSessionMessage(out, row);
      }
    }
  }
  let livePending = patchPendingRows(held, accepted);
  if (entry.finalized) {
    const snapshot = peekSessionMessageSnapshot(entry.messages);
    if (snapshot?.unique) {
      const positions = snapshot.positions;
      livePending = livePending.filter((row) => !positions.has(row.id));
    } else {
      const confirmed = new Set(entry.messages.map((row) => row.id));
      livePending = livePending.filter((row) => !confirmed.has(row.id));
    }
  }
  return { messages: out, livePending };
}

/** Whether a live `Task` row has reached its terminal state. */
export function isSettledLiveTaskRow(row: UiMessage): boolean {
  return isSettledChildRow(row);
}

type BatchReplacementResult = {
  /** The patched array, or `existing` itself when nothing effectively changed. */
  next: UiMessage[];
  /** Incoming rows the old per-row loop would have upserted (settled-guarded rows excluded). */
  accepted: UiMessage[];
  /** True when every patched row kept its predecessor's announcement coordinate. */
  announcePreserved: boolean;
};

/**
 * Apply many live replacements to one held array in a single copy.
 *
 * This is the replacement-only twin of the per-row `upsertLiveSessionMessage`
 * loop: every incoming row must already stand in `existing` (by the snapshot
 * positions, or by a caller-supplied map for a derived ordering of the same
 * rows), ids must be unique within the batch, and the settled-stands guard
 * (when asked for) skips exactly the rows the sequential loop skipped. Any
 * other shape — a new row needing its announcement slot, a duplicated id, a
 * non-unique held array — returns `undefined` so the caller keeps the
 * original per-row semantics untouched. The patched rows themselves are
 * built with `preserveLiveReplacement`, the same transform the upsert loop
 * applies, so a batched frame and a sequential frame agree row for row.
 */
function batchReplaceRows(
  existing: readonly UiMessage[],
  incoming: readonly UiMessage[],
  options: { guardSettledDowngrade: boolean; positions?: MessagePositions },
): BatchReplacementResult | undefined {
  const positions =
    options.positions ??
    ((): MessagePositions | undefined => {
      const snapshot = getSessionMessageSnapshot(existing as UiMessage[]);
      return snapshot.unique ? snapshot.positions : undefined;
    })();
  if (!positions) return undefined;
  const seen = new Set<string>();
  const accepted: UiMessage[] = [];
  const indices: number[] = [];
  let next: UiMessage[] | undefined;
  let announcePreserved = true;
  for (const row of incoming) {
    if (seen.has(row.id)) return undefined;
    seen.add(row.id);
    const index = positions.get(row.id);
    if (index === undefined) return undefined;
    const current = (next ?? existing)[index];
    if (!current || current.id !== row.id) return undefined;
    if (
      options.guardSettledDowngrade &&
      isSettledChildRow(current) &&
      !isSettledChildRow(row)
    ) {
      continue;
    }
    accepted.push(row);
    const patched = preserveLiveReplacement(row, current);
    if (patched.announceOrder !== current.announceOrder || patched.contextAnchor !== current.contextAnchor)
      announcePreserved = false;
    if (patched === current) continue;
    next ??= existing.slice();
    next[index] = patched;
    indices.push(index);
  }
  if (!next) return { next: existing as UiMessage[], accepted, announcePreserved };
  // A caller-supplied position map describes a derived ordering (the sorted
  // base), whose array the snapshot registry does not own; registering it as
  // a replacement of `existing` would misstate its positions. The plain slice
  // is the same array the sequential upserts would have published.
  const registered = options.positions
    ? next
    : registerSessionMessageReplacements(existing as UiMessage[], next, indices);
  return { next: registered, accepted, announcePreserved };
}

/**
 * Splice replaced rows into a drawn array copy-on-write.
 *
 * Each replacement lands with `preserveLiveReplacement` — the transform the
 * sequential upserts apply — at the position the drawn row already holds,
 * so the result is the array the per-row loop would have published for a
 * frame that only replaces drawn rows. Rows with no replacement keep
 * identity, and a frame that changes nothing effective returns the input
 * array itself.
 */
export function replaceLiveRowsById(
  rows: readonly UiMessage[],
  replacements: ReadonlyMap<string, UiMessage>,
): UiMessage[] {
  if (!replacements.size) return rows as UiMessage[];
  // One linear pass, deliberately not a snapshot lookup: drawn arrays are
  // not snapshot-registered (the canonical sort and the batch both publish
  // plain slices), and building a snapshot for one costs two property
  // reads per row — more than this scan's one `id` read per row. The
  // registered-snapshot positions the ingest batch reuses are already
  // applied there (`batchReplaceRows` without a supplied map), where the
  // held array is registered by construction.
  let next: UiMessage[] | undefined;
  rows.forEach((row, index) => {
    const incoming = replacements.get(row.id);
    if (!incoming) return;
    const patched = preserveLiveReplacement(incoming, row);
    if (next) next[index] = patched;
    else if (patched !== row) {
      next = rows.slice();
      next[index] = patched;
    }
  });
  return next ?? (rows as UiMessage[]);
}

/** First index per row id. Held bases are deduplicated, so this is a bijection there. */
function positionsById(rows: readonly UiMessage[]): Map<string, number> {
  const positions = new Map<string, number>();
  rows.forEach((row, index) => {
    if (!positions.has(row.id)) positions.set(row.id, index);
  });
  return positions;
}

/** Tool states that are still in flight, so a later one may still replace them. */
const UNSETTLED_TOOL_STATUSES = new Set(["running", "preparing"]);

/**
 * Whether one live row qualifies as the chain's current activity on content
 * alone: the predicate `subagentLiveActivityRows` applies per row, factored
 * out so the projection patch can judge a replaced row without re-scanning
 * the tail. Visibility against the drawn window stays the caller's check,
 * exactly as in the full projection.
 */
export function isLiveActivityCandidate(
  row: UiMessage,
  chain: ReadonlySet<string>,
): boolean {
  // Reduced child rows are display facts for the main transcript only; they
  // never qualify as live delegate activity.
  if (isProjectedChildMessage(row)) return false;
  if (row.role === "tool" && isDelegationStartTool(row.toolName)) return false;
  if (row.role === "tool") {
    if (!row.parentToolCallId || !chain.has(row.parentToolCallId)) return false;
    return typeof row.toolStatus === "string" && UNSETTLED_TOOL_STATUSES.has(row.toolStatus);
  }
  if (row.role === "assistant") {
    return (
      row.status === "streaming" &&
      !!row.parentToolCallId &&
      chain.has(row.parentToolCallId)
    );
  }
  return false;
}

/** The chain over an entry's context, held rows and live tail; a streaming caller passes its cursor to reuse membership across frames. */
export function chainCallIdsForEvidence(
  entry: SubagentHistoryEntry,
  live: readonly UiMessage[],
  cache?: SubagentChainCache,
): Set<string> {
  const evidence = [...entry.context, ...entry.messages, ...live];
  const delegationId = entry.tabKey || entry.canonicalId;
  return cache
    ? incrementalSubagentChainCallIds(evidence, delegationId, cache)
    : subagentChainCallIds(evidence, delegationId);
}

/** Every live row that belongs to the chain: its root `Task` rows and its children. */
function ownedChainRows(
  entry: SubagentHistoryEntry,
  live: readonly UiMessage[],
  cache?: SubagentChainCache,
): { context: UiMessage[]; messages: UiMessage[] } {
  const chain = chainCallIdsForEvidence(entry, live, cache);
  const context: UiMessage[] = [];
  const messages: UiMessage[] = [];
  if (chain.size === 0) return { context, messages };
  for (const message of live) {
    if (message.role === "tool" && isDelegationStartTool(message.toolName)) {
      // A `Task` call of the chain is a root record, never a child row: it
      // identifies the chain and carries the run's outcome and delegation id.
      if (message.toolCallId && chain.has(message.toolCallId)) context.push(message);
      // A coordinator delegate's own `Task` call is a child row of this
      // chain's turn (its parent is a chain call): the nested delegation's
      // card belongs in this tab, opening its own transcript.
      else if (
        message.parentToolCallId &&
        chain.has(message.parentToolCallId) &&
        !isProjectedChildMessage(message)
      ) {
        messages.push(message);
      }
      continue;
    }
    const parent = message.parentToolCallId;
    // Tagged rows are reduced children of a proven Task parent in the main
    // window. They are display-only: admitting one into the panel entry
    // would let a summary stand in for the delegate's own history.
    if (parent && chain.has(parent) && !isProjectedChildMessage(message)) messages.push(message);
  }
  return { context, messages };
}
/**
 * Whether one row's evidence can move chain membership against a baseline.
 *
 * Judged by acceptance equivalence, not a field list: an ordinary row
 * contributes only its parent call to the child-presence set, so it moves
 * membership only when that parent identity changed; projected-child rows
 * never contribute. A `Task` call contributes its seed, resume edges and
 * delegation identities, so it is structural when any fact the builder
 * indexes moved — `sameChainFacts` (identity, tool, call/parent ids,
 * status, resume argument, both delegation extractions) is the one judge.
 * An appearing row is structural only when it is a `Task` call.
 */
function isChainStructuralRow(
  previous: UiMessage | undefined,
  next: UiMessage,
): boolean {
  if (!previous) return next.role === "tool" && isDelegationStartTool(next.toolName);
  if (previous.id !== next.id) return true;
  const nextIsTask = next.role === "tool" && isDelegationStartTool(next.toolName);
  const previousIsTask =
    previous.role === "tool" && isDelegationStartTool(previous.toolName);
  if (nextIsTask !== previousIsTask) return true;
  if (nextIsTask) return !sameChainFacts(previous, next);
  if (isProjectedChildMessage(next)) return false;
  return previous.parentToolCallId !== next.parentToolCallId;
}

/**
 * Whether replacing `previous` with `next` at the same position can move
 * membership for the chain `chain` (delegation `delegationId`).
 *
 * A structurally moving row is still inert for this chain when it names
 * neither this chain's calls nor this chain itself — its own identities
 * (call id, both delegation extractions, parent call) are the only names
 * by which it could touch this chain, and those are the same facts the
 * builder indexes. The one remaining case is the first child row under an
 * unsettled parent: acceptance can complete there, judged by the settled
 * set the index owner already derives (`settledCallIds`), never a second
 * rule.
 */
export function isChainStructuralChange(
  previous: UiMessage | undefined,
  next: UiMessage,
  chain: ReadonlySet<string>,
  delegationId: string,
  settledCallIds: ReadonlySet<string>,
): boolean {
  const namesChain = (id: string | undefined): boolean =>
    id !== undefined && (chain.has(id) || id === delegationId);
  if (!previous) {
    if (next.role === "tool" && isDelegationStartTool(next.toolName)) {
      return (
        namesChain(next.toolCallId) ||
        namesChain(delegationIdForMessage(next)) ||
        namesChain(detailsDelegationIdOf(next))
      );
    }
    // An appearing ordinary row moves membership only by completing a
    // first child's acceptance under an unsettled parent (the index
    // owner's settled rule); under a settled parent it is inert content
    // the delta classification already handles.
    const parent = next.parentToolCallId;
    return parent !== undefined && namesChain(parent) && !settledCallIds.has(parent);
  }
  if (!isChainStructuralRow(previous, next)) {
    const parent = next.parentToolCallId;
    if (
      parent !== undefined &&
      previous.parentToolCallId !== parent &&
      !settledCallIds.has(parent) &&
      namesChain(parent)
    ) {
      return true;
    }
    return false;
  }
  return (
    namesChain(next.toolCallId) ||
    namesChain(previous.toolCallId) ||
    namesChain(delegationIdForMessage(next)) ||
    namesChain(delegationIdForMessage(previous)) ||
    namesChain(detailsDelegationIdOf(next)) ||
    namesChain(detailsDelegationIdOf(previous)) ||
    namesChain(next.parentToolCallId) ||
    namesChain(previous.parentToolCallId)
  );
}

/**
 * The rows that changed between two registered snapshots, each beside the
 * row it replaced, by 64-row block identity: shared blocks carry the same
 * rows at the same positions, rebuilt blocks contribute only positions
 * whose row object differs. Collecting them reads no row fields.
 *
 * `undefined` means the pair cannot be proven row-by-row — a different
 * owner, a non-unique snapshot, a stale generation, or a shrunk block —
 * and the caller keeps the conservative full path.
 */
export function changedSnapshotRowPairs(
  previous: SessionMessageSnapshot,
  next: SessionMessageSnapshot,
): { previous: UiMessage | undefined; next: UiMessage }[] | undefined {
  if (previous.owner !== next.owner || !next.unique || !previous.unique) return undefined;
  if (next.generation < previous.generation) return undefined;
  if (next.blocks.length < previous.blocks.length) return undefined;
  const pairs: { previous: UiMessage | undefined; next: UiMessage }[] = [];
  for (let blockIndex = 0; blockIndex < next.blocks.length; blockIndex += 1) {
    const nextBlock = next.blocks[blockIndex];
    const previousBlock = previous.blocks[blockIndex];
    if (previousBlock === nextBlock) continue;
    if (!previousBlock) {
      for (const row of nextBlock) pairs.push({ previous: undefined, next: row });
      continue;
    }
    if (nextBlock.length < previousBlock.length) return undefined;
    for (let position = 0; position < nextBlock.length; position += 1) {
      const row = nextBlock[position];
      const before = previousBlock[position];
      if (before === row) continue;
      pairs.push({ previous: before, next: row });
    }
  }
  return pairs;
}

/** Whether every changed row is provably non-structural for this chain. */
export function changedRowsKeepChain(
  pairs: readonly { previous: UiMessage | undefined; next: UiMessage }[],
  chain: ReadonlySet<string>,
  delegationId: string,
  settledCallIds: ReadonlySet<string>,
): boolean {
  for (const { previous, next } of pairs) {
    if (isChainStructuralChange(previous, next, chain, delegationId, settledCallIds)) {
      return false;
    }
  }
  return true;
}
/** The resume target a `Task(resume …)` call names, if it names one. */
export function resumeTargetOf(message: UiMessage): string | undefined {
  const args = message.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const resume = (args as { resume?: unknown }).resume;
  if (typeof resume !== "string") return undefined;
  const trimmed = resume.trim();
  return trimmed || undefined;
}

/**
 * The chain identities one live row names — the single authority for what a
 * row says about chain membership, shared by the presence gate below and by
 * the targeted ingest routing that asks which rows changed: the call each
 * child row hangs off, and for a delegation `Task` row its own call id, the
 * delegation id its result recorded, and the call a continuation resumes.
 * These are candidates, not ownership: naming an identity only earns the
 * chain an `applySubagentLiveRows` pass, which resolves actual ownership.
 */
export function subagentLiveRowIds(row: UiMessage): string[] {
  const ids: string[] = [];
  if (row.parentToolCallId) ids.push(row.parentToolCallId);
  if (row.role === "tool" && isDelegationStartTool(row.toolName)) {
    if (row.toolCallId) ids.push(row.toolCallId);
    const resumed = resumeTargetOf(row);
    if (resumed) ids.push(resumed);
    ids.push(delegationIdForMessage(row));
  }
  return ids;
}

/** Every chain identity a live array names, per `subagentLiveRowIds`. */
export function subagentHistoryLiveIds(live: readonly UiMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of live) {
    for (const id of subagentLiveRowIds(message)) ids.add(id);
  }
  return ids;
}

/**
 * Every identity an entry can be reached by, mirroring `subagentLiveRowIds`:
 * its tab, canonical and alias ids, the `Task` calls in its context (their
 * delegation ids and resume targets included), and the parent calls its held
 * child rows hang off. Held rows' own call ids are deliberately excluded: a
 * nested `Task` card held as a child row must not make the parent entry
 * answer to the nested chain's call id. `hasCallKey` is false for an entry
 * naming no call yet, which no changed row can reach by key.
 */
export function subagentHistoryEntryIds(entry: SubagentHistoryEntry): {
  ids: Set<string>;
  hasCallKey: boolean;
} {
  const ids = new Set<string>();
  let hasCallKey = false;
  if (entry.tabKey) ids.add(entry.tabKey);
  if (entry.canonicalId) ids.add(entry.canonicalId);
  for (const alias of entry.aliases) ids.add(alias);
  for (const row of entry.context) {
    if (row.toolCallId) {
      ids.add(row.toolCallId);
      hasCallKey = true;
    }
    ids.add(delegationIdForMessage(row));
    hasCallKey = true;
    const resumed = resumeTargetOf(row);
    if (resumed) {
      ids.add(resumed);
      hasCallKey = true;
    }
  }
  for (const row of entry.messages) {
    if (row.parentToolCallId) {
      ids.add(row.parentToolCallId);
      hasCallKey = true;
    }
  }
  return { ids, hasCallKey };
}

/**
 * Whether a context `Task` row names one of `candidates`, exactly as the
 * full identity builder above would report it for that row.
 */
function contextRowNames(row: UiMessage, candidates: ReadonlySet<string>): boolean {
  if (row.toolCallId && candidates.has(row.toolCallId)) return true;
  if (candidates.has(delegationIdForMessage(row))) return true;
  const resumed = resumeTargetOf(row);
  return resumed !== undefined && candidates.has(resumed);
}

/**
 * Whether any candidate identity reaches this entry through its own fields
 * — tab, canonical, aliases, and the `Task` calls in its context — which
 * is the subset of `subagentHistoryEntryIds` a publication can change
 * without first routing rows into the entry. Held child rows contribute
 * only their parent calls, and a changed row naming such a parent is
 * exactly what the caller cannot yet attribute, so an entry this query
 * cannot name may still be judged by the delta widening; the whole-entry
 * builder remains the fallback for publications a registered snapshot
 * cannot describe. `hasCallKey` mirrors the builder for these parts: any
 * context row names a call.
 */
export function subagentHistoryEntryNamesAny(
  entry: SubagentHistoryEntry,
  candidates: ReadonlySet<string>,
): { named: boolean; hasCallKey: boolean } {
  const hasCallKey = entry.context.length > 0;
  if (entry.tabKey && candidates.has(entry.tabKey)) return { named: true, hasCallKey };
  if (entry.canonicalId && candidates.has(entry.canonicalId)) return { named: true, hasCallKey };
  for (const alias of entry.aliases) {
    if (candidates.has(alias)) return { named: true, hasCallKey };
  }
  for (const row of entry.context) {
    if (contextRowNames(row, candidates)) return { named: true, hasCallKey };
  }
  return { named: false, hasCallKey };
}

/**
 * Whether a live update can concern this chain at all.
 *
 * Chain resolution walks the whole live array, so the store first asks this
 * cheap question: no identity in the update names this chain, its `Task` rows,
 * or its children. An unrelated conversation's stream therefore costs a
 * cached delegate nothing.
 */
export function subagentHistoryTouchesLive(
  entry: SubagentHistoryEntry,
  liveIds: ReadonlySet<string>,
): boolean {
  if (!liveIds.size) return false;
  const { ids } = subagentHistoryEntryIds(entry);
  for (const id of ids) if (liveIds.has(id)) return true;
  return false;
}

/**
 * Widen changed-row candidate ids through the live `Task` relations.
 *
 * A chain opened from its durable page does not yet name a segment that
 * exists only live, so a delta under that segment's call id reaches no entry
 * by key alone. The live array is authoritative for such a segment: resolve
 * the call to its `Task` row and follow the identities that row claims for
 * its own chain — its delegation id and its resume chain, transitively —
 * until a held segment answers. The resolved row's parent call is
 * deliberately not followed: a grandchild row belongs to the nested entry,
 * and the parent owns only the nested `Task` card row itself, whose own
 * change carries the parent key directly via `subagentLiveRowIds`.
 * `taskRowForCallId` is the caller's snapshot lookup; each candidate is
 * resolved at most once.
 */
export function expandSubagentChangedRowIds(
  rowIds: Iterable<string>,
  taskRowForCallId: (callId: string) => UiMessage | undefined,
): Set<string> {
  const ids = new Set(rowIds);
  const visited = new Set<string>();
  const queue = [...ids];
  for (let index = 0; index < queue.length; index += 1) {
    const callId = queue[index];
    if (visited.has(callId)) continue;
    visited.add(callId);
    const taskRow = taskRowForCallId(callId);
    if (!taskRow || taskRow.role !== "tool" || !isDelegationStartTool(taskRow.toolName)) continue;
    for (const id of [delegationIdForMessage(taskRow), resumeTargetOf(taskRow)]) {
      if (id && !ids.has(id)) {
        ids.add(id);
        queue.push(id);
      }
    }
  }
  return ids;
}


/** How the live tail names a delegate's own `Task` dispatch. */
export type SubagentLiveTaskState = "absent" | "running" | "settled";

/**
 * Whether the live tail holds the chain's own `Task` dispatch, and whether
 * that call has already reached a terminal state.
 *
 * A running dispatch has no durable row yet: the parent publishes the `Task`
 * card on `tool_start`, while host-core receives the row only when the call
 * ends and the persistence outbox drains it. A delegation read therefore
 * cannot tell a not-yet-durable chain from an unknown one by its own answer
 * alone, and `absent` is what keeps an empty answer a real miss.
 */
export function subagentHistoryLiveTaskState(
  entry: SubagentHistoryEntry,
  live: readonly UiMessage[],
  cache?: SubagentChainCache,
): SubagentLiveTaskState {
  if (!live.length) return "absent";
  const chain = chainCallIdsForEvidence(entry, live, cache);
  let matched = false;
  let settled = true;
  for (const message of live) {
    if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) continue;
    const callId = message.toolCallId;
    const namesChain =
      (typeof callId === "string" &&
        (chain.has(callId) || entry.tabKey === callId ||
          entry.canonicalId === callId || entry.aliases.includes(callId))) ||
      chain.has(delegationIdForMessage(message));
    if (!namesChain) continue;
    matched = true;
    // One unsettled dispatch is enough: the chain is still being created, so
    // no durable record of the whole conversation can exist yet.
    if (!isSettledChildRow(message)) settled = false;
  }
  if (!matched) return "absent";
  return settled ? "settled" : "running";
}

/**
 * The rows a delegate view renders: the chain's own cached rows plus the live
 * tail that belongs to it.
 *
 * The entry already owns the rows ingestion persisted; this merge keeps the
 * view correct for the publication boundary between a live event and a render,
 * and it resolves the chain over both views at once — a continuation opens its
 * own `Task(resume …)` call after the page was read, so only reading the cached
 * page and the live tail together keeps that segment on the tab that already
 * represents the chain.
 *
 * Physical reads keep the chronological baseline (`orderedRows`) and the
 * first-announcement overlay (`orderRowsByLiveAnnouncement`): completion
 * re-stamps `createdAt`, so it is display metadata there, never a position key.
 * Canonical reads use only the single announcement coordinate
 * (`orderCanonicalRows`): a live-only frame takes its place among the others by
 * that stamp, never by the post-upsert append index. Live rows still replace the
 * cached value of an id the entry already holds, so a completed child replaces
 * its streaming copy.
 *
 * A window that does not reach the tail is a historical range: the live tail
 * it cannot show is not part of that conversation, so only rows the window
 * holds are drawn. The chain still keeps the newer rows it routed in, and the
 * explicit latest read is what brings them on screen (ADR 0335).
 */
export function subagentHistoryMessages(
  entry: SubagentHistoryEntry | undefined,
  live: readonly UiMessage[],
  cache?: SubagentChainCache,
): UiMessage[] {
  if (!entry) {
    // No entry yet: the live tail is the panel's only source, so reduced
    // children must not stand in for the delegate's history here either.
    return live.some(isProjectedChildMessage)
      ? live.filter((row) => !isProjectedChildMessage(row))
      : [...live];
  }
  const canonical = entry.order === "announce";
  const windowIds = subagentHistoryWindowIds(entry);
  const visible = windowIds
    ? entry.messages.filter((row) => windowIds.has(row.id))
    : entry.messages;
  const base = dedupeSessionMessages([...entry.context, ...visible]);
  const durableOrder = (): UiMessage[] =>
    canonical ? orderCanonicalRows(base) : orderedRows(base);
  if (!live.length) return durableOrder();
  const owned = ownedChainRows(entry, live, cache);
  if (!owned.context.length && !owned.messages.length) return durableOrder();
  const mergeable = windowIds
    ? owned.messages.filter((row) => windowIds.has(row.id))
    : owned.messages;
  const ownedIds = new Set([...owned.context, ...mergeable].map((row) => row.id));
  const replacements: UiMessage[] = [];
  for (const message of live) {
    if (ownedIds.has(message.id)) replacements.push(message);
  }
  if (canonical) {
    // One coordinate for durable and live rows alike: the write-once stamp
    // the desktop allocator attached to every frame. A live row that
    // replaced a durable one kept the durable stamp (the preserve transform
    // below), so the merged view cannot disagree with a reopen. The
    // authoritative sort runs once over the durable base; a batch that
    // preserved every replaced row's coordinate keeps that order, so the
    // second sort the sequential path needed would only reproduce it. Any
    // other shape (a live-only row, a coordinate change) keeps the original
    // sequential upserts onto the unsorted base plus the authoritative sort.
    const sortedBase = orderCanonicalRows(base);
    const batched = batchReplaceRows(sortedBase, replacements, {
      guardSettledDowngrade: false,
      positions: positionsById(sortedBase),
    });
    if (batched && batched.announcePreserved) return batched.next;
    let output = base;
    for (const message of live) {
      if (!ownedIds.has(message.id)) continue;
      output = upsertLiveSessionMessage(output, message);
    }
    return orderCanonicalRows(output);
  }
  // Physical reads: one copy for the whole frame's replacements. Every row
  // the live tail names is patched into the base at its held position with
  // the same transform the per-row upserts apply, so the durable/live
  // position logic below sees the same array the sequential loop produced.
  // A shape the batch cannot prove (a live-only row needing its slot, a
  // duplicated id, a non-unique base) keeps the sequential upserts.
  const batched = batchReplaceRows(base, replacements, {
    guardSettledDowngrade: false,
    positions: positionsById(base),
  });
  let output = batched ? batched.next : base;
  if (!batched) {
    for (const message of live) {
      if (!ownedIds.has(message.id)) continue;
      output = upsertLiveSessionMessage(output, message);
    }
  }
  const liveOrder = new Map<string, number>();
  for (const [index, message] of live.entries()) {
    if (!liveOrder.has(message.id)) liveOrder.set(message.id, index);
  }
  // Durable baseline: rows the live tail does not name keep chronological
  // order among the positions they already hold; a live-only A is never
  // moved by a sorted-B anchor because B's slot is not in this set.
  const durablePositions: number[] = [];
  for (const [index, message] of output.entries()) {
    if (!liveOrder.has(message.id)) durablePositions.push(index);
  }
  const sortedDurable = orderedRows(durablePositions.map((position) => output[position]));
  let next = output.slice();
  durablePositions.forEach((position, step) => {
    next[position] = sortedDurable[step];
  });
  // Live overlay second: rows the live tail names keep the first-announcement
  // order among themselves; durable-only rows never move for them.
  return orderRowsByLiveAnnouncement(next, liveOrder, (message) => liveOrder.has(message.id));
}
/**
 * The delegate's current live activity, projected from the live tail — never
 * from the reading window.
 *
 * The history viewport (`subagentHistoryMessages`) and this projection are
 * two separate semantics over the same state, not two copies of it: the
 * window draws the durable range the reader opened, while this answers "what
 * is this chain doing right now" from the parent's live array. A tab opened
 * late therefore shows the running tool without any follow-up read, and a
 * reader parked on an older page keeps seeing current activity while the
 * window stays historical.
 *
 * Only in-flight rows qualify: child tool rows with an explicit unsettled
 * `toolStatus` (`preparing`/`running`), and assistant rows still `streaming`
 * under the chain's call. Root `Task` dispatches are briefs, not activity —
 * the history context renders them — so they never appear here, including
 * before the entry exists. A `tool_end` settles the row, which drops it from
 * this projection exactly once; when the durable page has not caught up yet
 * the row is briefly absent from both views, which is the honest state, not
 * a second pending list. Rows the history view already draws (`visibleIds`)
 * are excluded, so a following tail that merged the live row inline never
 * shows it twice. Entry-independent: with no entry the chain resolves from
 * the live array alone, so activity is visible while the first page loads.
 */
export function subagentLiveActivityRows(
  entry: SubagentHistoryEntry | undefined,
  live: readonly UiMessage[],
  tabKey: string,
  visibleIds: ReadonlySet<string>,
  cache?: SubagentChainCache,
): UiMessage[] {
  if (!live.length) return [];
  const chain = entry
    ? chainCallIdsForEvidence(entry, live, cache)
    : subagentChainCallIds(live, tabKey);
  if (!chain.size) return [];
  const rows: UiMessage[] = [];
  const seen = new Set<string>();
  for (const message of live) {
    if (seen.has(message.id) || visibleIds.has(message.id)) continue;
    // Root dispatches identify the chain; they are briefs the history owns.
    // An explicit unsettled state only: a row without one is a durable
    // replay, never current activity.
    if (!isLiveActivityCandidate(message, chain)) continue;
    seen.add(message.id);
    rows.push(message);
  }
  return rows;
}

/**
 * The child rows the panel actually draws, in one list.
 *
 * Two sources can put a child on screen: the durable reading window and the
 * live activity projection for rows that window has not confirmed yet. They
 * are projections of one chain, not two transcript coordinate systems:
 * merging them here is what lets a turn and its prompt be built from the same
 * rows. A row already in the window is never drawn twice.
 */
export function subagentHistoryViewMessages(
  visibleHistory: readonly UiMessage[],
  liveActivity: readonly UiMessage[],
): UiMessage[] {
  if (!liveActivity.length) return [...visibleHistory];
  const visibleIds = new Set(visibleHistory.map((row) => row.id));
  return [
    ...visibleHistory,
    ...liveActivity.filter((row) => !visibleIds.has(row.id)),
  ];
}

/** The three lists one delegate tab draws from a single projection. */
export type SubagentHistoryProjection = {
  messages: UiMessage[];
  liveActivity: UiMessage[];
  transcriptMessages: UiMessage[];
};

/**
 * Patch one tab projection for an owned content-only frame.
 *
 * Drawn and activity rows are spliced by id with the shared preserve
 * transform, and the combined list is re-derived with the same view merge
 * the full projection uses, so a patched transcript cannot disagree with a
 * recomputed one about which rows are drawn twice. Untouched parts keep
 * their array identity, and a frame that changes nothing effective
 * returns the previous projection itself.
 */
export function patchSubagentHistoryProjection(
  previous: SubagentHistoryProjection,
  messageReplacements: ReadonlyMap<string, UiMessage>,
  activityReplacements: ReadonlyMap<string, UiMessage>,
): SubagentHistoryProjection {
  const messages = replaceLiveRowsById(previous.messages, messageReplacements);
  const liveActivity = replaceLiveRowsById(previous.liveActivity, activityReplacements);
  if (messages === previous.messages && liveActivity === previous.liveActivity) {
    return previous;
  }
  return {
    messages,
    liveActivity,
    transcriptMessages: subagentHistoryViewMessages(messages, liveActivity),
  };
}

/** The same visible projection, derived once from an entry and its live tail. */
function subagentVisibleProjection(
  entry: SubagentHistoryEntry | undefined,
  live: readonly UiMessage[],
  cache?: SubagentChainCache,
): UiMessage[] {
  const messages = subagentHistoryMessages(entry, live, cache);
  const visibleIds = new Set(messages.map((row) => row.id));
  return subagentHistoryViewMessages(
    messages,
    subagentLiveActivityRows(entry, live, entry?.tabKey ?? "", visibleIds, cache),
  );
}


/**
 * The delegate transcript for the rows the tab draws.
 *
 * One place builds the turns and their prompt rule, so the model and the
 * rendered panel cannot disagree about whether a run opening is on screen.
 * `statuses` is the caller's reconstructed outcome map (the tab header's,
 * with the restart reconstruction); it is forwarded so a persisted
 * `running` row reclassified there draws no prompt here either. Callers
 * without a map — live-session projections, where `turnLive` reconstruction
 * is a no-op — read the payload as-is.
 */
export function subagentHistoryTranscript(
  entry: SubagentHistoryEntry | undefined,
  live: readonly UiMessage[],
  delegationId: string,
  statuses?: ReadonlyMap<string, SubagentOutcome>,
  cache?: SubagentChainCache,
): SubagentTranscript | null {
  return buildSubagentTranscript(subagentVisibleProjection(entry, live, cache), delegationId, { statuses });
}

/**
 * Whether the window reaches the scope's tail, so live output belongs in it.
 *
 * It is the one follow state of the panel, and it is derived from the read
 * that reached the tail rather than from scroll position: a window that still
 * has rows after it is a historical range and stays one until a latest read
 * replaces or extends it.
 */
export function subagentHistoryIsFollowing(entry: SubagentHistoryEntry | undefined): boolean {
  return entry?.hasMoreAfter !== true;
}

/**
 * Row identities the contiguous window holds, or `undefined` when every row
 * the entry owns belongs to the view — a window that reaches the tail, or one
 * that has not read a durable page yet.
 */
function subagentHistoryWindowIds(entry: SubagentHistoryEntry): Set<string> | undefined {
  if (entry.hasMoreAfter !== true || !entry.pages?.length) return undefined;
  return new Set(entry.pages.flatMap((page) => page.ids));
}

/**
 * Whether the rendered window holds this row.
 *
 * The entry can own rows the view does not draw: a historical window draws
 * only the ids its own pages contributed, so a live row past it is held
 * without being presented. A search target is already shown only when this
 * answers true — otherwise the reader's hit is exactly the case that has to
 * read the window around it.
 */
export function subagentHistoryHoldsWindowRow(
  entry: SubagentHistoryEntry | undefined,
  messageId: string,
): boolean {
  if (!entry?.messages.some((row) => row.id === messageId)) return false;
  const windowIds = subagentHistoryWindowIds(entry);
  return windowIds === undefined || windowIds.has(messageId);
}

/**
 * Live rows the entry holds past its reading window: the parent's publication
 * tail no durable page has confirmed yet.
 *
 * The same derivation the reader-held trim bounds. A following tail reports
 * its whole live tail here, so live ingest can tell the transition that
 * outgrows the bound from ordinary growth.
 */
export function subagentHistoryLiveTailRows(entry: SubagentHistoryEntry): UiMessage[] {
  const pageIds = new Set((entry.pages ?? []).flatMap((page) => page.ids));
  return entry.messages.filter((row) => !pageIds.has(row.id));
}
/**
 * Whether the entry's live tail outgrew `limit`, answered from lengths only.
 *
 * The tail is `messages` minus the ids its pages hold. Live ingestion
 * preserves every page row: `limitLiveRows` drops only tail rows, and
 * applying a page rebuilds `messages` from its pages plus the held live
 * rows, so for entries this module writes the page-held subset of
 * `messages` is exactly the pages' ids, and the tail is
 * `messages.length - pageIdCount`. That identity needs the pages'
 * ids disjoint, which the window module guarantees (`mergePageWindow`
 * replaces a same-range page instead of doubling it, and `apply page`
 * keeps one contiguous interval): overlapping ranges mean the same id
 * could be named twice, so the exact derivation is the fallback.
 * Sparse selections make physical spans meaningless as row counts, so
 * no span envelope is used.
 */
export function subagentHistoryLiveTailExceeds(
  entry: SubagentHistoryEntry,
  limit: number,
): boolean {
  const pages = entry.pages ?? [];
  if (!pages.length) return entry.messages.length > limit;
  let pageIdCount = 0;
  let previousEnd: number | undefined;
  let disjoint = true;
  for (const page of pages) {
    pageIdCount += page.ids.length;
    if (previousEnd !== undefined && page.start < previousEnd) disjoint = false;
    // A page selects rows inside its physical range, so more ids than the
    // range spans can only mean a repeated id the length identity would
    // double-count.
    if (page.ids.length > page.end - page.start) disjoint = false;
    previousEnd = page.end;
  }
  if (disjoint) return entry.messages.length - pageIdCount > limit;
  // Overlapping pages may name one id twice; the pages' own id directory
  // (plain strings, no row reads) answers exactly under the same
  // page-rows-held invariant.
  const pageIds = new Set<string>();
  for (const page of pages) for (const id of page.ids) pageIds.add(id);
  return entry.messages.length - pageIds.size > limit;
}

/**
 * Whether any row `rows` holds is outside the entry's pages — the only way
 * one publication can grow the live tail. Page ids are plain strings held
 * by the entry; membership touches the rows given, never the held set.
 */
export function subagentHistoryRowsOutsidePages(
  entry: SubagentHistoryEntry,
  rows: readonly UiMessage[],
): boolean {
  if (!rows.length) return false;
  const pages = entry.pages ?? [];
  if (!pages.length) return true;
  const pageIds = new Set<string>();
  for (const page of pages) for (const id of page.ids) pageIds.add(id);
  return rows.some((row) => !pageIds.has(row.id));
}

/**
 * Bound the live tail without touching the reading window.
 *
 * Live rows are the parent's publication tail: they carry no physical page
 * bounds, and they are always newer than the pages the entry read. Sharing one
 * bound with them is what used to let a background publication evict the page a
 * reader was reading, so the live tail is bounded on its own. Dropping the
 * oldest of those rows leaves a hole between the window and what is retained,
 * so the entry stops claiming the tail: the view keeps the durable window and
 * an explicit latest read refills it.
 */
function limitLiveRows(
  entry: SubagentHistoryEntry,
  limit: number,
): SubagentHistoryEntry {
  if (limit <= 0) return entry;
  const live = subagentHistoryLiveTailRows(entry);
  if (live.length <= limit) return entry;
  const dropped = new Set(live.slice(0, live.length - limit).map((row) => row.id));
  return {
    ...entry,
    messages: entry.messages.filter((row) => !dropped.has(row.id)),
    livePending: (entry.livePending ?? []).filter((row) => !dropped.has(row.id)),
    hasMoreAfter: true,
  };
}

/** True when a child row has already reached its terminal state. */
function isSettledChildRow(row: UiMessage): boolean {
  return typeof row.toolStatus === "string" && !UNSETTLED_TOOL_STATUSES.has(row.toolStatus);
}

/**
 * One unconfirmed version per call, at the position the call first appeared.
 *
 * A running child republishes on every event, so the same call reaches the
 * pending set many times with an advancing state; keeping one version per id is
 * what bounds it by the chain's own rows instead of by the event count. The
 * later publication wins, except that a replay of an earlier unsettled frame
 * never downgrades a settled one — the same rule a late prepare frame already
 * follows for an executing row.
 */
function mergePendingRows(
  held: readonly UiMessage[],
  incoming: readonly UiMessage[],
): UiMessage[] {
  const order: string[] = [];
  const byId = new Map<string, UiMessage>();
  for (const row of [...held, ...incoming]) {
    const current = byId.get(row.id);
    if (!current) {
      order.push(row.id);
      byId.set(row.id, row);
      continue;
    }
    if (isSettledChildRow(current) && !isSettledChildRow(row)) continue;
    byId.set(row.id, row);
  }
  const merged: UiMessage[] = [];
  for (const id of order) {
    const row = byId.get(id);
    if (row) merged.push(row);
  }
  return merged;
}

/** True when two pending sets hold the same row objects in the same order. */
function samePendingRows(held: readonly UiMessage[], next: readonly UiMessage[]): boolean {
  if (held.length !== next.length) return false;
  return held.every((row, index) => row === next[index]);
}

/**
 * The one durable/live reconciliation rule.
 *
 * `confirmed` is the ids of the rows a durable answer names. A live row the
 * answer names has become durable, so its live copy retires here — exactly
 * once, because the durable value already stands at that id — and the row
 * leaves the pending set. A live row the answer does not name is still newer
 * than the read: the durable window cannot speak for it, so the row is put
 * back into the result — advancing a copy the merge already holds. A settled
 * live row is therefore never displayed from an older unsettled copy of the
 * same call, whichever read path built the rows.
 *
 * Retention is bounded by the reading window and the live tail, not by the merge
 * that produced the rows: a page read keeps only the pages its window holds, and
 * a live publication keeps only its own tail. Pending holds one version per call
 * and is always a subset of `messages`, so a chain that keeps streaming cannot
 * accumulate rows past the window plus the tail. Pending state only spans the
 * distance between a live event and the durable row that records the same call.
 */
function reconcileLiveRows(
  rows: readonly UiMessage[],
  confirmed: ReadonlySet<string>,
  pending: readonly UiMessage[],
): { messages: UiMessage[]; livePending: UiMessage[] } {
  let messages = dedupeSessionMessages([...rows]);
  const held = new Map(messages.map((row) => [row.id, row]));
  const livePending: UiMessage[] = [];
  for (const row of mergePendingRows([], pending)) {
    if (confirmed.has(row.id)) continue;
    const current = held.get(row.id);
    // A merge can already hold this call from an older live copy — the row the
    // parent published before the tool ended, or the retained window a page
    // read joined. The pending version is the newest state this chain saw, so
    // it replaces an unsettled copy in place; a settled copy already stands and
    // keeps the durable value.
    if (!current || (isSettledChildRow(row) && !isSettledChildRow(current))) {
      messages = upsertLiveSessionMessage(messages, row);
      held.set(row.id, row);
    }
    livePending.push(row);
  }
  return { messages, livePending };
}

/**
 * Route live child rows into the chain that owns them.
 *
 * A running delegate streams into the parent's live turn array, which the main
 * transcript window is free to replace. The chain therefore persists the rows
 * that belong to it at publication time: its child rows, the root `Task`
 * records that identify it, and any delegation identity those records reveal.
 * Nothing is derived at render time, so availability, identity, and content do
 * not depend on the main viewport at all.
 *
 * Each row routed in is also recorded as unconfirmed until a durable page names
 * it: a tool that started but has not ended has no durable row yet, so a read
 * issued before that end must not be able to erase the row. A row that already
 * settled is never downgraded by a replay of its earlier unsettled frame. One version per
 * call is kept — the newest this chain published — so repeated publications of
 * the same running tool do not multiply the unconfirmed set. The read's own
 * lifecycle (`refreshing`) belongs to the read that started it, so a live
 * publication never makes an in-flight read look finished.
 *
 * Returns `undefined` when the live array holds nothing new for this chain, so
 * a publication never republishes an unchanged entry.
 */
export function applySubagentLiveRows(
  entry: SubagentHistoryEntry,
  live: readonly UiMessage[],
  limit = SUBAGENT_HISTORY_LIVE_TAIL_LIMIT,
  cache?: SubagentChainCache,
  targeted?: { delta: SubagentLiveDelta },
): SubagentHistoryEntry | undefined {
  if (!live.length) return undefined;
  if (targeted) return applySubagentLiveDelta(entry, targeted.delta, limit);
  const owned = ownedChainRows(entry, live, cache);
  if (!owned.context.length && !owned.messages.length) return undefined;
  // The same settled-stands rule the merge paths follow: a replay of an earlier
  // unsettled frame never downgrades a row that already reached its end, so the
  // live array cannot hand the tab a completed call as still running. The
  // whole frame patches held rows in one copy; a frame naming a row the
  // entry does not hold yet (its first announcement) keeps the sequential
  // upserts, announcement slot and all.
  let messages = entry.messages;
  let accepted: UiMessage[] = [];
  const batched = batchReplaceRows(entry.messages, owned.messages, {
    guardSettledDowngrade: true,
  });
  if (batched) {
    messages = batched.next;
    accepted = batched.accepted;
  } else {
    const held = new Map(messages.map((row) => [row.id, row]));
    for (const row of owned.messages) {
      const current = held.get(row.id);
      if (current && isSettledChildRow(current) && !isSettledChildRow(row)) continue;
      messages = upsertLiveSessionMessage(messages, row);
      held.set(row.id, row);
      accepted.push(row);
    }
  }
  let context = entry.context;
  for (const row of owned.context) context = upsertLiveSessionMessage(context, row);
  let aliases = entry.aliases;
  for (const row of owned.context) aliases = aliasesWith(aliases, delegationIdForMessage(row));
  // A finalized entry has already confirmed every row it holds, so a live
  // update of a row it holds is a replay of a durable row, not a new
  // unconfirmed one. Only rows the last durable read could not name join the
  // pending set.
  const pending = pendingAfterLive(entry, messages, accepted);
  messages = pending.messages;
  const livePending = pending.livePending;
  // A row routed in while a read is in flight makes that answer stale, and the
  // read that publishes the answer consumes the flag.
  const liveDuringRead = entry.liveDuringRead === true || entry.refreshing === true;
  const changed =
    messages !== entry.messages ||
    context !== entry.context ||
    aliases.length !== entry.aliases.length ||
    !samePendingRows(entry.livePending ?? [], livePending) ||
    entry.liveDuringRead !== liveDuringRead ||
    entry.finalized;
  if (!changed) return undefined;
  const next = {
    ...entry,
    messages,
    context,
    aliases,
    livePending,
    liveDuringRead,
    status: messages.length || context.length ? "ready" : entry.status,
    // Live rows arrived after the last durable read: the entry may miss
    // events, so a reopen reads the tail again instead of trusting it.
    finalized: false,
  };
  // A window at the tail is the live tail: trimming it would manufacture a
  // historical window — and its jump control — for a reader who never
  // navigated away. Only a reader-held range keeps the live tail on its own
  // bound; it stops claiming the tail once the trim leaves a hole behind
  // the window it is holding. A following tail that outgrows the bound
  // re-anchors through the newest page instead (see `ingest`), so the entry
  // stays one bounded contiguous interval at the tail.
  if (next.hasMoreAfter !== true) return next;
  return limitLiveRows(next, limit);
}
/**
 * The targeted live-routing delta for one publication: the changed rows
 * that belong to this chain, resolved without walking unrelated history.
 *
 * Rows are classified by the same ownership rule `ownedChainRows` applies
 * — a chain `Task` call is context, a non-projected row under a chain call
 * is a child — against the caller's already-proven chain membership.
 */
export type SubagentLiveDelta = {
  context: UiMessage[];
  messages: UiMessage[];
};

/** Whether one changed row belongs to a chain rooted at `chain` calls. */
function deltaRow(
  row: UiMessage,
  chain: ReadonlySet<string>,
  into: { context: UiMessage[]; messages: UiMessage[] },
): void {
  if (row.role === "tool" && isDelegationStartTool(row.toolName)) {
    if (row.toolCallId && chain.has(row.toolCallId)) into.context.push(row);
    else if (
      row.parentToolCallId &&
      chain.has(row.parentToolCallId) &&
      !isProjectedChildMessage(row)
    ) {
      into.messages.push(row);
    }
    return;
  }
  const parent = row.parentToolCallId;
  if (parent && chain.has(parent) && !isProjectedChildMessage(row)) into.messages.push(row);
}

/**
 * Apply changed rows to an entry using its proven chain membership.
 *
 * The twin of `applySubagentLiveRows` for a registered publication whose
 * changed rows provably cannot move the chain: replacements land through
 * the same batch transform, new rows take the same announcement-slot
 * upsert, and the settled-stands guard and pending-set rule are the same
 * ones the full path applies — so the entry produced is the one the full
 * path would produce for the same owned rows.
 */
export function applySubagentLiveDelta(
  entry: SubagentHistoryEntry,
  delta: SubagentLiveDelta,
  limit = SUBAGENT_HISTORY_LIVE_TAIL_LIMIT,
): SubagentHistoryEntry | undefined {
  if (!delta.context.length && !delta.messages.length) return undefined;
  let messages = entry.messages;
  let accepted: UiMessage[] = [];
  if (delta.messages.length) {
    const batched = batchReplaceRows(entry.messages, delta.messages, {
      guardSettledDowngrade: true,
    });
    if (batched) {
      messages = batched.next;
      accepted = batched.accepted;
    } else {
      for (const row of delta.messages) {
        const snapshot = getSessionMessageSnapshot(messages);
        const at = snapshot.unique ? snapshot.positions.get(row.id) : undefined;
        const current = at === undefined ? undefined : messages[at];
        if (current && isSettledChildRow(current) && !isSettledChildRow(row)) continue;
        messages = upsertLiveSessionMessage(messages, row);
        accepted.push(row);
      }
    }
  }
  let context = entry.context;
  for (const row of delta.context) context = upsertLiveSessionMessage(context, row);
  let aliases = entry.aliases;
  for (const row of delta.context) aliases = aliasesWith(aliases, delegationIdForMessage(row));
  const pending = pendingAfterLive(entry, messages, accepted);
  messages = pending.messages;
  const livePending = pending.livePending;
  const liveDuringRead = entry.liveDuringRead === true || entry.refreshing === true;
  const changed =
    messages !== entry.messages ||
    context !== entry.context ||
    aliases.length !== entry.aliases.length ||
    !samePendingRows(entry.livePending ?? [], livePending) ||
    entry.liveDuringRead !== liveDuringRead ||
    entry.finalized;
  if (!changed) return undefined;
  const next = {
    ...entry,
    messages,
    context,
    aliases,
    livePending,
    liveDuringRead,
    status: messages.length || context.length ? "ready" : entry.status,
    finalized: false,
  };
  if (next.hasMoreAfter !== true) return next;
  return limitLiveRows(next, limit);
}

/**
 * The delta one publication contributes to an entry.
 *
 * `chain` is the entry's membership in the *previous* snapshot, proven by
 * the caller to be unchanged by `pairs` (§ `changedRowsKeepChain`); rows
 * are classified against it directly.
 */
export function subagentLiveDeltaForEntry(
  pairs: readonly { previous: UiMessage | undefined; next: UiMessage }[],
  chain: ReadonlySet<string>,
): SubagentLiveDelta {
  const delta: SubagentLiveDelta = { context: [], messages: [] };
  for (const { next } of pairs) deltaRow(next, chain, delta);
  return delta;
}

/** The page merged over what the entry already holds, newest value per row. */
function mergePageRows(existing: readonly UiMessage[], page: readonly UiMessage[]): UiMessage[] {
  if (!page.length) return [...existing];
  if (!existing.length) return dedupeSessionMessages([...page]);
  const pageById = new Map(page.map((row) => [row.id, row]));
  const held = new Set(existing.map((row) => row.id));
  const next = existing.map((row) => pageById.get(row.id) ?? row);
  for (const row of page) if (!held.has(row.id)) next.push(row);
  return dedupeSessionMessages(next);
}

/**
 * One page built from a scoped answer: its own physical bounds and the rows it
 * contributed. A cursor derived from row order is not honest here, because a
 * sparse page has no per-row physical index; only the answer states its range.
 */
function pageOf(entry: SubagentHistoryEntry, detail: SessionDetail): PageWindowPage {
  const pageStart = detail.messageStart ?? entry.messageStart;
  return {
    start: pageStart,
    end: detail.messageEnd ?? entry.messageEnd ?? pageStart + (detail.messages ?? []).length,
    ids: (detail.messages ?? []).map((row) => row.id),
    hasMoreBefore: detail.hasMoreBefore === true,
    hasMoreAfter: detail.hasMoreAfter === true,
  };
}

/**
 * Rows a replacing page keeps but cannot position: the live rows it does not
 * name.
 *
 * A live row has no host rank yet, so the page cannot say where it belongs in
 * the new range; the order the held array already gives it can. The row
 * lands after every page row that preceded it in that order, before the first
 * one that followed it, and at the end when the held order names no page row at
 * all (the entry held only live rows, which are newer than this read).
 *
 * That keeps a page which confirms a later sibling from moving an earlier
 * running row behind it, while a live row that outran the read still follows
 * the durable rows it came after.
 */
function placeLiveRows(
  held: readonly UiMessage[],
  page: readonly UiMessage[],
  live: readonly UiMessage[],
): UiMessage[] {
  const next = dedupeSessionMessages([...page]);
  const liveById = new Map(live.map((row) => [row.id, row]));
  const positionOf = (id: string) => next.findIndex((existing) => existing.id === id);
  for (const [index, row] of held.entries()) {
    const liveRow = liveById.get(row.id);
    if (!liveRow || positionOf(row.id) >= 0) continue;
    let after: number | undefined;
    let before: number | undefined;
    for (const [other, heldRow] of held.entries()) {
      if (other === index) continue;
      const position = positionOf(heldRow.id);
      if (position < 0) continue;
      if (other < index) after = after === undefined ? position : Math.max(after, position);
      else if (before === undefined) before = position;
    }
    const at = after !== undefined ? after + 1 : before !== undefined ? before : next.length;
    next.splice(at, 0, liveRow);
  }
  return next;
}

/**
 * Apply one scoped read to an entry.
 *
 * The entry holds ONE contiguous selected interval, so every answer either
 * joins that interval on the side it was read for or starts a new one; it is
 * never appended to a distant range. `initial` adopts the first durable page,
 * `before` grows the window backwards, `after` grows it forwards, `focus`
 * replaces the window with the page around a search target, and `latest`
 * replaces it with the scope's newest page unless that page overlaps the held
 * range without reaching past its end — an interior or same-range overlap
 * joins the window (or leaves it, refreshing rows) instead.
 *
 * A page that cannot move the window's edge ends that direction instead: rows
 * keep their physical ranges, so appending an unjoined page is exactly how two
 * disjoint windows would be presented as one conversation. `initial` and
 * `focus` speak for both sides; the joining directions speak only for their own
 * side, and the opposite side keeps the flag it already had.
 *
 * Reads never erase a row the reader is watching: root `Task` context merges
 * monotonically, and live rows no durable page has named yet are put back into
 * the entry (the view decides what of that belongs in a historical range).
 */
export function applySubagentHistoryPage(
  entry: SubagentHistoryEntry,
  detail: SessionDetail,
  direction: SubagentHistoryDirection,
  touched: number,
): SubagentHistoryEntry {
  const rows = detail.messages ?? [];
  const pageIds = new Set(rows.map((row) => row.id));
  const page = pageOf(entry, detail);
  const order: "announce" | undefined = detail.order === "announce" ? "announce" : undefined;
  // A cursor in rank space cannot be joined to one in physical space.
  const orderChanged = order !== entry.order;
  const held = entry.pages ?? [];
  const windowStart = held.length ? held[0].start : undefined;
  const windowEnd = held.length ? held[held.length - 1].end : undefined;
  const replaceWindow =
    direction === "initial" ||
    direction === "focus" ||
    orderChanged ||
    (direction === "latest" &&
      (windowStart === undefined ||
        windowEnd === undefined ||
        page.start >= windowEnd ||
        // A newest page that opens at or before the window's own opening and
        // reaches past its end covers the whole held range (a same-start
        // overlap after a resume, or one page for a short chain): joining
        // would keep both page records and publish the stale shorter end,
        // hiding rows the page already names. Collapse to the effective
        // latest page instead; live rows the reader is watching still
        // survive through `placeLiveRows` below. A same-range re-read ends
        // exactly at the held end, so it keeps the joining path — a settled
        // live row the page cannot name yet still survives the refresh.
        (page.start <= windowStart && page.end > windowEnd)));
  // A joining answer has to move the edge the read asked for. A backward answer
  // that starts at or below the window's own oldest bound did not move it, and
  // a forward answer whose newest selected row is still inside the window did
  // not either: both are dropped instead of doubling a range.
  const joins =
    !replaceWindow &&
    (direction === "before"
      ? windowStart !== undefined && page.start < windowStart
      : windowEnd !== undefined && page.end > windowEnd);
  const stalledBefore = !replaceWindow && !joins && direction === "before";
  const stalledAfter = !replaceWindow && !joins && direction === "after";
  const pages = replaceWindow
    ? [page]
    : joins
      ? mergePageWindow({
          window: {
            pages: held,
            hasMoreBefore: entry.hasMoreBefore,
            hasMoreAfter: entry.hasMoreAfter,
          },
          page,
          direction: direction === "before" ? "before" : "after",
        }).pages
      : [...held];
  const oldest = pages[0];
  const newest = pages[pages.length - 1];
  // A joining page lands on its side: an older page prepends (its durable
  // values are the newest answer for the ids it names), and a newer one
  // appends over the rows the entry already holds. A replacing page takes the
  // old selected range with it, but not the live rows the reader is already
  // watching: the host has not ranked those rows yet, so they keep their
  // neighbour slot in the merged order (see `placeLiveRows`).
  const pendingIds = new Set((entry.livePending ?? []).map((row) => row.id));
  const heldLive = entry.messages.filter(
    (row) => pendingIds.has(row.id) && !pageIds.has(row.id),
  );
  // The answer is the newest value for every id it names, so the rows the entry
  // already holds take the page's copy — a range that repeats what the window
  // holds still confirms a finished child row instead of leaving its stale
  // streaming copy on screen. It never appends a row: a page that does not
  // extend the window has no position to give one.
  const pageById = new Map(rows.map((row) => [row.id, row]));
  const baseRows = replaceWindow
    ? placeLiveRows(entry.messages, rows, heldLive)
    : !joins
      ? entry.messages.map((row) => pageById.get(row.id) ?? row)
      : direction === "before"
        ? dedupeSessionMessages([...rows, ...entry.messages])
        : mergePageRows(entry.messages, rows);
  // The page confirms the live rows it names; the rest are newer than this
  // read and stay until a later page names them.
  const { messages, livePending } = reconcileLiveRows(
    baseRows,
    pageIds,
    entry.livePending ?? [],
  );
  const pageContext = detail.historyContext?.length
    ? dedupeSessionMessages([...detail.historyContext])
    : [];
  const context = dedupeSessionMessages([...entry.context, ...pageContext]);
  // Run openings are physical chain facts, so a joining or replacing answer
  // only confirms them: the newest statement per Task row wins, and no page
  // can erase what another page already established. A run the entry has not
  // seen yet is added; the window, not this list, decides visibility.
  const runsById = new Map((entry.runs ?? []).map((run) => [run.taskMessageId, run]));
  for (const run of detail.historyRuns ?? []) runsById.set(run.taskMessageId, run);
  const runs = [...runsById.values()].sort((left, right) => {
    if (order === "announce") {
      const leftRank = canonicalRank(left.taskRank);
      const rightRank = canonicalRank(right.taskRank);
      if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    }
    return left.taskIndex - right.taskIndex;
  });
  const canonicalId =
    detail.historyScope?.kind === "delegation" && detail.historyScope.id
      ? detail.historyScope.id
      : entry.canonicalId;
  let aliases = aliasesWith(entry.aliases, canonicalId);
  for (const row of context) aliases = aliasesWith(aliases, delegationIdForMessage(row));
  const hasMoreBefore = replaceWindow
    ? page.hasMoreBefore === true
    : stalledBefore
      ? false
      : direction === "before"
        ? page.hasMoreBefore === true
        : entry.hasMoreBefore;
  const hasMoreAfter = replaceWindow
    ? page.hasMoreAfter === true
    : stalledAfter
      ? entry.hasMoreAfter
      : direction === "after" || direction === "latest"
        ? page.hasMoreAfter === true
        : entry.hasMoreAfter;
  return {
    ...entry,
    canonicalId,
    aliases,
    // The status describes the delegate's own conversation: root `Task`
    // records identify the chain, but a chain with no child row yet has no
    // messages to show.
    status: messages.length ? "ready" : "empty",
    messages,
    context,
    runs,
    livePending,
    messageStart: oldest?.start ?? entry.messageStart,
    messageEnd: newest?.end ?? entry.messageEnd,
    pages,
    hasMoreBefore,
    hasMoreAfter,
    laterStalled: stalledAfter ? true : undefined,
    // A live row that arrived while this read was in flight is not in its
    // answer, so the entry stays stale and the next open refreshes the tail
    // instead of trusting this read.
    finalized: entry.liveDuringRead !== true,
    liveDuringRead: false,
    refreshing: false,
    scoped:
      direction === "initial" || direction === "focus"
        ? detail.historyScope !== undefined
        : entry.scoped || detail.historyScope !== undefined,
    order,
    pendingDurable: false,
    error: undefined,
    retryDirection: undefined,
    // A latest answer is the reader leaving a search range for the tail: the
    // search intent that range was opened for is spent by that jump, whoever
    // issued it. Every other direction (expanding the window a search opened,
    // refreshing it) keeps the intent, so the target stays highlighted while
    // the reader is still looking at its range.
    focus:
      direction !== "latest"
        ? entry.focus
        : // A stamped spend names the one search it consumed; a focus with a
          // higher request id was published after this read was issued (a
          // search whose target the held window already had needs no read,
          // so no generation superseded this one) and is not this read's to
          // spend.
          entry.focus !== null &&
            entry.consumedFocusRequestId !== undefined &&
            entry.focus.requestId > entry.consumedFocusRequestId
          ? entry.focus
          : null,
    consumedFocusRequestId:
      direction === "latest"
        ? (entry.consumedFocusRequestId ?? entry.focus?.requestId ?? -1)
        : entry.consumedFocusRequestId,
    touched,
  };
}

/**
 * Record a failed read without taking the entry's rows away.
 *
 * A chain that already holds rows stays ready and keeps them: the failure is a
 * stale detail on a still-usable panel, not a statement that the subagent is
 * gone. Only an entry with nothing to show becomes an error, and a reopen
 * retries because a failure never finalizes.
 */
export function applySubagentHistoryFailure(
  entry: SubagentHistoryEntry,
  error: string,
  direction?: SubagentHistoryDirection,
): SubagentHistoryEntry {
  return {
    ...entry,
    status: subagentHistoryHasRows(entry) ? "ready" : "error",
    error,
    retryDirection: direction,
    finalized: false,
    refreshing: false,
    pendingDurable: false,
  };
}

/**
 * Keep at most `limit` entries overall: the most recently read chains survive,
 * and a session whose every entry aged out loses its bucket.
 */
export function pruneSubagentHistory(
  buckets: SubagentHistoryBuckets,
  limit = SUBAGENT_HISTORY_LIMIT,
): SubagentHistoryBuckets {
  const entries = Object.entries(buckets).flatMap(([sessionId, bucket]) =>
    Object.entries(bucket).map(([key, entry]) => ({ sessionId, key, entry })),
  );
  if (entries.length <= limit) return buckets;
  entries.sort((left, right) => right.entry.touched - left.entry.touched);
  const next: SubagentHistoryBuckets = {};
  for (const { sessionId, key, entry } of entries.slice(0, Math.max(0, limit))) {
    const bucket = next[sessionId] ?? (next[sessionId] = {});
    bucket[key] = entry;
  }
  return next;
}

/**
 * Publish one entry into the buckets without mutating the previous map.
 *
 * The entry is stored under its own tab key; an older call id reaches it
 * through `findSubagentHistoryEntry`'s alias lookup, so one chain never
 * duplicates into two caches.
 */
export function setSubagentHistoryEntry(
  buckets: SubagentHistoryBuckets,
  entry: SubagentHistoryEntry,
  limit = SUBAGENT_HISTORY_LIMIT,
): SubagentHistoryBuckets {
  const bucket = buckets[entry.sessionId] ?? {};
  const existing = bucket[entry.tabKey];
  // An update that never names a focus (a live routing, a refresh of rows it
  // already holds) must not end a search that is still locating its target,
  // so an absent focus inherits the stored one. An explicit `null` is a
  // deliberate spend — a jump to the tail — and clears it. A null never
  // overwrites a stored focus a newer request (higher request id) has since
  // published: the spend belongs to the search it named, and an older answer
  // landing late cannot erase the search that superseded it.
  const incoming = entry.focus as SubagentHistoryEntry["focus"] | undefined;
  const clearsStaleFocus =
    incoming === null &&
    existing !== undefined &&
    existing.focus !== null &&
    existing.focus.requestId > (entry.consumedFocusRequestId ?? -1);
  const nextEntry: SubagentHistoryEntry = existing
    ? {
        ...entry,
        focus:
          incoming === undefined
            ? existing.focus
            : clearsStaleFocus
              ? existing.focus
              : incoming,
      }
    : entry;
  return pruneSubagentHistory(
    {
      ...buckets,
      [entry.sessionId]: { ...bucket, [entry.tabKey]: nextEntry },
    },
    limit,
  );
}
