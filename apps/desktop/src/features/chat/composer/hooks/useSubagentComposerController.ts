import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../../../lib/api";
import {
  captureContinueIdentity,
  captureSteerIdentity,
  shouldClearSteerDraft,
  subagentSteerBlockedReason,
} from "../../../../lib/subagent-actions";
import { sessionAllows } from "../../../../lib/remote-session-safety";
import { useAppStore } from "../../../../stores/app-store";
import { useComposerImageAttachments } from "./useComposerImageAttachments";
import { useComposerImagePreview } from "./useComposerImagePreview";
import { useComposerTextDraft } from "./useComposerTextDraft";

/**
 * The subagent tab composer's submission workflow, extracted from the tab
 * component (which keeps rendering, transcript projection, and label
 * derivations). This controller owns the draft, staged images, preview
 * selection, and the one async send path with its per-request identity
 * guards:
 *
 * - mode (steer vs continue), session, delegation, expected turn, draft
 *   revision, and staged images are captured before the await, so a run
 *   finishing mid-send never silently turns a steer into a continuation;
 * - one request identity per dispatch — a tab/session switch or a newer
 *   send supersedes older ones, whose late finally/response can neither
 *   unlock the newer request nor clear its draft or error;
 * - a successful reply clears only the exact draft it sent;
 * - an unacknowledged send keeps its whole dispatch identity (action,
 *   target delegation, expected turn, messageId): if the reply is lost
 *   after the request executed, retrying the unchanged draft in the same
 *   session and logical chain replays that exact dispatch — even when
 *   background status flipped meanwhile (the run ended, or the accepted
 *   send itself started the run now on screen) — so the runtime dedupes
 *   the retry instead of the user silently steering instead of continuing
 *   (or vice versa). Background status is not user intent. Only editing
 *   the draft, changing staged images, switching session/chain, or a
 *   successful ack ends the pinned intent; after an ack the same text is
 *   a new intent with a fresh identity. This is in-memory only; it makes
 *   no promise across an app restart.
 *
 * Identity resets on tab/session switch: no draft, staged image, error, or
 * in-flight lock leaks into the new context.
 */
export function useSubagentComposerController({
  delegationId,
  activeDelegationId,
  activeSessionId,
  running,
  continuable,
  readOnlySession,
  canSteerParent,
  canPromptParent,
}: {
  /** The tab's chain-root delegation prop; part of the reset identity. */
  delegationId: string;
  /** Chain-latest delegation the composer addresses. */
  activeDelegationId: string;
  activeSessionId: string | null | undefined;
  running: boolean;
  continuable: boolean;
  readOnlySession: boolean;
  canSteerParent: boolean;
  canPromptParent: boolean;
}) {
  const { t } = useTranslation();
  // The shared editor owns typing and caret; this surface owns submission.
  const text = useComposerTextDraft();
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const sendingRef = useRef(false);
  // One request identity per dispatch. A reset (tab/session switch) or a
  // newer send bumps it, so a slower earlier send's finally/response can
  // neither unlock the newer request nor clear its draft or error state.
  const requestIdRef = useRef(0);
  // The last send whose acknowledgement never arrived. `intentKey` covers
  // only what the user controls — session, logical chain (the tab's root
  // delegation, which survives the chain auto-following a successor), draft
  // content, and staged images. The dispatch itself (action, target
  // delegation, expected turn, messageId) is pinned from the first attempt
  // and replayed verbatim on retry, so a background status flip between
  // attempts can never turn a steer retry into a continuation (or back).
  // A successful ack (or an identity reset) clears it.
  const pendingSendRef = useRef<{
    intentKey: string;
    sessionId: string;
    delegationId: string;
    mode: "steer" | "continue";
    turnId?: string;
    messageId: string;
  } | null>(null);
  const draftRevisionRef = useRef(0);
  const editDraft = (next: string) => {
    draftRevisionRef.current += 1;
    text.handleInput(next);
  };
  const activeDelegationRef = useRef(activeDelegationId);
  activeDelegationRef.current = activeDelegationId;
  const showToast = useAppStore((state) => state.showToast);
  const attachmentsAllowed = useAppStore((state) =>
    sessionAllows(
      state.sessions.find((item) => item.id === state.activeSessionId) ??
        (state.activeSessionId?.startsWith("remote:") ? { id: state.activeSessionId } : undefined),
      "canAttach",
    ),
  );
  const images = useComposerImageAttachments({
    sessionId: activeSessionId ?? null,
    blocked: readOnlySession || !attachmentsAllowed,
  });
  const imagePreview = useComposerImagePreview({
    references: images.references,
    value: text.value,
    sessionId: activeSessionId ?? "",
    editorRef: text.ref,
  });

  // Per-agent identity guard: a tab/session switch never carries the old
  // draft, staged images, error, or in-flight lock into the new context,
  // and it supersedes any send still in flight for the old context.
  useEffect(() => {
    requestIdRef.current += 1;
    pendingSendRef.current = null;
    sendingRef.current = false;
    setSending(false);
    draftRevisionRef.current += 1;
    text.setValue("");
    images.reset();
    setSendError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- identity reset only
  }, [delegationId, activeSessionId]);

  const steerBlock = subagentSteerBlockedReason({
    readOnlySession,
    canSteerParent,
    running,
  });
  const steerBlockedReason =
    steerBlock === "read-only"
      ? t("chat.subagentSteerReadOnly")
      : steerBlock === "unavailable"
        ? t("chat.subagentSteerUnavailable")
        : null;
  const steerEnabled = running && !steerBlockedReason && !sending;
  const continueEnabled = !running && continuable && !sending;

  /**
   * One send path, with its mode captured at dispatch: a run that finishes
   * while the await is in flight never silently turns this steer into a
   * continuation (or vice versa). Session, chain-latest delegation,
   * expected turn, draft revision and staged images are all captured
   * before the await; the reply may clear only the exact draft it sent.
   */
  const sendComposer = async () => {
    const content = text.value.trim();
    const outgoing = images.attachments;
    if ((!content && !outgoing.length) || sendingRef.current) return;
    const outgoingIds = images.references.map((reference) => reference.id);
    const store = useAppStore.getState();
    const capturedSessionId = store.activeSessionId;
    const liveTurnId = capturedSessionId
      ? store.agentStatuses[capturedSessionId]?.currentTurnId
      : undefined;
    const parentLive = capturedSessionId
      ? (store.runningSessions[capturedSessionId] ?? false)
      : false;
    // Pinned retry: an unacknowledged dispatch replayed after a lost ack
    // keeps its original action, target delegation, and expected turn.
    // The intent key covers only user-controlled facts (session, logical
    // chain root, draft, images) — never the background-derived mode or
    // live turn, which may have flipped since the first attempt.
    const intentKey = JSON.stringify([capturedSessionId, delegationId, content, outgoingIds]);
    const pending = pendingSendRef.current;
    const retry = pending && pending.intentKey === intentKey ? pending : null;
    const mode: "steer" | "continue" = retry?.mode ?? (running ? "steer" : "continue");
    const capturedDelegationId = retry?.delegationId ?? activeDelegationId;
    const capturedRevision = draftRevisionRef.current;
    const target = store.sessions.find((item) => item.id === capturedSessionId);
    const captured =
      mode === "steer"
        ? captureSteerIdentity({
            sessionId: capturedSessionId ?? undefined,
            turnId: retry ? retry.turnId : liveTurnId,
            source: target?.source,
            sessionStartsWithRemote: capturedSessionId?.startsWith("remote:") ?? false,
            sessionStartsWithNative: capturedSessionId?.startsWith("native-pi:") ?? false,
            canSteer: sessionAllows(target ?? { id: capturedSessionId ?? "" }, "canSteer"),
          })
        : captureContinueIdentity({
            sessionId: capturedSessionId ?? undefined,
            turnId: retry ? retry.turnId : parentLive ? liveTurnId : undefined,
            source: target?.source,
            sessionStartsWithRemote: capturedSessionId?.startsWith("remote:") ?? false,
            sessionStartsWithNative: capturedSessionId?.startsWith("native-pi:") ?? false,
            canPrompt: sessionAllows(target ?? { id: capturedSessionId ?? "" }, "canPrompt"),
          });
    if (!captured.ok) {
      setSendError(
        captured.reason === "read-only"
          ? t("chat.subagentSteerReadOnly")
          : t("chat.subagentSteerUnavailable"),
      );
      return;
    }
    const requestId = ++requestIdRef.current;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    // Retry identity: a pinned retry replays the original messageId; a new
    // intent (edited draft, changed images, other session/chain) mints one
    // and pins the whole dispatch so later retries replay it verbatim.
    let messageId: string;
    if (retry && pendingSendRef.current?.messageId === retry.messageId) {
      messageId = retry.messageId;
    } else {
      messageId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `subagent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      pendingSendRef.current = {
        intentKey,
        sessionId: captured.sessionId,
        delegationId: capturedDelegationId,
        mode,
        turnId: captured.turnId,
        messageId,
      };
    }
    const stillCurrentRequest = () => {
      if (requestIdRef.current !== requestId) return false;
      const current = useAppStore.getState();
      if (current.activeSessionId !== captured.sessionId) return false;
      // A pinned retry targets the delegation captured at its first
      // attempt; the chain may have auto-followed to a successor since.
      // The request-id guard above already covers a session/chain switch
      // (the identity reset bumps it), so only the session pins here.
      return retry ? true : activeDelegationRef.current === capturedDelegationId;
    };
    try {
      const base = {
        sessionId: captured.sessionId,
        delegationId: capturedDelegationId,
        content,
        ...(outgoing.length ? { attachments: outgoing } : {}),
        messageId,
        ...(captured.turnId ? { expectedTurnId: captured.turnId } : {}),
      };
      const response =
        mode === "steer"
          ? await api.steerSubagent(base)
          : await api.continueSubagent(base);
      if (!stillCurrentRequest()) return;
      // Acknowledged: this intent is done, so the same text sent again
      // later is a new intent with a fresh identity.
      if (pendingSendRef.current?.messageId === messageId) {
        pendingSendRef.current = null;
      }
      if (
        shouldClearSteerDraft({
          sendSucceeded: true,
          capturedSessionId: captured.sessionId,
          currentSessionId: useAppStore.getState().activeSessionId,
          capturedDelegationId,
          currentDelegationId: activeDelegationRef.current,
          sendDelegationId: response.delegationId,
          draftUnchanged: draftRevisionRef.current === capturedRevision,
        })
      ) {
        text.setValue("");
        images.discard(outgoingIds);
      } else if (retry && draftRevisionRef.current === capturedRevision) {
        // Pinned retry acknowledged, but the chain auto-followed past the
        // captured delegation, so the generic rule keeps the draft. The
        // request-id guard proves the logical chain never switched, and
        // the draft is byte-identical to what was just acknowledged.
        text.setValue("");
        images.discard(outgoingIds);
      }
    } catch (error) {
      if (!stillCurrentRequest()) return;
      const detail = error instanceof Error ? error.message : String(error);
      setSendError(detail);
      showToast(detail, { variant: "error" });
    } finally {
      // Only the request that still owns the surface unlocks it: an older
      // send settling after a switch or a newer send must not release the
      // newer request's lock.
      if (requestIdRef.current === requestId) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  return {
    text,
    images,
    imagePreview,
    editDraft,
    sending,
    sendError,
    attachmentsAllowed,
    steerBlockedReason,
    steerEnabled,
    continueEnabled,
    sendComposer,
  };
}
