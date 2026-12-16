import { memo, useCallback, useMemo } from "react";
import { ChatTranscript } from "./ChatTranscript";
import { useAppStore } from "../stores/app-store";
import { headPermission, sessionPermissions } from "../lib/pending-permissions";
import { headAsk } from "../lib/pending-asks";
import { useTranscriptView } from "../hooks/use-transcript-view";
import { TranscriptDisclosureProvider } from "../features/chat/transcript/disclosure";
import type { RestoreTranscriptReading } from "../hooks/use-transcript-reading-position";

/**
 * One retained conversation pane (ADR 0137).
 *
 * The chat surface mounts one of these per retained session and keys it on the
 * session id, so a pane's transcript DOM, scroll offset, and mounted-row window
 * belong to that session for the pane's whole lifetime. Switching sessions then
 * reveals an already-painted pane instead of re-pointing one shared transcript
 * at different data, which is what made the chat area flash.
 *
 * A pane reads the live `messages` projection while it owns the store-active
 * session, and its retained snapshot once another session takes over. That way
 * leaving a session never blanks the pane the user can come back to.
 */
export const SessionPane = memo(function SessionPane({
  sessionId,
  visible,
}: {
  sessionId: string;
  visible: boolean;
}) {
  const transcript = useTranscriptView(sessionId);
  const loadTranscriptPage = useAppStore((state) => state.loadTranscriptPage);
  const returnToLatest = useAppStore((state) => state.returnToLatestTranscript);
  const restoreTranscriptReading = useAppStore((state) => state.restoreTranscriptReading);
  const restoreReading = useCallback<RestoreTranscriptReading>(
    (position, signal) => restoreTranscriptReading(sessionId, position, signal),
    [restoreTranscriptReading, sessionId],
  );
  // Stable identities for the transcript's paging callbacks: inline arrows
  // would change on every pane render and defeat the memo boundaries below.
  const loadOlder = useCallback(
    () => loadTranscriptPage(sessionId, "before"),
    [loadTranscriptPage, sessionId],
  );
  const loadNewer = useCallback(
    () => loadTranscriptPage(sessionId, "after"),
    [loadTranscriptPage, sessionId],
  );
  const returnToLatestStable = useCallback(
    () => returnToLatest(sessionId),
    [returnToLatest, sessionId],
  );
  const isRunning = useAppStore(
    (state) => state.runningSessions[sessionId] ?? false,
  );
  const pendingPermission = useAppStore((state) =>
    headPermission(state.pendingPermissions, sessionId),
  );
  const queuedPermissions = useAppStore((state) =>
    Math.max(0, sessionPermissions(state.pendingPermissions, sessionId).length - 1),
  );
  const askPending = useAppStore((state) =>
    Boolean(headAsk(state.pendingAsks, sessionId)),
  );
  const planningState = useAppStore((state) => state.planningStates[sessionId]);
  const searchTarget = useMemo(
    () =>
      transcript.focus && transcript.parentMessage
        ? {
            ...transcript.focus,
            messageId: transcript.parentMessage.id,
            query: "",
          }
        : transcript.focus,
    [transcript.focus, transcript.parentMessage],
  );

  return (
    <div
      className="session-pane"
      data-session-pane={sessionId}
      data-visible={visible ? "true" : "false"}
      // Hidden panes keep their layout box (and therefore their scroll offset);
      // they are removed from the accessibility tree and from hit testing so
      // only the visible conversation can be read or operated.
      aria-hidden={visible ? undefined : true}
      inert={visible ? undefined : true}
    >
      <TranscriptDisclosureProvider sessionId={sessionId}>
        <ChatTranscript
          sessionId={sessionId}
          messages={transcript.messages}
          hasMoreBefore={transcript.hasMoreBefore}
          onLoadOlder={loadOlder}
          searchTarget={searchTarget}
          readingWindow={transcript.historical}
          onRestoreReading={restoreReading}
          hasMoreAfter={transcript.hasMoreAfter}
          loadingLater={transcript.loadingLater}
          laterFailed={transcript.laterFailed}
          onLoadNewer={loadNewer}
          onReturnToLatest={returnToLatestStable}
          navigationLoading={transcript.loadingTarget}
          isRunning={isRunning}
          pendingPermission={transcript.historical ? undefined : pendingPermission}
          queuedPermissions={queuedPermissions}
          askPending={transcript.historical ? false : askPending}
          planningState={transcript.historical ? undefined : planningState}
          paneVisible={visible}
        />
      </TranscriptDisclosureProvider>
    </div>
  );
});
