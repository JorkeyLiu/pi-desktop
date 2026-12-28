import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatToolDuration } from "../../../lib/tool-display";
import { formatCompactTokens } from "../../../lib/subagent-ui-metrics";
import {
  HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS,
  handoffActivityTriggerSnapshot,
  isHandoffActivityVisibleAt,
  isTerminalHandoffPhase,
  visibleHandoffActivities,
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
  // Standalone rows tick themselves; list-mounted rows receive the list's
  // ticking `now` above, which also drives this re-render through tick.
  void tick;
  // A completed attempt is never a footer: its durable checkpoint row is
  // the permanent trace. A failed/cancelled terminal renders only inside
  // its brief visible window; the list below owns the expiry tick.
  if (status.phase === "completed") return null;
  if (!isHandoffActivityVisibleAt(stored, now ?? Date.now())) return null;
  const effectiveNow = now ?? Date.now();
  const endMs = status.endedAt ?? effectiveNow;
  const elapsedMs = Math.max(0, endMs - status.startedAt);
  const elapsed = formatToolDuration(elapsedMs / 1000);
  const outcome =
    status.phase === "failed"
      ? "failed"
      : status.phase === "cancelled"
        ? (status.disposition ?? "cancelled")
        : status.phase;
  // Live labels state only the work actually in flight: handing off on the
  // first send, regenerating the summary on a retry. Terminal failure /
  // cancellation labels state the outcome and nothing the frame did not
  // prove (in particular, not that the original context was kept).
  const label =
    status.phase === "generating"
      ? t("chat.handoffActivityGenerating", { generation: status.generation })
      : status.phase === "retrying"
        ? t("chat.handoffActivityRetrying", {
            attempt: status.attempt,
            maxAttempts: status.maxAttempts,
          })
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
  const [now, setNow] = useState(() => Date.now());
  const hasLive = activities.some(
    (entry) =>
      !entry.closed &&
      (entry.status.phase === "generating" || entry.status.phase === "retrying"),
  );
  // One mounted clock for the whole list: while anything is live it ticks
  // every second, so elapsed advances with no new props and the same
  // `now` that expires terminals also ages live rows.
  useEffect(() => {
    if (!hasLive) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLive]);
  // Arm the nearest terminal expiry; keyed on `now` as well as the
  // activities so that once the first expiry fires (and its row leaves
  // the visible set) the effect rearms for the next pending expiry
  // instead of leaving a later failure on screen forever.
  useEffect(() => {
    const pendingExpiries = activities
      .filter(
        (entry) =>
          !entry.closed &&
          (entry.status.phase === "failed" || entry.status.phase === "cancelled") &&
          entry.status.endedAt !== undefined,
      )
      .map((entry) => (entry.status.endedAt as number) + HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS)
      .filter((expiry) => expiry > now);
    if (pendingExpiries.length === 0) return undefined;
    // Delay is measured from the real clock, not the last tick: after a
    // live->terminal switch the tick state can be up to a second stale.
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, Math.min(...pendingExpiries) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [activities, now]);
  const visible = visibleHandoffActivities(activities, now);
  if (visible.length === 0) return null;
  return (
    <div className="handoff-activity-list">
      {visible.map((stored) => (
        <HandoffActivityRow key={stored.status.operationId} stored={stored} now={now} />
      ))}
    </div>
  );
}
