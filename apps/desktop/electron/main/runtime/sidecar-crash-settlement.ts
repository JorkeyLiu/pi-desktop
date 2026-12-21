import type { AgentEventEnvelope, AgentStatus } from "@pi-desktop/shared";

/**
 * Live-execution tracking for sidecar crash settlement.
 *
 * A delegation can be executing while its root session has no active turn:
 * an approved user continuation (`agent.continueSubagent`) opens no root
 * turn, so the crash path that only walks `activeTurns` never settles it and
 * the renderer keeps the last status's `executingDelegationIds` forever
 * (ghost execution; the leaf is already dead). The runtime's own `status`
 * events are the authority for what is executing; this tracker mirrors the
 * latest authority per session so an unexpected sidecar exit can reset
 * exactly the sessions whose delegations died with the process.
 *
 * The tracker is deliberately in-memory and single-writer (main): it claims
 * nothing durable, forges no turn, and merges/deletes no worktree state —
 * unsettled delegate worktrees stay exactly as the Host left them.
 */
export type ExecutingDelegationTracker = Map<string, Set<string>>;

/**
 * Fold one envelope into the tracker. Only `status` events carry executing
 * authority, and each one replaces the session's set wholesale (an absent or
 * empty authority clears the session). Malformed frames invent nothing.
 */
export function trackExecutingDelegations(
  tracked: ExecutingDelegationTracker,
  envelope: AgentEventEnvelope,
): void {
  const sessionId = envelope?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) return;
  const event = envelope.event;
  if (event?.type !== "status") return;
  const ids = event.status?.executingDelegationIds;
  if (!Array.isArray(ids)) return;
  const valid = ids.filter((id) => typeof id === "string" && id.length > 0);
  if (valid.length === 0) tracked.delete(sessionId);
  else tracked.set(sessionId, new Set(valid));
}

/**
 * Snapshot every session with executing delegations and clear the tracker,
 * so the same deaths settle exactly once: a replacement sidecar's later
 * exit takes an empty tracker and manufactures no further resets.
 */
export function takeExecutingDelegationSessions(
  tracked: ExecutingDelegationTracker,
): string[] {
  const sessions = [...tracked.entries()]
    .filter(([, ids]) => ids.size > 0)
    .map(([sessionId]) => sessionId);
  tracked.clear();
  return sessions;
}

/**
 * The authoritative status of a session whose delegations died with the
 * sidecar: no live runtime owns any run. Mirrors the agent sidecar's own
 * no-runtime status shape (`agent.getStatus` on an unknown session).
 */
export function emptyAgentStatus(sessionId: string): AgentStatus {
  return {
    sessionId,
    isRunning: false,
    pendingToolConfirmations: 0,
    executingDelegationIds: [],
  };
}
