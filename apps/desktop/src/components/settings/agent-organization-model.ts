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

/** One node in the organization forest rendered by the drag-and-drop tree. */
export type OrganizationTreeNode = {
  agent: AgentDefinition;
  children: OrganizationTreeNode[];
  /** Configured parent is absent or disabled in the current project view. */
  dangling: boolean;
  /** Node belongs to a cycle in the current draft parent map. */
  inCycle: boolean;
};

/**
 * Whether `ancestorId` is a strict ancestor of `candidateId` in `parents`.
 * Cycle-safe: stops if a loop is encountered before reaching a root.
 */
export function isAncestorInOrganization(
  parents: Readonly<Record<string, string>>,
  ancestorId: string,
  candidateId: string,
): boolean {
  const seen = new Set<string>([candidateId]);
  let current = parents[candidateId];
  while (current !== undefined) {
    if (current === ancestorId) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = parents[current];
  }
  return false;
}

/**
 * Whether dragging `sourceId` onto `targetId` (or `""` for root) is a valid
 * reparent move that cannot introduce a self-parent or cycle.
 */
export function canDropAgentOn(
  parents: Readonly<Record<string, string>>,
  sourceId: string,
  targetId: string,
): boolean {
  if (!sourceId) return false;
  if (targetId === "") return Boolean(parents[sourceId]);
  if (sourceId === targetId) return false;
  return !isAncestorInOrganization(parents, sourceId, targetId);
}

/**
 * Build a deterministic, cycle-safe forest from the catalog and parent map.
 * - Dangling children whose parent is missing from `agents` appear at root
 *   level (marked `dangling`) so they remain visible and draggable.
 * - Children whose parent is present but disabled stay nested under that
 *   parent (marked `dangling`) so the stored hierarchy remains legible.
 * - Nodes trapped in a draft cycle are promoted deterministically and marked
 *   `inCycle` so rendering always terminates and every agent stays visible.
 */
export function buildOrganizationTree(
  agents: readonly AgentDefinition[],
  parents: Readonly<Record<string, string>>,
): { roots: OrganizationTreeNode[]; phantomChildIds: string[] } {
  const byId = agentsById(agents);
  const childrenByParent = new Map<string, AgentDefinition[]>();
  const rootAgents: AgentDefinition[] = [];
  const cycleIds = new Set<string>();

  for (const issue of organizationIssues(parents)) {
    if (issue.kind === "self-parent") cycleIds.add(issue.agentId);
    if (issue.kind === "cycle" && issue.cycle) {
      for (const id of issue.cycle) cycleIds.add(id);
    }
  }

  for (const agent of agents) {
    const parentId = parents[agent.id];
    if (!parentId || !byId.has(parentId)) {
      rootAgents.push(agent);
    } else {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(agent);
      childrenByParent.set(parentId, list);
    }
  }

  const visited = new Set<string>();

  const buildNode = (agent: AgentDefinition): OrganizationTreeNode => {
    visited.add(agent.id);
    const parentId = parents[agent.id];
    const dangling =
      parentId !== undefined && !isAvailableAgent(byId, parentId);
    const children = (childrenByParent.get(agent.id) ?? [])
      .filter((child) => !visited.has(child.id))
      .map((child) => buildNode(child));
    return {
      agent,
      children,
      dangling,
      inCycle: cycleIds.has(agent.id),
    };
  };

  const roots: OrganizationTreeNode[] = rootAgents.map((agent) => buildNode(agent));

  // Any node still unvisited belongs to a disconnected cycle in the draft.
  for (const agent of agents) {
    if (!visited.has(agent.id)) {
      roots.push(buildNode(agent));
    }
  }

  const phantomChildIds = Object.keys(parents).filter((id) => !byId.has(id));
  return { roots, phantomChildIds };
}
