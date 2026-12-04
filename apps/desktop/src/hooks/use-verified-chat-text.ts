import type { FsChatRefMatch, MessageAttachment } from "@pi-desktop/shared";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { splitChatText } from "../lib/chat-links";
import { stagedPasteDisplayName } from "../lib/pasted-reference-label";
import { chatFileCandidates, createChatFileVerificationQueue, resolveChatFiles, verifiedChatSegments } from "../lib/verified-chat-files";
import { useAppStore } from "../stores/app-store";

const scheduleVerification = createChatFileVerificationQueue();
const EMPTY_MATCHES: ReadonlyMap<string, FsChatRefMatch> = new Map();

/** Confirmation belongs to this text and workspace path/session, never the next one. */
export function useVerifiedChatText(text: string, attachments?: readonly MessageAttachment[]) {
  const workspacePath = useAppStore((s) => s.workspace?.path);
  const sessionId = useAppStore((s) => s.activeSessionId);
  const request = useMemo(() => {
    const segments = splitChatText(text, workspacePath);
    const trusted = new Set(attachments?.map((attachment) => attachment.ref));
    return { segments, trusted, sessionId, paths: chatFileCandidates(segments, trusted) };
  }, [text, workspacePath, sessionId, attachments]);
  const [result, setResult] = useState<{
    request: typeof request;
    matches: ReadonlyMap<string, FsChatRefMatch>;
  } | null>(null);
  useEffect(() => {
    if (request.paths.length === 0) return;
    const controller = new AbortController();
    void resolveChatFiles(
      request.paths,
      (path) => scheduleVerification(
        async () => (await api.fsResolveRef(path, request.sessionId ?? undefined)).match,
        controller.signal,
      ),
      controller.signal,
      // Avoid logging the message, path, or an arbitrary IPC error payload.
      () => console.warn("Chat file reference verification failed"),
    ).then((matches) => {
      if (!controller.signal.aborted) setResult({ request, matches });
    });
    return () => controller.abort();
  }, [request]);
  const matches = result?.request === request ? result.matches : EMPTY_MATCHES;
  const verified = new Set([...request.trusted, ...matches.keys()]);
  return verifiedChatSegments(
    request.segments,
    verified,
    (path) => stagedPasteDisplayName(matches.get(path)) ?? undefined,
  );
}
