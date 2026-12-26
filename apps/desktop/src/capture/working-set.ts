/**
 * Content-free renderer working-set scalars for the heavy-session product
 * harness. Reached only through the lazy capture gate in `renderer-api.ts`:
 * the module ships in the bundle but stays inert until the trusted test
 * main world opts in with the working-set flag. It answers only with
 * counts, cursors and flags already present in the live store/runtime —
 * no messages, identities, or store reference ever leaves it — and it
 * retains nothing, builds no projection or index, and scans no history.
 *
 * Whole-cache bytes are reported only as the session runtime's own
 * maintained estimates (`sessionTranscriptCache.estimatedBytes` against
 * `byteBudget`): the runtime already prices every cache write
 * incrementally, so this read walks nothing. The one exception is an
 * explicit, bounded sample of the active transcript's newest rows
 * (lengths only, never the bodies).
 */
import type { AppState } from "../stores/app-store";
import { peekTranscriptProjection } from "../lib/transcript-projection";
import { peekSessionMessageSnapshot } from "../lib/session-transcript-updates";
import { SUBAGENT_HISTORY_LIMIT } from "../lib/subagent-history";

export type WorkingSetBytes = {
  /** Exact byte accounting is absent; see the module header. */
  status: "not-measured";
  /** UTF-16 code units of the sampled newest active rows only. */
  sampledActiveContentUtf16CodeUnits: number | null;
  sampledActiveContentRows: number;
};

export type RendererWorkingSet = {
  schema: "renderer-working-set/v1";
  /** True when `expectedSessionId` was given and matches the active session. */
  activeSessionMatches: boolean | null;
  /** Rows in the active transcript's loaded array (`state.messages`). */
  activeMessages: number;
  /** Loaded-history window of the active session, when the store has one. */
  activeHistoryWindow: {
    messageStart: number;
    hasMoreBefore: boolean;
    contentLimited: boolean;
    childPayloadProjected: boolean;
  } | null;
  /**
   * Retained panes (bounded by the store's own pane limit) and the rows
   * each retained transcript still holds. The active session's retained
   * copy is the same array as `activeMessages` and is not double-counted
   * in `retainedTranscriptRowsExcludingActive`.
   */
  retainedPanes: number;
  retainedTranscriptRows: number;
  retainedTranscriptRowsExcludingActive: number;
  /** Delegate-history cache: at most SUBAGENT_HISTORY_LIMIT entries overall. */
  subagentHistory: {
    entries: number;
    /** Rows across every cached entry (bounded by the entry limit × pages). */
    messageRows: number;
    /** Root Task rows held as entry context. */
    contextRows: number;
    limit: number;
    /** Entries belonging to the active session, when one is active. */
    activeSessionEntries: number | null;
    /**
     * Per-entry lengths for the active session, newest-touched first,
     * capped at the cache limit. Anonymous: no ids, keys, or bodies.
     */
    activeSessionEntryRows: { messages: number; context: number }[];
  };
  /**
   * Main-session transcript cache aggregate from the session runtime —
   * entry/row counts only; the cached arrays themselves never leave the
   * runtime. `null` when no runtime seam was supplied (unit contexts).
   */
  sessionTranscriptCache: {
    entries: number;
    rows: number;
    includesActiveSession: boolean | null;
    /** Runtime-maintained estimated bytes across all cache entries. */
    estimatedBytes: number | null;
    /** The cache's soft byte budget (64 MiB), as a scalar. */
    byteBudget: number | null;
    /** Estimated bytes of the active session's entry, when cached. */
    activeSessionEstimatedBytes: number | null;
    /** Estimated bytes over protected entries (the soft-budget floor). */
    protectedEstimatedBytes: number | null;
    /**
     * Per-entry estimates sorted descending: anonymous size
     * fingerprints (no ids) proving a heavy entry's residency.
     */
    entryEstimatedBytesDesc: number[] | null;
    /**
     * Whether the session named by the caller's expected-session probe
     * is currently a cache entry (`null` when no probe was given). The
     * id itself never leaves the seam.
     */
    requestedSessionIncludes: boolean | null;
    /** That probed entry's estimated bytes, when it is cached. */
    requestedSessionEstimatedBytes: number | null;
  } | null;
  /**
   * Counts of the projection/index the live render already built for the
   * active array, when one exists. Peek-only: an absent projection is
   * reported as `null`, never built for the measurement.
   */
  activeProjection: {
    entries: number;
    visible: number;
    history: number;
    snapshotBlocks: number;
    snapshotPositions: number;
    snapshotUnique: boolean;
  } | null;
  bytes: WorkingSetBytes;
};

/** Newest active rows sampled for the content length estimate. */
const SAMPLE_ROWS = 8;

function utf16Length(text: string): number {
  return text.length;
}

/**
 * Read the current working-set scalars. Every input is an existing store
 * or runtime view; nothing is mutated, retained, or built. `cacheCounts`
 * comes from the internal session runtime (see `cacheScalars` there).
 */
export function readRendererWorkingSet(
  state: AppState,
  options?: {
    expectedSessionId?: string;
    cacheCounts?: {
      entries: number;
      rows: number;
      includesActiveSession: boolean | null;
      estimatedBytes?: number | null;
      byteBudget?: number | null;
      sessionEstimatedBytes?: number | null;
      protectedEstimatedBytes?: number | null;
      entryEstimatedBytesDesc?: number[] | null;
      requestedSessionIncludes?: boolean | null;
      requestedSessionEstimatedBytes?: number | null;
    } | null;
  },
): RendererWorkingSet {
  const activeSessionId = state.activeSessionId ?? null;
  const historyWindow = activeSessionId ? state.sessionHistory[activeSessionId] : undefined;

  let retainedRows = 0;
  let retainedRowsExcludingActive = 0;
  for (const id of state.retainedSessionIds) {
    const rows = state.retainedTranscripts[id]?.length ?? 0;
    retainedRows += rows;
    if (id !== activeSessionId) retainedRowsExcludingActive += rows;
  }

  // Delegate entries are capped store-wide by SUBAGENT_HISTORY_LIMIT
  // (pruneSubagentHistory), so this walk touches at most that many
  // entries and reads only array lengths.
  let subagentEntries = 0;
  let subagentMessageRows = 0;
  let subagentContextRows = 0;
  const activeEntries: { messages: number; context: number; touched: number }[] = [];
  for (const bucket of Object.values(state.subagentHistory)) {
    for (const entry of Object.values(bucket)) {
      subagentEntries += 1;
      subagentMessageRows += entry.messages.length;
      subagentContextRows += entry.context.length;
      if (activeSessionId !== null && entry.sessionId === activeSessionId) {
        activeEntries.push({
          messages: entry.messages.length,
          context: entry.context.length,
          touched: entry.touched,
        });
      }
    }
  }
  activeEntries.sort((a, b) => b.touched - a.touched);
  const activeEntryRows = activeEntries
    .slice(0, SUBAGENT_HISTORY_LIMIT)
    .map(({ messages, context }) => ({ messages, context }));

  // Peek-only: both lookups are WeakMap gets keyed by the live array. The
  // projection is probed with both compactions identities call sites use
  // (the store's slice for this session, and the projection module's
  // default empty slice). A miss reports `null` instead of building.
  const compactions = activeSessionId
    ? state.sessionCompactions[activeSessionId] ?? []
    : [];
  const projection =
    peekTranscriptProjection(state.messages, compactions) ??
    peekTranscriptProjection(state.messages);
  const snapshot = peekSessionMessageSnapshot(state.messages);
  const activeProjection =
    projection ?? snapshot
      ? {
          entries: projection?.entries.length ?? 0,
          visible: projection?.visible.length ?? 0,
          history: projection?.history.length ?? 0,
          snapshotBlocks: snapshot?.blocks.length ?? 0,
          snapshotPositions: snapshot?.positions.size ?? 0,
          snapshotUnique: snapshot?.unique ?? false,
        }
      : null;

  const sampled = state.messages.slice(-SAMPLE_ROWS);
  let sampledUnits = 0;
  for (const message of sampled) sampledUnits += utf16Length(message.content ?? "");

  return {
    schema: "renderer-working-set/v1" as const,
    activeSessionMatches:
      options?.expectedSessionId === undefined
        ? null
        : options.expectedSessionId === activeSessionId,
    activeMessages: state.messages.length,
    activeHistoryWindow: historyWindow
      ? {
          messageStart: historyWindow.messageStart,
          hasMoreBefore: historyWindow.hasMoreBefore,
          contentLimited: historyWindow.contentLimited ?? false,
          childPayloadProjected: historyWindow.childPayloadProjected ?? false,
        }
      : null,
    retainedPanes: state.retainedSessionIds.length,
    retainedTranscriptRows: retainedRows,
    retainedTranscriptRowsExcludingActive: retainedRowsExcludingActive,
    subagentHistory: {
      entries: subagentEntries,
      messageRows: subagentMessageRows,
      contextRows: subagentContextRows,
      limit: SUBAGENT_HISTORY_LIMIT,
      activeSessionEntries: activeSessionId === null ? null : activeEntries.length,
      activeSessionEntryRows: activeEntryRows,
    },
    sessionTranscriptCache: options?.cacheCounts
      ? {
          entries: options.cacheCounts.entries,
          rows: options.cacheCounts.rows,
          includesActiveSession: options.cacheCounts.includesActiveSession,
          estimatedBytes: options.cacheCounts.estimatedBytes ?? null,
          byteBudget: options.cacheCounts.byteBudget ?? null,
          activeSessionEstimatedBytes:
            options.cacheCounts.sessionEstimatedBytes ?? null,
          protectedEstimatedBytes:
            options.cacheCounts.protectedEstimatedBytes ?? null,
          entryEstimatedBytesDesc:
            options.cacheCounts.entryEstimatedBytesDesc ?? null,
          requestedSessionIncludes:
            options.cacheCounts.requestedSessionIncludes ?? null,
          requestedSessionEstimatedBytes:
            options.cacheCounts.requestedSessionEstimatedBytes ?? null,
        }
      : null,
    activeProjection,
    bytes: {
      status: "not-measured",
      sampledActiveContentUtf16CodeUnits: sampled.length ? sampledUnits : null,
      sampledActiveContentRows: sampled.length,
    },
  };
}
