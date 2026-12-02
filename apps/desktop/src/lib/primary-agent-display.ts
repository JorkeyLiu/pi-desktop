import {
  BUILTIN_PRIMARY_AGENT_ID,
  BUILTIN_PRIMARY_AGENT_PROMPT,
  availablePrimaryAgents,
  normalizeAgentId,
  resolvePrimaryAgentFromCatalog,
  type PrimaryAgentDefinition,
  type PrimaryAgentResolution,
  type PrimaryAgentScopeQuery,
} from "@pi-desktop/shared";

/**
 * The name a primary Agent shows. The builtin row is one product identity
 * whose visible name is localized by the renderer; a user definition keeps the
 * name it was given, at every scope — including a user file that shadows the
 * builtin id.
 */
export function primaryAgentDisplayName(
  agent: Pick<PrimaryAgentDefinition, "id" | "name" | "scope">,
  t: (key: string) => string,
): string {
  return agent.scope === "builtin"
    ? t("primaryAgent.builtinName")
    : agent.name?.trim() || agent.id;
}

/**
 * The launch-time resolution for a stored id, or `undefined` while the catalog
 * read has not answered. The policy itself stays in the shared resolver: this
 * only guards the pending state so a surface does not announce a fallback it
 * has not verified.
 */
function resolvedCatalogAgent(
  agentId: string | null | undefined,
  agents: readonly PrimaryAgentDefinition[] | undefined,
): PrimaryAgentResolution | undefined {
  if (!agents) return undefined;
  return resolvePrimaryAgentFromCatalog(
    { agents: agents.slice(), diagnostics: [] },
    normalizeAgentId(agentId),
  );
}

/**
 * Effective primary Agent identity for a stored id: what the session will
 * actually run.
 *
 * - A pending catalog read answers nothing: only the builtin id is known, so
 *   every other id stays as stored.
 * - Once a catalog answered, a missing, removed, or switched-off definition is
 *   not an active persona, and the builtin default is the effective identity.
 *   A definition that owns the id answers as itself: a custom `agent`
 *   definition, or a user file that shadows the builtin `default`.
 */
export function primaryAgentEffectiveId(
  agentId: string | null | undefined,
  agents: readonly PrimaryAgentDefinition[] | undefined,
): string {
  return resolvedCatalogAgent(agentId, agents)?.agentId ?? normalizeAgentId(agentId);
}

/**
 * One display resolution rule for a stored Agent id: the label names the
 * definition that actually supplies the persona, so it agrees with the launch
 * instead of naming an id the runtime fell back from. A fallback shows the
 * builtin default's localized name even when a switched-off user file still
 * owns the stored id. A user definition keeps its own name at every scope, and
 * `agent` is an ordinary id, never the type word. Rendering never writes
 * memory.
 */
export function primaryAgentDisplayLabel(
  agentId: string | null | undefined,
  agents: readonly PrimaryAgentDefinition[] | undefined,
  t: (key: string) => string,
): string {
  const resolution = resolvedCatalogAgent(agentId, agents);
  if (!resolution) {
    const id = normalizeAgentId(agentId);
    return id === BUILTIN_PRIMARY_AGENT_ID ? t("primaryAgent.builtinName") : id;
  }
  if (resolution.fallbackReason) return t("primaryAgent.builtinName");
  const agent = agents?.find((candidate) => candidate.id === resolution.agentId);
  return agent ? primaryAgentDisplayName(agent, t) : t("primaryAgent.builtinName");
}

/**
 * The builtin row a picker stands in for when the launch resolves the builtin
 * persona but the catalog has no available definition under that id.
 *
 * It carries no `name` and no description: the `builtin` scope already makes
 * every surface paint the localized Default, so this row cannot drift from the
 * catalog's own builtin row or invent copy. The persona text is the shared
 * constant the launch itself would run.
 */
function builtinFallbackDefinition(): PrimaryAgentDefinition {
  return {
    id: BUILTIN_PRIMARY_AGENT_ID,
    description: "",
    prompt: BUILTIN_PRIMARY_AGENT_PROMPT,
    scope: "builtin",
    enabled: true,
  };
}

/**
 * The rows a picker may offer for one stored id: the definitions the catalog
 * offers as active personas, plus the builtin fallback row when the resolved
 * identity has none.
 *
 * A user file that shadows `default` and is switched off replaces the builtin
 * catalog row rather than sitting beside it, so the catalog answers no
 * available `default` definition even though every such stored id now runs the
 * builtin persona. Without the appended row a picker paints the localized
 * Default chip and checks nothing at all, and the user cannot pick the identity
 * the session actually runs. The row is appended only when an answered catalog
 * resolved the builtin id and no available definition owns it: a pending read
 * asserts nothing, and an enabled user file under `default` keeps its own row
 * and its own name.
 */
export function primaryAgentSelectableAgents(
  agentId: string | null | undefined,
  agents: readonly PrimaryAgentDefinition[] | undefined,
): PrimaryAgentDefinition[] {
  const available = availablePrimaryAgents({
    agents: [...(agents ?? [])],
    diagnostics: [],
  });
  const resolution = resolvedCatalogAgent(agentId, agents);
  if (!resolution || resolution.agentId !== BUILTIN_PRIMARY_AGENT_ID) return available;
  if (available.some((agent) => agent.id === BUILTIN_PRIMARY_AGENT_ID)) return available;
  return [...available, builtinFallbackDefinition()];
}

/**
 * Catalog scope for one session's Agent identity. Always explicit: a session
 * that has no project resolves globally instead of inheriting whichever
 * project happens to be open, and a caller never caches the answer across
 * sessions.
 */
export function primaryAgentCatalogScope(
  projectPath: string | null | undefined,
): PrimaryAgentScopeQuery {
  return { projectPath: projectPath?.trim() || null };
}
