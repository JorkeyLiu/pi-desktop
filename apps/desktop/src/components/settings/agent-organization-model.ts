/**
 * Renderer-side organization model for the unified agents page.
 *
 * The organization is one global parent map (`child -> direct parent`),
 * stored independently of definitions and of any project view. This module
 * owns every rule the page needs around it:
 *
 * - Cycle/self-parent validation ahead of a save, so an invalid map is never
 *   sent to the host (the shared validator remains the contract).
 * - Dangling references expressed as greyed, non-error state: a child whose
 *   configured parent is absent (or disabled in the current project) keeps
 *   its map entry and renders dimmed; restoring the parent re-links it with
 *   no repair write.
 * - Delegation reachability for the current project view: a missing or
 *   disabled intermediate node blocks its whole subtree (the shared
 *   `agentOrganizationDescendants` rule), which the page shows as a hint —
 *   never as an error and never by rewriting the map.
 * - Atomic whole-map saves: edits mutate only the in-memory draft copy; one
 *   `organizationSet` call persists the entire map, and a failed save leaves
 *   the host state untouched.
 */
import {
  agentOrganizationDescendants,
  isAgentEnabled,
  validateAgentOrganization,
  type AgentDefinition,
  type AgentOrganization,
  type AgentOrganizationIssue,
} from "@pi-desktop/shared";

export type { AgentOrganizationIssue };

/** Validation issues for a draft parent map (empty array = savable). */
export function organizationIssues(
  parents: Readonly<Record<string, string>>,
): AgentOrganizationIssue[] {
  return validateAgentOrganization({ parents: { ...parents } });
}

/**
 * The agent ids currently present in the catalog under the given project
 * view, keyed by id. A disabled row is present but unavailable; an id with
 * no row at all is missing.
 */
export function agentsById(
  agents: readonly AgentDefinition[],
): Map<string, AgentDefinition> {
  const map = new Map<string, AgentDefinition>();
  for (const agent of agents) map.set(agent.id, agent);
  return map;
}

/** Whether one id resolves to an enabled definition in this view. */
export function isAvailableAgent(
  byId: ReadonlyMap<string, AgentDefinition>,
  id: string,
): boolean {
  const agent = byId.get(id);
  return agent !== undefined && isAgentEnabled(agent);
}

/**
 * Grey-state for one agent row: the agent's configured parent exists in the
 * organization but is not available in the current project view (missing or
 * disabled). Dangling is legal state, never an error; the map entry is kept.
 */
export function hasDanglingParent(
  organization: AgentOrganization,
  byId: ReadonlyMap<string, AgentDefinition>,
  agentId: string,
): boolean {
  const parentId = organization.parents[agentId];
  if (parentId === undefined) return false;
  return !isAvailableAgent(byId, parentId);
}

/**
 * Whether delegation from `callerId` can reach `targetId` in this project
 * view. A disabled intermediate blocks the subtree but the descendant stays
 * directly startable by the user — this predicate only describes the chain.
 */
export function canReachInView(
  organization: AgentOrganization,
  availableIds: readonly string[],
  callerId: string,
  targetId: string,
): boolean {
  if (callerId === targetId) return false;
  return agentOrganizationDescendants(
    organization,
    callerId,
    new Set(availableIds),
  ).includes(targetId);
}

/**
 * Apply one parent choice to a draft map without mutating the input.
 * `parentId` of `""` clears the entry (the agent becomes a root); any other
 * value sets the single direct parent. Only the one child changes — no
 * cascade, no reparenting of descendants.
 */
export function withParentChoice(
  parents: Readonly<Record<string, string>>,
  childId: string,
  parentId: string,
): Record<string, string> {
  const next = { ...parents };
  if (parentId === "") delete next[childId];
  else next[childId] = parentId;
  return next;
}

/**
 * The parent choices a picker may offer for one child: every catalog agent
 * except the child itself. Cycle-forming choices stay offered (the issue
 * list explains and blocks the save) so the user sees why, instead of the
 * option silently vanishing.
 */
export function parentChoicesFor(
  agents: readonly AgentDefinition[],
  childId: string,
): AgentDefinition[] {
  return agents.filter((agent) => agent.id !== childId);
}
