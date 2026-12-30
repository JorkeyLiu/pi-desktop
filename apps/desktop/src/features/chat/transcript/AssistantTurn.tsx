import {
  memo,
  useMemo,
  useRef,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentActivity,
  ContextCompactionMark,
} from "@pi-desktop/shared";
import { formatCompactTokenCount } from "@pi-desktop/shared";
import {
  checkpointStrategy,
  contextRebuildAvailability,
  sameContextRebuildMetrics,
  sameContextRebuildStats,
} from "../../../lib/context-rebuild";
import type { SnapshotSequence } from "../../../lib/snapshot-collections";
import {
  compactionPlacementsEqual,
  reuseReadonlyMap,
  type AssistantTurnEntry,
  type TranscriptEntry,
} from "../../../lib/assistant-turns";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
  isDelegationActivityItem,
} from "../../../lib/subagent-topology";
import { toolResultPayload } from "../../../lib/tool-presentation";
import {
  executingAuthorityDelta,
  sameExecutingAuthority,
  type ExecutingDelegationAuthority,
} from "../../../lib/subagent-execution-view";
import {
  resolveThinkingDisplayMode,
  shouldGroupTurnProcess,
} from "../../../lib/turn-process";
import { cachedVisibleProcessSteps } from "../../../lib/transcript-activity-summary";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { sessionSummaryById } from "../../../lib/session-index";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { IconBranch, IconReview } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import {
  CopyButton,
  MessageMeta,
  MessageTimestamp,
} from "./shared";
import { activityItemsEqual } from "./ActivityGroup";
import { GeneratedImages } from "./GeneratedImages";
import { MessageRow } from "./MessageRow";
import { MessageRebuildMenu } from "./MessageRebuildMenu";
import { useTranscriptMenu } from "./TranscriptMenu";
import { ContextRebuildRow, isContextRebuildMark } from "./ContextRebuildRow";
import { MainHandoffCheckpointRow } from "./MainHandoffCheckpointRow";
import { isMainHandoffMark, mainHandoffOf } from "../../../lib/handoff-visibility";
import {
  getAssistantTurnSummary,
  getAssistantTurnContent,
  messageContentFacts,
  reuseReferences,
} from "../../../lib/transcript-summary";
import { AssistantTurnParts } from "./AssistantTurnParts";
import { TurnProcess } from "./TurnProcess";
import { ActionSlotSide } from "./ActionBarSlots";
import { EntryExtraStack } from "./EntryExtraStack";
import { slotMessage } from "../../../plugins/renderer-slots/slot-message";

type AssistantTurnProps = {
  entry: AssistantTurnEntry;
  isActive: boolean;
  delegationsLive?: boolean;
  runtimeActivity?: AgentActivity;
  isRunning?: boolean;
  executingAuthority?: ExecutingDelegationAuthority;
};

/**
 * Whether an authority change can move any card in this entry. Only
 * called when the authorities are value-unequal, so the scan runs at
 * most on genuine membership-change frames: it reads delegation ids
 * off `Task` rows only and stops at the first affected id, letting
 * unaffected turns keep their memoized statuses instead of
 * re-deriving on every authority frame. An unknown side makes every
 * delegation id affected without a per-id decision.
 */
function executingAuthorityAffectsEntry(
  previous: ExecutingDelegationAuthority,
  next: ExecutingDelegationAuthority,
  entry: TranscriptEntry,
): boolean {
  const delta = executingAuthorityDelta(previous, next);
  if (delta !== undefined && delta.size === 0) return false;
  if (entry.kind !== "assistant-turn") return false;
  for (const part of entry.parts) {
    if (part.kind !== "activity") continue;
    for (const item of part.items) {
      if (item.kind !== "tool" || !isDelegationActivityItem(item)) continue;
      const payload = toolResultPayload(item.message);
      const id = payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as { delegationId?: unknown }).delegationId
        : undefined;
      if (typeof id !== "string" || !id) continue;
      if (delta === undefined || delta.has(id)) return true;
    }
  }
  return false;
}

function assistantTurnPropsEqual(
  previous: AssistantTurnProps,
  next: AssistantTurnProps,
) {
  if (previous.isActive !== next.isActive || previous.delegationsLive !== next.delegationsLive || previous.runtimeActivity !== next.runtimeActivity || previous.isRunning !== next.isRunning) return false;
  if (!sameExecutingAuthority(previous.executingAuthority, next.executingAuthority) && executingAuthorityAffectsEntry(previous.executingAuthority, next.executingAuthority, next.entry)) return false;
  if (previous.entry === next.entry) return true;
  if (
    previous.entry.id !== next.entry.id ||
    previous.entry.anchorId !== next.entry.anchorId ||
    previous.entry.parts.length !== next.entry.parts.length
  ) {
    return false;
  }
  if (previous.entry.parts === next.entry.parts) return true;
  return previous.entry.parts.every((part, index) => {
    const nextPart = next.entry.parts[index];
    if (part === nextPart) return true;
    if (part.kind !== nextPart.kind) return false;
    if (part.kind === "message" && nextPart.kind === "message") {
      return part.message === nextPart.message;
    }
    if (part.kind === "activity" && nextPart.kind === "activity") {
      return (
        part.endedAt === nextPart.endedAt &&
        part.items.length === nextPart.items.length &&
        (part.items === nextPart.items || part.items.every((item, itemIndex) =>
          activityItemsEqual(item, nextPart.items[itemIndex]),
        ))
      );
    }
    return false;
  });
}

export function compactionMarksEqual(
  previous: ContextCompactionMark,
  next: ContextCompactionMark,
): boolean {
  return (
    previous.id === next.id &&
    previous.throughMessageId === next.throughMessageId &&
    compactionPlacementsEqual(previous, next) &&
    previous.generation === next.generation &&
    previous.summaryTokens === next.summaryTokens &&
    previous.summarized === next.summarized &&
    previous.fallback === next.fallback &&
    checkpointStrategy(previous) === checkpointStrategy(next) &&
    sameContextRebuildStats(previous, next) &&
    sameContextRebuildMetrics(previous, next) &&
    mainHandoffOf(previous)?.generation === mainHandoffOf(next)?.generation
  );
}

/** Compare the data that can change a transcript row's rendered output. */
export function transcriptEntryEqual(
  previous: TranscriptEntry,
  next: TranscriptEntry,
): boolean {
  if (previous === next) return true;
  if (previous.kind !== next.kind) return false;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return compactionMarksEqual(previous.mark, next.mark);
  }
  if (previous.kind === "assistant-turn" && next.kind === "assistant-turn") {
    return assistantTurnPropsEqual(
      { entry: previous, isActive: false },
      { entry: next, isActive: false },
    );
  }
  return false;
}

export function TranscriptEntryView({
  entry,
  isRunning,
  isActive,
  delegationsLive,
  runtimeActivity,
  sessionId,
  executingAuthority,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  delegationsLive?: boolean;
  runtimeActivity?: AgentActivity;
  sessionId?: string;
  executingAuthority?: ExecutingDelegationAuthority;
}) {
  if (entry.kind === "assistant-turn") {
    return (
      <AssistantTurn
        entry={entry}
        isActive={isActive}
        delegationsLive={delegationsLive}
        runtimeActivity={runtimeActivity}
        isRunning={isRunning}
        executingAuthority={executingAuthority}
      />
    );
  }
  if (entry.kind === "compaction") {
    // A main handoff takes precedence over its message_flow rebuildMode:
    // it is a distinct checkpoint kind, never a rebuild row.
    if (isMainHandoffMark(entry.mark)) {
      return <MainHandoffCheckpointRow mark={entry.mark} sessionId={sessionId} />;
    }
    return isContextRebuildMark(entry.mark) ? (
      <ContextRebuildRow mark={entry.mark} />
    ) : (
      <CompactionRow mark={entry.mark} />
    );
  }
  return <MessageRow message={entry.message} isRunning={isRunning} />;
}

/**
 * Key for one mounted history row.
 *
 * A row has to keep its DOM node when an older page lands, or the reader's
 * place, focus, and text selection are dropped for content that did not change.
 * An assistant turn's `id` is its *first* fragment, and a page boundary can cut
 * inside a turn: prepending the older fragments puts them in front of that id
 * and re-keys the row. The key is therefore the turn's *last* fragment, which
 * only changes when the turn itself grows at its end - that is the streaming
 * tail, which renders as `TranscriptTail` outside this list.
 */
function assistantTurnKey(entry: AssistantTurnEntry): string {
  const lastPart = entry.parts[entry.parts.length - 1];
  const lastMessage = lastPart?.kind === "message"
    ? lastPart.message
    : lastPart?.items[lastPart.items.length - 1]?.message;
  return `turn:${lastMessage?.id ?? entry.id}`;
}

function transcriptEntryKey(entry: TranscriptEntry): string {
  if (entry.kind === "compaction") return entry.mark.id;
  if (entry.kind === "assistant-turn") return assistantTurnKey(entry);
  return entry.message.id;
}

/**
 * The turn's last durable message id, scanned from the end of its parts: the
 * inclusive end an anchored rebuild projects through. `undefined` when the
 * turn carries no message part at all, in which case no anchor exists.
 */
export function lastTurnMessageId(entry: Pick<AssistantTurnEntry, "parts">): string | undefined {
  for (let index = entry.parts.length - 1; index >= 0; index -= 1) {
    const part = entry.parts[index];
    if (part.kind === "message") return part.message.id;
  }
  return undefined;
}

type TranscriptHistoryProps = {
  entries: SnapshotSequence<TranscriptEntry>;
  isRunning: boolean;
  liveDelegations?: ReadonlyMap<string, true>;
  sessionId?: string;
  executingAuthority?: ExecutingDelegationAuthority;
};

/**
 * Keep the completed transcript out of the streaming reconciliation path.
 * The projection is still rebuilt for correctness, but React can now bail out
 * before walking every historical row when only the active tail changed.
 */
export const TranscriptHistory = memo(function TranscriptHistory({
  entries,
  isRunning,
  liveDelegations,
  sessionId,
  executingAuthority,
}: TranscriptHistoryProps) {
  return (
    <>
      {entries.toArray().map((entry) => (
        <TranscriptEntryView
          key={transcriptEntryKey(entry)}
          entry={entry}
          isRunning={isRunning}
          isActive={false}
          sessionId={sessionId}
          executingAuthority={executingAuthority}
          delegationsLive={entry.kind === "assistant-turn" && liveDelegations?.has(entry.id)}
        />
      ))}
    </>
  );
}, (previous, next) => {
  if (
    previous.isRunning !== next.isRunning ||
    previous.liveDelegations !== next.liveDelegations ||
    previous.sessionId !== next.sessionId ||
    !sameExecutingAuthority(previous.executingAuthority, next.executingAuthority) ||
    previous.entries.length !== next.entries.length
  ) {
    return false;
  }
  if (previous.entries === next.entries) return true;
  // Unchanged rows keep their object identity in the projection, so the
  // common case is a pointer compare per entry; only a genuinely replaced
  // entry pays for the deep comparison.
  return previous.entries.toArray().every((entry, index) => {
    const nextEntry = next.entries.at(index);
    return nextEntry !== undefined &&
      (entry === nextEntry || transcriptEntryEqual(entry, nextEntry));
  });
});

export const TranscriptTail = memo(function TranscriptTail({
  entry,
  isRunning,
  isActive,
  runtimeActivity,
  sessionId,
  executingAuthority,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  runtimeActivity?: AgentActivity;
  sessionId?: string;
  executingAuthority?: ExecutingDelegationAuthority;
}) {
  return (
    <TranscriptEntryView
      entry={entry}
      isRunning={isRunning}
      isActive={isActive}
      runtimeActivity={runtimeActivity}
      sessionId={sessionId}
      executingAuthority={executingAuthority}
    />
  );
}, (previous, next) =>
  previous.isRunning === next.isRunning &&
  previous.isActive === next.isActive &&
  previous.runtimeActivity === next.runtimeActivity &&
  previous.sessionId === next.sessionId &&
  transcriptEntryEqual(previous.entry, next.entry) &&
  (sameExecutingAuthority(previous.executingAuthority, next.executingAuthority) ||
    !executingAuthorityAffectsEntry(previous.executingAuthority, next.executingAuthority, next.entry))
);

export const AssistantTurn = memo(function AssistantTurn({
  entry,
  isActive,
  delegationsLive,
  runtimeActivity,
  isRunning,
  executingAuthority,
}: AssistantTurnProps) {
  const { t } = useTranslation();
  const openSelectedTextMenu = useTranscriptMenu();
  const retryAssistantMessage = useAppStore((s) => s.retryAssistantMessage);
  const forkAssistantMessage = useAppStore((s) => s.forkAssistantMessage);
  const paneSessionId = useSlotSessionId();
  // One boolean, not the session row: the turn re-renders only when the
  // capability that gates its menu actually changes.
  const canEditMessages = useAppStore((s) =>
    sessionAllows(
      sessionSummaryById(s.sessions, paneSessionId)
        ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined),
      "canEditMessages",
    ));
  // The anchored rebuild entry shares the context inspector's availability
  // gate — pi-native source, `canPrompt`, a session id — threaded through the
  // pane session exactly like `canEditMessages` above; emptiness is the
  // turn's own message parts, as the inspector's is the session's messages.
  const turnHasMessage = entry.parts.some((part) => part.kind === "message");
  const canRebuildContext = useAppStore((s) =>
    contextRebuildAvailability(
      sessionSummaryById(s.sessions, paneSessionId)
        ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined),
      paneSessionId || undefined,
      turnHasMessage,
    ) === "available");
  // The inclusive rebuild end (see lastTurnMessageId); no message part means
  // no anchor and no entry.
  const rebuildAnchorMessageId = lastTurnMessageId(entry);
  const summary = getAssistantTurnSummary(entry);
  const { actionMessage, metaMessage, latestUsageMessage } = summary;
  const modelId = metaMessage?.modelId ?? latestUsageMessage?.modelId;
  const complete = !isActive && !summary.hasError && summary.hasContent && Boolean(actionMessage);
  // A live reply is joined only on menu/copy demand. Finished reply plugins
  // still receive exactly the text that the completed turn's Copy action uses.
  const content = useMemo(
    () => complete ? getAssistantTurnContent(entry) : "",
    [complete, entry],
  );
  const slotReply = useMemo(() => complete && actionMessage
    ? slotMessage("assistant", { ...actionMessage, content }) : undefined,
  [complete, actionMessage, content]);
  const streaming = isActive && summary.streaming;
  /*
    The turn opens the shared selected-text menu: a selection anywhere in
    its subtree — answer prose, tool output — offers Copy and Quote, and
    anything else opens nothing. Regenerate and Branch stay on the toolbar.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    openSelectedTextMenu(event);
  };

  // Collect delegation statuses across ALL activity parts of this turn so that
  // a TaskWait in one part can inform the Task cards in a different part.
  const toolsRef = useRef(summary.tools);
  const tools = reuseReferences(toolsRef.current, summary.tools);
  toolsRef.current = tools;
  const generatedImages = useMemo(() => tools
    .filter((message) => message.toolName === "GenerateImages")
    .map((message) => <GeneratedImages key={message.id} message={message} />), [tools]);
  // Delegation status/timing depends on actual tool messages, never on thinking
  // or text and never on a Task's attached child transcript identity.
  const delegationItems = useMemo(() => tools.map((message) => ({ kind: "tool" as const, message })), [tools]);
  const rawDelegationStatuses = useMemo(
    () => collectDelegationStatuses(delegationItems, { turnLive: isActive || delegationsLive === true, executingDelegationIds: executingAuthority }),
    [delegationItems, isActive, delegationsLive, executingAuthority],
  );
  const rawDelegationTimings = useMemo(
    () => collectDelegationTimings(delegationItems),
    [delegationItems],
  );
  const statusesRef = useRef(rawDelegationStatuses);
  const timingsRef = useRef(rawDelegationTimings);
  const turnDelegationStatuses = reuseReadonlyMap(
    statusesRef.current,
    rawDelegationStatuses,
  );
  const turnDelegationTimings = reuseReadonlyMap(
    timingsRef.current,
    rawDelegationTimings,
    (left, right) =>
      left.startedAt === right.startedAt && left.completedAt === right.completedAt,
  );
  statusesRef.current = turnDelegationStatuses;
  timingsRef.current = turnDelegationTimings;
  const thinkingMode = useAppStore((state) =>
    resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode),
  );
  const groupProcess = shouldGroupTurnProcess(thinkingMode);
  const hasUndismissedError = useAppStore((state) =>
    entry.parts.some(
      (part) => part.kind === "message" && Boolean(part.message.error)
        && !state.dismissedAssistantErrorMessages[part.message.id],
    ),
  );
  const { process, responses } = summary;
  const activePart = isActive ? entry.parts.at(-1) : undefined;
  const partContext = { isActive, activePart, runtimeActivity, turnDelegationStatuses, turnDelegationTimings };
  // A finished turn exists only when something in it actually renders,
  // judged by the very conditions that render it: `TurnProcess` draws iff
  // `cachedVisibleProcessSteps(process, compact, isActive) > 0`, a
  // response fragment draws iff it has content (or an undismissed error,
  // above), and metadata, actions, and the row chrome never hold a turn
  // up on their own. The projection, anchors, and usage sources above are
  // untouched.
  if (!isActive && !hasUndismissedError
    && cachedVisibleProcessSteps(process, thinkingMode === "compact", isActive) === 0
    && !responses.some((part) => messageContentFacts(part.message).hasContent)) {
    return null;
  }

  return (
    <div
      className={`message-row assistant assistant-turn${streaming ? " streaming" : ""}`}
      data-minimap-id={entry.anchorId}
      data-row-role="assistant"
      onContextMenu={onContextMenu}
      role="article"
      aria-label={t("chat.assistantMessage")}
    >
      <div className="message-col">
        {groupProcess ? (
          <>
            <TurnProcess turnId={entry.id} processParts={process} turnParts={entry.parts} isActive={isActive} delegationStatuses={turnDelegationStatuses}>
              <AssistantTurnParts parts={process} {...partContext} />
            </TurnProcess>
            <AssistantTurnParts parts={responses} {...partContext} />
          </>
        ) : (
          <AssistantTurnParts parts={entry.parts} {...partContext} />
        )}
        {generatedImages}
        {!isActive && metaMessage ? (
          <MessageMeta modelId={modelId} />
        ) : null}
        {complete && actionMessage ? (
          <div className="message-actions">
            <MessageTimestamp createdAt={actionMessage.createdAt} />
            <ActionSlotSide slot="assistantAction" side="left" message={slotReply} />
            <CopyButton text={content} label={t("chat.copy")} />
            {canEditMessages ? <TooltipButton
              className="copy-btn icon"
              tooltip={t("chat.forkResponse")}
              ariaLabel={t("chat.forkResponse")}
              onClick={() => void forkAssistantMessage(actionMessage.id, paneSessionId || undefined)}
            >
              <IconBranch size={13} />
            </TooltipButton> : null}
            {canEditMessages ? <TooltipButton
              className="copy-btn icon"
              tooltip={t("chat.retry")}
              ariaLabel={t("chat.retry")}
              onClick={() => void retryAssistantMessage(actionMessage.id)}
            >
              <IconReview size={13} />
            </TooltipButton> : null}
            {canRebuildContext && rebuildAnchorMessageId ? (
              <MessageRebuildMenu
                sessionId={paneSessionId || undefined}
                anchorMessageId={rebuildAnchorMessageId}
              />
            ) : null}
            <ActionSlotSide slot="assistantAction" side="right" message={slotReply} />
          </div>
        ) : null}
        {slotReply ? <EntryExtraStack message={slotReply} /> : null}
      </div>
    </div>
  );
}, assistantTurnPropsEqual);

/**
 * The transcript trace of one compaction, matching Codex's `ContextCompaction`
 * turn item: a divider that says the earlier turns above it are now a summary.
 * It carries no actions — nothing about a persisted checkpoint is undoable.
 */
export function CompactionRow({ mark }: { mark: ContextCompactionMark & { summary?: string } }) {
  const { t } = useTranslation();
  return (
    <div className="transcript-compaction-row" role="separator">
      <span className="transcript-compaction-label">
        {t("chat.compactionRow", { times: mark.generation })}
      </span>
      <span className="transcript-compaction-detail" title={mark.summarized && !mark.fallback && mark.summary?.trim() ? mark.summary : undefined}>
        {mark.fallback
          ? t("chat.compactionRowSummaryFailed")
          : mark.summarized
            ? t("chat.compactionRowSummary", {
                tokens: formatCompactTokenCount(mark.summaryTokens),
              })
            : t("chat.compactionRowNoSummary")}
      </span>
    </div>
  );
}
