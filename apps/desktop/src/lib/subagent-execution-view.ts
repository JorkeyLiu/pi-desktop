import type { AgentStatus } from "@pi-desktop/shared";
import type { SubagentOutcome } from "./subagent-topology";

/**
 * The one derived execution view every subagent surface reads.
 *
 * `AgentStatus.executingDelegationIds` is the runtime's live authority:
 * `undefined` means the status source reported nothing (legacy/native —
 * unknown, snapshot behaviour stands), while a present array — including
 * the authoritative empty array — means the owning process is executing
 * exactly those delegations right now. A persisted `running` Task marker
 * can never override a known set, and a delegation the runtime names
 * executing is running even when its parent turn (or its snapshot) reads
 * settled. Resolution is per delegation id, never per chain: an ancestor
 * of a running leaf does not become running itself.
 */
export type ExecutingDelegationAuthority =
  | ReadonlySet<string>
  | readonly string[]
  | undefined;

export function executingAuthorityFromStatus(
  status: AgentStatus | undefined,
): ReadonlySet<string> | undefined {
  const ids = status?.executingDelegationIds;
  return ids === undefined ? undefined : new Set(ids);
}

function authorityHas(
  authority: Exclude<ExecutingDelegationAuthority, undefined>,
  delegationId: string,
): boolean {
  if (Array.isArray(authority)) return authority.includes(delegationId);
  return (authority as ReadonlySet<string>).has(delegationId);
}

/** Whether the runtime authority affirmatively names this delegation executing. */
export function delegationIsExecuting(
  delegationId: string,
  authority: ExecutingDelegationAuthority,
): boolean {
  if (!delegationId || authority === undefined) return false;
  return authorityHas(authority, delegationId);
}

/**
 * Resolve one delegation's snapshot outcome against the live authority.
 * Unknown authority preserves the snapshot; a known set forces `running`
 * for named ids and demotes a stale `running` marker to `aborted` for ids
 * it does not name. Settled snapshots keep their true outcome either way.
 */
export function resolveDelegationOutcome(
  outcome: SubagentOutcome,
  delegationId: string,
  authority: ExecutingDelegationAuthority,
): SubagentOutcome {
  if (!delegationId || authority === undefined) return outcome;
  if (authorityHas(authority, delegationId)) return "running";
  return outcome === "running" ? "aborted" : outcome;
}
