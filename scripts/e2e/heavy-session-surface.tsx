/**
 * Heavy-session renderer surface: the real ChatTranscript + SubagentDock
 * mounted against the real app store, plus the read-only UI-commit
 * observation holder (harness-side only). Extracted verbatim from
 * `heavy-session-renderer.tsx`; the useLayoutEffect witness semantics are
 * unchanged.
 */
import { useLayoutEffect } from "react";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { getSessionMessageSnapshot, type SessionMessageSnapshot } from "../../apps/desktop/src/lib/session-transcript-updates";

// Read-only UI-commit observation channel (harness-side only): Surface's
// useLayoutEffect publishes the registered snapshot of the exact messages
// array the real ChatTranscript just committed with, then notifies the
// harness eligibility decider. This is the "first effective post-publish
// UI observation" — no new store, no separate timer, no production state.
export const uiCommitHolder: {
  array: unknown;
  snapshot: SessionMessageSnapshot | null;
  onCommit: (() => void) | null;
  // Terminal witness: stamps (renderer clock) of the latest Surface commit
  // that rendered with running=false — the same `running` value this
  // Surface passes to ChatTranscript as isRunning. Updated only from the
  // useLayoutEffect below; never fabricated by timers or the sampler.
  lastIdleCommitWallMs: number | null;
  lastIdleCommitPerfMs: number | null;
  onTerminalUiCommit: (() => void) | null;
} = { array: null, snapshot: null, onCommit: null, lastIdleCommitWallMs: null, lastIdleCommitPerfMs: null, onTerminalUiCommit: null };

export type UiCommitHolder = typeof uiCommitHolder;

export function Surface() {
  const sessionId = useAppStore((state) => state.activeSessionId);
  const messages = useAppStore((state) => state.messages);
  const running = useAppStore((state) => (sessionId ? state.runningSessions[sessionId] === true : false));
  useLayoutEffect(() => {
    if (!running) {
      uiCommitHolder.lastIdleCommitWallMs = Date.now();
      uiCommitHolder.lastIdleCommitPerfMs = performance.now();
      uiCommitHolder.onTerminalUiCommit?.();
    }
    if (uiCommitHolder.array !== messages) {
      uiCommitHolder.array = messages;
      uiCommitHolder.snapshot = getSessionMessageSnapshot(messages);
    }
    uiCommitHolder.onCommit?.();
  }, [messages, sessionId, running]);
  return (
    <div style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <ChatTranscript key={sessionId} sessionId={sessionId} messages={messages} isRunning={running} />
      {sessionId ? <SubagentDock sessionId={sessionId} /> : null}
      <textarea
        data-heavy-input-probe
        aria-label="heavy session input probe"
        style={{ height: 28, flex: "none" }}
      />
    </div>
  );
}
