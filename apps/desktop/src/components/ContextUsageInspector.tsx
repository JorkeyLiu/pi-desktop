import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { portalToBody } from "../lib/portal-visibility";
import { useTranslation } from "react-i18next";
import {
  formatCompactTokenCount,
  type MessageUsage,
  type UiMessage,
} from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { formatToolDuration } from "../lib/tool-display";
import { Button, SegmentedControl, TooltipButton } from "./ui";
import {
  activeContextRebuildMark,
  canUndoContextRebuild,
  contextRebuildAvailability,
  contextRebuildMode,
  currentContextEstimate,
  latestWindowCompactionMark,
  pendingContextOperation,
  type ContextRebuildMode,
} from "../lib/context-rebuild";
import {
  aggregateToolTokenUsage,
  calculateCacheRate,
  calculateContextUsage,
  contextOccupancyTokens,
  contextUsageView,
  resolveContextUsageDisplay,
} from "../lib/context-usage";
import {
  placeContextInspector,
  type ContextInspectorPlacement,
} from "../lib/context-inspector-position";
import {
  formatThroughputRate,
  throughputPerSecond,
} from "../lib/generation-throughput";
import { useSessionTiming } from "../features/chat/context-usage/useSessionTiming";

const CONTEXT_RING_RADIUS = 9;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;
// A checkpoint estimate is not a provider measurement. It never enters the
// provider breakdown, turn total, or cache statistics below; those keep the
// session's own measured usage even while the leading figures use the estimate.
function hasProviderTokenUsage(usage: MessageUsage): boolean {
  return contextOccupancyTokens(usage) > 0 || usage.cost !== undefined;
}

export function ContextUsageInspector({
  usage,
  contextWindow,
  tools,
}: {
  usage: MessageUsage;
  turnUsage: MessageUsage;
  contextWindow: number;
  tools: UiMessage[];
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.language || "en";
  const panelId = useId();
  // The inspector reports the newest real compaction — the baseline a rebuild
  // projects from and an undo returns to. A rebuild and its inverse are
  // operations over that baseline, so neither replaces the figure shown here.
  const sessionMarks = useAppStore((state) =>
    state.activeSessionId
      ? state.sessionCompactions[state.activeSessionId]
      : undefined,
  );
  const compaction = latestWindowCompactionMark(sessionMarks);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [popoverPosition, setPopoverPosition] =
    useState<ContextInspectorPlacement | null>(null);
  const sessionId = useAppStore((state) => state.activeSessionId);
  const session = useAppStore((state) =>
    state.sessions.find((candidate) => candidate.id === state.activeSessionId),
  );
  const sessionMessages = useAppStore((state) => state.messages);
  // The installed checkpoint describes the context of the next request. Its
  // estimate governs the ring and the panel immediately, including after undo
  // and after a reload from the persisted checkpoint chain.
  const estimate = currentContextEstimate(sessionMessages, sessionMarks);
  const sessionHistory = useAppStore((state) =>
    state.activeSessionId
      ? state.sessionHistory[state.activeSessionId]
      : undefined,
  );
  // A rebuild and its undo belong to the session whose inspector is open: their
  // pending state and their transcript both come from that session, never from
  // a neighbour.
  const contextPending = useAppStore((state) =>
    pendingContextOperation(state.pendingContextRebuilds, state.activeSessionId),
  );
  const rebuildAvailability = contextRebuildAvailability(
    session,
    sessionId,
    sessionMessages.length > 0,
  );
  // Both controls sit in one footer, and either request in flight covers them
  // both: the runtime accepts one context operation per session, so offering a
  // second while the first is queued or applying would only race it.
  const undoAvailable = canUndoContextRebuild(sessionMarks);
  const actionsBusy = contextPending !== undefined;
  // The projection this rebuild asks for. It is a per-panel choice, never a
  // persisted setting: the newest installed rebuild's own mode is what a
  // reopened panel starts on, a session switch re-derives it, and while a
  // rebuild is queued or applying the pending record's mode wins so the panel
  // states what is actually waiting.
  const installedMode = contextRebuildMode(activeContextRebuildMark(sessionMarks));
  const [modeChoice, setModeChoice] = useState<{
    sessionId: string | undefined;
    mode: ContextRebuildMode;
  } | null>(null);
  // The reader's own selection only speaks for the session whose panel made it.
  const chosenMode =
    modeChoice && modeChoice.sessionId === sessionId
      ? modeChoice.mode
      : installedMode;
  const mode = contextPending?.mode ?? chosenMode;
  const modeLocked = actionsBusy || rebuildAvailability !== "available";
  const rebuildActionTitle =
    mode === "message_flow"
      ? t("chat.contextRebuildActionTitleMessageFlow")
      : t("chat.contextRebuildActionTitle");
  const actionsStatus = contextPending
    ? t(
        contextPending.operation === "undo"
          ? contextPending.phase === "applying"
            ? "chat.contextUndoApplying"
            : "chat.contextUndoQueued"
          : contextPending.phase === "applying"
            ? "chat.contextRebuildApplying"
            : "chat.contextRebuildQueued",
      )
    : rebuildAvailability === "unsupported"
      ? t("contextRebuild.unsupported")
      : undoAvailable
        ? t("chat.contextUndoAvailable")
        : rebuildAvailability === "empty"
          ? t("contextRebuild.nothingToRebuild")
          : "";
  const isSessionRunning = useAppStore((state) =>
    state.activeSessionId
      ? state.runningSessions[state.activeSessionId] ?? state.isRunning
      : false,
  );
  const modelRequestActivity = useAppStore((state) =>
    state.activeSessionId
      ? state.agentStatuses[state.activeSessionId]?.activity
      : undefined,
  );
  const sessionTiming = useSessionTiming({
    enabled: open,
    session,
    sessionId,
    messages: sessionMessages,
    history: sessionHistory,
    isRunning: isSessionRunning,
    modelRequestActivity,
  });
  const context = calculateContextUsage(usage, contextWindow);
  // The rebuilt checkpoint records the same estimator over the before/after
  // request input. Only the leading capacity figures use its after value;
  // provider totals below stay the provider's own last measurement.
  const estimatedContext = estimate
    ? calculateContextUsage(
        {
          inputTokens: estimate.afterTokens,
          outputTokens: 0,
          totalTokens: estimate.afterTokens,
        },
        contextWindow,
      )
    : undefined;
  const leadingContext = estimatedContext ?? context;
  const providerUsageMeasured = hasProviderTokenUsage(usage);
  // The display preference flips the leading figure only; capacity colors
  // still follow remaining space so the warning state keeps one meaning.
  const usageDisplay = useAppStore((state) =>
    resolveContextUsageDisplay(state.settings?.contextUsageDisplay),
  );
  const display = contextUsageView(leadingContext, usageDisplay);
  // Occupancy stays the last model request (the ring's leading figure). The
  // turn total is the latest measured main turn across all its requests, and
  // the provider row below is the whole session's cumulative own usage —
  // earlier paged history plus the live window, operation-deduped, child
  // rows excluded — never the last request alone. While earlier history is
  // still loading the fold covers only the live window and is marked
  // incomplete rather than masquerading as the session. When the window
  // carries no own usage at all (an estimate-only session), the last
  // measured request remains the figure, exactly as before.
  const providerUsage = sessionTiming.usage ?? usage;
  // Complete means the fold itself is whole: a loading/failed history page
  // keeps the visible localized partial scope even when the last measured
  // request still supplies the figures via the fallback above.
  const usageSessionComplete = sessionTiming.usageComplete && sessionTiming.usage !== undefined;
  const turnTotal = sessionTiming.latestTurnUsage
    ? contextOccupancyTokens(sessionTiming.latestTurnUsage)
    : contextOccupancyTokens(usage);
  // One session average: the whole session's settled own responses, not the
  // latest turn alone. Failed, aborted, and in-flight turns never contribute;
  // `—` when the session reported no usable figure.
  const throughput = throughputPerSecond(sessionTiming.throughput);
  const cacheRate = calculateCacheRate(
    providerUsage.inputTokens,
    providerUsage.cacheReadTokens,
    providerUsage.cacheWriteTokens,
  );
  const formatTimingValue = (durationMs?: number, percent?: number) => {
    if (sessionTiming.historyStatus === "loading") return "…";
    if (sessionTiming.historyStatus === "error" || durationMs === undefined) {
      return t("chat.usageTimingUnavailable");
    }
    return `${formatToolDuration(durationMs / 1_000)}${
      percent === undefined ? "" : ` · ${percent}%`
    }`;
  };
  const timingBreakdown = sessionTiming.breakdown;
  const networkRequestValue = formatTimingValue(
    timingBreakdown?.networkRequestMs,
    timingBreakdown?.networkRequestPercent,
  );
  const modelResponseValue = formatTimingValue(
    timingBreakdown?.modelResponseMs,
    timingBreakdown?.modelResponsePercent,
  );
  const toolCallValue = formatTimingValue(
    timingBreakdown?.toolCallMs,
    timingBreakdown?.toolCallPercent,
  );
  const toolRows = aggregateToolTokenUsage(tools);
  const toolTotal = toolRows.reduce(
    (total, row) => total + row.totalTokens,
    0,
  );
  const level =
    leadingContext.remainingPercent <= 10
      ? "critical"
      : leadingContext.remainingPercent <= 25
        ? "warning"
        : "comfortable";
  // One accessible sentence serves both display modes: the localized `state`
  // phrase carries "remaining"/"used", so the key stays literal for the
  // tooltip contract while `percent`/`count` stay numeric. An installed
  // estimate says so explicitly instead of borrowing the provider wording.
  const ariaArguments = {
    percent: display.percent,
    count: formatCompactTokenCount(display.tokens),
    state:
      display.display === "used"
        ? t("chat.usageContextAriaUsed")
        : t("chat.usageContextAriaRemaining"),
  };
  const contextAriaKey = estimate
    ? "chat.usageContextAriaEstimated"
    : "chat.usageContextAria";

  const closeInspector = useCallback(() => {
    setOpen(false);
    setPopoverPosition(null);
  }, []);

  // The panel is click-toggled rather than hover-opened: reading the token
  // breakdown takes long enough that a pointer leaving the trigger should not
  // dismiss it.
  const toggleInspector = useCallback(() => {
    setOpen((previous) => {
      if (previous) setPopoverPosition(null);
      return !previous;
    });
  }, []);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;

    const triggerRect = trigger.getBoundingClientRect();
    const triggerVisible =
      triggerRect.bottom > 0 && triggerRect.top < window.innerHeight;
    if (!triggerVisible) {
      setOpen(false);
      setPopoverPosition(null);
      return;
    }
    const popoverRect = popover.getBoundingClientRect();
    // Clamp against the conversation pane rather than the viewport: the pane
    // ends where the work panel begins, and the panel's native browser/plugin
    // surfaces composite above every renderer layer, so whatever part of the
    // popover crosses that edge is covered whatever z-index it carries (D357).
    const paneRect = trigger.closest(".main-pane")?.getBoundingClientRect();
    const placement = placeContextInspector({
      trigger: {
        left: triggerRect.left,
        top: triggerRect.top,
        bottom: triggerRect.bottom,
      },
      popover: { width: popoverRect.width, height: popoverRect.height },
      pane: paneRect ? { left: paneRect.left, right: paneRect.right } : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    if (!placement) {
      setOpen(false);
      setPopoverPosition(null);
      return;
    }

    setPopoverPosition((previous) =>
      previous?.top === placement.top &&
      previous.left === placement.left &&
      previous.maxWidth === placement.maxWidth
        ? previous
        : placement,
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(updatePopoverPosition);
    return () => window.cancelAnimationFrame(frame);
  }, [
    compaction,
    actionsBusy,
    mode,
    estimate?.markId,
    estimate?.afterTokens,
    leadingContext.usedTokens,
    contextWindow,
    open,
    toolRows.length,
    toolTotal,
    turnTotal,
    throughput,
    undoAvailable,
    updatePopoverPosition,
  ]);

  useEffect(() => {
    if (!open) return;
    const handleViewportChange = () => updatePopoverPosition();
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open || !popoverRef.current || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updatePopoverPosition);
    observer.observe(popoverRef.current);
    return () => observer.disconnect();
  }, [open, updatePopoverPosition]);

  // Sidebar toggle/resize, work-panel open/resize, and the panel's entrance
  // animation all move the pane's right edge without emitting a window resize
  // or a scroll event (#246). A stale clamp would leave part of the popover
  // under the panel's native surfaces, so the open popover observes the pane
  // and re-runs placement whenever its box changes.
  useEffect(() => {
    if (!open || typeof ResizeObserver === "undefined") return;
    const pane = triggerRef.current?.closest(".main-pane");
    if (!pane) return;
    const observer = new ResizeObserver(updatePopoverPosition);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      closeInspector();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeInspector();
      triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [closeInspector, open]);

  const popover = open ? (
    <div
      ref={popoverRef}
      className={`context-inspector-popover${popoverPosition ? " is-open" : ""}`}
      id={panelId}
      role="dialog"
      aria-label={t("chat.usageContextLabel")}
      style={
        popoverPosition
          ? {
              top: `${popoverPosition.top}px`,
              left: `${popoverPosition.left}px`,
              maxWidth: `${popoverPosition.maxWidth}px`,
            }
          : undefined
      }
    >
      <div className="context-inspector-heading">
        <strong className="context-inspector-heading-value">
          {display.display === "used"
            ? t("chat.usageContextSpent", {
                count: formatCompactTokenCount(display.tokens),
              })
            : t("chat.usageContextLeft", {
                count: formatCompactTokenCount(display.tokens),
              })}
        </strong>
        <strong className="context-inspector-heading-percent">
          {display.percent}%
        </strong>
      </div>
      {estimate ? (
        <div
          className="context-inspector-estimate"
          data-estimate-after={estimate.afterTokens}
        >
          {t("chat.usageRebuildEstimate")}
        </div>
      ) : null}
      <div className="context-inspector-window">
        <span>{t("chat.usageContextWindow")}</span>
        <strong>
          {t("chat.usageContextTokens", {
            used: formatCompactTokenCount(leadingContext.usedTokens),
            window: formatCompactTokenCount(contextWindow),
          })}
        </strong>
        <span className="context-inspector-window-percent">
          {leadingContext.usedPercent}%
        </span>
      </div>
      <div className="context-inspector-kpis">
        <div>
          <span>{t("chat.usageTurnTotal")}</span>
          <strong>
            {providerUsageMeasured
              ? formatCompactTokenCount(turnTotal)
              : t("chat.usageTimingUnavailable")}
          </strong>
        </div>
        <div>
          <span title={t("chat.usageThroughputHelp")}>{t("chat.usageThroughputLabel")}</span>
          <strong>
            {throughput === null
              ? t("chat.usageThroughputUnavailable")
              : t("chat.usageThroughput", {
                  count: formatThroughputRate(throughput, language),
                })}
          </strong>
        </div>
      </div>
      {sessionTiming.timing ? (
        <div className="context-inspector-kpis">
          <div>
            <span>{t("chat.usageSessionTime")}</span>
            <strong>
              {formatToolDuration(sessionTiming.timing.elapsedMs / 1_000)}
            </strong>
          </div>
        </div>
      ) : null}
      {sessionTiming.timing ? (
        <div
          className="context-inspector-summary"
          aria-busy={sessionTiming.historyStatus === "loading"}
        >
          <div className="context-inspector-summary-row">
            <strong title={t("chat.usageNetworkRequestHelp")}>
              {t("chat.usageNetworkRequest")}
            </strong>
            <span className="context-inspector-summary-values">
              {networkRequestValue}
            </span>
          </div>
          <div className="context-inspector-summary-row">
            <strong title={t("chat.usageModelResponseHelp")}>
              {t("chat.usageModelResponse")}
            </strong>
            <span className="context-inspector-summary-values">
              {modelResponseValue}
            </span>
          </div>
          <div className="context-inspector-summary-row">
            <strong title={t("chat.usageToolCallsHelp")}>
              {t("chat.usageToolCalls")}
            </strong>
            <span className="context-inspector-summary-values">
              {toolCallValue}
            </span>
          </div>
        </div>
      ) : null}
      <div className="context-inspector-summary">
        <div className="context-inspector-summary-row">
          <strong>{usageSessionComplete ? t("chat.usageProviderUsageScope") : t("chat.usageProviderUsagePartial")}</strong>
          <span
            className="context-inspector-summary-values"
            data-provider-measured={providerUsageMeasured ? "true" : "false"}
            data-usage-scope={usageSessionComplete ? "session" : "partial"}
          >
            {providerUsageMeasured ? (
              <>
                <span>
                  {t("chat.usageInput")} {formatCompactTokenCount(providerUsage.inputTokens)}
                </span>
                <span>
                  {t("chat.usageOutput")} {formatCompactTokenCount(providerUsage.outputTokens)}
                </span>
                {providerUsage.cacheReadTokens !== undefined ? (
                  <span>
                    {t("chat.usageCacheRead")} {formatCompactTokenCount(providerUsage.cacheReadTokens)}
                  </span>
                ) : null}
                {cacheRate !== undefined ? (
                  <span>
                    {t("chat.usageCacheRate")} {cacheRate}%
                  </span>
                ) : null}
                {providerUsage.cacheWriteTokens !== undefined ? (
                  <span>
                    {t("chat.usageCacheWrite")} {formatCompactTokenCount(providerUsage.cacheWriteTokens)}
                  </span>
                ) : null}
                {providerUsage.reasoningTokens !== undefined ? (
                  <span>
                    {t("chat.usageReasoning")} {formatCompactTokenCount(providerUsage.reasoningTokens)}
                  </span>
                ) : null}
              </>
            ) : (
              <span>{t("chat.usageProviderUnavailable")}</span>
            )}
          </span>
        </div>
        <div className="context-inspector-summary-row">
          <strong>{t("chat.usageTools")}</strong>
          <span className="context-inspector-summary-values">
            {toolRows.length > 0
              ? t("chat.usageToolsSummary", {
                  count: toolRows.length,
                  calls: tools.length,
                  tokens: formatCompactTokenCount(toolTotal),
                })
              : t("chat.usageNoTools")}
          </span>
        </div>
      </div>
      {compaction ? (
        <div className="context-inspector-compaction">
          <span>
            {t("chat.usageCompaction", { times: compaction.generation })}
          </span>
          <strong title={compaction.summarized && !compaction.fallback && compaction.summary?.trim() ? compaction.summary : undefined}>~{formatCompactTokenCount(compaction.summaryTokens)}</strong>
        </div>
      ) : null}
      <div
        className="context-inspector-actions"
        data-rebuild-state={contextPending?.phase ?? "idle"}
      >
        <div className="context-inspector-mode" data-rebuild-mode={mode}>
          <SegmentedControl<ContextRebuildMode>
            className="context-inspector-mode-segment"
            itemClassName="context-inspector-mode-item"
            value={mode}
            label={t("chat.contextRebuildModeLabel")}
            disabled={modeLocked}
            options={[
              {
                value: "task_flow",
                label: t("chat.contextRebuildModeTaskFlow"),
              },
              {
                value: "message_flow",
                label: t("chat.contextRebuildModeMessageFlow"),
              },
            ]}
            onChange={(next) => setModeChoice({ sessionId, mode: next })}
          />
          <span className="context-inspector-mode-hint">
            {t(
              mode === "message_flow"
                ? "chat.contextRebuildModeMessageFlowHint"
                : "chat.contextRebuildModeTaskFlowHint",
            )}
          </span>
        </div>
        <div
          className="context-inspector-actions-row"
          role="group"
          aria-label={t("chat.contextActionsLabel")}
        >
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="context-inspector-rebuild-action"
            disabled={actionsBusy || rebuildAvailability !== "available"}
            title={rebuildActionTitle}
            aria-label={rebuildActionTitle}
            onClick={() =>
              void useAppStore.getState().rebuildContext(undefined, mode)
            }
          >
            {t("chat.contextRebuildAction")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="context-inspector-undo-action"
            disabled={
              actionsBusy ||
              !undoAvailable ||
              rebuildAvailability === "unsupported"
            }
            title={
              undoAvailable
                ? t("chat.contextUndoActionTitle")
                : t("chat.contextUndoUnavailable")
            }
            aria-label={
              undoAvailable
                ? t("chat.contextUndoActionTitle")
                : t("chat.contextUndoUnavailable")
            }
            onClick={() => void useAppStore.getState().undoContextRebuild()}
          >
            {t("chat.contextUndoAction")}
          </Button>
        </div>
        {actionsStatus ? (
          <span className="context-inspector-actions-status" role="status">
            {actionsStatus}
          </span>
        ) : null}
      </div>
    </div>
  ) : null;

  return (
    <div
      className="context-inspector"
      data-level={level}
      data-open={open ? "true" : "false"}
      data-estimate={estimate ? "true" : "false"}
      data-estimate-after={estimate ? String(estimate.afterTokens) : undefined}
    >
      <TooltipButton
        ref={triggerRef}
        type="button"
        className="context-inspector-trigger"
        tooltip={t(contextAriaKey, ariaArguments)}
        ariaLabel={t(contextAriaKey, ariaArguments)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggleInspector}
      >
        <svg
          className="context-inspector-ring"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <circle
            className="context-inspector-ring-track"
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
          />
          <circle
            className="context-inspector-ring-progress"
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
            strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
            strokeDashoffset={
              CONTEXT_RING_CIRCUMFERENCE * (1 - display.ratio)
            }
          />
        </svg>
        <span className="context-inspector-ring-value">
          {display.percent}%
        </span>
      </TooltipButton>
      {popover && typeof document !== "undefined"
        ? portalToBody(popover)
        : null}
    </div>
  );
}
