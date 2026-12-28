import { memo, useMemo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import type { PlanningState, UiMessage } from "@pi-desktop/shared";
import { ConversationMinimap } from "../../../components/ConversationMinimap";
import { PermissionCard } from "../../../components/PermissionCard";
import { Button, TooltipButton } from "../../../components/ui";
import { IconArrowDown } from "../../../components/icons";
import { useAppStore } from "../../../stores/app-store";
import type { PendingPermission } from "../../../lib/pending-permissions";
import { TRANSCRIPT_SKELETON_ROWS } from "../../../lib/transcript-settle";
import {
  PlanningIndicator,
  RunActivityIndicator,
  WorkingIndicator,
} from "./ActivityGroup";
import { TranscriptHistory, TranscriptTail } from "./AssistantTurn";
import { HandoffActivityList } from "./HandoffActivity";
import { mainHandoffActivities } from "../../../lib/handoff-visibility";
import { collectLiveDelegationEntries } from "../../../lib/live-delegation-entries";
import { reuseReadonlyMap } from "../../../lib/assistant-turns";
import { useTranscriptScroll } from "./hooks/useTranscriptScroll";
import type { TranscriptSearchTarget } from "../../../lib/transcript-reading";
import type { RestoreTranscriptReading } from "../../../hooks/use-transcript-reading-position";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { DisclosureAnchorContext } from "../../../lib/disclosure-anchor-context";
import {
  TranscriptMenuProvider,
  useTranscriptMenu,
} from "./TranscriptMenu";
import { SlotSessionProvider } from "../../../plugins/renderer-slots/use-slots";
import { SubagentTitleProvider } from "../../../lib/subagent-title-provider";
import { SubagentChainMetricsProvider } from "../../../lib/subagent-metrics-provider";
import { SubagentChainKeyProvider } from "../../../lib/subagent-chain-provider";
import {
  executingAuthorityFromIds,
  reuseExecutingAuthority,
} from "../../../lib/subagent-execution-view";

type ChatTranscriptProps = {
  sessionId: string | undefined;
  messages: UiMessage[];
  hasMoreBefore?: boolean;
  onLoadOlder?: () => Promise<void>;
  isRunning: boolean;
  pendingPermission?: PendingPermission;
  /** Requests waiting behind this one, from other delegates (ADR 0062). */
  queuedPermissions?: number;
  askPending?: boolean;
  planningState?: PlanningState;
  /**
   * Whether this instance's retained pane is the one on screen (ADR 0137). A
   * hidden pane keeps its DOM and scroll offset but must not chase the stream
   * or re-anchor, because its scroller has no visible viewport to correct.
   */
  paneVisible?: boolean;
  searchTarget?: TranscriptSearchTarget | null;
  readingWindow?: boolean;
  onRestoreReading?: RestoreTranscriptReading;
  hasMoreAfter?: boolean;
  onLoadNewer?: () => Promise<void>;
  /** A later page is in flight; the bottom boundary shows it. */
  loadingLater?: boolean;
  /** The last later page failed and waits for an explicit retry. */
  laterFailed?: boolean;
  onReturnToLatest?: () => void;
  navigationLoading?: boolean;
};

/**
 * The transcript facade only mounts the right-click menu provider: the
 * scroller's own background menu has to consume that context, and a component
 * cannot read a provider it renders itself.
 */
export const ChatTranscript = memo(function ChatTranscript(
  props: ChatTranscriptProps,
) {
  return (
    <TranscriptMenuProvider>
      <TranscriptBody {...props} />
    </TranscriptMenuProvider>
  );
});

function TranscriptBody({
  sessionId,
  messages,
  hasMoreBefore = false,
  onLoadOlder,
  isRunning,
  pendingPermission,
  queuedPermissions = 0,
  askPending = false,
  planningState,
  paneVisible = true,
  searchTarget = null,
  readingWindow = false,
  onRestoreReading,
  hasMoreAfter = false,
  onLoadNewer,
  loadingLater = false,
  laterFailed = false,
  onReturnToLatest,
  navigationLoading = false,
}: ChatTranscriptProps) {
  const { t } = useTranslation();
  const openSelectedTextMenu = useTranscriptMenu();
  const transcriptRunning = isRunning && !readingWindow;
  const agentActivity = useAppStore((state) =>
    sessionId ? state.agentStatuses[sessionId]?.activity : undefined,
  );
  // The pane's own session authority (never the globally active session's):
  // present-but-empty is known, absent is unknown. One subscription here,
  // value-reused so an unchanged set does not re-derive every turn.
  const executingDelegationIds = useAppStore((state) =>
    sessionId ? state.agentStatuses[sessionId]?.executingDelegationIds : undefined,
  );
  const rawExecutingAuthority = useMemo(
    () => executingAuthorityFromIds(executingDelegationIds),
    [executingDelegationIds],
  );
  const executingAuthorityRef = useRef(rawExecutingAuthority);
  const executingAuthority = reuseExecutingAuthority(
    executingAuthorityRef.current,
    rawExecutingAuthority,
  );
  executingAuthorityRef.current = executingAuthority;
  const compactions = useAppStore((state) =>
    sessionId ? state.sessionCompactions[sessionId] : undefined,
  );
  const handoffActivities = useAppStore((state) =>
    sessionId ? state.handoffActivities[sessionId] : undefined,
  );
  const mainActivities = useMemo(
    () => mainHandoffActivities(handoffActivities),
    [handoffActivities],
  );
  const {
    scrollRef,
    wrapRef,
    contentRef,
    historyBoundaryRef,
    laterBoundaryRef,
    loadingOlder,
    showJump,
    historyEntries,
    tailEntry,
    minimapMessages,
    hasEarlierHistory,
    hydrationBounded,
    veilCovering,
    veilPhase,
    handleScroll,
    revealEarlierHistory,
    releaseFollow,
    jumpToLatest,
    disclosureAnchorNotifier,
  } = useTranscriptScroll({
    sessionId,
    messages,
    compactions,
    hasMoreBefore,
    onLoadOlder,
    isRunning: transcriptRunning,
    pendingPermission,
    askPending,
    planningState,
    paneVisible,
    searchTarget,
    readingWindow,
    onRestoreReading,
    hasMoreAfter,
    loadingLater,
    laterFailed,
    onLoadNewer,
  });

  const specializedActivity = agentActivity;
  const rawLiveDelegations = useMemo(
    () => collectLiveDelegationEntries(historyEntries, tailEntry, transcriptRunning),
    [historyEntries, tailEntry, transcriptRunning],
  );
  const liveDelegationsRef = useRef(rawLiveDelegations);
  const liveDelegations = reuseReadonlyMap(liveDelegationsRef.current, rawLiveDelegations);
  liveDelegationsRef.current = liveDelegations;
  const hasSpecializedActivity = specializedActivity !== undefined;
  // Existing output does not mean the turn has finished: a text stream can
  // pause, and completed tool rows can outlive their activity. Keep one tail
  // status until the turn ends or a user interaction owns the pending state.
  const showStatus =
    transcriptRunning &&
    !pendingPermission &&
    !askPending;
  const showRunActivity = showStatus && hasSpecializedActivity;
  const showWorking =
    showStatus &&
    planningState !== "planning" &&
    !hasSpecializedActivity;
  const showPlanning =
    showStatus &&
    planningState === "planning" &&
    !hasSpecializedActivity;

  // The tail status lane is part of the layout for the whole running turn: the
  // indicators below mount and clear with the turn's phase, and a lane that
  // came and went with them would resize `.thread-content` and push the rows
  // the user is already reading (issue #323). An idle transcript renders no
  // lane at all, so a finished transcript keeps its exact layout.
  const runtimeStatusLane = transcriptRunning;

  /*
    The background opens the same selected-text menu no row claimed: the space
    below the last turn, a system row, a permission or outcome card. A selection
    dragged across rows still belongs to it, and anything else opens nothing —
    there is no conversation-wide menu anymore.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    openSelectedTextMenu(event);
  };

  return (
    <SubagentTitleProvider messages={messages}>
    <SubagentChainMetricsProvider messages={messages}>
    <SubagentChainKeyProvider messages={messages}>
    <TranscriptSearchContext.Provider value={searchTarget}>
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
    <SlotSessionProvider sessionId={sessionId ?? ""}>
    <div
      className="thread-wrap"
      ref={wrapRef}
      data-transcript-settling={veilCovering ? "true" : undefined}
    >
      {/* The minimap measures row positions against a rendered scroller. A
        * hidden pane has none, so measuring there would cache junk offsets and
        * reuse them on reveal. It is out of flow and re-measures on mount, so
        * leaving it out while hidden costs nothing. It also waits for the
        * settle veil to lift: mounting it against still-moving rows would cache
        * offsets the settled layout no longer matches. */}
      {paneVisible && !veilCovering ? (
        <ConversationMinimap
          scrollRef={scrollRef}
          messages={minimapMessages}
          hasEarlier={hasEarlierHistory}
          loadingEarlier={loadingOlder}
          onRevealEarlier={revealEarlierHistory}
          onReleaseFollow={releaseFollow}
        />
      ) : null}
      <div
        className="thread-scroll"
        ref={scrollRef}
        data-scroll-owner="transcript"
        onContextMenu={onContextMenu}
        onScroll={handleScroll}
        // Focusable so keyboard paging has a focusable scroll surface to
        // land on, like the nested scrollers that already are (D302); the
        // explicit paging keys are owned by `useTranscriptScroll`.
        tabIndex={0}
        role="log"
        aria-live="polite"
      >
        <div className="thread-content" ref={contentRef}>
          {/*
            The label is always mounted and only hidden while no read is in
            flight. Mounting and unmounting it changed the height of this
            furniture row by its own line box, and every row below it moved by
            that difference on each page - a 5.4 px jump under the reader that
            no anchor can hold, because the row that changed is above them and
            is not itself the reading position (ADR 0331).
          */}
          <div
            ref={historyBoundaryRef}
            className="transcript-history-loading"
            role="status"
            aria-live="polite"
            aria-hidden={!loadingOlder}
          >
            <span className="transcript-history-loading-label">
              {t("chat.loadingEarlierMessages")}
            </span>
          </div>
          {hydrationBounded ? (
            // One viewport of slack, not a per-entry estimate. The spacer exists
            // so the bounded commit can still scroll to its bottom; sizing it
            // from a guessed row height made the expansion correct that guess in
            // view, which is exactly the jitter this avoids.
            <div className="transcript-hydration-spacer" aria-hidden />
          ) : null}
          <TranscriptHistory entries={historyEntries} isRunning={isRunning} liveDelegations={liveDelegations} sessionId={sessionId} executingAuthority={executingAuthority} />
          {tailEntry ? (
            <TranscriptTail
              entry={tailEntry}
              isRunning={isRunning}
              isActive={transcriptRunning && tailEntry.kind === "assistant-turn"}
              runtimeActivity={specializedActivity}
              sessionId={sessionId}
              executingAuthority={executingAuthority}
            />
          ) : null}
          {/* Live/terminal main handoff attempts: outside the running lane so
              a failed or cancelled attempt stays truthful after a stop. */}
          <HandoffActivityList activities={mainActivities} />
          <div
            ref={laterBoundaryRef}
            className="transcript-later-boundary"
            role="status"
            aria-live="polite"
            aria-hidden={!loadingLater}
          >
            {loadingLater ? t("chat.loadingLaterMessages") : null}
          </div>
          {laterFailed ? (
            <div className="transcript-load-later">
              <Button
                size="sm"
                onClick={() => void onLoadNewer?.()}
                disabled={loadingLater}
              >
                {t("chat.laterFailedRetry")}
              </Button>
            </div>
          ) : null}
          {pendingPermission ? (
            <PermissionCard
              key={pendingPermission.requestId}
              permission={pendingPermission}
              queued={queuedPermissions}
            />
          ) : null}
          {runtimeStatusLane ? (
            <div className="transcript-runtime-status">
              {showRunActivity && specializedActivity ? (
                <RunActivityIndicator activity={specializedActivity} />
              ) : null}
              {showPlanning ? <PlanningIndicator /> : null}
              {showWorking ? <WorkingIndicator /> : null}
            </div>
          ) : null}
        </div>
      </div>
      {veilPhase !== "off" ? (
        // Positioned without a z-index on purpose: it paints above the scroller
        // in tree order and stays beneath the docked composer, so the user can
        // keep typing while the transcript settles.
        <div
          className="transcript-settle-veil"
          data-phase={veilPhase}
          role="status"
          aria-busy={veilCovering}
          aria-label={t("chat.loadingSession")}
        >
          <div className="transcript-settle-veil-band">
            {TRANSCRIPT_SKELETON_ROWS.map((row, rowIndex) => (
              <div
                key={rowIndex}
                className={`transcript-skeleton-row ${row.role}`}
                aria-hidden
              >
                {row.lines.map((width, lineIndex) => (
                  <span
                    key={lineIndex}
                    className="transcript-skeleton-line"
                    style={{ width }}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {navigationLoading ? (
        <div className="transcript-navigation-loading" role="status">{t("chat.loadingSession")}</div>
      ) : null}
      {/* `showJump` is the navigation the control would still perform: a
        * historical window or a bounded range keeps it, and the newest bottom
        * of the live range has nothing left to offer. */}
      {showJump && !veilCovering ? (
        <TooltipButton
          className="jump-latest-btn"
          ariaLabel={t("chat.scrollToBottom")}
          tooltip={t("chat.scrollToBottom")}
          onClick={() => {
            onReturnToLatest?.();
            jumpToLatest();
          }}
        >
          <IconArrowDown size={14} />
        </TooltipButton>
      ) : null}
    </div>
    </SlotSessionProvider>
    </DisclosureAnchorContext.Provider>
    </TranscriptSearchContext.Provider>
    </SubagentChainKeyProvider>
    </SubagentChainMetricsProvider>
    </SubagentTitleProvider>
  );
}
