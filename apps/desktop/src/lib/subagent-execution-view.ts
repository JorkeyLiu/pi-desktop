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
 * executing is running even when its parent turn reads settled or its
 * outcome was only inferred (`aborted` reconstructed from a dead turn,
 * a streaming answer's fallback) — but never over an explicit recorded
 * terminal status for the same dispatch id. The one precedence rule,
 * applied identically by every surface, is:
 *
 *   explicit recorded terminal Task/lifecycle status
 *     > known executing membership
 *     > inferred turn/snapshot fallback.
 *
 * Resolution is per delegation id, never per chain: an ancestor of a
 * running leaf does not become running itself.
 */
export type ExecutingDelegationAuthority =
  | ReadonlySet<string>
  | readonly string[]
  | undefined;

export function executingAuthorityFromIds(
  ids: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  return ids === undefined ? undefined : new Set(ids);
}

export function executingAuthorityFromStatus(
  status: AgentStatus | undefined,
): ReadonlySet<string> | undefined {
  return executingAuthorityFromIds(status?.executingDelegationIds);
}

/**
 * Ids whose executing membership differs between two authorities.
 * `undefined` when either side is unknown: membership is then not
 * decidable per id, so every delegation id must be treated as affected.
 * An empty set means the authorities are value-equal.
 */
export function executingAuthorityDelta(
  left: ExecutingDelegationAuthority,
  right: ExecutingDelegationAuthority,
): ReadonlySet<string> | undefined {
  if (left === undefined || right === undefined) return undefined;
  const leftSet = authorityToSet(left);
  const rightSet = authorityToSet(right);
  const delta = new Set<string>();
  for (const id of leftSet) if (!rightSet.has(id)) delta.add(id);
  for (const id of rightSet) if (!leftSet.has(id)) delta.add(id);
  return delta;
}

/** Value equality for two known/unknown authorities (`undefined` is unknown). */
function authorityToSet(
  authority: Exclude<ExecutingDelegationAuthority, undefined>,
): ReadonlySet<string> {
  return Array.isArray(authority)
    ? new Set<string>(authority)
    : (authority as ReadonlySet<string>);
}

export function sameExecutingAuthority(
  left: ExecutingDelegationAuthority,
  right: ExecutingDelegationAuthority,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const leftSet = authorityToSet(left);
  const rightSet = authorityToSet(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const id of leftSet) if (!rightSet.has(id)) return false;
  return true;
}

/**
 * Keep the previous authority reference when a fresh status frame names the
 * same executing set, so one subscription at the transcript root does not
 * re-derive every turn's statuses on an unchanged set.
 */
export function reuseExecutingAuthority(
  previous: ReadonlySet<string> | undefined,
  next: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  return sameExecutingAuthority(previous, next) ? previous : next;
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
 * Resolve one delegation's outcome by the one precedence rule:
 *
 * 1. An explicit recorded terminal status for the same dispatch id
 *    (`explicitTerminalOutcome`, from the Task payload or a lifecycle
 *    row — never a reconstruction) always wins, even when a transient
 *    authority frame still names the id executing.
 * 2. Otherwise a known authority decides: named ids run (including
 *    while the parent answer streams or the snapshot only reads settled
 *    by inference), unnamed `running` snapshots demote to `aborted`.
 * 3. Unknown authority (`undefined`) preserves the snapshot fallback.
 */
export function resolveDelegationOutcome(
  outcome: SubagentOutcome,
  delegationId: string,
  authority: ExecutingDelegationAuthority,
  explicitTerminalOutcome?: SubagentOutcome,
): SubagentOutcome {
  if (explicitTerminalOutcome && explicitTerminalOutcome !== "running") {
    return explicitTerminalOutcome;
  }
  if (!delegationId || authority === undefined) return outcome;
  if (authorityHas(authority, delegationId)) return "running";
  return outcome === "running" ? "aborted" : outcome;
}
