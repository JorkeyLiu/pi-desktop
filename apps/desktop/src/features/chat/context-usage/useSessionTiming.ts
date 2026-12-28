import { useEffect, useRef, useState } from "react";
import type {
  AgentActivity,
  MessageUsage,
  SessionSummary,
  SessionTimingStatsRow,
  UiMessage,
} from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import {
  calculateSessionTimingBreakdown,
  calculateSessionTiming,
  foldSessionTimingStatisticsWithLive,
  loadEarlierSessionTimingWithStatistics,
  type SessionTimingBreakdown,
  type SessionTiming,
  type SessionTimingTotals,
} from "../../../lib/session-timing";
import { addThroughputTotals, type GenerationThroughputTotals } from "@pi-desktop/shared";
import type { SessionHistoryWindow } from "../../../stores/app-state";
import { sumOwnSessionThroughput } from "../../../lib/generation-throughput";
import { mergeSessionUsageSelections, selectSessionUsage } from "../../../lib/session-usage";

type HistoryLoadState = {
  key: string;
  status: "loading" | "ready" | "error";
  /** Legacy paged fold; the only history the cross-session cache may keep. */
  totals?: SessionTimingTotals;
  /**
   * Statistics rows for the currently open inspector only: folded against
   * the live window on every render and released on close/switch/unmount.
   * Never written to the cross-session cache below.
   */
  statisticsRows?: SessionTimingStatsRow[];
  statisticsStartsWithBoundary?: boolean;
};

type CachedSessionTiming = {
  key: string;
  totals: SessionTimingTotals;
};

const MAX_CACHED_SESSION_TIMINGS = 16;

export type SessionTimingView = {
  timing?: SessionTiming;
  breakdown?: SessionTimingBreakdown;
  historyStatus: "loading" | "ready" | "error";
  /** The session's own settled generation throughput, whole session not latest turn. */
  throughput?: GenerationThroughputTotals;
  /**
   * The current main session's cumulative own provider usage: earlier paged
   * history plus the live window, operation-deduped, child rows excluded.
   * While history is still loading (or failed) this is the live window only
   * and `usageComplete` is false — a partial fold must never pass as the
   * whole session.
   */
  usage?: MessageUsage;
  /** True only when every earlier page has loaded: the fold is the session. */
  usageComplete: boolean;
  /**
   * The latest usage-bearing main turn's usage across all its requests
   * (live window; the projection's turn boundary). Absent when no own turn
   * in the window measured usage.
   */
  latestTurnUsage?: MessageUsage;
};

export function useSessionTiming({
  enabled,
  session,
  sessionId,
  messages,
  history,
  isRunning,
  modelRequestActivity,
}: {
  enabled: boolean;
  session?: Pick<SessionSummary, "createdAt" | "updatedAt">;
  sessionId?: string;
  messages: UiMessage[];
  history?: SessionHistoryWindow;
  isRunning: boolean;
  modelRequestActivity?: AgentActivity;
}): SessionTimingView {
  const messageStart = history?.messageStart ?? 0;
  const hasMoreBefore = history?.hasMoreBefore === true;
  // The window's own boundary anchor (captured from the durable read, never
  // derived from the merged messages): absent keeps the host's unanchored
  // clamp semantics for older windows.
  const boundaryMessageId = history?.statisticsBoundaryMessageId;
  // Read-mode fence: a new window explicitly marked legacy (announce/rank,
  // delegation, paged cursors, remote) never enters the physical-prefix
  // statistics path; an absent mode (older cached window) keeps the
  // pre-fence unanchored physical compatibility.
  const statisticsLegacyMode = history?.statisticsReadMode === "legacy";
  const historyKey = `${sessionId ?? ""}:${messageStart}:${statisticsLegacyMode ? "legacy" : boundaryMessageId ?? ""}:${session?.updatedAt ?? ""}`;
  const historyCache = useRef(new Map<string, CachedSessionTiming>());
  const [historyLoad, setHistoryLoad] = useState<HistoryLoadState>();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !sessionId || !hasMoreBefore || messageStart <= 0) return;

    const cachedTiming = historyCache.current.get(sessionId);
    if (cachedTiming?.key === historyKey) {
      historyCache.current.delete(sessionId);
      historyCache.current.set(sessionId, cachedTiming);
      setHistoryLoad({
        key: historyKey,
        status: "ready",
        totals: cachedTiming.totals,
      });
      return;
    }

    const controller = new AbortController();
    setHistoryLoad({ key: historyKey, status: "loading" });
    void loadEarlierSessionTimingWithStatistics(
      messageStart,
      async (before, boundary) =>
        statisticsLegacyMode
          ? { supported: false }
          : api.getSessionStatistics(sessionId, before, boundary),
      async (options) => {
        const result = await api.getSession(sessionId, options);
        return result.session
          ? {
              messages: result.session.messages,
              messageStart: result.session.messageStart,
              hasMoreBefore: result.session.hasMoreBefore,
            }
          : null;
      },
      controller.signal,
      boundaryMessageId,
    ).then(
      (loaded) => {
        if (controller.signal.aborted) return;
        if (loaded.kind === "statistics") {
          // Active model only: held in this hook's state for the open
          // panel and history key, folded with the live window below and
          // released by the effect cleanup on close/switch/unmount.
          setHistoryLoad({
            key: historyKey,
            status: "ready",
            statisticsRows: loaded.rows,
            statisticsStartsWithBoundary: loaded.startsWithBoundary,
          });
          return;
        }
        const { totals } = loaded;
        if (
          !historyCache.current.has(sessionId) &&
          historyCache.current.size >= MAX_CACHED_SESSION_TIMINGS
        ) {
          const oldestSessionId = historyCache.current.keys().next().value;
          if (oldestSessionId) historyCache.current.delete(oldestSessionId);
        }
        historyCache.current.set(sessionId, { key: historyKey, totals });
        setHistoryLoad({ key: historyKey, status: "ready", totals });
      },
      () => {
        if (controller.signal.aborted) return;
        setHistoryLoad({ key: historyKey, status: "error" });
      },
    );

    return () => {
      controller.abort();
      // Release this key's active statistics rows with the panel/window
      // that owned them; a newer load's state is keyed differently and
      // stays untouched.
      setHistoryLoad((current) => (current?.key === historyKey ? undefined : current));
    };
  }, [enabled, hasMoreBefore, historyKey, messageStart, sessionId, boundaryMessageId, statisticsLegacyMode]);

  const historyStatus = !hasMoreBefore
    ? "ready"
    : historyLoad?.key === historyKey
      ? historyLoad.status
      : "loading";
  const activeLoad =
    historyStatus === "ready" && historyLoad?.key === historyKey ? historyLoad : undefined;
  // Statistics path: ONE fold over prefix + live window as a single
  // sequence (live rows win same-id overlaps), recomputed each render so
  // streaming updates fold in without another statistics request. Legacy
  // path: the cached paged totals, combined with the live fold as before.
  const statisticsTotals = activeLoad?.statisticsRows
    ? foldSessionTimingStatisticsWithLive(
        activeLoad.statisticsRows,
        messages,
        activeLoad.statisticsStartsWithBoundary ?? false,
        now,
      )
    : undefined;
  const earlierTotals = activeLoad?.totals;
  const timing = enabled && session
    ? calculateSessionTiming({
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        isRunning,
        messages,
        now,
        // Statistics path: the timing contract reads the SAME single fold
        // as the breakdown (authoritative computed figure, no re-sum).
        // Legacy path: earlier paged figure + live-only model sum.
        earlierModelResponseMs: statisticsTotals ? 0 : (earlierTotals?.modelResponseMs ?? 0),
        ...(statisticsTotals
          ? {
              computedModelResponse: {
                modelResponseMs: statisticsTotals.modelResponseMs,
                hasModelResponse: statisticsTotals.hasModelResponse,
              },
            }
          : {}),
      })
    : undefined;
  const breakdown = timing
    ? calculateSessionTimingBreakdown({
        elapsedMs: timing.elapsedMs,
        // The statistics totals already fold the live window; folding it
        // again here would double-count the seam.
        messages: statisticsTotals ? [] : messages,
        now,
        ...(statisticsTotals
          ? { earlierTotals: statisticsTotals }
          : earlierTotals
            ? { earlierTotals }
            : {}),
        ...(modelRequestActivity?.phase === "waiting-model"
          ? { activeNetworkRequestStartedAt: modelRequestActivity.since }
          : {}),
      })
    : undefined;
  // The session's own settled throughput: earlier history pages plus the live
  // window fold through one additive figure, so paging never narrows it to
  // the latest turn. Computed only while the inspector reads it.
  const throughput = enabled
    ? statisticsTotals
      ? statisticsTotals.throughput
      : addThroughputTotals(earlierTotals?.throughput, sumOwnSessionThroughput(messages))
    : undefined;
  // Cumulative own provider usage, same windowing as throughput: earlier
  // pages plus the live window re-union by operation identity, so a row
  // replayed across both counts once. Keyed to the same history load as
  // `earlierTotals`, so a session switch or a still-loading page can never
  // lend this session another session's figure, and the completeness flag
  // says plainly when the fold covers only the live window.
  const usageComplete = enabled && historyStatus === "ready";
  // One selection pass over the live window, merged seam-aware with the
  // earlier pages' selection: a turn spanning the history boundary keeps
  // both sides, and the merged session figure re-unions operations.
  const liveUsage = enabled && !statisticsTotals ? selectSessionUsage(messages) : undefined;
  const mergedUsage =
    enabled && !statisticsTotals
      ? mergeSessionUsageSelections(earlierTotals?.usageSelection, liveUsage)
      : undefined;
  const usage = statisticsTotals ? statisticsTotals.usage : mergedUsage?.sessionUsage;
  const latestTurnUsage = statisticsTotals
    ? statisticsTotals.usageSelection?.latestTurnUsage
    : mergedUsage?.latestTurnUsage;

  return { timing, breakdown, historyStatus, throughput, usage, usageComplete, latestTurnUsage };
}
