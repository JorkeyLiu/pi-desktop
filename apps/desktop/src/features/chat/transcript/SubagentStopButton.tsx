import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { IconStop } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { api } from "../../../lib/api";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";

// Shared by every card in the session to prevent duplicate stop requests:
// `busy` holds the one in-flight stop per session, `pending` the ids whose
// cancellation is requested but not yet confirmed by the child settling.
//
// This module-level store — not any mounted button — owns the pending ids'
// lifecycle, because the surfaces that mount the button come and go (a dock
// row settles away, a transcript tab closes) while a cancellation is still
// unconfirmed. Each pending id therefore also carries a store-owned expiry:
// the runtime bounds its own stop wait at 5s before reporting an id pending,
// and the settled event normally confirms well within this window; if the
// child never settles (or every surface unmounted first), the expiry still
// clears the id so no session keeps a stale spinner/disabled stop forever —
// re-clicking stop afterwards is safe because the kernel re-aborts an
// already-stop-requested record idempotently.
export const STOP_PENDING_TIMEOUT_MS = 30_000;

export const useSubagentStops = create<{
  busy: Record<string, string | undefined>;
  pending: Record<string, string[]>;
}>(() => ({ busy: {}, pending: {} }));

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function clearSubagentStopPending(sessionId: string, delegationId: string): void {
  const key = `${sessionId}\0${delegationId}`;
  const timer = pendingTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingTimers.delete(key);
  }
  useSubagentStops.setState((state) => {
    const ids = (state.pending[sessionId] ?? []).filter((id) => id !== delegationId);
    const pending = { ...state.pending };
    if (ids.length > 0) pending[sessionId] = ids;
    else delete pending[sessionId];
    return { pending };
  });
}

export function addSubagentStopPending(sessionId: string, delegationIds: readonly string[]): void {
  if (delegationIds.length === 0) return;
  useSubagentStops.setState((state) => ({
    pending: {
      ...state.pending,
      [sessionId]: [...new Set([...(state.pending[sessionId] ?? []), ...delegationIds])],
    },
  }));
  for (const delegationId of delegationIds) {
    const key = `${sessionId}\0${delegationId}`;
    const existing = pendingTimers.get(key);
    if (existing !== undefined) clearTimeout(existing);
    pendingTimers.set(
      key,
      setTimeout(() => clearSubagentStopPending(sessionId, delegationId), STOP_PENDING_TIMEOUT_MS),
    );
  }
}

/**
 * The one user-direct child control: an emergency stop for ONE currently
 * running local subagent, mounted at the three places that child is acted
 * on — its task card (non-compact), its transcript tab footer and its dock
 * row (compact). It exists so a child whose output runs out of control can
 * be contained immediately, without waiting for the parent model to notice
 * and call `TaskStop`. It is deliberately narrower than the channel it
 * replaces: `delegationId` is required (there is no stop-all form), the
 * button renders only while the child is running in a local session, and
 * the route rejects anything but exactly one id. Sending text to a child
 * and resuming a settled one stay model-owned (`TaskSteer` /
 * `Task(resume)`); this button never reaches them.
 */
export function SubagentStopButton({
  delegationId,
  running,
  name,
  compact = false,
}: {
  delegationId: string;
  running: boolean;
  name?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const paneSessionId = useSlotSessionId();
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const sessionId = useAppStore((state) => paneSessionId || state.activeSessionId);
  const source = useAppStore((state) =>
    state.sessions.find((session) => session.id === (paneSessionId || state.activeSessionId))?.source,
  );
  const busy = useSubagentStops((state) => (sessionId ? state.busy[sessionId] : undefined));
  const pending = useSubagentStops((state) => (sessionId ? state.pending[sessionId] : undefined));
  const stopping = pending?.includes(delegationId) ?? false;
  const stoppingRequest = busy !== undefined && busy === delegationId;
  // Settlement confirmation, while a surface for this child is mounted. The
  // store-owned expiry above covers the paths this effect cannot: every
  // surface unmounting before the child settles, and a child that never does.
  useEffect(() => {
    if (running || !sessionId || !stopping) return;
    clearSubagentStopPending(sessionId, delegationId);
  }, [running, sessionId, delegationId, stopping]);
  if (!running || !localToolsAllowed || !sessionId || source === "remote" || source === "pi-native") {
    return null;
  }

  const stop = async () => {
    // Capture the exact run this click belongs to. A late-settling stop for
    // a previous run must target that run only and must never release a
    // newer run's busy lock.
    const targetSessionId = sessionId;
    const targetDelegationId = delegationId;
    if (useSubagentStops.getState().busy[targetSessionId]) return;
    useSubagentStops.setState((state) => ({ busy: { ...state.busy, [targetSessionId]: targetDelegationId } }));
    try {
      const result = await api.stopSubagents({ sessionId: targetSessionId, delegationIds: [targetDelegationId] });
      addSubagentStopPending(targetSessionId, result.pending);
    } catch (error) {
      useAppStore.getState().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      useSubagentStops.setState((state) => {
        if (state.busy[targetSessionId] !== targetDelegationId) return state;
        const busy = { ...state.busy };
        delete busy[targetSessionId];
        return { busy };
      });
    }
  };
  // An empty/blank name (a card or dock row that resolved neither a title
  // nor a role) still gets the localized unnamed label, never "Stop ".
  const displayName = name?.trim() ? name.trim() : t("chat.subagentUnnamed");
  const label =
    stoppingRequest || stopping
      ? t("chat.stoppingSubagents")
      : t("chat.stopSubagentNamed", { name: displayName });
  // Icon-only with a tooltip, per the renderer icon-only-action policy.
  // The non-compact card slot adds `subagent-stop-button` for its 26px box;
  // the compact tab/dock slots take the shared `stop-btn` geometry alone.
  return (
    <TooltipButton
      type="button"
      className={compact ? "stop-btn" : "subagent-stop-button stop-btn"}
      tooltip={label}
      ariaLabel={label}
      disabled={busy !== undefined || stopping}
      onClick={() => void stop()}
    >
      {stoppingRequest || stopping ? <span className="tool-spinner" aria-hidden /> : <IconStop size={13} />}
    </TooltipButton>
  );
}
