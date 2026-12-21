import {
  memo,
  useMemo,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { MessageAttachment, UiMessage } from "@pi-desktop/shared";
import { isViewableImageAttachment, splitInlineContent } from "@pi-desktop/shared";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { openRoutedAttachment } from "./attachment-open-routing";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { sessionSummaryById } from "../../../lib/session-index";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { resolveCurrentProjectPath } from "../../../lib/session-panes";
import { Markdown } from "../../../components/Markdown";
import { ImageViewer } from "../../../components/ImageViewer";
import {
  IconChevronLeft,
  IconChevronRight,
  IconPencil,
  IconTrash,
} from "../../../components/icons";
import { Button, OverlayBackdrop, portalOverlay, TooltipButton } from "../../../components/ui";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { ActionSlotSide } from "./ActionBarSlots";
import { UserMessageEditor } from "./UserMessageEditor";
import { slotMessage } from "../../../plugins/renderer-slots/slot-message";
import { SessionMessageOrigin } from "./SessionMessageOrigin";
import {
  CopyButton,
  FileRefChip,
  LinkifiedText,
  MessageAttachmentImage,
  MessageTimestamp,
} from "./shared";
import { useTranscriptMenu } from "./TranscriptMenu";
import { getExtraMessageAttachments } from "./extra-attachments";
import { useMessageImageViewer } from "./useMessageImageViewer";

function SkillInvocationText({ message }: { message: UiMessage }) {
  const command = message.command ?? "";
  const mentions = message.skillMentions ?? [];
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const mention of mentions) {
    if (
      !Number.isInteger(mention.start) ||
      !Number.isInteger(mention.end) ||
      mention.start < cursor ||
      mention.end > command.length ||
      !command.slice(mention.start, mention.end).startsWith("/")
    ) {
      return <LinkifiedText text={command} attachments={message.attachments} />;
    }
    if (mention.start > cursor) {
      parts.push(<LinkifiedText key={`text-${cursor}`} text={command.slice(cursor, mention.start)} attachments={message.attachments} />);
    }
    parts.push(
      <code key={`skill-${mention.start}`} className="chat-command-chip" title={mention.id}>
        {command.slice(mention.start, mention.end)}
      </code>,
    );
    cursor = mention.end;
  }
  if (cursor < command.length) {
    parts.push(<LinkifiedText key={`text-${cursor}`} text={command.slice(cursor)} attachments={message.attachments} />);
  }
  return <>{parts}</>;
}

type MessageDeleteScope = "revision" | "turn" | "after";

/** Every scope asks for confirmation before anything is deleted. */
type MessageDeleteConfirmScope = MessageDeleteScope;

/**
 * The authoritative scope items for one user turn's trash. The
 * current-version scope exists only when the turn has multiple versions;
 * the whole-turn scope always exists; the everything-after scope exists
 * only when a later message exists. With a single item there is nothing
 * to choose between, so the trigger must not open a menu at all — it goes
 * straight to that item's confirmation. Callers pass `hasAfter` from the
 * rendered entry sequence (whether any entry follows this turn), never a
 * guess from the visible window.
 */
export function messageDeleteItemScopes(
  message: Pick<UiMessage, "revisionCount">,
  hasAfter: boolean,
): MessageDeleteScope[] {
  const scopes: MessageDeleteScope[] = [];
  if ((message.revisionCount ?? 0) > 1) scopes.push("revision");
  scopes.push("turn");
  if (hasAfter) scopes.push("after");
  return scopes;
}

/**
 * Whether a user row may carry the scoped-delete trash at all: the same
 * independent-top-level definition the host enforces for every scoped
 * anchor (`session.deleteMessagesScoped` refuses a child, nested, other-
 * session, or steering user id). `MessageRow` is reachable for rows the
 * transcript stream still shows — a steering input folded into a running
 * turn (only `parentToolCallId` is excluded from the stream) and a row
 * carrying only `nestedParentToolCallId` — so the gate lives here, on the
 * affordance, and leaves edit and grouping untouched.
 */
export function isDeletableUserMessage(message: UiMessage): boolean {
  return (
    message.role === "user" &&
    !message.sessionMessage &&
    !message.parentToolCallId &&
    !message.nestedParentToolCallId &&
    message.steering !== true
  );
}

/*
 * The delete affordance for one top-level user turn, shared by the user
 * row's trash and the assistant toolbar's trash. The user row's scopes are
 * derived once (`messageDeleteItemScopes`): the current-version scope only
 * when the turn has multiple versions, the whole-turn scope always, and
 * the everything-after scope only when a later independent turn exists.
 * items array drives both the menu rendering and the trigger behavior:
 * with more than one item the trash opens the menu; with exactly one item
 * there is nothing to choose, so the trash opens that scope's confirmation
 * directly and no menu is rendered. The assistant row carries only the
 * everything-after scope, so its trash likewise opens that confirmation
 * directly. Every scope names the owning user message by id — never a
 * neighbouring row — and the revision scope also names the version that
 * is active.
 */
export function MessageDeleteMenu({
  message,
  disabled = false,
  variant = "menu",
  hasAfter = false,
}: {
  /** The owning top-level user message every scope acts on. */
  message: Pick<UiMessage, "id" | "revisionCount" | "activeRevision">;
  disabled?: boolean;
  variant?: "menu" | "after";
  /**
   * Whether any later message exists after this turn (menu variant only).
   * Drives the everything-after item, and therefore whether the trash has
   * anything to choose between. Defaults to false (no later entry): a
   * caller that cannot prove a later message exists must not offer the
   * after scope.
   */
  hasAfter?: boolean;
}) {
  const { t } = useTranslation();
  const deleteMessage = useAppStore((s) => s.deleteMessage);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmScope, setConfirmScope] = useState<MessageDeleteConfirmScope | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const menuId = `message-delete-menu-${rawId}`;
  const confirmTitleId = `message-delete-confirm-title-${rawId}`;
  const confirmBodyId = `message-delete-confirm-body-${rawId}`;
  // The user row's trash names the scoped menu; the assistant toolbar's
  // trash names the one action it performs.
  const deleteLabel =
    variant === "after" ? t("chat.deleteAfterThisTurn") : t("chat.deleteMessage");
  const activeRevision = message.activeRevision ?? message.revisionCount ?? 1;
  // One authoritative items array drives the menu rendering, the trigger
  // behavior, and the trigger's aria: more than one item opens the menu,
  // exactly one item goes straight to that scope's confirmation.
  const items = messageDeleteItemScopes(message, hasAfter);
  const singleItem = items.length === 1 ? items[0] : undefined;

  const restoreTriggerFocus = () => {
    if (triggerRef.current?.isConnected) triggerRef.current.focus();
  };


  useEffect(() => {
    if (!confirmScope || typeof window === "undefined") return;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busyRef.current) return;
      event.preventDefault();
      setConfirmScope(null);
      restoreTriggerFocus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmScope]);

  const runDelete = async (scope: MessageDeleteScope) => {
    if (busyRef.current || disabled) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (scope === "revision") {
        await deleteMessage(message.id, "revision", activeRevision);
      } else if (scope === "after") {
        await deleteMessage(message.id, "after");
      } else {
        // Explicit "turn": every version of this turn, later independent
        // turns kept. The omitted scope stays the legacy delete for its
        // other callers; this menu must never fall back to it, because the
        // legacy path intentionally retains archived variants.
        await deleteMessage(message.id, "turn");
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      setConfirmScope(null);
    }
  };

  const cancelConfirm = () => {
    if (busyRef.current) return;
    setConfirmScope(null);
    restoreTriggerFocus();
  };

  const onTriggerClick = () => {
    if (variant === "after") {
      setConfirmScope("after");
      return;
    }
    // Exactly one scope: nothing to choose, so the trash goes straight
    // to that scope's confirmation and no menu is rendered.
    if (singleItem) {
      setConfirmScope(singleItem);
      return;
    }
    setMenuOpen((open) => !open);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    );
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <span className="message-delete-menu">
      {variant === "menu" && singleItem ? (
        // One scope only: no menu to choose from. The trash is a plain
        // button that opens that scope's confirmation directly.
        <TooltipButton
          ref={(node) => {
            triggerRef.current = node;
          }}
          type="button"
          className="copy-btn icon danger"
          tooltip={deleteLabel}
          ariaLabel={deleteLabel}
          disabled={disabled || busy}
          aria-haspopup="dialog"
          onClick={onTriggerClick}
        >
          <IconTrash size={13} />
        </TooltipButton>
      ) : (
      <AnchoredMenu
        open={variant === "menu" && menuOpen}
        onClose={() => setMenuOpen(false)}
        className="message-delete-menu-anchor"
        menuClassName="context-menu message-delete-menu-popover"
        menuId={menuId}
        label={deleteLabel}
        role="menu"
        align="end"
        initialFocus="selected"
        onMenuKeyDown={onMenuKeyDown}
        trigger={(ref) => (
          <TooltipButton
            ref={(node) => {
              triggerRef.current = node;
              ref.current = node;
            }}
            type="button"
            className="copy-btn icon danger"
            tooltip={deleteLabel}
            ariaLabel={deleteLabel}
            disabled={disabled || busy}
            aria-haspopup={variant === "after" ? "dialog" : "menu"}
            aria-expanded={variant === "menu" ? menuOpen : undefined}
            aria-controls={variant === "menu" && menuOpen ? menuId : undefined}
            onClick={onTriggerClick}
          >
            <IconTrash size={13} />
          </TooltipButton>
        )}
      >
        {items.map((scope) => (
          <button
            key={scope}
            type="button"
            role="menuitem"
            className="context-menu-item danger"
            disabled={disabled}
            onClick={() => {
              setMenuOpen(false);
              setConfirmScope(scope);
            }}
          >
            <span className="context-menu-label">
              {scope === "revision"
                ? t("chat.deleteCurrentVersion")
                : scope === "turn"
                  ? t("chat.deleteThisTurn")
                  : t("chat.deleteAfterThisTurn")}
            </span>
          </button>
        ))}
      </AnchoredMenu>
      )}
      {/* The row's paint containment would clip this fixed confirmation
          overlay (and leave rows painted above its buttons), so it mounts
          on the shared portal overlay host like other modal dialogs. */}
      {confirmScope ? portalOverlay(
        <OverlayBackdrop
          className="overlay message-delete-confirm-overlay"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) cancelConfirm();
          }}
        >
          <div
            className="dialog message-delete-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={confirmTitleId}
            aria-describedby={confirmBodyId}
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id={confirmTitleId} className="message-delete-confirm-title">
              {confirmScope === "revision"
                ? t("chat.deleteCurrentVersionConfirmTitle")
                : confirmScope === "turn"
                  ? t("chat.deleteThisTurnConfirmTitle")
                  : t("chat.deleteAfterThisTurnConfirmTitle")}
            </h2>
            <p id={confirmBodyId} className="message-delete-confirm-body">
              {confirmScope === "revision"
                ? t("chat.deleteCurrentVersionConfirmBody")
                : confirmScope === "turn"
                  ? t("chat.deleteThisTurnConfirmBody")
                  : t("chat.deleteAfterThisTurnConfirmBody")}
            </p>
            <div className="message-delete-confirm-actions">
              <Button
                ref={cancelRef}
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={cancelConfirm}
              >
                {t("chat.cancelDelete")}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                className="message-delete-confirm-submit"
                disabled={busy}
                onClick={() => void runDelete(confirmScope)}
              >
                {t("chat.confirmDelete")}
              </Button>
            </div>
          </div>
        </OverlayBackdrop>,
      ) : null}
    </span>
  );
}

export const MessageRow = memo(function MessageRow({
  message,
  isRunning,
  hasAfter = false,
}: {
  message: UiMessage;
  isRunning: boolean;
  /**
   * Whether any later entry exists after this row in the rendered
   * transcript. Forwarded to the delete trash's everything-after scope;
   * the transcript passes it from the entry sequence, never a guess.
   */
  hasAfter?: boolean;
}) {
  const { t } = useTranslation();
  const openSelectedTextMenu = useTranscriptMenu();
  const prepareUserMessageEdit = useAppStore((s) => s.prepareUserMessageEdit);
  const editUserMessage = useAppStore((s) => s.editUserMessage);
  const activateMessageRevision = useAppStore((s) => s.activateMessageRevision);
  const paneSessionId = useSlotSessionId();
  // A transcript row reads three capabilities, not the session row. The
  // selector returns a boolean, so a list publication that did not change this
  // session's capabilities cannot re-render the row.
  const remotePane = paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined;
  const canEditMessages = useAppStore((s) =>
    sessionAllows(sessionSummaryById(s.sessions, paneSessionId) ?? remotePane, "canEditMessages"));
  const canAttach = useAppStore((s) =>
    sessionAllows(sessionSummaryById(s.sessions, paneSessionId) ?? remotePane, "canAttach"));
  const canUseLocalTools = useAppStore((s) =>
    sessionAllows(sessionSummaryById(s.sessions, paneSessionId), "canUseLocalTools"));
  const isUser = message.role === "user";
  const isSessionMessage = Boolean(message.sessionMessage);
  const editableUserMessage = isUser && !isSessionMessage && canEditMessages;
  // The trash is narrower than edit: it only exists for the independent
  // user rows the host accepts as a scoped-delete anchor (see
  // `isDeletableUserMessage`). A steering or nested-parent row keeps its
  // edit affordance and grouping, but never a delete the host would refuse.
  const deletableUserMessage = editableUserMessage && isDeletableUserMessage(message);
  const localWorkspaceRoot = useAppStore((s) => resolveCurrentProjectPath(s));
  const workspaceRoot = canUseLocalTools ? localWorkspaceRoot : undefined;
  const openFileRef = useOpenChatFileRef();
  const imageViewer = useMessageImageViewer();
  // userAction belongs to user cards; other rows keep a plugin-free bar.
  const slotUser = isUser ? slotMessage("user", message) : undefined;
  const [editing, setEditing] = useState(false);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const editRequest = useRef<AbortController | null>(null);
  useEffect(() => () => editRequest.current?.abort(), []);
  // The canonical full message hydration seeds; never clipped display text.
  const [editFull, setEditFull] = useState<UiMessage | null>(null);
  const [retryingEdit, setRetryingEdit] = useState(false);
  const copyLabel = t("chat.copy");
  const editLabel = t("chat.editMessage");
  // Runtime chunks are already progressive. Rendering that source directly
  // avoids a second per-frame state loop while Markdown memoizes stable blocks.
  const displayed = message.content || "";
  const hasAnswer = Boolean((message.content || "").trim());
  const revisionCount = message.revisionCount ?? 0;
  const activeRevision = message.activeRevision ?? revisionCount;
  const showRevisionPager = editableUserMessage && revisionCount > 1;
  const extraAttachments = useMemo(() => {
    return getExtraMessageAttachments(
      String(message.content || ""),
      message.attachments,
      workspaceRoot,
    );
  }, [message.attachments, message.content, workspaceRoot]);
  // The user's own order: an image chip the draft named inline renders between
  // the text runs it sat between, exactly where the Composer showed it.
  const userContentParts = useMemo(
    () => splitInlineContent(String(message.content || ""), message.attachments ?? []).parts,
    [message.attachments, message.content],
  );
  // Every viewable image in reading order: inline tokens first, then the trailing list.
  const viewableAttachments = useMemo(() => [
    ...userContentParts.flatMap((part) =>
      part.kind === "attachment" && isViewableImageAttachment(part.attachment.mimeType, part.attachment.name)
        ? [part.attachment]
        : [],
    ),
    ...extraAttachments.filter((attachment) =>
      isViewableImageAttachment(attachment.mimeType, attachment.name),
    ),
  ], [userContentParts, extraAttachments]);
  // A viewable image opens in the shared dialog; everything else keeps the files-tab path.
  const openAttachmentRef = (
    path: string,
    baseDir?: string,
    mimeType?: string,
    position?: { line?: number; column?: number },
  ) => {
    openRoutedAttachment({
      viewable: viewableAttachments,
      path,
      baseDir,
      mimeType,
      position,
      openViewer: (attachments, index) => imageViewer.open(attachments, index),
      openInFilesTab: (ref, dir, type, pos) => openFileRef(ref, dir, type, pos),
    });
  };
  const renderContentPart = (
    part: (typeof userContentParts)[number],
    index: number,
    keyPrefix: string,
  ) =>
    part.kind === "text" ? (
      <LinkifiedText
        key={`${keyPrefix}-${index}`}
        text={part.text}
        attachments={message.attachments}
        sourceOffset={part.start}
      />
    ) : (
      <MessageAttachmentImage
        key={`${keyPrefix}-${index}`}
        attachment={part.attachment}
        onOpenFile={openAttachmentRef}
        inline
      />
    );
  // An attachment the body does not already name inline continues the body
  // text instead of taking a line of its own above it.
  const attachmentChips = extraAttachments.length ? (
    <span
      className="message-attachments"
      role="list"
      aria-label={t("chat.messageAttachments")}
    >
      {extraAttachments.map((attachment) =>
        attachment.kind === "image" || isViewableImageAttachment(attachment.mimeType, attachment.name) ? (
          <MessageAttachmentImage
            key={`${attachment.ref}:${attachment.name}`}
            attachment={attachment}
            onOpenFile={openAttachmentRef}
          />
        ) : (
          <span key={`${attachment.ref}:${attachment.name}`} role="listitem">
            <FileRefChip
              name={attachment.name}
              path={attachment.ref}
              kind={attachment.kind}
              mimeType={attachment.mimeType}
              onOpen={openFileRef}
            />
          </span>
        ),
      )}
    </span>
  ) : null;
  const beginEdit = async () => {
    if (!editableUserMessage || isRunning || loadingEdit) return;
    const request = new AbortController();
    editRequest.current?.abort();
    editRequest.current = request;
    setLoadingEdit(true);
    // Subscribe synchronously: React can batch A→B→A into a single render.
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.activeSessionId !== previous.activeSessionId ||
        state.selectingSessionId !== previous.selectingSessionId) request.abort();
    });
    request.signal.addEventListener("abort", () => {
      unsubscribe();
      if (editRequest.current === request) setLoadingEdit(false);
    }, { once: true });
    try {
      const full = await prepareUserMessageEdit(message.id, request.signal);
      if (!full || request.signal.aborted || editRequest.current !== request) return;
      setEditFull(full);
      setEditing(true);
    } finally {
      unsubscribe();
      if (editRequest.current === request) {
        editRequest.current = null;
        setLoadingEdit(false);
      }
    }
  };
  const cancelEdit = () => {
    // The draft is local to the editor: cancelling drops it without touching
    // the main composer draft or the session.
    setEditFull(null);
    setEditing(false);
  };
  const retryEdit = async (content: string, attachments: MessageAttachment[]) => {
    const next = content.trim();
    if (!editableUserMessage || retryingEdit || (!next && !attachments.length)) return;
    setRetryingEdit(true);
    const saved = await editUserMessage(message.id, next, attachments);
    setRetryingEdit(false);
    if (saved) {
      setEditFull(null);
      setEditing(false);
    }
  };
  /*
    A human turn opens the shared selected-text menu: a selection in the bubble
    — or in the edit draft while editing — offers Copy and Quote, and anything
    else opens nothing. An assistant answer belongs to its turn, so this row
    keeps answering for user turns only. Edit, Delete, and revision paging
    stay on the toolbar.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isUser) return;
    openSelectedTextMenu(event);
  };
  return (
    <div
      className={`message-row ${isSessionMessage ? "session-message" : isUser ? "user" : message.role}`}
      data-minimap-id={message.id}
      data-message-id={message.id}
      data-row-role={isSessionMessage ? undefined : "user"}
      onContextMenu={onContextMenu}
      role="article"
      aria-label={isSessionMessage ? t("sessionCollaboration.agentMessage") : isUser ? t("chat.userMessage") : t("chat.assistantMessage")}
    >
      <div className="message-col">
        {message.sessionMessage ? <SessionMessageOrigin origin={message.sessionMessage} /> : null}
        {isUser || displayed ? (
          <div className="message-bubble">
            {editing && editableUserMessage && editFull ? (
              <UserMessageEditor
                message={editFull}
                sessionId={paneSessionId}
                attachmentsAllowed={canAttach}
                busy={retryingEdit}
                onCancel={cancelEdit}
                onSubmit={(content, attachments) => void retryEdit(content, attachments)}
              />
            ) : isUser ? (
              <>
                {message.content ? (
                  <div className="message-user-text selectable">
                    {editableUserMessage && message.command ? (
                      <>
                        {message.skillMentions?.length ? (
                          <SkillInvocationText message={message} />
                        ) : (
                          // Templates retain the existing whole-invocation chip.
                          <code
                            className="chat-command-chip"
                            data-source-start={0}
                            data-source-end={message.content.length}
                            title={String(message.content || "")}
                          >
                            {message.command}
                          </code>
                        )}
                        {userContentParts
                          .filter((part) => part.kind === "attachment")
                          .map((part, index) => renderContentPart(part, index, "inline"))}
                      </>
                    ) : (
                      userContentParts.map((part, index) =>
                        renderContentPart(part, index, "content"),
                      )
                    )}
                    {attachmentChips}
                  </div>
                ) : attachmentChips}
              </>
            ) : (
              <div className="prose-chat">
                <Markdown source={displayed} />
              </div>
            )}
          </div>
        ) : null}
        {!editing && (hasAnswer || showRevisionPager) ? (
          <div className="message-actions">
            <MessageTimestamp createdAt={message.createdAt} />
            <ActionSlotSide slot="userAction" side="left" message={slotUser} />
            {showRevisionPager ? (
              <div className="message-revision-pager" role="group" aria-label={t("chat.revisions")}>
                <TooltipButton
                  className="copy-btn icon revision-nav"
                  tooltip={t("chat.revisionPrev")}
                  ariaLabel={t("chat.revisionPrev")}
                  disabled={isRunning || activeRevision <= 1}
                  onClick={() =>
                    void activateMessageRevision(message.id, Math.max(1, activeRevision - 1))
                  }
                >
                  <IconChevronLeft size={13} />
                </TooltipButton>
                <span className="message-revision-label">
                  {t("chat.revisionPager", {
                    current: activeRevision,
                    total: revisionCount,
                  })}
                </span>
                <TooltipButton
                  className="copy-btn icon revision-nav"
                  tooltip={t("chat.revisionNext")}
                  ariaLabel={t("chat.revisionNext")}
                  disabled={isRunning || activeRevision >= revisionCount}
                  onClick={() =>
                    void activateMessageRevision(
                      message.id,
                      Math.min(revisionCount, activeRevision + 1),
                    )
                  }
                >
                  <IconChevronRight size={13} />
                </TooltipButton>
              </div>
            ) : null}
            {hasAnswer ? <CopyButton text={message.content} label={copyLabel} /> : null}
            {editableUserMessage ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={editLabel}
                ariaLabel={editLabel}
                disabled={isRunning || loadingEdit}
                onClick={() => void beginEdit()}
              >
                <IconPencil size={13} />
              </TooltipButton>
            ) : null}
            {deletableUserMessage ? (
              <MessageDeleteMenu message={message} disabled={isRunning} hasAfter={hasAfter} />
            ) : null}
            <ActionSlotSide slot="userAction" side="right" message={slotUser} />
          </div>
        ) : null}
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
      </div>
    </div>
  );
});
