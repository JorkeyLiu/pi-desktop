import { useEffect, useMemo, useRef } from "react";
import {
  chainCallIdsForEvidence,
  findSubagentHistoryEntry,
  patchSubagentHistoryProjection,
  subagentHistoryIsFollowing,
  subagentHistoryMessages,
  subagentHistoryViewMessages,
  subagentLiveActivityRows,
} from "../lib/subagent-history";
import {
  createSubagentChainCache,
  type SubagentChainCache,
} from "../lib/subagent-index-incremental";
import {
  createSubagentLiveGateCache,
  resolveGatedLive,
  selectGatedLive,
  type SubagentLiveGateCache,
} from "../lib/subagent-live-gate";
import { EMPTY_TRANSCRIPT } from "../lib/transcript-reading";
import { useAppStore } from "../stores/app-store";
import type { UiMessage } from "@pi-desktop/shared";

/**
 * One delegate tab's own history source.
 *
 * The tab reads the chain's scoped window, its root `Task` context, and the
 * live rows the parent stream produced for the chain — all of it owned by the
 * entry, none of it derived from the main transcript window. Availability,
 * identity, and content therefore survive the parent replacing, reducing,
 * paginating, or restoring its own range.
 *
 * Opening the tab asks for the entry once. An entry a durable read already
 * finished returns immediately, so the effect cannot loop; an entry that live
 * rows touched since then refreshes its tail once instead of trusting a stale
 * page; a failed one stays an inline error until the reader asks to retry.
 *
 * The reading window is one contiguous interval, so paging has two directions
 * (`loadOlder`, `loadNewer`) and one explicit return to the tail (`loadLatest`).
 * `following` is that tail state, not a scroll position: only a window that
 * reaches the tail takes live output.
 */
type HistoryProjection = {
  messages: ReturnType<typeof subagentHistoryMessages>;
  liveActivity: ReturnType<typeof subagentLiveActivityRows>;
  transcriptMessages: ReturnType<typeof subagentHistoryViewMessages>;
};

export function useSubagentHistory(sessionId: string, tabKey: string) {
  const entry = useAppStore((state) =>
    findSubagentHistoryEntry(state.subagentHistory, sessionId, tabKey),
  );
  // The relevance gate's cursor must exist before the live selector runs:
  // the selector keeps returning the array the cached projection was built
  // from while streamed frames only replace unrelated assistant rows, so
  // those frames never re-render this hook. It is created lazily here and
  // dropped with the hook instance; no module-level state is retained.
  const liveGateRef = useRef<SubagentLiveGateCache<HistoryProjection> | null>(null);
  liveGateRef.current ??= createSubagentLiveGateCache<HistoryProjection>();
  const liveGate = liveGateRef.current;
  // Only the delegate's own session may contribute live rows. A tab keeps its
  // cached page while another conversation is on screen; the store already
  // routes those rows into the entry, so this array is only the current
  // publication's tail.
  const live = useAppStore((state) => {
    if (state.activeSessionId !== sessionId) return EMPTY_TRANSCRIPT;
    return selectGatedLive(
      liveGate,
      {
        sessionId,
        tabKey,
        entry: findSubagentHistoryEntry(state.subagentHistory, sessionId, tabKey),
      },
      state.messages,
    );
  });
  const ensureSubagentHistory = useAppStore((state) => state.ensureSubagentHistory);
  const loadOlderSubagentHistory = useAppStore((state) => state.loadOlderSubagentHistory);
  const loadNewerSubagentHistory = useAppStore((state) => state.loadNewerSubagentHistory);
  const loadLatestSubagentHistory = useAppStore((state) => state.loadLatestSubagentHistory);
  const retrySubagentHistory = useAppStore((state) => state.retrySubagentHistory);

  useEffect(() => {
    if (!sessionId || !tabKey) return;
    void ensureSubagentHistory({ sessionId, tabKey });
  }, [ensureSubagentHistory, sessionId, tabKey]);

  // One chain cursor for this tab's two per-frame derivations: both resolve
  // the chain over the same entry-plus-live evidence, so the second reuses
  // the first's membership while streamed rows keep their chain facts.
  const chainCacheRef = useRef<SubagentChainCache | null>(null);
  chainCacheRef.current ??= createSubagentChainCache();
  const chainCache = chainCacheRef.current;
  // The gate reuses the previous projection only for the narrow streaming
  // shape it can prove irrelevant: same-length arrays whose changed rows
  // are assistant replacements outside this chain (the main conversation's
  // text, a sibling delegate's text). Appends, tool/`Task` changes, paging,
  // session switches, and every other frame fall through to the full
  // projection below.
  const gate = liveGate;
  const { messages, liveActivity, transcriptMessages } = useMemo(
    () =>
      resolveGatedLive(
        gate,
        { sessionId, tabKey, entry },
        live,
        () => {
          // The authoritative chain for this projection, resolved once over
          // the same entry-plus-live evidence the merge reads. The gate
          // arms reuse only from this set — never from a chain of its own,
          // and never when the entry is missing or the set is empty.
          const chain = entry ? chainCallIdsForEvidence(entry, live, chainCache) : undefined;
          const nextMessages = subagentHistoryMessages(entry, live, chainCache);
          // The chain's current activity, projected from the same live tail —
          // not from the entry. Rows the history window already draws are
          // excluded, so a following tail that merged them inline never
          // shows them twice.
          const visibleIds = new Set(nextMessages.map((message) => message.id));
          const nextLiveActivity = subagentLiveActivityRows(entry, live, tabKey, visibleIds, chainCache);
          // One child projection for the transcript: durable window rows plus
          // the live activity the window has not drawn. Turns and their
          // prompts are built from this list, so a live child can never be
          // separated from its opening.
          const nextTranscriptMessages = subagentHistoryViewMessages(nextMessages, nextLiveActivity);
          // Owned content patch seam: splice replaced rows into the
          // previous projection with the shared preserve transform, then
          // re-derive the combined list with the same view merge.
          const patch = (
            previous: HistoryProjection,
            messageReplacements: ReadonlyMap<string, UiMessage>,
            activityReplacements: ReadonlyMap<string, UiMessage>,
          ): HistoryProjection =>
            patchSubagentHistoryProjection(previous, messageReplacements, activityReplacements);
          return {
            output: {
              messages: nextMessages,
              liveActivity: nextLiveActivity,
              transcriptMessages: nextTranscriptMessages,
            },
            visibleIds,
            chain,
            patch,
            liveActivityIds: new Set(nextLiveActivity.map((row) => row.id)),
          };
        },
      ).output,
    // The gate key is the memo's dependency surface: it re-checks relevance
    // on every live identity change and returns the cached objects when the
    // frame cannot affect this chain.
    [gate, sessionId, tabKey, entry, live, chainCache],
  );
  return {
    entry,
    messages,
    liveActivity,
    transcriptMessages,
    status: entry?.status ?? "loading",
    /** A read of already loaded rows is in flight; the rows stay rendered. */
    refreshing: entry?.refreshing === true,
    hasMoreBefore: entry?.hasMoreBefore === true,
    hasMoreAfter: entry?.hasMoreAfter === true,
    /** The window reaches the tail, so live output belongs in it. */
    following: subagentHistoryIsFollowing(entry),
    /** A forward page could not move the window; only a latest read advances. */
    laterStalled: entry?.laterStalled === true,
    focus: entry?.focus ?? null,
    error: entry?.error,
    loadOlder: () => {
      if (!sessionId || !tabKey) return;
      void loadOlderSubagentHistory({ sessionId, tabKey });
    },
    loadNewer: (): Promise<void> => {
      if (!sessionId || !tabKey) return Promise.resolve();
      return loadNewerSubagentHistory({ sessionId, tabKey });
    },
    loadLatest: () => {
      if (!sessionId || !tabKey) return;
      void loadLatestSubagentHistory({ sessionId, tabKey });
    },
    retry: () => {
      if (!sessionId || !tabKey) return;
      void retrySubagentHistory({ sessionId, tabKey });
    },
  };
}
