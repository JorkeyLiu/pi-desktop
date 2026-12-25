import {
  createContext,
  useContext,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import type { UiMessage } from "@pi-desktop/shared";
import { subagentTranscriptIndex } from "./subagent-index";
import type { SubagentMetrics } from "./subagent-metrics";
import { shareSubagentMetricsMap } from "./subagent-metrics-values";

/**
 * The totals of every delegation chain in the conversation, keyed by the
 * `Task` call id of each segment.
 *
 * A resume chain is one child session continued by later `Task` calls
 * (ADR 0279), so its turns, tool calls, spend and latest occupancy belong to
 * the chain rather than to the invocation a card happens to represent. The
 * child's own tab header already reads them through
 * `aggregateChainMetricsFromMessages`; a card that folded its own payload
 * would state a per-run segment instead and disagree with the tab it opens.
 * The transcript surface therefore reads each chain's fold from the
 * conversation's single canonical index — one fold per chain, and the one
 * index object the source snapshot reuses across inert revisions — and
 * every card of that chain reads the same object. A surface without a
 * provider falls back to the call's own payload.
 */
const SubagentChainMetricsContext =
  createContext<ReadonlyMap<string, SubagentMetrics> | null>(null);

/**
 * The conversation's chain totals by `Task` call id, or `null` outside a
 * transcript surface.
 */
export function useSubagentChainMetrics(): ReadonlyMap<string, SubagentMetrics> | null {
  return useContext(SubagentChainMetricsContext);
}

/**
 * Fold every resume chain once, keyed by the call id of each of its segments.
 *
 * The fold is the canonical `aggregateChainMetricsFromMessages` — the same
 * one the conversation's index resolves — so a card, the composer's dock row
 * and the child's tab header cannot state the same child differently. A chain
 * that reported nothing carries no entry at all: a caller renders nothing
 * instead of an invented zero row. The messages handed over are the source
 * array itself, so a registered conversation reuses the one snapshot-owned
 * index instead of folding a second, locally filtered copy of the facts.
 */
export function subagentChainMetricsByIdentity(
  messages: readonly UiMessage[],
): ReadonlyMap<string, SubagentMetrics> {
  return subagentTranscriptIndex(messages).metricsByCallId;
}

export function SubagentChainMetricsProvider({
  messages,
  children,
}: {
  messages: readonly UiMessage[];
  children: ReactNode;
}) {
  // The canonical index is memoized on the source snapshot: an inert
  // revision resolves to the very same index, so the map below does not move.
  // A relevant rebuild folds every chain afresh, so unchanged chains regain
  // their previous value object through structural sharing — a card keyed on
  // its own chain's reference keeps its render boundary while a sibling
  // chain's update publishes a new map. Sharing never mutates the canonical
  // map or its values, and a moved chain always carries the new fold.
  const rawMetrics = useMemo(
    () => subagentChainMetricsByIdentity(messages),
    [messages],
  );
  const metricsRef = useRef<ReadonlyMap<string, SubagentMetrics>>(rawMetrics);
  const metrics = shareSubagentMetricsMap(metricsRef.current, rawMetrics);
  metricsRef.current = metrics;
  return (
    <SubagentChainMetricsContext.Provider value={metrics}>
      {children}
    </SubagentChainMetricsContext.Provider>
  );
}
