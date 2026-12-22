// Shared fixture builders for the headless, lower-level agent E2E scripts
// under the ADR 0354 unified contract (`AgentDefinition` / `AgentCatalog`).
//
// These are fixture-defined agents injected through launch seams — they are
// NOT Product E2E. The product-level suite
// (scripts/e2e-agent-organization-product.mjs, owned separately) creates
// agents through the user interface instead. Nothing here reads or writes
// real user agent documents.
//
// Unified semantics mirrored here (packages/shared agent-definition*):
// - identity is the declared `id`; `name` is display-only;
// - `tools` is `"*"` | explicit ordinary-tool list | `[]` (never selects
//   delegation or position-exclusive tools, and there is no inherit token);
// - definitions carry NO permission / canDelegate / inheritTools / depth
//   fields; delegation candidacy derives from the separate single-parent
//   organization forest (`parents`: childId -> parentId);
// - permission is the environment's effective session value only.

export const FIXTURE_ROOT_AGENT = {
  id: "default",
  name: "Default",
  description: "The fixture root agent.",
  prompt: "You are the fixture root agent. Delegate separable work and synthesize reports.",
  tools: "*",
  scope: "builtin",
};

const RETIRED_DEFINITION_KEYS = ["permission", "canDelegate", "inheritTools", "availability", "parent"];

/** True when no definition carries a retired pre-0354 field. */
export function hasOnlyUnifiedDefinitionFields(agents) {
  return (agents ?? []).every(
    (agent) => agent && typeof agent.id === "string" && agent.id.length > 0
      && !RETIRED_DEFINITION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(agent, key)),
  );
}

/**
 * Build an `AgentCatalog` fixture. The builtin root row is prepended unless
 * `agents` already declares its own `default` row; `parents` is the
 * organization forest (childId -> parentId; roots are absent keys).
 */
export function fixtureAgentCatalog(agents, parents = {}, options = {}) {
  const rows = [...(agents ?? [])];
  const root = options.root ?? FIXTURE_ROOT_AGENT;
  if (root && !rows.some((agent) => agent.id === root.id)) rows.unshift(root);
  return { agents: rows, organization: { parents: { ...parents } }, diagnostics: [] };
}

/**
 * Availability-reachable strict descendants of `ancestorId` in the current
 * project: every node on the path must be present and enabled; a missing or
 * disabled intermediate node blocks its whole subtree (mirrors the shared
 * `agentOrganizationDescendants` over the available-id set).
 */
export function fixtureDescendants(catalog, ancestorId) {
  const available = new Set(
    (catalog?.agents ?? []).filter((agent) => agent.enabled !== false).map((agent) => agent.id),
  );
  const parents = catalog?.organization?.parents ?? {};
  const childrenByParent = new Map();
  for (const [childId, parentId] of Object.entries(parents)) {
    const list = childrenByParent.get(parentId) ?? [];
    list.push(childId);
    childrenByParent.set(parentId, list);
  }
  const descendants = [];
  const visited = new Set([ancestorId]);
  let frontier = [ancestorId];
  while (frontier.length > 0) {
    const next = [];
    for (const parentId of frontier) {
      for (const childId of childrenByParent.get(parentId) ?? []) {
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
 * Launch fields for a root session: ONLY the canonical root
 * `agentDefinition` plus the full unified `agentCatalog` (ADR 0354).
 * The legacy `subagents` projection / `agentId` echo were removed when
 * the shared legacy schemas were deleted; there is exactly one launch
 * shape now, so a fixture cannot mask a missing catalog consumer.
 */
export function runtimeAgentFields(catalog, rootId = "default") {
  const root = (catalog?.agents ?? []).find((agent) => agent.id === rootId) ?? FIXTURE_ROOT_AGENT;
  return {
    agentDefinition: root,
    agentCatalog: catalog,
  };
}
