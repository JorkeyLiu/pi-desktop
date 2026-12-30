import { memo, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isViewableImageAttachment, type MessageAttachment } from "@pi-desktop/shared";
import { isThinkingActive, resolveThinkingDisplayMode } from "../../../lib/turn-process";
import {
  createSubagentRowElementCache,
  type SubagentPromptUnit,
  type SubagentRowUnit,
  type SubagentTranscriptUnit,
} from "../../../lib/subagent-hydration";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { useAppStore } from "../../../stores/app-store";
import { messageContentFacts } from "../../../lib/transcript-summary";
import { AssistantErrorMessage, MessageAttachmentImage, ThinkingRow, isThinkingRowVisible } from "./shared";
import { ImageViewer } from "../../../components/ImageViewer";
import { useMessageImageViewer } from "./useMessageImageViewer";
import { openRoutedAttachment } from "./attachment-open-routing";
import { ToolRow } from "./ToolRow";
import {
  RuntimeHandoffCheckpointRow,
  SubagentHandoffCheckpointRow,
  handoffCheckpoint,
} from "./SubagentHandoffCheckpoint";
import type { RuntimeHandoffCheckpointView } from "../../../lib/handoff-visibility";
import { getToolAction, isDelegationStartTool } from "../../../lib/tool-display";
import type { SubagentOutcome, SubagentTiming } from "../../../lib/subagent-topology";
import { toolResultPayload } from "../../../lib/tool-presentation";
import { SubagentTerminateRow, isSubagentTerminated } from "./SubagentTerminateRow";
import { Markdown } from "../../../components/Markdown";

/**
 * The rows of a delegate transcript, one memoized unit per source row.
 *
 * These rows used to be rendered inline by the panel's surface, which meant
 * every commit rebuilt all of them. A hydration batch adds rows above the
 * mounted run without changing any row that is already there, so each unit is
 * rendered by a memoized component and the panel reuses the units of unchanged
 * rows: a batch commit then costs the batch, not the page.
 *
 * The rendering language is the main transcript's own - the same tool row, the
 * same Markdown, the same reasoning row, the same checkpoint divider - so a
 * delegate's conversation keeps the exact presentation it had inline, including
 * the fragment identities (`data-message-id`) that prepend anchoring, search
 * focus, and the disclosures resolve against.
 */

/** The images a user sent to the child, in the transcript's attachment language. */
function SubagentUserAttachments({ attachments }: { attachments?: MessageAttachment[] }) {
  const { t } = useTranslation();
  const openFile = useOpenChatFileRef();
  const imageViewer = useMessageImageViewer();
  const images = (attachments ?? []).filter((attachment) =>
    attachment.kind === "image" || isViewableImageAttachment(attachment.mimeType, attachment.name),
  );
  if (!images.length) return null;
  const openAttachmentRef = (
    path: string,
    baseDir?: string,
    mimeType?: string,
    position?: { line?: number; column?: number },
  ) => {
    openRoutedAttachment({
      viewable: images,
      path,
      baseDir,
      mimeType,
      position,
      openViewer: (attachments, index) => imageViewer.open(attachments, index),
      openInFilesTab: (ref, dir, type, pos) => openFile(ref, dir, type, pos),
    });
  };
  return (
    <span
      className="message-attachments"
      role="list"
      aria-label={t("chat.messageAttachments")}
    >
      {images.map((attachment) => (
        <MessageAttachmentImage
          key={`${attachment.ref}:${attachment.name}`}
          attachment={attachment}
          onOpenFile={openAttachmentRef}
        />
      ))}
      {imageViewer.dialog ? (
        <ImageViewer
          items={imageViewer.dialog.items}
          index={imageViewer.dialog.index}
          source={imageViewer.dialog.source}
          onSelect={imageViewer.select}
          onClose={imageViewer.close}
          onRetry={imageViewer.retry}
          restoreFocus={imageViewer.restoreFocus}
        />
      ) : null}
    </span>
  );
}

/** A run's opening: the `Task` call's own user row, at its physical position. */
const SubagentPromptRow = memo(function SubagentPromptRow({
  unit,
}: {
  unit: SubagentPromptUnit;
}) {
  const { t } = useTranslation();
  return (
    <div className="message-row user" data-message-id={unit.messageId}>
      <div className="message-col">
        <div className="message-bubble">
          {unit.task || !unit.attachments?.length ? (
            <div className="message-user-text selectable">
              {unit.task || t("panel.subagentTaskEmpty")}
            </div>
          ) : null}
          <SubagentUserAttachments attachments={unit.attachments} />
        </div>
      </div>
    </div>
  );
});

/**
 * Cache key for a nested Task card's lifecycle slice: its delegation's
 * resolved status and timing bounds. Undefined for rows a nested card does
 * not read, so ordinary rows keep their existing identity reuse.
 */
function delegationLifecycleKey(
  unit: SubagentTranscriptUnit,
  statuses?: ReadonlyMap<string, SubagentOutcome>,
  timings?: ReadonlyMap<string, SubagentTiming>,
): string | undefined {
  if (!statuses && !timings) return undefined;
  if (unit.kind !== "tool") return undefined;
  const payload = toolResultPayload(unit.message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const id = (payload as { delegationId?: unknown }).delegationId;
  if (typeof id !== "string" || !id) return undefined;
  const timing = timings?.get(id);
  return `${id}|${statuses?.get(id) ?? ""}|${timing?.startedAt ?? ""}|${timing?.completedAt ?? ""}`;
}

/**
 * Whether a delegate row actually renders anything, from the same facts
 * its own row branch renders by: an answer is its text or an undismissed
 * error; a steering row is its text, an image attachment, or an
 * undismissed error; a thinking row is whatever `ThinkingRow` itself
 * draws (`isThinkingRowVisible` over the very `streaming` prop
 * `SubagentUnitRow` passes it). Tool and prompt rows always render their
 * own chrome. A unit that renders nothing gets no `MeasuredRow` and no
 * window-slice slot, but a runtime handoff anchored on its `messageId`
 * is still emitted independently below.
 *
 * Exported for the tab's key layer: the window keys are exactly the
 * visible units, decided by this one predicate.
 */
export function isSubagentUnitVisible(
  unit: SubagentTranscriptUnit,
  dismissed: Readonly<Record<string, true>>,
  facts: { readonly compact: boolean; readonly running: boolean },
): boolean {
  if (unit.kind === "answer") {
    const message = unit.message;
    return messageContentFacts(message).hasContent
      || (Boolean(message.error) && !dismissed[message.id]);
  }
  if (unit.kind === "steering-user") {
    const message = unit.message;
    return Boolean((message.content || "").trim())
      || (message.attachments ?? []).some(
        (attachment) => attachment.kind === "image"
          || isViewableImageAttachment(attachment.mimeType, attachment.name),
      )
      || (Boolean(message.error) && !dismissed[message.id]);
  }
  if (unit.kind === "thinking") {
    return isThinkingRowVisible(
      unit.message,
      isThinkingActive(unit.message, facts.running),
      facts.compact,
    );
  }
  return true;
}

/** One row the delegate produced: a tool call, reasoning, or its own output. */
const SubagentUnitRow = memo(function SubagentUnitRow({
  unit,
  ordinal,
  running,
  delegationStatuses,
  delegationTimings,
}: {
  unit: SubagentRowUnit;
  ordinal: number | undefined;
  running: boolean;
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
}) {
  const message = unit.message;
  if (unit.kind === "tool") {
    // A recorded explicit termination states its outcome directly: a static
    // terminated line, not an ordinary tool invocation. A pending, running,
    // refused, or shared-turn call keeps the tool row and its lifecycle.
    if (isSubagentTerminated(message)) {
      return <SubagentTerminateRow message={message} />;
    }
    // An accepted self-handoff is a context checkpoint, not an ordinary tool
    // invocation: it renders as the transcript's own divider row. A pending,
    // running, or refused call keeps the tool row and its lifecycle.
    // A coordinator delegate's own `Task` starts a nested delegation: it is
    // that child's card (opening its transcript), not a generic tool row —
    // the same classification the main transcript applies in ActivityItems.
    if (isDelegationStartTool(message.toolName) && getToolAction(message.toolName) === "delegate") {
      return (
        <ToolRow
          variant="task"
          message={message}
          {...(delegationStatuses ? { delegationStatuses } : {})}
          {...(delegationTimings ? { delegationTimings } : {})}
        />
      );
    }
    return handoffCheckpoint(message) ? (
      <SubagentHandoffCheckpointRow message={message} times={ordinal} />
    ) : (
      <ToolRow message={message} />
    );
  }
  if (unit.kind === "thinking") {
    return (
      <ThinkingRow
        message={message}
        streaming={isThinkingActive(message, running)}
        anchorId={(message.content || "").trim() || message.error ? undefined : message.id}
      />
    );
  }
  if (unit.kind === "steering-user") {
    return (
      <div className="message-row user" data-message-id={message.id}>
        <div className="message-col">
          <div className="message-bubble">
            {message.content ? (
              <div className="message-user-text selectable">{message.content}</div>
            ) : null}
            <SubagentUserAttachments attachments={message.attachments} />
            {message.error ? <AssistantErrorMessage message={message} /> : null}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="message-row assistant" data-message-id={message.id}>
      <div className="message-col">
        <div className="message-bubble">
          {message.content ? (
            <div className="prose-chat selectable">
              <Markdown source={message.content} />
            </div>
          ) : null}
          {message.error ? <AssistantErrorMessage message={message} /> : null}
        </div>
      </div>
    </div>
  );
});

export type SubagentTranscriptRowsProps = {
  /**
   * Delegation lifecycle statuses/timings for nested `Task` cards, keyed by
   * delegation id — the same maps the main transcript passes from its turn.
   * Without them a nested card can only read its own Task snapshot.
   */
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
  /** The units inside the mounted run, in transcript order. */
  units: readonly SubagentTranscriptUnit[];
  /** Handoff checkpoint numbers, by source message id (legacy) or runtime key. */
  handoffOrdinals: ReadonlyMap<string, number>;
  /**
   * Installed runtime handoff checkpoints by their anchor row id
   * (`checkpoint.throughRowId`). Each renders immediately after its anchor
   * unit, only when that unit is mounted in this run of rows.
   */
  runtimeHandoffs?: ReadonlyMap<string, readonly RuntimeHandoffCheckpointView[]>;
  /** A live delegate turn: reasoning rows stream. */
  running: boolean;
  /**
   * Reports each mounted row's wrapper element by unit key, for height
   * measurement. Optional: a caller with no window simply passes nothing.
   */
  registerRow?: (key: string, element: HTMLElement | null) => void;
};

/**
 * Every mounted row of the delegate's conversation, in physical order.
 *
 * Rows render as one flat keyed list, as before — no grouping parents, so
 * React's keyed sibling identity (and each row's local state) is preserved
 * across prepends, appends, inserts, and deletes. What changes is only
 * element creation: each row resolves through this instance's element cache,
 * which hands back the identical element object for a row whose unit,
 * handoff ordinal, running flag, and (for a nested Task card) lifecycle
 * slice are unchanged and creates a fresh element only for a changed row. A streamed tail delta therefore creates
 * one element, not one per mounted row.
 */
export const SubagentTranscriptRows = memo(function SubagentTranscriptRows({
  units,
  handoffOrdinals,
  runtimeHandoffs,
  running,
  registerRow,
  delegationStatuses,
  delegationTimings,
}: SubagentTranscriptRowsProps) {
  const elementCacheRef = useRef<ReturnType<typeof createSubagentRowElementCache> | null>(null);
  elementCacheRef.current ??= createSubagentRowElementCache();
  const elementCache = elementCacheRef.current;
  const dismissedErrors = useAppStore(
    (state) => state.dismissedAssistantErrorMessages,
  );
  const thinkingCompact = useAppStore(
    (state) => resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode) === "compact",
  );
  const elements = units.flatMap((unit) => {
    const row = isSubagentUnitVisible(unit, dismissedErrors, { compact: thinkingCompact, running }) ? elementCache.resolve(
      unit.key,
      unit,
      unit.kind === "prompt" ? undefined : handoffOrdinals.get(unit.messageId),
      running,
      () => (
        <MeasuredRow
          key={unit.key}
          rowKey={unit.key}
          registerRow={registerRow}
        >
          {unit.kind === "prompt" ? (
            <SubagentPromptRow unit={unit} />
          ) : (
            <SubagentUnitRow
              unit={unit}
              ordinal={handoffOrdinals.get(unit.messageId)}
              running={running}
              delegationStatuses={delegationStatuses}
              delegationTimings={delegationTimings}
            />
          )}
        </MeasuredRow>
      ),
      delegationLifecycleKey(unit, delegationStatuses, delegationTimings),
    ) : undefined;
    const anchored = runtimeHandoffs?.get(unit.messageId) ?? [];
    const runtimeRows = anchored.map((view) =>
      elementCache.resolve(
        `runtime-handoff:${view.key}`,
        view,
        handoffOrdinals.get(view.key),
        running,
        () => (
          <MeasuredRow
            key={`runtime-handoff:${view.key}`}
            rowKey={`runtime-handoff:${view.key}`}
            registerRow={registerRow}
          >
            <RuntimeHandoffCheckpointRow
              checkpoint={view.checkpoint}
              times={handoffOrdinals.get(view.key)}
            />
          </MeasuredRow>
        ),
      ),
    );
    return [...(row ? [row] : []), ...runtimeRows];
  });
  elementCache.commit();
  return <>{elements}</>;
});

/**
 * One measured row wrapper.
 *
 * The window that bounds this pane's DOM measures every mounted row off its
 * own wrapper: a thinking row can carry no `data-message-id` anchor and a
 * tool row nests its own, so the wrapper - keyed by the unit's stable key -
 * is the only box that is exactly one loaded row. It carries no styling of
 * its own; the row inside keeps its exact chrome and fragment identity.
 */
const MeasuredRow = memo(function MeasuredRow({
  rowKey,
  registerRow,
  children,
}: {
  rowKey: string;
  registerRow: SubagentTranscriptRowsProps["registerRow"];
  children: ReactNode;
}) {
  const setRef = (element: HTMLElement | null) => registerRow?.(rowKey, element);
  return (
    <div data-subagent-row-key={rowKey} ref={setRef}>
      {children}
    </div>
  );
});
