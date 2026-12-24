import {
  BUILTIN_DEFAULT_AGENT,
  BUILTIN_DEFAULT_AGENT_ID,
  BUILTIN_GENERAL_AGENT_ID,
  availableAgents,
  normalizeAgentId,
  resolveAgentLaunch,
  type AgentDefinition,
  type AgentScopeQuery,
} from "@pi-desktop/shared";

/**
 * Display rules for the one unified agent catalog.
 *
 * Builtin rows are product identities whose visible names are localized by
 * the renderer (`default` and `general`); a user definition keeps the name it
 * was given, at every scope — including a user file that shadows a builtin id.
 * Availability is the only listing rule: any enabled agent may be started
 * directly, and organization never filters this list.
 */
export function agentDisplayName(
  agent: Pick<AgentDefinition, "id" | "name" | "scope">,
  t: (key: string) => string,
): string {
  if (agent.scope === "builtin") {
    if (agent.id === BUILTIN_DEFAULT_AGENT_ID) return t("primaryAgent.builtinName");
    if (agent.id === BUILTIN_GENERAL_AGENT_ID) return t("primaryAgent.builtinGeneralName");
  }
  return agent.name?.trim() || agent.id;
}

/**
 * The launch-time resolution for a stored id, or `undefined` while the catalog
 * read has not answered. The policy itself stays in the shared resolver: this
 * only guards the pending state so a surface does not announce a fallback it
 * has not verified.
 */
function resolvedCatalogAgent(
  agentId: string | null | undefined,
  agents: readonly AgentDefinition[] | undefined,
): ReturnType<typeof resolveAgentLaunch> | undefined {
  if (!agents) return undefined;
  return resolveAgentLaunch({ agents: agents.slice() }, normalizeAgentId(agentId));
}

/**
 * Effective agent identity for a stored id: what the session will actually
 * run. A pending catalog read answers nothing: only the builtin id is known,
 * so every other id stays as stored. Once a catalog answered, a missing,
 * removed, or switched-off definition is not an active persona, and the
 * builtin default is the effective identity.
 */
export function agentEffectiveId(
  agentId: string | null | undefined,
  agents: readonly AgentDefinition[] | undefined,
): string {
  return resolvedCatalogAgent(agentId, agents)?.agentId ?? normalizeAgentId(agentId);
}

/**
 * One display resolution rule for a stored agent id: the label names the
 * definition that actually supplies the persona, so it agrees with the launch
 * instead of naming an id the runtime fell back from. A fallback shows the
 * builtin default's localized name even when a switched-off user file still
 * owns the stored id. Rendering never writes memory.
 */
export function agentDisplayLabel(
  agentId: string | null | undefined,
  agents: readonly AgentDefinition[] | undefined,
  t: (key: string) => string,
): string {
  const resolution = resolvedCatalogAgent(agentId, agents);
  if (!resolution) {
    const id = normalizeAgentId(agentId);
    return id === BUILTIN_DEFAULT_AGENT_ID ? t("primaryAgent.builtinName") : id;
  }
  if (resolution.fallbackReason) return t("primaryAgent.builtinName");
  const agent = agents?.find((candidate) => candidate.id === resolution.agentId);
  return agent ? agentDisplayName(agent, t) : t("primaryAgent.builtinName");
}

/**
 * The rows a picker may offer for one stored id: every enabled definition,
 * plus the builtin fallback row when the resolved identity has no available
 * definition under the builtin id (a switched-off user file shadowing
 * `default` replaces the catalog's builtin row rather than sitting beside
 * it). The fallback row carries no name or description: the `builtin` scope
 * already makes every surface paint the localized Default.
 */
export function agentSelectableAgents(
  agentId: string | null | undefined,
  agents: readonly AgentDefinition[] | undefined,
): AgentDefinition[] {
  const available = availableAgents({ agents: [...(agents ?? [])] });
  const resolution = resolvedCatalogAgent(agentId, agents);
  if (!resolution || resolution.agentId !== BUILTIN_DEFAULT_AGENT_ID) return available;
  if (available.some((agent) => agent.id === BUILTIN_DEFAULT_AGENT_ID)) return available;
  return [...available, BUILTIN_DEFAULT_AGENT];
}

/**
 * Catalog scope for one session's agent identity. Always explicit: a session
 * that has no project resolves globally instead of inheriting whichever
 * project happens to be open, and a caller never caches the answer across
 * sessions.
 */
export function agentCatalogScope(
  projectPath: string | null | undefined,
): AgentScopeQuery {
  return { projectPath: projectPath?.trim() || null };
}

/**
 * Model/thinking to send when the user switches the directly-operated agent
 * in the composer. Priority: the user's explicit in-session choice > the
 * agent's stored default > environment fallback. For the agent the user is
 * directly operating it applies the agent's stored pin/thinking when present
 * and otherwise keeps the current session values unchanged. This never
 * decides a delegate child's model — that stays with the launch/host side.
 *
 * `modelSelectionSource` rides beside providerId/modelId so the host does not
 * have to guess provenance: `"agent"` only when the agent's own pin supplies
 * the binding being sent, and absent (automatic) when the current session
 * values are kept untouched — keeping them must never be re-labelled as an
 * explicit user pick.
 */
export function agentSwitchModelConfig(
  agent: Pick<AgentDefinition, "model" | "thinkingLevel">,
  current: { providerId?: string; modelId?: string; thinkingLevel?: string },
): {
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string | undefined;
  modelSelectionSource?: "agent";
} {
  const pinApplied = Boolean(agent.model?.providerId && agent.model?.modelId);
  return {
    providerId: agent.model?.providerId ?? current.providerId,
    modelId: agent.model?.modelId ?? current.modelId,
    thinkingLevel:
      agent.thinkingLevel && agent.thinkingLevel !== "omit"
        ? agent.thinkingLevel
        : current.thinkingLevel,
    ...(pinApplied ? { modelSelectionSource: "agent" as const } : {}),
  };
}
