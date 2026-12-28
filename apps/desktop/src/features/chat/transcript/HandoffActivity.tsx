import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatToolDuration } from "../../../lib/tool-display";
import { formatCompactTokens } from "../../../lib/subagent-ui-metrics";
import {
  handoffActivityTriggerSnapshot,
  isTerminalHandoffPhase,
  type StoredHandoffActivity,
} from "../../../lib/handoff-visibility";
/**
 * One live handoff generation attempt, stated truthfully from its frames:
 * the candidate generation, the real send counters, and elapsed time
 * derived from the runtime's own `startedAt` origin. A terminal frame
 * reports exactly how it settled — installed (and, only then, that the run
 * continued automatically), failed (original context kept, category code
 * only), cancelled, superseded, or discarded. Nothing here claims an
 * install the `completed` terminal did not confirm.
 */
export function HandoffActivityRow({
  stored,
  now,
}: {
  stored: StoredHandoffActivity;
  /** Current epoch ms for live elapsed; tests pin it through SSR props. */
  now?: number;
}) {
  const { t, i18n } = useTranslation();
  const { status } = stored;
  const snapshot = handoffActivityTriggerSnapshot(status);
  const snapshotParts = snapshot
    ? [
        ...(snapshot.thresholdTokens !== undefined
          ? [
              t("chat.handoffActivityThreshold", {
                value: formatCompactTokens(snapshot.thresholdTokens, i18n.language),
              }),
            ]
          : []),
        ...(snapshot.estimatedContextTokens !== undefined
          ? [
              t("chat.handoffActivityEstimatedContext", {
                value: formatCompactTokens(snapshot.estimatedContextTokens, i18n.language),
              }),
            ]
          : []),
        ...(snapshot.latestMeasuredContextTokens !== undefined
          ? [
              t("chat.handoffActivityLatestMeasured", {
                value: formatCompactTokens(snapshot.latestMeasuredContextTokens, i18n.language),
              }),
            ]
          : []),
      ]
    : [];
  const live = !isTerminalHandoffPhase(status.phase);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [live]);
  void tick;
  const effectiveNow = now ?? Date.now();
  const endMs = status.endedAt ?? effectiveNow;
  const elapsedMs = Math.max(0, endMs - status.startedAt);
  const elapsed = formatToolDuration(elapsedMs / 1000);
  const outcome =
    status.phase === "completed"
      ? "installed"
      : status.phase === "failed"
        ? "failed"
        : status.phase === "cancelled"
          ? (status.disposition ?? "cancelled")
          : status.phase;
  const label =
    status.phase === "generating"
      ? t("chat.handoffActivityGenerating", { generation: status.generation })
      : status.phase === "retrying"
        ? t("chat.handoffActivityRetrying", {
            generation: status.generation,
            attempt: status.attempt,
            maxAttempts: status.maxAttempts,
          })
        : status.phase === "completed"
          ? t("chat.handoffActivityCompleted", { generation: status.generation })
          : status.phase === "failed"
            ? t("chat.handoffActivityFailed", { generation: status.generation })
            : status.disposition === "stale"
              ? t("chat.handoffActivityStale", { generation: status.generation })
              : status.disposition === "disposed"
                ? t("chat.handoffActivityDisposed", { generation: status.generation })
                : t("chat.handoffActivityCancelled", { generation: status.generation });
  return (
    <div
      className={`handoff-activity${status.phase === "failed" ? " handoff-activity-failed" : ""}`}
      data-testid="handoff-activity"
      data-operation-id={status.operationId}
      data-owner={status.owner}
      data-phase={status.phase}
      data-generation={status.generation}
      data-attempt={status.attempt}
      data-max-attempts={status.maxAttempts}
      data-elapsed-ms={elapsedMs}
      data-outcome={outcome}
      data-threshold-tokens={snapshot?.thresholdTokens}
      data-estimated-context-tokens={snapshot?.estimatedContextTokens}
      data-latest-measured-context-tokens={snapshot?.latestMeasuredContextTokens}
      role="status"
    >
      <span className="handoff-activity-line">
        <span className="handoff-activity-label">{label}</span>
        <span className="handoff-activity-elapsed">{elapsed}</span>
        {status.phase === "failed" && status.errorCode ? (
          <span className="handoff-activity-error">{status.errorCode}</span>
        ) : null}
      </span>
      {snapshotParts.length > 0 ? (
        <span className="handoff-activity-trigger" data-testid="handoff-activity-trigger">
          {snapshotParts.join(" · ")}
        </span>
      ) : null}
    </div>
  );
}

/** Every stored attempt for one pane, in arrival shape (operation keyed). */
export function HandoffActivityList({
  activities,
}: {
  activities: readonly StoredHandoffActivity[];
}) {
  if (activities.length === 0) return null;
  return (
    <div className="handoff-activity-list">
      {activities.map((stored) => (
        <HandoffActivityRow key={stored.status.operationId} stored={stored} />
      ))}
    </div>
  );
}
