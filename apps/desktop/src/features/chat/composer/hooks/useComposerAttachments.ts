import {
  useState,
  useRef,
  type ClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import type { TFunction } from "i18next";
import type { FsChatRefMatch } from "@pi-desktop/shared";
import { materializeDraftSession, useAppStore } from "../../../../stores/app-store";
import { api } from "../../../../lib/api";
import {
  HOME_DRAFT_KEY,
  deleteComposerDraft,
  draftFileReference,
  writeComposerDraft,
} from "../../../../lib/composer-draft-cache";
import {
  composerDropItems,
  hasComposerFileDrag,
  type ComposerDropItem,
} from "../../../../lib/composer-drop";
import { resolveChatFiles } from "../../../../lib/verified-chat-files";
import { stagedPasteDisplayName } from "../../../../lib/pasted-reference-label";
import type { ComposerDraftSnapshot } from "../../../../lib/composer-smart-stop";
import {
  clipboardFiles,
  createFileReference,
  editorSelectionRange,
  formatDroppedDirectoryPath,
  insertClipboardText,
  nextChipToken,
  normalizeClipboardLineEndings,
  readEditorValue,
  type ComposerFileReference,
} from "../editor";
import {
  classifyClipboardIntake,
  clipboardFilePayload,
  insertStagedReferences,
  largeTextPayload,
} from "../attachment-intake";
import {
  COMPOSER_CLIPBOARD_MIME,
  allocateChipTokens,
  parseComposerClipboard,
  placeComposerPaste,
  planComposerPaste,
  type ComposerPastePlan,
} from "../clipboard";
import {
  filePathsToVerify,
  planTextReferencePaste,
  textReferenceMentions,
  type TextReferenceMention,
} from "../reference-paste";
import type { ComposerDraftController } from "./useComposerDraft";

/**
 * A paste's verification never outlives the paste: the text is already in hand,
 * so an abandoned lookup is simply unconfirmed and the token stays text.
 */
const NEVER_ABORTED = new AbortController().signal;

/** The draft state one paste captured before it awaited anything. */
type PasteTarget = {
  readonly sourceValue: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  /**
   * The owner draft's reference metadata, copied when the paste started. A
   * session switch while the host answers replaces the live references with
   * another draft's, so reading them again after the await would drop the chips
   * this draft still holds and leave their tokens orphaned in its text.
   */
  readonly previousReferences: ComposerDraftSnapshot["fileReferences"];
  /** The session that owns the draft; "" is the home draft. */
  readonly ownerSessionId: string;
  /** The draft cache this paste writes. */
  readonly writeKey: string;
};

type UseComposerAttachmentsOptions = {
  inputBlocked: boolean;
  attachmentsAllowed?: boolean;
  activeSessionId: string | null | undefined;
  draftKey: string;
  largePasteThreshold: number;
  t: TFunction;
  draft: Pick<
    ComposerDraftController,
    | "ref"
    | "valueRef"
    | "fileReferencesRef"
    | "applyEditorDraft"
    | "snapshotReferences"
    | "commitEditorDom"
  >;
};

export type ComposerAttachmentsController = {
  pasting: boolean;
  dropTargetActive: boolean;
  setDropTargetActive: (active: boolean) => void;
  droppedDirectories: ComposerDropItem[];
  pickAndAttach: () => Promise<void>;
  pasteClipboardFiles: (event: ClipboardEvent<HTMLDivElement>) => void;
  attachDroppedItems: (items: ComposerDropItem[]) => Promise<void>;
  onComposerDragEnter: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragLeave: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
  openDroppedFolderAsProject: () => Promise<void>;
  insertDroppedDirectoryPaths: () => void;
  dismissDroppedDirectories: () => void;
};

/**
 * Coordinate native file import, clipboard persistence, and folder drops.
 * This keeps asynchronous attachment work out of the composer container while
 * preserving the existing session-owned draft handoff rules.
 */
export function useComposerAttachments({
  inputBlocked,
  attachmentsAllowed = true,
  activeSessionId,
  draftKey,
  largePasteThreshold,
  t,
  draft,
}: UseComposerAttachmentsOptions): ComposerAttachmentsController {
  const [pasting, setPasting] = useState(false);
  const pickerInFlight = useRef(false);
  const [dropTargetActive, setDropTargetActive] = useState(false);
  const [droppedDirectories, setDroppedDirectories] = useState<ComposerDropItem[]>([]);
  const isInputBlocked = inputBlocked || pasting || !attachmentsAllowed;

  const snapshotReferences = (sourceSessionId: string) =>
    draft.snapshotReferences(sourceSessionId);

  const pickAndAttach = async () => {
    // The ref closes the gap before React re-renders the disabled button.
    if (pickerInFlight.current || isInputBlocked) return;
    pickerInFlight.current = true;
    setPasting(true);
    try {
      // The picker accepts regular files; the importer classifies images from
      // MIME/extension metadata after selection.
      const result = await api.pickFiles();
      if (result.canceled || !result.token) return;

      const editor = draft.ref.current;
      const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
      const { start: selectionStart, end: selectionEnd } = editor
        ? editorSelectionRange(editor)
        : { start: sourceValue.length, end: sourceValue.length };
      const sourceSessionId = activeSessionId;
      const sourceDraftKey = draftKey;
      const previousReferences = snapshotReferences(sourceSessionId ?? "");
      // A picker action is real input, so a home draft gets a durable owner
      // before native paths are copied into scratch.
      const sessionId = sourceSessionId ?? (await materializeDraftSession());
      if (!sessionId) throw new Error("session unavailable");
      const imported = await api.importFiles(sessionId, result.token);
      if (!imported.files.length) return;
      const placed = insertStagedReferences({
        text: sourceValue,
        references: previousReferences,
        start: selectionStart,
        end: selectionEnd,
        staged: imported.files,
        sessionId,
        rebindSessionId: sessionId,
      });
      const nextText = placed.text;
      const nextReferences = placed.references;
      // `placed.references` already carries the retained references, so
      // persisting the previous list again would duplicate every kept chip
      // on the next draft restore.
      writeComposerDraft(sessionId, {
        text: nextText,
        fileReferences: placed.references.map((reference) =>
          draftFileReference(reference),
        ),
      });
      const currentSessionId = useAppStore.getState().activeSessionId;
      if (currentSessionId === sessionId) {
        draft.applyEditorDraft(nextText, nextReferences, placed.caret);
      } else if (sourceDraftKey === HOME_DRAFT_KEY) {
        deleteComposerDraft(HOME_DRAFT_KEY);
      }
      showToast(t, "chat.filesAttached", { count: imported.files.length }, "success");
    } catch (error) {
      showErrorToast(error);
    } finally {
      pickerInFlight.current = false;
      setPasting(false);
    }
  };

  /** The chip label for one referenced conversation. */
  const sessionChipName = (id: string) => {
    const title = (
      useAppStore.getState().sessions.find((session) => session.id === id)?.title ?? ""
    ).trim();
    return `${t("chat.sessionReference")} · ${title || id.slice(0, 8)}`;
  };

  /**
   * Everything a paste needs from the draft, read while the event is still
   * current: `event.currentTarget`, the live selection, and the references
   * this draft owns are all gone after an await, so all of it is captured
   * first and copied rather than read again later.
   */
  const capturePasteTarget = (): PasteTarget => {
    const editor = draft.ref.current;
    const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
    const { start: selectionStart, end: selectionEnd } = editor
      ? editorSelectionRange(editor)
      : { start: sourceValue.length, end: sourceValue.length };
    const ownerSessionId = activeSessionId ?? "";
    return {
      sourceValue,
      selectionStart,
      selectionEnd,
      previousReferences: snapshotReferences(ownerSessionId).map((reference) => ({
        ...reference,
        ...(reference.plugin ? { plugin: { ...reference.plugin } } : {}),
      })),
      ownerSessionId,
      writeKey: ownerSessionId || draftKey,
    };
  };

  /**
   * Paste a plan as chips and text at the point a paste captured: readable text
   * and portable references keep their order, and each reference receives a
   * fresh chip token so a repeated paste never collides with the draft it
   * landed in.
   */
  const pasteComposerPayload = (
    plan: ComposerPastePlan,
    target: PasteTarget = capturePasteTarget(),
  ) => {
    const {
      sourceValue,
      selectionStart,
      selectionEnd,
      previousReferences,
      ownerSessionId,
      writeKey,
    } = target;
    const tokens = allocateChipTokens(
      plan.referenceCount,
      sourceValue,
      previousReferences,
    );
    const placed = placeComposerPaste(plan, tokens, ownerSessionId);
    const nextText =
      sourceValue.slice(0, selectionStart) +
      placed.inserted +
      sourceValue.slice(selectionEnd);
    // A selection that covered a chip replaces it: keep only the references
    // whose token survived in the draft, the same rule the editor reconciliation
    // applies. An untouched chip keeps its identity and its place, while a
    // replaced one is neither kept nor re-appended at the end of the draft.
    const retainedReferences = previousReferences.filter(
      (reference) => !reference.token || nextText.includes(reference.token),
    );
    const nextReferences = [
      ...retainedReferences.map((reference) =>
        createFileReference(reference.path, reference.name, ownerSessionId, reference),
      ),
      ...placed.references,
    ];
    writeComposerDraft(writeKey, {
      text: nextText,
      fileReferences: [
        ...retainedReferences,
        ...placed.references.map((reference) => draftFileReference(reference)),
      ],
    });
    // The paste captured its own draft. A user who switched sessions while the
    // host was answering keeps the new draft exactly as it is; the captured
    // draft already holds this paste and shows it again on return.
    if ((useAppStore.getState().activeSessionId ?? "") === ownerSessionId) {
      draft.applyEditorDraft(
        nextText,
        nextReferences,
        selectionStart + placed.inserted.length,
      );
    }
  };

  /**
   * The host authority a pasted `@path` is confirmed with: the same file
   * resolver the transcript uses for its own references. An error, a refusal,
   * or a path outside the allowed roots leaves the token unconfirmed. The
   * match itself is kept, because it is the only provenance a chip label may
   * use to recover an app-staged paste's clipboard name.
   */
  const verifyTextReferencePaths = (paths: readonly string[], sessionId: string) =>
    resolveChatFiles(
      paths,
      async (path) => (await api.fsResolveRef(path, sessionId || undefined)).match,
      NEVER_ABORTED,
      // Avoid logging the pasted text, one path, or an arbitrary IPC error body.
      () => console.warn("Composer pasted file reference verification failed"),
    );

  /**
   * Place one pasted text as the references it carries plus the text around
   * them. A chip is created only for a confirmed path or a session link; every
   * other character stays exactly as pasted.
   */
  const placeTextReferences = (
    text: string,
    mentions: readonly TextReferenceMention[],
    target: PasteTarget,
    verified: ReadonlyMap<string, FsChatRefMatch>,
  ) => {
    const displayNames = new Map<string, string>();
    for (const [path, match] of verified) {
      const name = stagedPasteDisplayName(match);
      if (name) displayNames.set(path, name);
    }
    const plan = planTextReferencePaste(text, mentions, {
      verifiedPaths: new Set(verified.keys()),
      displayNames,
      sessionName: sessionChipName,
    });
    // The plan is placed by the same rule a copied selection uses, including
    // a plan that turned out to hold no reference at all: its sole part is
    // then the exact text that was pasted.
    pasteComposerPayload(plan, target);
  };

  /**
   * Paste the references plain text carries. A session-only paste needs no
   * host answer and places synchronously; a pasted file path is confirmed
   * first, so the draft it lands in is only painted while that paste still
   * owns it — a draft whose session changed meanwhile keeps its own content
   * and receives this one when the user returns.
   */
  const pasteTextReferences = (
    text: string,
    mentions: readonly TextReferenceMention[],
  ) => {
    const target = capturePasteTarget();
    const pendingPaths = filePathsToVerify(mentions);
    if (pendingPaths.length === 0) {
      placeTextReferences(text, mentions, target, new Map<string, FsChatRefMatch>());
      return;
    }
    setPasting(true);
    void (async () => {
      try {
        const verified = await verifyTextReferencePaths(
          pendingPaths,
          target.ownerSessionId,
        );
        placeTextReferences(text, mentions, target, verified);
      } catch (error) {
        // A placement the editor refuses is not a silent no-op: the paste is
        // reported once, and the draft keeps whatever it already held.
        showErrorToast(error);
      } finally {
        setPasting(false);
      }
    })();
  };

  const pasteClipboardFiles = async (event: ClipboardEvent<HTMLDivElement>) => {
    if (!attachmentsAllowed) {
      event.preventDefault();
      if (inputBlocked) return;
      const text = event.clipboardData.getData("text/plain");
      if (!text) return;
      if (!insertClipboardText(event.currentTarget, text)) {
        const current = draft.ref.current ? readEditorValue(draft.ref.current) : draft.valueRef.current;
        const { start, end } = editorSelectionRange(event.currentTarget);
        draft.applyEditorDraft(current.slice(0, start) + text + current.slice(end), [], start + text.length);
      }
      return;
    }
    if (isInputBlocked) return;
    // A selection copied inside this application travels as ordered parts, so
    // it is restored before any plain-text, file, or large-paste path could
    // downgrade its chips. An absent, malformed, or unsupported payload falls
    // through to those paths and therefore never creates an attachment.
    const composerPayload = parseComposerClipboard(
      event.clipboardData.getData(COMPOSER_CLIPBOARD_MIME),
    );
    if (composerPayload.ok) {
      const plan = planComposerPaste(composerPayload.payload, activeSessionId ?? "");
      if (plan.referenceCount > 0) {
        event.preventDefault();
        pasteComposerPayload(plan);
        return;
      }
    }
    const text = event.clipboardData.getData("text/plain");
    const pastedFiles = clipboardFiles(event.clipboardData);
    const intake = classifyClipboardIntake({
      text,
      files: pastedFiles,
      largePasteThreshold,
      resolveNativePath: api.getDroppedFilePath,
    });
    const files = intake === "files" ? pastedFiles : [];
    const isLargeTextPaste = intake === "large-text";
    if (isLargeTextPaste || files.length) {
      event.preventDefault();
      const editor = event.currentTarget;
      const { start: selectionStart, end: selectionEnd } = editorSelectionRange(editor);
      const sourceValue = readEditorValue(editor);
      const sourceSessionId = activeSessionId;
      const sourceDraftKey = draftKey;
      const previousReferences = snapshotReferences(sourceSessionId ?? "");
      setPasting(true);
      try {
        const payload = files.length
          ? await clipboardFilePayload(files)
          : largeTextPayload(text);
        let sessionId = sourceSessionId;
        if (!sessionId) sessionId = (await materializeDraftSession()) ?? "";
        if (!sessionId) throw new Error("session unavailable");

        const result = await api.pasteFiles(sessionId, payload);
        const placed = insertStagedReferences({
          text: sourceValue,
          references: previousReferences,
          start: selectionStart,
          end: selectionEnd,
          staged: result.files,
          sessionId: sessionId!,
          rebindSessionId: sessionId!,
        });
        const nextText = placed.text;
        const nextReferences = placed.references;
        // `placed.references` already carries the retained references (see
        // the pick path above): persisting the previous list again would
        // duplicate every kept chip on the next draft restore.
        writeComposerDraft(sessionId, {
          text: nextText,
          fileReferences: placed.references.map((reference) =>
            draftFileReference(reference),
          ),
        });
        const currentSessionId = useAppStore.getState().activeSessionId;
        if (currentSessionId === sessionId) {
          draft.applyEditorDraft(nextText, nextReferences, placed.caret);
        } else if (sourceDraftKey === HOME_DRAFT_KEY) {
          deleteComposerDraft(HOME_DRAFT_KEY);
        }
        showToast(
          t,
          files.length ? "chat.filesPasted" : "chat.largeTextPasted",
          files.length
            ? { count: result.files.length }
            : { name: result.files[0]?.name ?? "pasted-text" },
          "success",
        );
      } catch (error) {
        showErrorToast(error);
      } finally {
        setPasting(false);
      }
      return;
    }

    // Canonical `@path` and session-link text stands for the references the
    // send path itself would write there, so a paste of that text restores
    // them as chips. Placement is bounded and ordered; an unconfirmed path
    // keeps its exact characters.
    const references = textReferenceMentions(text);
    if (references.length) {
      event.preventDefault();
      void api.recordClipboardPaste(text).catch(() => undefined);
      pasteTextReferences(text, references);
      return;
    }

    // Small text paste is kept plain so rich HTML never enters the draft.
    event.preventDefault();
    if (!text) return;
    void api.recordClipboardPaste(text).catch(() => undefined);
    if (!insertClipboardText(event.currentTarget, text)) {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      range.insertNode(
        document.createTextNode(normalizeClipboardLineEndings(text)),
      );
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      draft.commitEditorDom?.();
    }
  };

  const attachDroppedItems = async (items: ComposerDropItem[]) => {
    if (isInputBlocked || items.length === 0) return;
    const editor = draft.ref.current;
    const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
    const { start: selectionStart, end: selectionEnd } = editor
      ? editorSelectionRange(editor)
      : { start: sourceValue.length, end: sourceValue.length };
    const sourceSessionId = activeSessionId;
    const sourceDraftKey = draftKey;
    const previousReferences = snapshotReferences(sourceSessionId ?? "");
    const fileItems = items.filter((item) => !item.isDirectory);
    setPasting(true);
    try {
      let sessionId = sourceSessionId;
      if (fileItems.length && !sessionId) sessionId = (await materializeDraftSession()) ?? "";
      if (fileItems.length && !sessionId) throw new Error("session unavailable");

      const pasted = fileItems.length
        ? await api
            .pasteFiles(
              sessionId!,
              await clipboardFilePayload(fileItems.map(({ file }) => file)),
            )
            .then((result) => result.files)
        : [];
      const chips = pasted.map((file) => {
        const token = nextChipToken();
        return {
          token,
          reference: createFileReference(file.path, file.name, sessionId ?? "", {
            kind: file.kind,
            mimeType: file.mimeType,
            token,
          }),
        };
      });
      let fileIndex = 0;
      const inserted = items
        .map((item) => {
          if (item.isDirectory) return item.path ? formatDroppedDirectoryPath(item.path) : "";
          const chip = chips[fileIndex];
          fileIndex += 1;
          return chip?.token ?? "";
        })
        .filter(Boolean)
        .join(" ");
      if (!inserted) return;

      const nextText =
        sourceValue.slice(0, selectionStart) +
        inserted +
        sourceValue.slice(selectionEnd);
      const ownerSessionId = sessionId ?? "";
      const nextReferences = [
        ...previousReferences.map((reference) =>
          createFileReference(reference.path, reference.name, ownerSessionId, reference),
        ),
        ...chips.map((chip) => chip.reference),
      ];
      const targetKey = sessionId || sourceDraftKey;
      writeComposerDraft(targetKey, {
        text: nextText,
        fileReferences: [
          ...previousReferences,
          ...chips.map((chip) => draftFileReference(chip.reference)),
        ],
      });
      const currentSessionId = useAppStore.getState().activeSessionId;
      if (currentSessionId === sessionId) {
        draft.applyEditorDraft(nextText, nextReferences, selectionStart + inserted.length);
      } else if (sourceDraftKey === HOME_DRAFT_KEY && sessionId) {
        deleteComposerDraft(HOME_DRAFT_KEY);
      }
      if (chips.length) showToast(t, "chat.filesAttached", { count: chips.length }, "success");
    } catch (error) {
      showErrorToast(error);
    } finally {
      setPasting(false);
    }
  };

  const onComposerDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropTargetActive(true);
  };

  const onComposerDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onComposerDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) return;
    setDropTargetActive(false);
  };

  const openDroppedFolderAsProject = async () => {
    const directories = droppedDirectories;
    setDroppedDirectories([]);
    try {
      for (const directory of directories) {
        if (directory.path)
          await useAppStore.getState().activateProject(directory.path, {
            preserveOpenSession: true,
          });
      }
    } catch (error) {
      showErrorToast(error);
    }
  };

  const insertDroppedDirectoryPaths = () => {
    const directories = droppedDirectories;
    setDroppedDirectories([]);
    if (directories.length) void attachDroppedItems(directories);
  };

  const onComposerDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropTargetActive(false);
    if (isInputBlocked) return;
    const items = composerDropItems(event.dataTransfer, api.getDroppedFilePath);
    const directories = items.filter((item) => item.isDirectory);
    const files = items.filter((item) => !item.isDirectory);
    // A folder drop needs an explicit choice: open as project or reference it.
    if (directories.length) setDroppedDirectories(directories);
    if (files.length) void attachDroppedItems(files);
  };

  return {
    pasting,
    dropTargetActive,
    setDropTargetActive,
    droppedDirectories,
    pickAndAttach,
    pasteClipboardFiles,
    attachDroppedItems,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    openDroppedFolderAsProject,
    insertDroppedDirectoryPaths,
    dismissDroppedDirectories: () => setDroppedDirectories([]),
  };
}


function showToast(
  t: TFunction,
  key: string,
  options: Record<string, unknown>,
  variant: "success" | "info",
): void {
  useAppStore.getState().showToast(t(key, options), { variant });
}

function showErrorToast(error: unknown): void {
  useAppStore
    .getState()
    .showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
}
