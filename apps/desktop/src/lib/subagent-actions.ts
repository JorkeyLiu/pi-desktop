import type { SubagentOutcome } from "./subagent-topology";

/**
 * Pure transcript helpers for user-origin `Task` rows (no React, no IPC).
 *
 * A direct user continuation of a delegate was retired: a child's conversation
 * transcripts written by earlier app versions still carry the marker such a
 * continuation wrote, so the renderer keeps recognizing it and renders the row
 * as history instead of a parent `Task` call.
 */

/**
 * Whether a recorded `Task` row is a user-origin continuation marker: an
 * earlier app version sent that continuation directly from the delegate tab
 * (`toolArgs.source === "user"` with a `resume` target).
 *
 * This is input provenance, not ownership. The child it started is an ordinary
 * child of its session: it appears in status, TaskList, TaskWait and result
 * history like any other run. Historical rows may carry a retired
 * `details.delivery` field; it is ignored.
 */
export function isUserOriginTaskMarker(input: { toolArgs?: unknown }): boolean {
  const args = input.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const record = args as { source?: unknown; resume?: unknown };
  return (
    record.source === "user" &&
    typeof record.resume === "string" &&
    record.resume.trim().length > 0
  );
}

/** Pure child-action model (no React, no IPC): continuability + safe identity capture. */

export function isSubagentRunning(outcome: SubagentOutcome | string | null | undefined): boolean {
  return outcome === "running";
}

/** Settled means the child loop ended; every settled instance can continue. */
export function isSubagentSettled(outcome: SubagentOutcome | string | null | undefined): boolean {
  return outcome !== undefined && outcome !== null && outcome !== "running";
}

export type SubagentSteerBlock = "read-only" | "unavailable";

export type SubagentSteerGate = {
  readOnlySession: boolean;
  canSteerParent: boolean;
  /** The delegate itself is live (the unified execution view), not the parent session flag. */
  running: boolean;
};

/**
 * Disabled-matrix for the child composer: one pure gate so the
 * permission / remote / liveness matrix is executable without React.
 * Returns null when steering is allowed, otherwise the stable block reason.
 */
export function subagentSteerBlockedReason(gate: SubagentSteerGate): SubagentSteerBlock | null {
  if (gate.readOnlySession) return "read-only";
  if (!gate.canSteerParent) return "unavailable";
  if (!gate.running) return "unavailable";
  return null;
}

export type CapturedSteerIdentity =
  | { ok: true; sessionId: string; turnId?: string }
  | { ok: false; reason: SubagentSteerBlock };

export function captureSteerIdentity(input: {
  sessionId?: string;
  turnId?: string;
  source?: string;
  sessionStartsWithRemote?: boolean;
  sessionStartsWithNative?: boolean;
  canSteer: boolean;
}): CapturedSteerIdentity {
  const sessionId = input.sessionId;
  const turnId = input.turnId;
  if (!sessionId) return { ok: false, reason: "unavailable" };
  if (
    input.source === "remote" ||
    input.source === "pi-native" ||
    input.sessionStartsWithRemote ||
    input.sessionStartsWithNative
  ) {
    return { ok: false, reason: "read-only" };
  }
  if (!input.canSteer) return { ok: false, reason: "unavailable" };
  return turnId ? { ok: true, sessionId, turnId } : { ok: true, sessionId };
}

/**
 * Whether the settled delegate can continue directly. Every instantiated
 * settled child continues regardless of how it ended; a call with no
 * backend instance has no child to continue.
 */
export function canContinueSubagent(
  outcome: SubagentOutcome | string | null | undefined,
  hasInstance: boolean,
): boolean {
  if (!hasInstance) return false;
  return isSubagentSettled(outcome);
}

export function shouldShowSubagentContinue(input: {
  outcome: SubagentOutcome | string | null | undefined;
  hasInstance: boolean;
  canPromptParent: boolean;
  readOnlySession: boolean;
}): boolean {
  if (!input.canPromptParent || input.readOnlySession) return false;
  return canContinueSubagent(input.outcome, input.hasInstance);
}

export type CapturedContinueIdentity =
  | { ok: true; sessionId: string; turnId?: string }
  | { ok: false; reason: SubagentSteerBlock };

/**
 * Capture continue identity before the await: the session is pinned, and
 * the parent turn travels only when it is live. An idle parent omits
 * `expectedTurnId`; a read-only session or a session without prompt rights
 * is rejected before any IPC leaves the renderer.
 */
export function captureContinueIdentity(input: {
  sessionId?: string;
  turnId?: string;
  source?: string;
  sessionStartsWithRemote?: boolean;
  sessionStartsWithNative?: boolean;
  canPrompt: boolean;
}): CapturedContinueIdentity {
  const sessionId = input.sessionId;
  if (!sessionId) return { ok: false, reason: "unavailable" };
  if (
    input.source === "remote" ||
    input.source === "pi-native" ||
    input.sessionStartsWithRemote ||
    input.sessionStartsWithNative
  ) {
    return { ok: false, reason: "read-only" };
  }
  if (!input.canPrompt) return { ok: false, reason: "unavailable" };
  const turnId = input.turnId?.trim() ? input.turnId : undefined;
  return turnId ? { ok: true, sessionId, turnId } : { ok: true, sessionId };
}

/**
 * Whether a steer/follow-up draft may be cleared after the send await.
 * Only on success, only while the composer still belongs to the session it
 * sent to, and only while it still holds exactly the text that was sent.
 * The chain target may legitimately move to the delegation this send
 * itself opened; a target moved by something else keeps the text.
 */
export function shouldClearSteerDraft(input: {
  sendSucceeded: boolean;
  capturedSessionId?: string;
  currentSessionId?: string;
  capturedDelegationId: string;
  currentDelegationId: string;
  sendDelegationId?: string;
  draftUnchanged: boolean;
}): boolean {
  if (!input.sendSucceeded) return false;
  if (!input.capturedSessionId || input.currentSessionId !== input.capturedSessionId) {
    return false;
  }
  if (!input.draftUnchanged) return false;
  if (input.currentDelegationId === input.capturedDelegationId) return true;
  return !!input.sendDelegationId && input.currentDelegationId === input.sendDelegationId;
}
