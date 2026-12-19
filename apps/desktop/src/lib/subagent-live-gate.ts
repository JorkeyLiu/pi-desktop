import type { UiMessage } from "@pi-desktop/shared";
import {
  isLiveActivityCandidate,
  type SubagentHistoryEntry,
} from "./subagent-history";
import { sameChainFacts } from "./subagent-chain-facts";

/**
 * The live-tail relevance gate for one delegate tab's history hook.
 *
 * The tab derives its projection from the parent's whole live array, so every
 * streamed frame — including text landing in the main conversation or a
 * sibling delegate — used to re-run the merge, the live-activity scan, every
 * downstream memo, and then re-render a surface whose rows never changed.
 *
 * This gate covers two streaming shapes, and nothing else:
 *
 * - Reuse: a same-length array in which replaced rows are assistant rows
 *   keeping their id and parent, outside the chain, and not drawn by the
 *   cached projection (a main or sibling text delta). The previous
 *   projection object is returned untouched.
 * - Owned patch: a same-length, same-order array in which every replaced
 *   row keeps its id, role, parent, tool name/call and chain facts, and —
 *   when the incoming row is drawn by the cached projection — its
 *   announcement coordinate. The replaced rows are patched into the cached
 *   projection copy-on-write (the one shared preserve transform, never a
 *   second ordering or attribution rule), so a streaming delegate costs
 *   one array copy instead of a re-merge and a full re-sort of its loaded
 *   history. Rows outside the projection (activity-only rows and foreign
 *   rows) only ever affect the projection through `liveActivity`, which the
 *   caller re-derives for patched rows; foreign rows are never patched in.
 *
 * Everything else — appends, inserts, shrinks, reorders, entry/session/tab
 * changes, chain-fact changes, and any unreadable row — recomputes through
 * the full projection.
 *
 * The chain the gate consults is the authoritative set
 * `chainCallIdsForEvidence` (subagent-history) resolved for the cached
 * projection, handed in by the hook's compute step. The gate derives no
 * chain of its own, and it arms no reuse when the entry is missing or the
 * resolved chain is unknown or empty: both are exactly the states where a
 * self-derived guess would suppress the tab's own rows.
 *
 * The gate is one cursor per mounted tab, created and dropped with the hook
 * instance; it adds no module-level state and retains only the last live
 * array references (already retained by the store) plus the chain set.
 */

export type SubagentLiveGateKey = {
  sessionId: string;
  tabKey: string;
  entry: SubagentHistoryEntry | undefined;
};

export type SubagentLiveGateResult<T> = {
  output: T;
  visibleIds: ReadonlySet<string>;
  /** The authoritative chain for `output`, resolved by the caller. */
  chain?: ReadonlySet<string>;
  /**
   * Patch seams for an owned content-only frame: rebuild `output` from the
   * previous one by replacing rows by id. `messageReplacements` are the raw
   * live rows the projection drew; the callback applies the shared preserve
   * transform (subagent-history) when splicing them, because the drawn row
   * it preserves against lives in the previous output. `activityReplacements`
   * are raw live rows the projection showed as current activity. Supplied
   * by the hook's compute step (which owns the projection shape); absent on
   * a result that cannot be patched, which keeps the gate on its
   * reuse-or-recompute behaviour only.
   */
  patch?: (
    previous: T,
    messageReplacements: ReadonlyMap<string, UiMessage>,
    activityReplacements: ReadonlyMap<string, UiMessage>,
  ) => T;
  /** Row ids the projection showed as live activity, for patch transitions. */
  liveActivityIds?: ReadonlySet<string>;
};


export type SubagentLiveGateCache<T = unknown> = {
  sessionId?: string;
  tabKey?: string;
  /** The exact entry object the cached projection belongs to. */
  entry?: SubagentHistoryEntry | undefined;
  /** Newest live array seen; the baseline the next frame diffs against. */
  previous?: readonly UiMessage[];
  /**
   * The array last published to subscribers: the baseline advances past it
   * on irrelevant frames, but its identity is what was rendered against, so
   * it stays put until a relevant frame (or a recompute) replaces it.
   */
  published?: readonly UiMessage[];
  /** The authoritative chain of the cached projection; armed only when known and non-empty. */
  chain?: ReadonlySet<string>;
  /**
   * The exact `pages` array of the cached projection's entry. A page read
   * always publishes a fresh pages array (join or same-range refresh), so
   * this reference changes exactly when the history can have changed;
   * live ingest republishes the entry with the identical pages array.
   */
  pages?: SubagentHistoryEntry["pages"];
  /** Row ids the cached projection drew (its `messages` output). */
  visibleIds?: ReadonlySet<string>;
  result?: SubagentLiveGateResult<T>;
};

export function createSubagentLiveGateCache<T = unknown>(): SubagentLiveGateCache<T> {
  return {};
}

/**
 * Resolve the tab projection through the gate: reuse `cache.result` when the
 * live delta is only unrelated assistant replacements, otherwise run
 * `compute()` and cache its result together with the chain it resolved.
 * `compute` runs at most once per call, and only on a miss.
 */
export function resolveGatedLive<T>(
  cache: SubagentLiveGateCache<T>,
  key: SubagentLiveGateKey,
  live: readonly UiMessage[],
  compute: () => SubagentLiveGateResult<T>,
): SubagentLiveGateResult<T> {
  try {
    if (canReuse(cache, key, live)) {
      // Advance the baseline to the newest array so the next comparison stays
      // a tail diff against row objects the store just published. The cached
      // output still references the rows it was computed from, which is
      // correct when the changed rows were proven outside the projection.
      cache.previous = live;
      return cache.result!;
    }
    const patched = tryPatch(cache, key, live);
    if (patched) return patched;
  } catch {
    // A row shape the gate cannot read is uncertainty, not reuse.
  }
  const result = compute();
  cache.sessionId = key.sessionId;
  cache.tabKey = key.tabKey;
  cache.entry = key.entry;
  cache.previous = live;
  cache.published = live;
  // No reuse is armed without a known, non-empty authoritative chain.
  cache.chain = result.chain?.size ? result.chain : undefined;
  cache.visibleIds = result.visibleIds;
  cache.pages = key.entry?.pages;
  cache.result = result;
  return result;
}

/**
 * The store selector half of the gate: the live array a tab subscribes to.
 *
 * Returns the newest array when the frame can affect the cached projection
 * (or no projection is cached yet — including an owned content patch, which
 * must publish so the hook re-renders with the patched rows), and the array
 * the cached projection was computed from when the frame only replaced
 * unrelated assistant rows. The
 * returned identity is what `useSyncExternalStore` compares, so an
 * irrelevant frame does not re-render the hook at all. The decision itself
 * is the same pure diff `resolveGatedLive` makes, so advancing the baseline
 * here is safe even if the render that observed it is discarded: the diff
 * composes across successive irrelevant frames.
 */
export function selectGatedLive<T>(
  cache: SubagentLiveGateCache<T>,
  key: SubagentLiveGateKey,
  live: readonly UiMessage[],
): readonly UiMessage[] {
  try {
    if (canReuse(cache, key, live)) {
      // Keep publishing the array subscribers last rendered against while
      // the baseline advances underneath it: identity is what stops the
      // re-render, and alternating identities would re-render alternate
      // frames with the same projection.
      const published = cache.published!;
      cache.previous = live;
      return published;
    }
  } catch {
    // Unreadable rows are uncertainty: publish the newest array.
  }
  return live;
}

/**
 * Whether `next` differs from the baseline only in unrelated assistant
 * replacements. Armed only by a cached projection under the same
 * session/tab/entry whose authoritative chain is known and non-empty.
 */
function canReuse<T>(
  cache: SubagentLiveGateCache<T>,
  key: SubagentLiveGateKey,
  live: readonly UiMessage[],
): boolean {
  if (
    !cache.result ||
    !cache.previous ||
    !cache.published ||
    !cache.chain?.size ||
    !cache.visibleIds ||
    !key.entry ||
    cache.sessionId !== key.sessionId ||
    cache.tabKey !== key.tabKey ||
    cache.entry !== key.entry
  ) {
    return false;
  }
  const previous = cache.previous;
  if (live === previous) return true;
  if (live.length !== previous.length) return false;
  for (let position = 0; position < previous.length; position += 1) {
    const before = previous[position]!;
    const after = live[position]!;
    if (before === after) continue;
    if (!isIrrelevantAssistantReplacement(before, after, cache.chain, cache.visibleIds)) {
      return false;
    }
  }
  return true;
}

/**
 * A replaced row the projection cannot read: an assistant row on both sides,
 * keeping its id and its parent, whose parent is not a chain call and which
 * the cached projection did not draw. Content, status and timestamps may
 * differ freely — that is exactly a streaming text delta in the main
 * conversation or a sibling delegate. Tool rows (including `Task` and any
 * chain child, drawn or live-activity only), parent changes, and id changes
 * all stay relevant.
 */
function isIrrelevantAssistantReplacement(
  before: UiMessage,
  after: UiMessage,
  chain: ReadonlySet<string>,
  visibleIds: ReadonlySet<string>,
): boolean {
  if (!before || !after) return false;
  if (before.role !== "assistant" || after.role !== "assistant") return false;
  if (typeof before.id !== "string" || !before.id || before.id !== after.id) return false;
  if (visibleIds.has(after.id)) return false;
  if (before.parentToolCallId !== after.parentToolCallId) return false;
  return !before.parentToolCallId || !chain.has(before.parentToolCallId);
}

/**
 * Try the owned content patch for one frame: same-length, same-order live
 * arrays under the same session/tab where every replaced row keeps its
 * chain facts (and, for drawn rows, its announcement coordinate), with an
 * equivalent history window in the entry.
 *
 * Equivalence is proven against the cached attribution rather than a new
 * one: the authoritative chain is reused only while no replaced row could
 * have moved it (`sameChainFacts`, the incremental cursor's own predicate),
 * and the entry is accepted only when its `pages` array is the cached
 * reference — a fresh pages array is a fresh history (page join or
 * same-range refresh), whatever rows it happens to share today, while
 * live ingest's object republish keeps the reference and still patches.
 * Anything the patch cannot prove falls through to the full compute.
 */
function tryPatch<T>(
  cache: SubagentLiveGateCache<T>,
  key: SubagentLiveGateKey,
  live: readonly UiMessage[],
): SubagentLiveGateResult<T> | undefined {
  const cached = cache.result;
  if (
    !cached?.patch ||
    !cached.visibleIds ||
    !cached.chain?.size ||
    !cache.previous ||
    !cache.published ||
    !key.entry ||
    cache.sessionId !== key.sessionId ||
    cache.tabKey !== key.tabKey
  ) {
    return undefined;
  }
  // History equivalence: the identical pages array. Live ingest
  // republishes the entry object every frame with that same array, which
  // must still patch; every page read publishes a fresh one — join,
  // replacement, or same-range refresh alike — and takes the full merge.
  if (cache.pages !== key.entry.pages) return undefined;
  const previous = cache.previous;
  if (live === previous) return undefined;
  if (live.length !== previous.length) return undefined;
  // Duplicate ids in either array make position-based identity unsafe.
  if (!uniqueIds(previous) || !uniqueIds(live)) {
    return undefined;
  }
  const chain = cached.chain;
  const visibleIds = cached.visibleIds;
  const activityIds = cached.liveActivityIds ?? EMPTY_IDS;
  const messageReplacements = new Map<string, UiMessage>();
  const activityReplacements = new Map<string, UiMessage>();
  let changed = false;
  for (let position = 0; position < previous.length; position += 1) {
    const before = previous[position]!;
    const after = live[position]!;
    if (before === after) continue;
    if (!before || !after) return undefined;
    if (!sameChainFacts(before, after)) return undefined;
    // A drawn row's coordinate is its position in the canonical order; a
    // change there is a reorder the shared sorter must judge, not a patch.
    const drawn = visibleIds.has(after.id);
    if (drawn && before.announceOrder !== after.announceOrder) return undefined;
    changed = true;
    if (drawn) messageReplacements.set(after.id, after);
    if (activityIds.has(after.id)) activityReplacements.set(after.id, after);
    // A row crossing into activity visibility changes the projection's
    // membership, which a replacement map cannot express. Membership is
    // judged by the shared activity predicate against the authoritative
    // chain, never by a gate-local derivation.
    const wasActivity = isLiveActivityCandidate(before, chain) && !visibleIds.has(before.id);
    const isActivity = isLiveActivityCandidate(after, chain) && !visibleIds.has(after.id);
    if (wasActivity !== isActivity) return undefined;
    if (isActivity && !activityIds.has(after.id)) return undefined;
    if (!isActivity && activityIds.has(after.id)) return undefined;
  }
  if (!changed) return undefined;
  const output = cached.patch(cache.result!.output, messageReplacements, activityReplacements);
  const result: SubagentLiveGateResult<T> = {
    output,
    visibleIds,
    chain,
    patch: cached.patch,
    liveActivityIds: cached.liveActivityIds,
  };
  cache.previous = live;
  cache.published = live;
  cache.entry = key.entry;
  cache.pages = key.entry.pages;
  cache.result = result;
  return result;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

function uniqueIds(rows: readonly UiMessage[]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.id !== "string") return false;
    if (seen.has(row.id)) return false;
    seen.add(row.id);
  }
  return true;
}
