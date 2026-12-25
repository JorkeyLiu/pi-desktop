import i18n from "i18next";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import type {
  UiMessage,
} from "@pi-desktop/shared";
import { isRenderableAttachment } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { parseDeleteMessageOptions } from "../../lib/delete-message-options";
import { resolveComposerSmartStop } from "../../lib/composer-smart-stop";
import {
  clearSessionPermissions,
  sessionPermissions,
} from "../../lib/pending-permissions";
import {
  mergeLiveSessionMessages,
} from "../../lib/session-transcript";
import { optimisticUserMessage } from "../../lib/session-transcript";
import { isUnexecutedTool } from "@pi-desktop/shared";
import {
  reviewChangeFromMessage,
  withReviewChangeState,
} from "../../lib/workspace-review";
import { settleStoppedAssistantMetrics } from "../../lib/context-usage";
import type { AppState, SessionHistoryWindow } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import { loadUserMessageForEdit, prepareTranscriptAction } from "../runtime/transcript-action";
import type { StoreAccess } from "./types";
import { createRebuildSlice } from "./rebuild-slice";

export type TranscriptSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  promptAttachmentsFromMessage: (
    attachments: UiMessage["attachments"],
  ) => NonNullable<Parameters<typeof api.prompt>[0]["attachments"]>;
  viewingSessionIdForPrompt: (
    state: Pick<AppState, "page" | "activeSessionId">,
    sessionId: string,
  ) => string | null;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
};

/**
 * The window a renderer holds after an uncapped canonical read: the transcript
 * starts at the first physical message and no page is missing. Every full-read
 * replacement publishes this alongside its messages.
 */
const FULL_TRANSCRIPT_WINDOW: SessionHistoryWindow = {
  messageStart: 0,
  hasMoreBefore: false,
};

/**
 * Rewrite the durable transcript for a smart-stop withdrawal.
 *
 * Returns whether the host now holds exactly `kept`. A failed rewrite leaves
 * the previous transcript in place, which the caller must treat as "the send
 * stands": its rows stay visible and the stop settles without a draft restore.
 */
async function replaceSessionMessagesDurably(
  sessionId: string,
  kept: UiMessage[],
): Promise<boolean> {
  try {
    await api.replaceSessionMessages(sessionId, kept);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prefer a physical tail cut for a smart-stop withdrawal. The first row the
 * renderer is about to drop names the cut; a host refusal (compaction,
 * unsettled overlay, missing anchor) falls back to the full rewrite so the undo
 * still lands when it is safe. Both paths share the same publish rule: the
 * caller only restores the draft after the durable write succeeds.
 */
async function deleteWithdrawnTailDurably(
  sessionId: string,
  merged: UiMessage[],
  kept: UiMessage[],
): Promise<boolean> {
  if (kept.length >= merged.length) return true;
  const anchorMessageId = merged[kept.length]?.id;
  if (!anchorMessageId) return false;
  try {
    await api.deleteSessionTailFrom(sessionId, anchorMessageId);
    return true;
  } catch {
    return replaceSessionMessagesDurably(sessionId, kept);
  }
}

export function createTranscriptSlice({
  get,
  set,
  runtime,
  promptAttachmentsFromMessage,
  viewingSessionIdForPrompt,
  flushPendingSessionConfiguration,
}: TranscriptSliceDependencies): Pick<
  AppState,
  | "rebuildContext"
  | "undoContextRebuild"
  | "retryAssistantMessage"
  | "editUserMessage"
  | "prepareUserMessageEdit"
  | "retryLastPrompt"
  | "clearError"
  | "activateMessageRevision"
  | "deleteMessage"
  | "loadDeleteMessageOptions"
  | "rollbackWorkspaceChange"
  | "rollbackReviewFile"
  | "abort"
> {
  const canEdit = () => {
    const state = get();
    return sessionAllows(state.sessions.find((session) => session.id === state.activeSessionId)
      ?? { id: state.activeSessionId ?? "" }, "canEditMessages");
  };
  return {
    ...createRebuildSlice({ get, set, withoutRecordKey }),

    retryAssistantMessage: async (messageId) => {
      if (!canEdit()) return;
      const prepared = await prepareTranscriptAction({ get, set }, runtime, messageId);
      const state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return;
      const index = state.messages.findIndex((message) => message.id === messageId);
      if (index < 0) return;
      const target = state.messages[index];
      if (target.role !== "assistant") return;
      let userIndex = -1;
      for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i];
        if (
          candidate.role === "user" &&
          (candidate.content.trim() || candidate.attachments?.length)
        ) {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;
      const root = state.messages[userIndex];
      await get().editUserMessage(root.id, root.content, root.attachments);
    },

    prepareUserMessageEdit: async (messageId, signal) => {
      if (!canEdit()) return null;
      // Opening the editor only seeds its local draft: read just the target
      // row (one bounded uncapped query, never the session-detail caches)
      // and publish nothing into the live transcript, its cache, or the
      // history window. Cancelling drops that seed locally. Submitting an
      // edit still full-hydrates through the publishing preparation.
      return loadUserMessageForEdit(
        { get },
        (sessionId, targetId) => api.getSession(sessionId, {
          messageAround: targetId,
          messageLimit: 1,
        }).then(({ session }) => session?.messages ?? null),
        messageId,
        signal,
      );
    },

    editUserMessage: async (messageId, content, attachments) => {
      if (!canEdit()) return false;
      const prepared = await prepareTranscriptAction({ get, set }, runtime, messageId);
      const state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return false;
      const sessionId = state.activeSessionId;
      if (!sessionId) return false;
      const prompt = content.trim();
      const userIndex = state.messages.findIndex(
        (message) => message.id === messageId,
      );
      if (userIndex < 0 || state.messages[userIndex].role !== "user") return false;
      if (
        !prompt &&
        !(attachments ?? state.messages[userIndex].attachments)?.length
      ) {
        return false;
      }
      const promptAttachments = promptAttachmentsFromMessage(
        attachments ?? state.messages[userIndex].attachments,
      );
      const kept = state.messages.slice(0, userIndex);
      const truncateFromMessageId = state.messages[userIndex].id;
      const optimisticMessage = optimisticUserMessage(
        crypto.randomUUID(),
        prompt,
        (attachments ?? state.messages[userIndex].attachments ?? [])
          // A session reference re-resolves from its link text on send; it is
          // not an optimistic file reference.
          .filter(isRenderableAttachment)
          .map((attachment) => ({
            path: attachment.ref,
            name: attachment.name,
            kind: attachment.kind,
            mimeType: attachment.mimeType,
            // The durable row's own placement, so the resent row shows one
            // image at the user's position while the echo is in flight.
            inlinePath: attachment.inlinePath,
          })),
      );

      set((current) => ({
        messages: [...kept, optimisticMessage],
        isRunning: true,
        error: null,
        errorCode: null,
        errorRetriable: null,
        runningSessions: { ...current.runningSessions, [sessionId]: true },
        latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
        sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
      }));

      try {
        await api.prompt({
          sessionId,
          content: prompt,
          messageId: optimisticMessage.id,
          viewingSessionId: viewingSessionIdForPrompt(get(), sessionId),
          attachments: promptAttachments,
          truncateFromMessageId,
        });
        get().returnToLatestTranscript(sessionId);
        return true;
      } catch (error) {
        try {
          const detail = await api.getSession(sessionId);
          set((current) => ({
            messages:
              current.activeSessionId === sessionId
                ? detail.session?.messages ?? kept
                : current.messages,
            isRunning:
              current.activeSessionId === sessionId ? false : current.isRunning,
            runningSessions: { ...current.runningSessions, [sessionId]: false },
            latestTurnResults: {
              ...current.latestTurnResults,
              [sessionId]: {
                status: "failed",
                turnId: `${sessionId}:${Date.now()}`,
                finishedAt: Date.now(),
                errorCode: (error as { code?: string })?.code,
              },
            },
            sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
            error: error instanceof Error ? error.message : String(error),
            errorCode: (error as { code?: string })?.code ?? null,
          }));
        } catch {
          set((current) => ({
            isRunning:
              current.activeSessionId === sessionId ? false : current.isRunning,
            runningSessions: { ...current.runningSessions, [sessionId]: false },
            latestTurnResults: {
              ...current.latestTurnResults,
              [sessionId]: {
                status: "failed",
                turnId: `${sessionId}:${Date.now()}`,
                finishedAt: Date.now(),
                errorCode: (error as { code?: string })?.code,
              },
            },
            sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
            error: error instanceof Error ? error.message : String(error),
            errorCode: (error as { code?: string })?.code ?? null,
          }));
        }
        return false;
      }
    },

    retryLastPrompt: async () => {
      if (!canEdit()) return;
      const state = get();
      if (state.isRunning) return;
      const sessionId = state.activeSessionId;
      if (!sessionId) return;
      let userIndex = -1;
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i];
        if (
          candidate.role === "user" &&
          (candidate.content.trim() || candidate.attachments?.length)
        ) {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;
      const prompt = state.messages[userIndex].content;
      const promptAttachments = promptAttachmentsFromMessage(
        state.messages[userIndex].attachments,
      );
      const kept = state.messages.slice(0, userIndex);
      const truncateFromMessageId = state.messages[userIndex].id;
      set((current) => ({
        messages: kept,
        isRunning: true,
        error: null,
        errorCode: null,
        errorRetriable: null,
        runningSessions: { ...current.runningSessions, [sessionId]: true },
        latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
        sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
      }));
      try {
        await api.prompt({
          sessionId,
          content: prompt,
          viewingSessionId: viewingSessionIdForPrompt(get(), sessionId),
          attachments: promptAttachments,
          truncateFromMessageId,
        });
        get().returnToLatestTranscript(sessionId);
      } catch (error) {
        set((current) => ({
          isRunning:
            current.activeSessionId === sessionId ? false : current.isRunning,
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          latestTurnResults: {
            ...current.latestTurnResults,
            [sessionId]: {
              status: "failed",
              turnId: `${sessionId}:${Date.now()}`,
              finishedAt: Date.now(),
              errorCode: (error as { code?: string })?.code,
            },
          },
          sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
          errorRetriable: false,
        }));
      }
    },

    clearError: () => set({ error: null, errorCode: null, errorRetriable: null }),

    activateMessageRevision: async (rootUserId, revisionIndex) => {
      if (!canEdit()) return;
      let state = get();
      if (state.isRunning) return;
      const sessionId = state.activeSessionId;
      if (!sessionId) return;
      const windowFlags = state.sessionHistory[sessionId];
      if (windowFlags?.hasMoreBefore || windowFlags?.contentLimited || windowFlags?.childPayloadProjected || windowFlags?.childRunFactsProjected) {
        const fullMessages = await runtime.loadFullSessionMessages(sessionId);
        if (!fullMessages || get().activeSessionId !== sessionId) return;
        set((current) =>
          current.activeSessionId === sessionId
            ? {
                messages: fullMessages,
                sessionHistory: {
                  ...current.sessionHistory,
                  [sessionId]: { messageStart: 0, hasMoreBefore: false },
                },
              }
            : {},
        );
        state = get();
      }
      const rootIndex = state.messages.findIndex((message) => message.id === rootUserId);
      if (rootIndex < 0) return;
      const root = state.messages[rootIndex];
      const revisionFamilyId = root.revisionRootId || root.id;
      const prefix = state.messages.slice(0, rootIndex);
      try {
        const result = await api.activateSessionRevision({
          sessionId,
          rootUserId: revisionFamilyId,
          revisionIndex,
          prefix,
        });
        set((current) => ({
          messages:
            current.activeSessionId === sessionId
              ? result.messages ?? prefix
              : current.messages,
          sessionHistory:
            current.activeSessionId === sessionId
              ? {
                  ...current.sessionHistory,
                  [sessionId]: { messageStart: 0, hasMoreBefore: false },
                }
              : current.sessionHistory,
          error: null,
          errorCode: null,
        }));
      } catch (error) {
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
      }
    },

    loadDeleteMessageOptions: async (messageId, signal) => {
      if (!canEdit()) return null;
      const startState = get();
      const sessionId = startState.activeSessionId;
      if (!sessionId || startState.isRunning || startState.runningSessions?.[sessionId]) return null;
      if (typeof messageId !== "string" || !messageId.trim()) return null;
      // Same snapshot rule prepareTranscriptAction and deleteMessage use:
      // once newer rows are published for this session, an answer to the
      // pre-change query is stale. Revision activation keeps the root id
      // but replaces the row set, so the messages identity - not the id -
      // is what must still match when the host answers.
      const messagesAtStart = startState.messages;
      const isStale = () => {
        const current = get();
        return signal?.aborted === true || current.activeSessionId !== sessionId || current.messages !== messagesAtStart;
      };
      let raw: unknown;
      try {
        raw = await api.deleteSessionMessageOptions(sessionId, messageId);
      } catch (error) {
        if (isStale()) return null;
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
        return null;
      }
      if (isStale() || get().isRunning || get().runningSessions?.[sessionId]) return null;
      const parsed = parseDeleteMessageOptions(raw, sessionId, messageId);
      if (!parsed) {
        set({
          error: i18n.t("chat.deleteMessageOptionsUnavailable"),
          errorCode: "CAPABILITY_UNAVAILABLE",
        });
        return null;
      }
      return parsed;
    },

    deleteMessage: async (messageId, scope, expectedRevision) => {
      if (!canEdit()) return;
      const startState = get();
      const sessionId = startState.activeSessionId;
      if (!sessionId || startState.isRunning || startState.runningSessions?.[sessionId]) return;
      if (typeof messageId !== "string" || !messageId.trim()) return;
      if (
        scope !== undefined &&
        scope !== "turn" &&
        scope !== "after" &&
        scope !== "revision"
      ) {
        return;
      }
      // Only an omitted scope is the legacy turn delete. An explicit scope is
      // never rewritten to the legacy behavior on the way out.
      if (scope === "revision") {
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 1
        ) {
          return;
        }
      } else if (expectedRevision !== undefined) {
        return;
      }
      const state = get();
      const index = state.messages.findIndex((message) => message.id === messageId);
      if (index < 0) return;
      const target = state.messages[index];
      if (scope === "revision") {
        // Revision deletion anchors on a top-level user row. A row whose known
        // current revision differs is stale and must not reach the host; a row
        // with no revision fields yet is left for the host's own check.
        if (
          target.role !== "user" ||
          target.parentToolCallId ||
          target.nestedParentToolCallId
        ) {
          return;
        }
        const currentRevision = target.activeRevision ?? target.revisionCount;
        if (currentRevision !== undefined && currentRevision !== expectedRevision) return;
      }
      const previous = state.messages;
      const previousWindow = state.sessionHistory[sessionId];
      // Once the store or another event publishes newer rows for this session,
      // the rows captured here are stale. Never let a reply, its reload, or its
      // failure overwrite that newer state — or another session's.
      const isCurrentFor = (expected: UiMessage[]) => (current: AppState) => {
        const retained = current.retainedTranscripts?.[sessionId];
        return retained === undefined
          ? current.activeSessionId === sessionId && current.messages === expected
          : retained === expected;
      };
      const reportFailure = (error: unknown, rollbackTo?: UiMessage[], isCurrent?: (current: AppState) => boolean) => {
        if (rollbackTo && isCurrent?.(get())) {
          runtime.cacheSessionTranscript(sessionId, rollbackTo, previousWindow);
        }
        set((current) => ({
          messages:
            rollbackTo && isCurrent?.(current) && current.activeSessionId === sessionId
              ? rollbackTo
              : current.messages,
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        }));
      };
      // The one survivor correction for every deletion that only removes
      // rows (legacy, explicit turn, explicit after): the host's deleted ids
      // are authoritative, so filtering the captured rows by them removes
      // exactly the live rows the host removed — including rows a role-range
      // guess would have kept or dropped — while the survivors stay the
      // identical row objects the window already held. Cache and history
      // window keep the loaded window's own metadata: a partial, scoped, or
      // content-limited window stays pageable in its original scope instead
      // of being silently promoted to a full read. Nothing is guessed from
      // roles here; the cut comes from the host result alone.
      const applyAuthoritativeSurvivors = (
        deletedIds: string[],
        isCurrent: (current: AppState) => boolean,
      ) => {
        const deleted = new Set(deletedIds);
        const corrected = previous.filter((message) => !deleted.has(message.id));
        runtime.cacheSessionTranscript(sessionId, corrected, previousWindow);
        set((current) => {
          const publishable = current.activeSessionId === sessionId && isCurrent(current);
          return {
            messages: publishable ? corrected : current.messages,
            ...(publishable
              ? { error: null, errorCode: null, errorRetriable: null }
              : {}),
          };
        });
      };
      // Revision deletion is the exception: the host retires the named
      // variant's branch and activates an adjacent survivor branch in its
      // place, restamping ids and revision fields. Filtering the captured
      // rows would invent a truncated branch that never existed on the host,
      // so the canonical transcript must be re-read and published whole. If
      // that read fails, the previous rows stay untouched and the failure is
      // reported — the durable transcript is already correct, and reopening
      // the session re-reads it; showing a locally filtered branch would lie.
      const reloadAuthoritativeRevision = async (
        isCurrent: (current: AppState) => boolean,
      ) => {
        let authoritative: UiMessage[] | null = null;
        let reloadError: unknown = null;
        try {
          authoritative = await runtime.loadFullSessionMessages(sessionId, false);
        } catch (error) {
          reloadError = error;
        }
        if (!isCurrent(get())) return;
        if (authoritative) {
          runtime.cacheSessionTranscript(sessionId, authoritative, FULL_TRANSCRIPT_WINDOW);
          set((current) => ({
            messages:
              current.activeSessionId === sessionId ? authoritative : current.messages,
            sessionHistory:
              current.activeSessionId === sessionId
                ? { ...current.sessionHistory, [sessionId]: FULL_TRANSCRIPT_WINDOW }
                : current.sessionHistory,
            error: null,
            errorCode: null,
            errorRetriable: null,
          }));
          return;
        }
        reportFailure(
          reloadError ?? new Error(i18n.t("chat.deleteRevisionReloadFailed")),
        );
      };

      if (scope !== undefined) {
        // No preview for an explicit scope: which rows it owns (stored
        // variants, hidden child steering rows, an orphan tail) is the host's
        // selection, and guessing from roles here could show a cut the host
        // never makes. Nothing changes locally until the host answers.
        // Turn/after then apply that answer to the loaded window (the host
        // only removes rows there, so survivors are unchanged); revision
        // replaces the branch, so it re-reads the canonical transcript.
        const baselineIsCurrent = isCurrentFor(previous);
        try {
          const result = await api.deleteSessionMessages(
            sessionId,
            messageId,
            scope,
            expectedRevision,
          );
          if (!baselineIsCurrent(get())) return;
          if (scope === "revision") {
            await reloadAuthoritativeRevision(baselineIsCurrent);
          } else {
            applyAuthoritativeSurvivors(result.deletedIds, baselineIsCurrent);
          }
        } catch (error) {
          reportFailure(error);
        }
        return;
      }

      // Legacy omitted scope: the visible window is enough for the optimistic
      // turn preview, which the same authoritative survivor correction then
      // fixes when the host replies. The selection happens in host-core,
      // which already owns the full transcript; no uncapped read or transcript
      // upload is needed.
      let end = index + 1;
      if (target.role === "user") {
        while (
          end < state.messages.length &&
          state.messages[end].role !== "user"
        ) {
          end += 1;
        }
      }
      const next = [...previous.slice(0, index), ...previous.slice(end)];
      runtime.cacheSessionTranscript(sessionId, next, previousWindow);
      set((current) => ({
        messages: current.activeSessionId === sessionId ? next : current.messages,
        error: null,
        errorCode: null,
      }));
      const optimisticIsCurrent = isCurrentFor(next);
      try {
        const result = await api.deleteSessionMessages(
          sessionId,
          messageId,
          scope,
          expectedRevision,
        );
        if (!optimisticIsCurrent(get())) return;
        applyAuthoritativeSurvivors(result.deletedIds, optimisticIsCurrent);
      } catch (error) {
        reportFailure(error, previous, optimisticIsCurrent);
      }
    },

    rollbackWorkspaceChange: async (messageId, snapshotId) => {
      if (!canEdit()) return null;
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || state.isRunning) return null;
      try {
        const result = await api.workspaceReviewRollback({ sessionId, snapshotId });
        if (result.status === "rolledBack" || result.status === "alreadyRolledBack") {
          set((current) =>
            current.activeSessionId === sessionId
              ? {
                  messages: current.messages.map((message) =>
                    message.id === messageId
                      ? withReviewChangeState(message, "rolledBack")
                      : message,
                  ),
                }
              : {},
          );
        } else if (result.status === "conflict") {
          get().showToast(i18n.t("panel.review.rollbackConflict"), {
            variant: "warning",
          });
        } else if (result.status === "unavailable") {
          get().showToast(i18n.t("panel.review.rollbackUnavailable"), {
            variant: "warning",
          });
        }
        return result;
      } catch (error) {
        get().showToast(i18n.t("panel.review.rollbackError"), {
          variant: "error",
        });
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
        return null;
      }
    },

    rollbackReviewFile: async (sessionId, root, path) => {
      if (!canEdit()) return null;
      const state = get();
      // The caller names the session its row came from; a row that is still on
      // screen during a switch can never write into the session that replaced it.
      if (!sessionId || state.activeSessionId !== sessionId || state.isRunning) {
        return null;
      }
      try {
        const result = await api.workspaceReviewRollbackFile({
          sessionId,
          ...(root ? { root } : {}),
          path,
        });
        if (result.status === "rolledBack") {
          const marks = new Set(result.rolledBack.map((mark) => mark.snapshotId));
          set((current) =>
            current.activeSessionId === sessionId
              ? {
                  messages: current.messages.map((message) => {
                    const review = reviewChangeFromMessage(message);
                    if (!review || !marks.has(review.snapshotId)) return message;
                    return withReviewChangeState(message, "rolledBack");
                  }),
                }
              : {},
          );
        } else if (result.status === "conflict") {
          get().showToast(i18n.t("panel.review.rollbackConflict"), {
            variant: "warning",
          });
        } else if (result.status === "unavailable") {
          get().showToast(i18n.t("panel.review.rollbackUnavailable"), {
            variant: "warning",
          });
        }
        return result;
      } catch (error) {
        get().showToast(i18n.t("panel.review.rollbackError"), {
          variant: "error",
        });
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
        return null;
      }
    },

    abort: async () => {
      const stateBeforeAbort = get();
      const sessionId = stateBeforeAbort.activeSessionId;
      if (!sessionId) return;
      const target = stateBeforeAbort.sessions.find((session) => session.id === sessionId);
      if (!sessionAllows(target, "canStop")) return;
      if (target?.source === "pi-native" || isRemoteSession(target)) {
        await api.abort(sessionId);
        runtime.submittedComposerDrafts.delete(sessionId);
        // Bypass in-flight pre-abort detail reads; request settled source state.
        // The canonical read is uncapped, so it caches its own window: keeping
        // the pre-abort cursors would advertise earlier/later pages that the
        // replaced transcript no longer has.
        const messages = await runtime.loadFullSessionMessages(sessionId);
        set((current) => ({
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          ...(messages ? { retainedTranscripts: { ...current.retainedTranscripts, [sessionId]: messages } } : {}),
          ...(current.activeSessionId === sessionId
            ? {
                isRunning: false,
                ...(messages
                  ? {
                      messages,
                      sessionHistory: {
                        ...current.sessionHistory,
                        [sessionId]: FULL_TRANSCRIPT_WINDOW,
                      },
                    }
                  : {}),
              }
            : {}),
        }));
        return;
      }
      const submittedDraft = runtime.submittedComposerDrafts.get(sessionId);
      const preserveSteering = stateBeforeAbort.messages
        .slice(submittedDraft?.messageCountBeforeSend ?? 0)
        .findLast((message) => message.role === "user")?.steering;
      const stoppedAtMs = Date.now();
      if (submittedDraft && !submittedDraft.abortResolution) {
        submittedDraft.abortResolution = new Promise<boolean>((resolve) => {
          submittedDraft.resolveAbort = resolve;
        });
      }
      const pendingForSession = sessionPermissions(
        stateBeforeAbort.pendingPermissions,
        sessionId,
      );
      await Promise.allSettled([
        api.abort(sessionId),
        ...pendingForSession.map((permission) =>
          api.resolvePermission({
            requestId: permission.requestId,
            decision: "deny",
          }),
        ),
      ]);
      set((current) => ({
        pendingPermissions: clearSessionPermissions(
          current.pendingPermissions,
          sessionId,
        ),
      }));
      const state = get();
      if (state.activeSessionId !== sessionId) {
        submittedDraft?.resolveAbort?.(false);
        runtime.submittedComposerDrafts.delete(sessionId);
        set((current) => ({
          runningSessions: { ...current.runningSessions, [sessionId]: false },
        }));
        return;
      }
      const smartStop = preserveSteering
        ? { kind: "settle" as const }
        : resolveComposerSmartStop(state.messages, submittedDraft);
      if (smartStop.kind === "restore") {
        const fullMessages = await runtime.loadFullSessionMessages(sessionId);
        if (!fullMessages || get().activeSessionId !== sessionId) {
          submittedDraft?.resolveAbort?.(false);
          runtime.submittedComposerDrafts.delete(sessionId);
          return;
        }
        const merged = mergeLiveSessionMessages(fullMessages, get().messages);
        const fullStop = resolveComposerSmartStop(merged, submittedDraft);
        if (fullStop.kind === "restore") {
          // The withdrawal is only real once the durable transcript has lost
          // those rows. Publishing the local undo first showed a restore the
          // host never committed, and the next canonical read brought the whole
          // turn back with the draft already refilled.
          const withdrawn =
            fullStop.kept.length >= merged.length ||
            (await deleteWithdrawnTailDurably(sessionId, merged, fullStop.kept));
          if (get().activeSessionId !== sessionId) {
            // The user left this session while the host call was in flight:
            // record the outcome against that session, never against the
            // transcript on screen now.
            runtime.submittedComposerDrafts.delete(sessionId);
            submittedDraft?.resolveAbort?.(withdrawn);
            if (withdrawn) {
              runtime.cacheSessionTranscript(
                sessionId,
                fullStop.kept,
                FULL_TRANSCRIPT_WINDOW,
              );
            }
            set((current) => ({
              ...(withdrawn
                ? { composerPrefill: { ...fullStop.draft, sessionId } }
                : {}),
              runningSessions: { ...current.runningSessions, [sessionId]: false },
            }));
            void flushPendingSessionConfiguration(sessionId);
            return;
          }
          if (withdrawn) {
            runtime.submittedComposerDrafts.delete(sessionId);
            submittedDraft?.resolveAbort?.(true);
            runtime.cacheSessionTranscript(
              sessionId,
              fullStop.kept,
              FULL_TRANSCRIPT_WINDOW,
            );
            set((current) => ({
              messages: fullStop.kept,
              sessionHistory: {
                ...current.sessionHistory,
                [sessionId]: FULL_TRANSCRIPT_WINDOW,
              },
              composerPrefill: { ...fullStop.draft, sessionId },
              isRunning: false,
              runningSessions: { ...current.runningSessions, [sessionId]: false },
            }));
            void flushPendingSessionConfiguration(sessionId);
            return;
          }
          // The host kept the rows, so the transcript keeps them too: fall
          // through to the settled stop instead of inventing an undo.
        }
        set((current) =>
          current.activeSessionId === sessionId
            ? {
                messages: merged,
                sessionHistory: {
                  ...current.sessionHistory,
                  [sessionId]: FULL_TRANSCRIPT_WINDOW,
                },
              }
            : {},
        );
      }
      submittedDraft?.resolveAbort?.(false);
      runtime.submittedComposerDrafts.delete(sessionId);
      // Stop ends the whole session, delegates included, so no call is still
      // being prepared: those rows are not history. A call that already
      // started keeps its own failure.
      const stoppedRows = (rows: UiMessage[]) =>
        rows.filter((message) => !isUnexecutedTool(message)).map((message) => {
          if (message.role === "assistant" && message.status === "streaming") {
            return {
              ...settleStoppedAssistantMetrics(message, stoppedAtMs),
              status: "aborted" as const,
            };
          }
          if (message.role === "tool" && message.toolStatus === "running") {
            return {
              ...message,
              toolStatus: "error" as const,
              status: "aborted" as const,
              toolCompletedAt:
                message.toolCompletedAt ?? new Date().toISOString(),
            };
          }
          return message;
        });
      set((current) => ({
        messages:
          current.activeSessionId === sessionId
            ? stoppedRows(current.messages)
            : current.messages,
        isRunning: false,
        runningSessions: { ...current.runningSessions, [sessionId]: false },
      }));
      void flushPendingSessionConfiguration(sessionId);
    },
  };
}

function withoutRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
