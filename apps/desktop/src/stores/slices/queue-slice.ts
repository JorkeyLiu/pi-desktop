import i18n from "i18next";
import { formatFileInsert, resolveSendWhileRunningMode } from "@pi-desktop/shared";
import type {
  AgentQueueChangedEvent,
  AgentPromptAttachment,
  AppError,
  UiMessage,
  ModelSelectionSource,
  QueuedTurnSummary,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import {
  enqueueQueuedPrompt,
  isPendingQueuedPrompt,
  isPromotedQueuedPrompt,
  promoteQueuedPrompt,
  queuedPromptForSession,
  removeQueuedPrompt,
  reorderQueuedPrompt,
  type QueuedPrompt,
} from "../../lib/queued-prompts";
import type {
  ComposerDraftSnapshot,
  ComposerPrefill,
} from "../../lib/composer-smart-stop";
import { optimisticUserMessage } from "../../lib/session-transcript";
import {
  isDefaultSessionTitle,
  promptFallbackSessionTitle,
  untitledTaskTitle,
} from "../../lib/session-title-utils";
import type { AppState } from "../app-state";
import {
  type SessionRuntime,
  type SubmittedComposerDraft,
} from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

type PromptAttachmentConverter = (
  references: ComposerDraftSnapshot["fileReferences"],
) => AgentPromptAttachment[];

/**
 * Outcome of one attempt to deliver a draft into the session's active turn.
 *
 * `accepted`       – the Host took the message into the running turn.
 * `queue-fallback` – steering provably never reached the turn, so the caller
 *                    may queue the message instead without duplicating it.
 * `undelivered`    – the outcome is unknown, or the Host refused it for a
 *                    reason queueing cannot fix: a copy may already have been
 *                    accepted, so the caller must keep the draft rather than
 *                    send the message a second time.
 */
type SteerOutcome = "accepted" | "queue-fallback" | "undelivered";

export type QueueSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  promptAttachmentsFromDraft: PromptAttachmentConverter;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  viewingSessionIdForPrompt: (
    state: Pick<AppState, "page" | "activeSessionId">,
    sessionId: string,
  ) => string | null;
  messageErrorFromUnknown: (error: unknown) => AppError;
  assistantErrorMessage: (error: AppError) => UiMessage;
  materializeDraftSession: (intent?: number) => Promise<string | null>;
};

export function createQueueSlice({
  get,
  set,
  runtime,
  promptAttachmentsFromDraft,
  withoutRecordKey,
  viewingSessionIdForPrompt,
  messageErrorFromUnknown,
  assistantErrorMessage,
  materializeDraftSession,
}: QueueSliceDependencies): Pick<
  AppState,
  | "enqueuePrompt"
  | "removeQueuedPrompt"
  | "moveQueuedPrompt"
  | "editQueuedPrompt"
  | "sendQueuedNow"
  | "refreshQueuedPrompts"
  | "applyQueueChanged"
  | "sendPrompt"
  | "steerPrompt"
> {
  const queuedDrafts = new Map<string, ComposerDraftSnapshot>();
  const pendingSubmissions = new Set<string>();

  function toQueuedPrompt(entry: QueuedTurnSummary): QueuedPrompt {
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      content: entry.content,
      draft: queuedDrafts.get(entry.id) ?? {
        text: entry.content,
        fileReferences: (entry.attachments ?? []).map((attachment) => {
          const token = formatFileInsert(attachment.path, "file").trim();
          return {
            ...attachment,
            // Keep restored inline files removable with their visible @path.
            ...(attachment.kind === "file" && entry.content.includes(token) ? { token } : {}),
          };
        }),
      },
      createdAt: Date.parse(entry.createdAt) || Date.now(),
      // The Host owns ordering and priority: entries arrive in delivery order.
      ...(entry.priority === undefined ? {} : { priority: entry.priority }),
    };
  }

  function applyQueueEntries(
    sessionId: string,
    entries: QueuedTurnSummary[],
  ): void {
    set((state) => {
      const current = state.queuedPrompts[sessionId] ?? [];
      const pending = current.filter(isPendingQueuedPrompt);
      const mirrored = entries.map((entry) => toQueuedPrompt(entry));
      for (const item of current) {
        if (
          !isPendingQueuedPrompt(item) &&
          !entries.some((entry) => entry.id === item.id)
        ) {
          queuedDrafts.delete(item.id);
        }
      }
      const next = { ...state.queuedPrompts };
      const merged = [...mirrored, ...pending];
      if (merged.length === 0) delete next[sessionId];
      else next[sessionId] = merged;
      return { queuedPrompts: next };
    });
  }

  /** Only acknowledged rows have a Host id that can actually be removed. */
  function detachQueuedPrompt(sessionId: string, promptId: string): void {
    if (promptId.startsWith("pending:")) return;
    set((state) => ({
      queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId),
    }));
    queuedDrafts.delete(promptId);
    void api.removeQueuedPrompt(promptId).catch((error) => {
      get().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
      void get().refreshQueuedPrompts(sessionId);
    });
  }

  /** Whether this session's capability model permits steering at all. */
  function sessionCanSteer(sessionId: string | null | undefined): boolean {
    return sessionAllows(
      get().sessions.find((session) => session.id === sessionId),
      "canSteer",
    );
  }

  /**
   * The turn a fresh send would steer, or null when this session cannot take a
   * steering message right now: not running, or no active turn reported yet.
   */
  function steerableTurnId(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null;
    const state = get();
    if (!state.runningSessions[sessionId]) return null;
    return state.agentStatuses[sessionId]?.currentTurnId ?? null;
  }

  /**
   * Deliver a draft into the session's active turn.
   *
   * `intent` names who asked. The explicit steering shortcut must explain every
   * refusal because the user picked that path and the draft stays in the
   * composer. An ordinary send in the default immediate mode instead falls back
   * to the queue, where the message is visibly waiting, so a draft-kept notice
   * would describe the opposite of what happened.
   */
  async function steerRunningTurn(
    sessionId: string | null | undefined,
    content: string,
    draft: ComposerDraftSnapshot | undefined,
    intent: "explicit" | "implicit",
  ): Promise<SteerOutcome> {
    if (!sessionCanSteer(sessionId)) return "queue-fallback";
    const expectedTurnId = steerableTurnId(sessionId);
    if (!sessionId || !expectedTurnId) {
      if (intent === "explicit") {
        get().showToast(i18n.t("chat.steeringUnavailable"), { variant: "info" });
      }
      return "queue-fallback";
    }
    const message = optimisticUserMessage(
      crypto.randomUUID(), content, draft?.fileReferences ?? [],
    );
    message.steering = true;
    runtime.insertOptimisticUserMessage(sessionId, message);
    // Carry the send-time model selection into the running turn: the user
    // switched models mid-turn, so the turn's next provider request answers
    // with the newly selected binding. Queue rows and queue configuration
    // are untouched; only the steer itself carries this snapshot.
    const steerSession = get().sessions.find((row) => row.id === sessionId);
    // Carry the session binding's provenance beside it when the shared
    // session record exposes it; automatic bindings stay automatic.
    const steerSource = (
      steerSession as { modelSelectionSource?: ModelSelectionSource | null } | undefined
    )?.modelSelectionSource;
    const steerSelection = steerSession?.providerId && steerSession?.modelId
      ? {
        providerId: steerSession.providerId, modelId: steerSession.modelId,
        thinkingLevel: steerSession.thinkingLevel,
        ...(steerSource ? { modelSelectionSource: steerSource } : {}),
      }
      : undefined;
    try {
      await api.steer({
        sessionId, expectedTurnId, content, messageId: message.id,
        attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
        ...(steerSelection ? { modelSelection: steerSelection } : {}),
      });
      return "accepted";
    } catch (error) {
      runtime.retractOptimisticUserMessage(sessionId, message);
      const failure = messageErrorFromUnknown(error);
      // Only a structured refusal the Host raises before the turn takes the
      // message proves that queueing cannot duplicate it: the named turn is
      // gone (agent-ipc isTurnDispatchable, the sidecar runtime lookup, and
      // runtime steeringContext all answer TURN_NOT_FOUND before acceptance).
      if (failure.code === "TURN_NOT_FOUND") {
        if (intent === "explicit") {
          get().showToast(i18n.t("chat.steeringUnavailable"), { variant: "error" });
        }
        return "queue-fallback";
      }
      // A dropped receipt, a dead transport, or any other refusal leaves the
      // outcome unknown. Report it and keep the draft: retrying as a queued
      // prompt could deliver a message the turn already accepted.
      get().showToast(failure.message, { variant: "error" });
      return "undelivered";
    }
  }

  return {
    enqueuePrompt: async (content, draft, requestedSessionId) => {
      const sessionId = requestedSessionId ?? get().activeSessionId;
      if (!sessionId) return false;
      if (isRemoteSession(get().sessions.find((session) => session.id === sessionId)) || sessionId.startsWith("remote:")) return false;
      const queuedDraft: ComposerDraftSnapshot = draft
        ? {
            text: draft.text,
            fileReferences: draft.fileReferences.map((reference) => ({
              ...reference,
            })),
          }
        : { text: content, fileReferences: [] };
      const item: QueuedPrompt = {
        id: `pending:${crypto.randomUUID()}`,
        sessionId,
        content,
        draft: queuedDraft,
        createdAt: Date.now(),
      };
      set((state) => ({
        queuedPrompts: enqueueQueuedPrompt(state.queuedPrompts, item),
      }));
      const attachments = promptAttachmentsFromDraft(queuedDraft.fileReferences);
      return api
        .queuePrompt({
          sessionId,
          content,
          ...(attachments.length ? { attachments } : {}),
        })
        .then((entry) => {
          queuedDrafts.set(entry.id, queuedDraft);
          set((state) => ({
            queuedPrompts: removeQueuedPrompt(
              state.queuedPrompts,
              sessionId,
              item.id,
            ),
          }));
          void get().refreshQueuedPrompts(sessionId);
          return true;
        })
        .catch((error) => {
          set((state) => ({
            queuedPrompts: removeQueuedPrompt(
              state.queuedPrompts,
              sessionId,
              item.id,
            ),
          }));
          get().showToast(
            error instanceof Error ? error.message : String(error),
            { variant: "error" },
          );
          return false;
        });
    },

    removeQueuedPrompt: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(get().queuedPrompts, sessionId, promptId);
      if (!item || isPendingQueuedPrompt(item)) return;
      try {
        // The Host arbitrates cancellation against delivery. Keep the row
        // visible until it confirms that this input will not be executed.
        await api.removeQueuedPrompt(promptId);
        set((state) => ({
          queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId),
        }));
        queuedDrafts.delete(promptId);
      } catch (error) {
        const conflict = error instanceof Error && "code" in error && error.code === "CONFLICT";
        get().showToast(conflict ? i18n.t("chat.queuedPromptAlreadyStarted") :
          error instanceof Error ? error.message : String(error), { variant: "error" });
      } finally {
        await get().refreshQueuedPrompts(sessionId);
      }
    },

    /** Return one waiting row to the composer as an editable draft. */
    editQueuedPrompt: (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item)) {
        return;
      }
      // `item.content` is token-stripped; the row's captured draft is the text
      // and the inline file references the user actually wrote.
      const restored: ComposerPrefill = {
        sessionId,
        text: item.draft.text,
        fileReferences: item.draft.fileReferences.map((reference) => ({
          ...reference,
        })),
      };
      detachQueuedPrompt(sessionId, promptId);
      set({ composerPrefill: restored });
    },

    /** Move one waiting row past its neighbour; promoted rows stay locked. */
    moveQueuedPrompt: async (promptId, direction) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item)) {
        return;
      }
      const before = get().queuedPrompts;
      const moved = reorderQueuedPrompt(
        before,
        sessionId,
        promptId,
        direction,
      );
      // A promoted neighbour means the row already sits at its block boundary.
      if (moved === before) return;
      set({ queuedPrompts: moved });
      try {
        await api.reorderQueuedPrompt(promptId, direction);
      } catch (error) {
        void get().refreshQueuedPrompts(sessionId);
        get().showToast(
          error instanceof Error ? error.message : String(error),
          { variant: "error" },
        );
      }
    },

    sendQueuedNow: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item)) {
        return;
      }
      set((state) => ({
        queuedPrompts: promoteQueuedPrompt(
          state.queuedPrompts,
          sessionId,
          promptId,
        ),
      }));
      try {
        // The Host delivers promoted input into the active turn, or keeps it
        // queued when that turn can no longer accept steering.
        await api.prioritizeQueuedPrompt(promptId);
      } catch (error) {
        await get().refreshQueuedPrompts(sessionId);
        const detail = error instanceof Error ? error.message : String(error);
        get().showToast(detail, { variant: "error" });
      }
    },

    refreshQueuedPrompts: async (sessionId) => {
      try {
        const { entries } = await api.listQueuedPrompts(sessionId);
        applyQueueEntries(sessionId, entries);
      } catch {
        // The next queue event resynchronizes the mirror.
      }
    },

    applyQueueChanged: (event: AgentQueueChangedEvent) => {
      applyQueueEntries(event.sessionId, event.entries);
    },

    /** Explicit steering shortcut: the user asked for the running turn. */
    steerPrompt: async (content, draft) =>
      (await steerRunningTurn(get().activeSessionId, content, draft, "explicit")) ===
      "accepted",

    sendPrompt: async (content, draft, requestedSessionId, onAccepted) => {
      let sessionId = requestedSessionId ?? get().activeSessionId;
      const target = get().sessions.find((session) => session.id === sessionId) ?? (sessionId ? { id: sessionId } : undefined);
      if (!sessionAllows(target, "canPrompt")) return false;
      if (draft?.fileReferences.length && !sessionAllows(target, "canAttach")) return false;
      if (isRemoteSession(target) && sessionId && get().runningSessions[sessionId]) return false;
      const submissionKey = sessionId ? `session:${sessionId}` : "draft";
      if (pendingSubmissions.has(submissionKey)) return false;
      pendingSubmissions.add(submissionKey);
      let materializedKey: string | undefined;
      try {
        if (!sessionId) {
          const intent = runtime.beginNavigationIntent();
          const createdId = await materializeDraftSession(intent);
          if (!createdId) return false;
          sessionId = createdId;
          const key = `session:${createdId}`;
          if (pendingSubmissions.has(key)) return false;
          pendingSubmissions.add(key);
          materializedKey = key;
        }
        if (!sessionId) throw new Error(i18n.t("errors.noActiveSession"));
        const startedIn = sessionId;
        if (get().runningSessions[sessionId]) {
          // Native Pi children have no Desktop prompt queue. Reject the send
          // here so the caller restores the draft instead of round-tripping a
          // queue item the backend refuses.
          if (
            get().sessions.find((session) => session.id === sessionId)?.source ===
            "pi-native"
          ) {
            get().showToast(i18n.t("chat.nativeSessionBusy"), { variant: "info" });
            return false;
          }
          // An ordinary send follows the user's running-turn preference: by
          // default it steers the active turn; queueing is the opt-in. A
          // refusal the Host raises before acceptance, or a session that
          // cannot steer at all, falls back to the queue so the message is
          // never dropped. An unknown failure keeps the draft instead, since
          // the turn may already hold the accepted copy.
          if (
            resolveSendWhileRunningMode(get().settings?.sendWhileRunningMode) ===
            "immediate"
          ) {
            const steer = await steerRunningTurn(sessionId, content, draft, "implicit");
            if (steer === "accepted") {
              onAccepted?.(sessionId);
              return true;
            }
            if (steer === "undelivered") return false;
          }
          const accepted = await get().enqueuePrompt(content, draft, sessionId);
          if (accepted) onAccepted?.(sessionId);
          return accepted;
        }
        const messageCountBeforeSend =
          startedIn === get().activeSessionId
            ? get().messages.length
            : runtime.sessionTranscriptCache.get(startedIn)?.length ?? 0;
        const submission: SubmittedComposerDraft = {
          messageCountBeforeSend,
          draft: draft
            ? {
                text: draft.text,
                fileReferences: draft.fileReferences.map((reference) => ({
                  ...reference,
                })),
              }
            : { text: content, fileReferences: [] },
        };
        runtime.submittedComposerDrafts.set(startedIn, submission);
        set((state) => ({
          isRunning: state.activeSessionId === startedIn ? true : state.isRunning,
          error: null,
          errorCode: null,
          errorRetriable: null,
          runningSessions: { ...state.runningSessions, [startedIn]: true },
          latestTurnResults: withoutRecordKey(state.latestTurnResults, startedIn),
          sessionOutcomes: withoutRecordKey(state.sessionOutcomes, startedIn),
        }));
        const optimisticMessage = optimisticUserMessage(
          crypto.randomUUID(),
          content,
          submission.draft.fileReferences,
        );
        runtime.insertOptimisticUserMessage(startedIn, optimisticMessage);
        const current = get().sessions.find((session) => session.id === sessionId);
        const nextTitle = promptFallbackSessionTitle(content, untitledTaskTitle());
        const wasUntitled = isDefaultSessionTitle(current?.title);
        if (wasUntitled && current?.source !== "pi-native" && !isDefaultSessionTitle(nextTitle)) {
          void api.deriveSessionTitle(startedIn, nextTitle)
            .then(() => {
              if (current?.source === "remote") return;
              return api.generateSessionTitle({ sessionId: startedIn, prompt: content, fallbackTitle: nextTitle });
            })
            .then(() => get().refreshSessions())
            .catch(() => undefined);
        }
        try {
          const submissionRecord = runtime.submittedComposerDrafts.get(startedIn);
          if (submissionRecord?.abortResolution && (await submissionRecord.abortResolution)) {
            runtime.submittedComposerDrafts.delete(startedIn);
            return false;
          }
          await api.prompt({
            sessionId,
            content,
            messageId: optimisticMessage.id,
            viewingSessionId: isRemoteSession(current) ? null : viewingSessionIdForPrompt(get(), sessionId),
            attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
          });
          const submitted = runtime.submittedComposerDrafts.get(startedIn);
          if (submitted?.abortResolution && (await submitted.abortResolution)) {
            return false;
          }
          if (current?.source !== "pi-native" && current?.source !== "remote") {
            get().rememberModel(current ?? {});
          }
          onAccepted?.(startedIn);
          return true;
        } catch (error) {
          runtime.submittedComposerDrafts.delete(startedIn);
          runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
          const messageError = messageErrorFromUnknown(error);
          const errorRow = assistantErrorMessage(messageError);
          set((state) => {
            return {
              isRunning:
                state.activeSessionId === startedIn ? false : state.isRunning,
              runningSessions: { ...state.runningSessions, [startedIn]: false },
              latestTurnResults: {
                ...state.latestTurnResults,
                [startedIn]: {
                  status: "failed",
                  turnId: `${startedIn}:${Date.now()}`,
                  finishedAt: Date.now(),
                  errorCode: messageError.code,
                },
              },
              sessionOutcomes: { ...state.sessionOutcomes, [startedIn]: "failed" },
              ...(state.activeSessionId === startedIn
                ? { messages: [...state.messages, errorRow] }
                : {}),
            };
          });
          return false;
        }
      } catch (error) {
        // Keep sendPrompt's Promise<boolean> contract so the composer can
        // restore a draft cleared before submission, even on unexpected setup errors.
        return false;
      } finally {
        pendingSubmissions.delete(submissionKey);
        if (materializedKey) pendingSubmissions.delete(materializedKey);
      }
    },
  };
}
