import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChatSessionCapability } from "../../hooks/use-chat-session-capability";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Button, Textarea } from "../ui";

/**
 * Text-only direct input for one subagent tab.
 *
 * Running child -> steer; settled child -> continue. One idempotent
 * `messageId` is minted per send attempt. The send captures the session,
 * chain-latest delegation, and draft revision at dispatch: on success the
 * draft clears only when that exact identity is still current and the draft
 * has not been edited since, so a slower send can never erase a newer edit
 * or another tab's/session's draft. Fail-closed like the emergency stop:
 * local sessions only, plus the prompt/steer capability gates.
 */
export function SubagentDirectInput({
  sessionId,
  delegationId,
  running,
}: {
  sessionId: string | null;
  delegationId: string;
  running: boolean;
}) {
  const { t } = useTranslation();
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const canSteer = useChatSessionCapability("canSteer");
  const canPrompt = useChatSessionCapability("canPrompt");
  const source = useAppStore((state) =>
    state.sessions.find((session) => session.id === sessionId)?.source,
  );
  const enterToSend = useAppStore((state) => state.settings?.enterToSend ?? true);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revisionRef = useRef(0);
  const identityRef = useRef({ sessionId, delegationId });
  identityRef.current = { sessionId, delegationId };
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // A different session/delegation is a different draft: never carry text
  // (or an in-flight identity) across that boundary.
  useEffect(() => {
    setDraft("");
    setError(null);
    setPending(false);
    revisionRef.current += 1;
  }, [sessionId, delegationId]);

  const allowed =
    Boolean(sessionId) && Boolean(delegationId) && localToolsAllowed &&
    source !== "remote" && source !== "pi-native" &&
    (running ? canSteer : canPrompt);
  if (!allowed) return null;

  const changeDraft = (value: string) => {
    revisionRef.current += 1;
    setDraft(value);
    if (error) setError(null);
  };

  const send = async () => {
    const content = draft.trim();
    if (!content || pending || !sessionId) return;
    const captured = {
      sessionId,
      delegationId,
      revision: revisionRef.current,
      draft: draft.trim(),
    };
    const messageId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `subagent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setPending(true);
    setError(null);
    try {
      const req = { sessionId: captured.sessionId, delegationId: captured.delegationId, content: captured.draft, messageId };
      if (running) await api.steerSubagent(req);
      else await api.continueSubagent(req);
      if (!mountedRef.current) return;
      const current = identityRef.current;
      if (
        current.sessionId === captured.sessionId &&
        current.delegationId === captured.delegationId &&
        revisionRef.current === captured.revision
      ) {
        setDraft("");
      }
    } catch {
      if (!mountedRef.current) return;
      const current = identityRef.current;
      if (current.sessionId === captured.sessionId && current.delegationId === captured.delegationId) {
        setError(t("chat.subagentDirectFailed"));
      }
    } finally {
      if (mountedRef.current) setPending(false);
    }
  };

  const placeholder = running ? t("chat.subagentDirectSteerPlaceholder") : t("chat.subagentDirectContinuePlaceholder");
  const sendLabel = running ? t("chat.subagentDirectSendSteer") : t("chat.subagentDirectSendContinue");
  return (
    <div className="subagent-transcript-direct-input" data-testid="subagent-direct-input">
      <Textarea
        className="subagent-transcript-direct-field field-textarea"
        value={draft}
        placeholder={placeholder}
        aria-label={sendLabel}
        rows={1}
        disabled={pending}
        onChange={(event) => changeDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter" && !event.shiftKey && (enterToSend || event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void send();
          }
        }}
      />
      <Button
        type="button"
        variant="primary"
        className="subagent-transcript-direct-send"
        aria-label={sendLabel}
        disabled={pending || !draft.trim()}
        onClick={() => void send()}
      >
        {t("chat.send")}
      </Button>
      {error ? (
        <span className="subagent-transcript-direct-error" role="alert">{error}</span>
      ) : null}
    </div>
  );
}
