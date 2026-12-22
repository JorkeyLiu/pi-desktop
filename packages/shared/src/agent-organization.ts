/**
 * Organization topology over the independent parent map: registration
 * validation (invalid ids, self-parent, cycles; dangling references to
 * missing agents are legal) and availability-reachable descendant queries.
 * Traversal never penetrates a missing/disabled intermediate node and is
 * cycle-safe even for an invalid organization.
 */
import { isValidAgentId } from "./agent-tools.js";
import type { AgentOrganization } from "./agent-definition-types.js";

export type AgentOrganizationIssueKind =
  | "invalid-id"
  | "invalid-parent-id"
  | "self-parent"
  | "cycle";

export type AgentOrganizationIssue = {
  kind: AgentOrganizationIssueKind;
  agentId: string;
  parentId?: string;
  /** The cycle path, first node repeated at the end, when `kind` is `cycle`. */
  cycle?: string[];
  message: string;
};

/**
 * Validate an organization over every mapped id, present or not: ids must
 * be valid agent ids, no agent is its own parent, and the parent graph is
 * acyclic. Dangling references to missing agents are legal and not
 * reported. Issues are sorted deterministically (kind, then agentId).
 */
export function validateAgentOrganization(
  organization: AgentOrganization,
): AgentOrganizationIssue[] {
  const issues: AgentOrganizationIssue[] = [];
  const parents = organization.parents;
  for (const childId of Object.keys(parents).sort()) {
    const parentId = parents[childId];
    if (!isValidAgentId(childId)) {
      issues.push({
        kind: "invalid-id",
        agentId: childId,
        message: `organization child id "${childId}" is not a valid agent id`,
      });
    }
    if (!isValidAgentId(parentId)) {
      issues.push({
        kind: "invalid-parent-id",
        agentId: childId,
        parentId,
        message: `organization parent "${parentId}" for "${childId}" is not a valid agent id`,
      });
    } else if (childId === parentId && isValidAgentId(childId)) {
      issues.push({
        kind: "self-parent",
        agentId: childId,
        parentId,
        message: `agent "${childId}" cannot be its own parent`,
      });
    }
  }
  issues.push(...findOrganizationCycles(parents));
  issues.sort((a, b) =>
    a.kind === b.kind
      ? a.agentId.localeCompare(b.agentId)
      : a.kind.localeCompare(b.kind),
  );
  return issues;
}

function findOrganizationCycles(
  parents: Record<string, string>,
): AgentOrganizationIssue[] {
  const issues: AgentOrganizationIssue[] = [];
  const reported = new Set<string>();
  const nodes = new Set<string>([...Object.keys(parents), ...Object.values(parents)]);
  for (const start of [...nodes].sort()) {
    const path: string[] = [];
    const position = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && parents[current] !== undefined) {
      const seenAt = position.get(current);
      if (seenAt !== undefined) {
        const cycle = [...path.slice(seenAt), current];
        const key = [...new Set(cycle)].sort().join("\0");
        if (!reported.has(key) && cycle.length > 2) {
          reported.add(key);
          issues.push({
            kind: "cycle",
            agentId: [...new Set(cycle)].sort()[0],
            cycle,
            message: `organization cycle: ${cycle.join(" -> ")}`,
          });
        }
        break;
      }
      position.set(current, path.length);
      path.push(current);
      current = parents[current];
    }
  }
  return issues;
}

export function isValidAgentOrganization(organization: AgentOrganization): boolean {
  return validateAgentOrganization(organization).length === 0;
}

/** Direct children of one parent in the full mapped organization, sorted. */
export function agentOrganizationChildren(
  organization: AgentOrganization,
  parentId: string,
): string[] {
  return Object.entries(organization.parents)
    .filter(([, parent]) => parent === parentId)
    .map(([child]) => child)
    .sort();
}

/**
 * Strict descendants of `ancestorId` that are reachable in the current
 * project: every node on the path, the ancestor's child included, must be
 * in `availableAgentIds` (the project's enabled-and-present ids). A
 * missing or disabled intermediate node blocks its whole subtree; the
 * user can still start those agents directly. Without an availability set,
 * every mapped id counts as present. The caller itself is never included,
 * and traversal is cycle-safe even for an invalid organization.
 */
export function agentOrganizationDescendants(
  organization: AgentOrganization,
  ancestorId: string,
  availableAgentIds?: ReadonlySet<string> | readonly string[],
): string[] {
  const available = availableAgentIds
    ? new Set(availableAgentIds)
    : new Set([
        ...Object.keys(organization.parents),
        ...Object.values(organization.parents),
      ]);
  const descendants: string[] = [];
  const visited = new Set<string>([ancestorId]);
  let frontier = [ancestorId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      for (const childId of agentOrganizationChildren(organization, parentId)) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        if (!available.has(childId)) continue;
        descendants.push(childId);
        next.push(childId);
      }
    }
    frontier = next;
  }
  return descendants;
}

/**
 * Whether `callerId` may delegate to `targetId` under the organization in
 * the current project: the target must be a strict, availability-reachable
 * descendant. This is the runtime's admission predicate; the user starting
 * any enabled agent directly is not governed by it.
 */
export function canAgentDelegateTo(
  organization: AgentOrganization,
  callerId: string,
  targetId: string,
  availableAgentIds?: ReadonlySet<string> | readonly string[],
): boolean {
  if (callerId === targetId) return false;
  return agentOrganizationDescendants(organization, callerId, availableAgentIds).includes(
    targetId,
  );
}
