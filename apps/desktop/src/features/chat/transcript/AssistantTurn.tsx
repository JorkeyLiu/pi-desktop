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
  UiMessage,
} from "@pi-desktop/shared";
import { formatCompactTokenCount } from "@pi-desktop/shared";
import {
  checkpointStrategy,
  sameContextRebuildMetrics,
  sameContextRebuildStats,
} from "../../../lib/context-rebuild";
import {
  reuseReadonlyMap,
  type AssistantTurnEntry,
  type TranscriptEntry,
} from "../../../lib/assistant-turns";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
} from "../../../lib/subagent-topology";
import {
  resolveThinkingDisplayMode,
  shouldGroupTurnProcess,
} from "../../../lib/turn-process";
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
import { isDeletableUserMessage, MessageDeleteMenu, MessageRow } from "./MessageRow";
import { useTranscriptMenu } from "./TranscriptMenu";
import { ContextRebuildRow, isContextRebuildMark } from "./ContextRebuildRow";
import {
  getAssistantTurnSummary,
  getAssistantTurnContent,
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
  /**
   * The visible top-level user message this turn answers, when one is
   * mounted immediately before it. It anchors the toolbar's
   * delete-everything-after action; absent when the turn opens the window
   * or follows anything else, so no action ever guesses an anchor.
   */
  deleteAfterAnchor?: UiMessage;
};

function assistantTurnPropsEqual(
  previous: AssistantTurnProps,
  next: AssistantTurnProps,
) {
  if (previous.isActive !== next.isActive || previous.delegationsLive !== next.delegationsLive || previous.runtimeActivity !== next.runtimeActivity || previous.isRunning !== next.isRunning || previous.deleteAfterAnchor !== next.deleteAfterAnchor) return false;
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
    previous.generation === next.generation &&
    previous.summaryTokens === next.summaryTokens &&
    previous.summarized === next.summarized &&
    previous.fallback === next.fallback &&
    checkpointStrategy(previous) === checkpointStrategy(next) &&
    sameContextRebuildStats(previous, next) &&
    sameContextRebuildMetrics(previous, next)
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

/**
 * The visible top-level user message the entry at `beforeIndex` answers, for
 * anchoring that turn's delete-everything-after action. The anchor must be
 * the entry mounted immediately before it (compaction dividers aside): a
 * turn that opens the loaded window has no visible owner, a turn following
 * a system fragment or another turn is not anchored to an earlier prompt,
 * and a child, nested-parent, steering, or protected collaboration user
 * row never counts — the same independent-top-level definition the host
 * enforces for a scoped-delete anchor. Anything short of that direct
 * ownership returns `undefined` rather than guessing.
 */
export function deleteAfterAnchorBefore(
  entries: readonly TranscriptEntry[],
  beforeIndex: number,
): UiMessage | undefined {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind === "compaction") continue;
    if (entry.kind !== "message") return undefined;
    const { message } = entry;
    if (
      message.role !== "user" ||
      message.parentToolCallId ||
      message.nestedParentToolCallId ||
      message.steering === true ||
      message.sessionMessage
    ) {
      return undefined;
    }
    return message;
  }
  return undefined;
}

/**
 * Whether a later independent *turn* exists after the entry at `index` in
 * the rendered sequence — the fact behind a user row's
 * delete-everything-after scope. "Later turn" follows the host's own
 * definition of an independently deletable turn: an entry after `index`
 * counts only when it is a message entry carrying an independently
 * deletable user message (`isDeletableUserMessage`: top-level `role:
 * "user"`, no parent/nested parent, not steering, no session origin).
 * Everything else — assistant-turn fragments however many, compaction
 * dividers, system rows, nested/hidden user rows folded into a delegation
 * run — is same-turn continuation and never counts. This matches the
 * backend's turn boundary: an after-scope delete starts at the next
 * independent user row, so a turn whose only successors are continuations
 * has nothing "after" it to choose.
 *
 * Known limitation, stated plainly: entries carry no reliable turn
 * ownership for steering rows. By the shared type's definition a steering
 * row is input accepted into an *existing* turn, so it is treated as
 * same-turn continuation here; there is no data on the row that could
 * prove a steering row opened a different turn, and this predicate does
 * not guess one.
 */
export function hasEntryAfter(
  entries: readonly TranscriptEntry[],
  index: number,
): boolean {
  for (let cursor = index + 1; cursor < entries.length; cursor += 1) {
    const entry = entries[cursor];
    if (entry.kind === "message" && isDeletableUserMessage(entry.message)) {
      return true;
    }
  }
  return false;
}

/** Index of the last entry carrying an independently deletable user message, or -1. */
export function lastDeletableUserEntryIndex(
  entries: readonly TranscriptEntry[],
): number {
  for (let cursor = entries.length - 1; cursor >= 0; cursor -= 1) {
    const entry = entries[cursor];
    if (entry.kind === "message" && isDeletableUserMessage(entry.message)) {
      return cursor;
    }
  }
  return -1;
}

/**
 * Effective "anything after this turn" for the entry at `index`, including
 * the windowed-transcript case: when the rendered sequence is a window with
 * more messages beyond it (`hasMoreWindowAfter`), the last rendered
 * deletable user row may still have an unloaded later turn after it, so it
 * conservatively keeps its everything-after scope (the host treats an
 * after-scope delete with nothing after the anchor as a safe no-op). Rows
 * before the last deletable one are judged purely on the rendered
 * sequence, exactly as `hasEntryAfter` does.
 */
export function entryHasAfter(
  entries: readonly TranscriptEntry[],
  index: number,
  hasMoreWindowAfter = false,
): boolean {
  if (hasEntryAfter(entries, index)) return true;
  return hasMoreWindowAfter && index === lastDeletableUserEntryIndex(entries);
}

export function TranscriptEntryView({
  entry,
  isRunning,
  isActive,
  delegationsLive,
  runtimeActivity,
  deleteAfterAnchor,
  hasAfter = false,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  delegationsLive?: boolean;
  runtimeActivity?: AgentActivity;
  deleteAfterAnchor?: UiMessage;
  /** Whether any later entry exists after this one (see `hasEntryAfter`). */
  hasAfter?: boolean;
}) {
  if (entry.kind === "assistant-turn") {
    return (
      <AssistantTurn
        entry={entry}
        isActive={isActive}
        delegationsLive={delegationsLive}
        runtimeActivity={runtimeActivity}
        isRunning={isRunning}
        deleteAfterAnchor={deleteAfterAnchor}
      />
    );
  }
  if (entry.kind === "compaction") {
    return isContextRebuildMark(entry.mark) ? (
      <ContextRebuildRow mark={entry.mark} />
    ) : (
      <CompactionRow mark={entry.mark} />
    );
  }
  return <MessageRow message={entry.message} isRunning={isRunning} hasAfter={hasAfter} />;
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

type TranscriptHistoryProps = {
  entries: TranscriptEntry[];
  isRunning: boolean;
  liveDelegations?: ReadonlyMap<string, true>;
  /**
   * The entry rendered after this history, when there is one. Passed as an
   * entry rather than a flag so the boundary row is judged by the same
   * `hasEntryAfter` rule as every other row: a tail that is the last
   * history row's own reply still leaves that row with nothing after it.
   */
  tailEntry?: TranscriptEntry;
  /**
   * Whether the rendered window has more messages after it (see
   * `entryHasAfter`): the last rendered deletable user row conservatively
   * keeps its everything-after scope while later turns are unloaded.
   */
  hasMoreAfter?: boolean;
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
  tailEntry,
  hasMoreAfter = false,
}: TranscriptHistoryProps) {
  // The boundary row's "after" fact is computed over the history with the
  // tail appended, so same-turn continuations are skipped across the seam.
  const sequence = tailEntry ? [...entries, tailEntry] : entries;
  return (
    <>
      {entries.map((entry, index) => (
        <TranscriptEntryView
          key={transcriptEntryKey(entry)}
          entry={entry}
          isRunning={isRunning}
          isActive={false}
          delegationsLive={entry.kind === "assistant-turn" && liveDelegations?.has(entry.id)}
          deleteAfterAnchor={
            entry.kind === "assistant-turn"
              ? deleteAfterAnchorBefore(entries, index)
              : undefined
          }
          hasAfter={entryHasAfter(sequence, index, hasMoreAfter)}
        />
      ))}
    </>
  );
}, (previous, next) => {
  if (
    previous.isRunning !== next.isRunning ||
    previous.liveDelegations !== next.liveDelegations ||
    previous.entries.length !== next.entries.length ||
    (previous.hasMoreAfter ?? false) !== (next.hasMoreAfter ?? false)
  ) {
    return false;
  }
  if (
    (previous.tailEntry === undefined) !== (next.tailEntry === undefined) ||
    (previous.tailEntry !== undefined &&
      next.tailEntry !== undefined &&
      !transcriptEntryEqual(previous.tailEntry, next.tailEntry))
  ) {
    return false;
  }
  if (previous.entries === next.entries) return true;
  // Unchanged rows keep their object identity in the projection, so the
  // common case is a pointer compare per entry; only a genuinely replaced
  // entry pays for the deep comparison.
  return previous.entries.every((entry, index) =>
    entry === next.entries[index] || transcriptEntryEqual(entry, next.entries[index]),
  );
});

export const TranscriptTail = memo(function TranscriptTail({
  entry,
  isRunning,
  isActive,
  runtimeActivity,
  deleteAfterAnchor,
  hasMoreAfter = false,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  runtimeActivity?: AgentActivity;
  deleteAfterAnchor?: UiMessage;
  /** Windowed-transcript flag; see `entryHasAfter`. */
  hasMoreAfter?: boolean;
}) {
  return (
    <TranscriptEntryView
      entry={entry}
      isRunning={isRunning}
      isActive={isActive}
      runtimeActivity={runtimeActivity}
      deleteAfterAnchor={deleteAfterAnchor}
      hasAfter={entryHasAfter([entry], 0, hasMoreAfter)}
    />
  );
}, (previous, next) =>
  previous.isRunning === next.isRunning &&
  previous.isActive === next.isActive &&
  previous.runtimeActivity === next.runtimeActivity &&
  previous.deleteAfterAnchor === next.deleteAfterAnchor &&
  (previous.hasMoreAfter ?? false) === (next.hasMoreAfter ?? false) &&
  transcriptEntryEqual(previous.entry, next.entry)
);

export const AssistantTurn = memo(function AssistantTurn({
  entry,
  isActive,
  delegationsLive,
  runtimeActivity,
  isRunning,
  deleteAfterAnchor,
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
    () => collectDelegationStatuses(delegationItems, { turnLive: isActive || delegationsLive === true }),
    [delegationItems, isActive, delegationsLive],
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
  const groupProcess = useAppStore((state) =>
    shouldGroupTurnProcess(
      resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode),
    ),
  );
  const { process, responses } = summary;
  const activePart = isActive ? entry.parts.at(-1) : undefined;
  const partContext = { isActive, activePart, runtimeActivity, turnDelegationStatuses, turnDelegationTimings };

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
            {canEditMessages && deleteAfterAnchor ? (
              <MessageDeleteMenu
                message={deleteAfterAnchor}
                variant="after"
                disabled={isRunning}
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
