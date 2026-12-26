import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../../../../stores/app-store";
import { getTranscriptProjection } from "../../../../lib/transcript-projection";
import { subagentTranscriptIndex } from "../../../../lib/subagent-index";
import {
  collectDockSubagents,
  reuseDockSubagentRows,
  type DockSubagent,
} from "../subagent-dock-model";

const EMPTY_EXPANSION: Record<string, boolean> = {};

/**
 * The running child agents of one session, read from the chat's own projection.
 *
 * `getTranscriptProjection` is the projection the transcript renders, and
 * `isRunning` is the same session run flag the transcript's liveness trace
 * uses, so the dock can never disagree with the transcript about which
 * delegation is still live.
 */
export function useSubagentDock(sessionId: string | undefined): DockSubagent[] {
  const messages = useAppStore((state) => state.messages);
  const running = useAppStore((state) => state.isRunning);
  // Live-truth delegation ids from the status restored on session open
  // (and refreshed by every status event). Present-but-empty means the
  // owning process executes nothing: a persisted `running` user marker
  // is stale. Absent keeps the model's snapshot behavior (ADR 0353).
  const executingDelegationIds = useAppStore((state) =>
    sessionId ? state.agentStatuses[sessionId]?.executingDelegationIds : undefined,
  );
  const executingSet = useMemo(
    () => (executingDelegationIds ? new Set(executingDelegationIds) : undefined),
    [executingDelegationIds],
  );
  const compactions = useAppStore((state) =>
    sessionId ? state.sessionCompactions[sessionId] : undefined,
  );
  const projection = useMemo(
    () => getTranscriptProjection(messages, compactions),
    [messages, compactions],
  );
  // Streamed text changes the messages array without changing the chain
  // analysis. The canonical index reuses its previous immutable answer when
  // the registered source diff cannot move a delegation fact, and rebuilds
  // only when a delegation row actually changes — no local cursor here.
  const index = useMemo(() => subagentTranscriptIndex(messages), [messages]);
  // The collected rows are rebuilt from scratch on every revision, so an
  // inert streamed-token update would otherwise hand the dock all-new row
  // objects even when the index above was reused whole. Structural sharing
  // against the previous committed revision restores identity for rows whose
  // every field is unchanged (see `reuseDockSubagentRows`), which is what lets
  // the memoized rows skip rendering — and their metrics formatting —
  // until a fact actually moves. The cache advances in a layout effect,
  // not in the memo factory: abandoned or deferred renders must not
  // replace the committed rows the next revision shares against, and
  // the layout phase runs before any later render can read the cache,
  // so it can never be stale for the revision that follows.
  const previousRows = useRef<DockSubagent[]>([]);
  const rows = useMemo(
    () =>
      reuseDockSubagentRows(
        previousRows.current,
        collectDockSubagents({
          messages,
          history: projection.history,
          tail: projection.entries.at(-1),
          running,
          ...(executingSet ? { executingDelegationIds: executingSet } : {}),
          index,
        }),
      ),
    [messages, projection, running, executingSet, index],
  );
  useLayoutEffect(() => { previousRows.current = rows; }, [rows]);
  return rows;
}

/**
 * The disclosure choice of one session, kept while the composer stays mounted.
 *
 * The composer is mounted once for the chat surface, so a single local boolean
 * would carry one session's choice into the next. The record is per session and
 * in memory only: no persisted store, no cross-restart state, and the choice
 * survives live updates and a switch back to the session.
 */
export function useSubagentDockExpansion(
  sessionId: string | undefined,
): [expanded: boolean, toggle: () => void] {
  const [bySession, setBySession] = useState(EMPTY_EXPANSION);
  const expanded = Boolean(sessionId && bySession[sessionId]);
  const toggle = useCallback(() => {
    if (!sessionId) return;
    setBySession((current) => ({
      ...current,
      [sessionId]: current[sessionId] !== true,
    }));
  }, [sessionId]);
  return [expanded, toggle];
}
