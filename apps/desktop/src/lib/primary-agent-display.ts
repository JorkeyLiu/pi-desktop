import {
  BUILTIN_PRIMARY_AGENT_ID,
  normalizeAgentId,
  type PrimaryAgentDefinition,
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
 * One display resolution rule for a stored Agent id: the catalog row with that
 * exact id answers it, so a user file that shadows the builtin id shows the
 * user's name. There is no alias, display-name, or file-name fallback. An id
 * the catalog does not answer stays explicit instead of borrowing another
 * identity; the builtin id may show its localized name before or without a
 * catalog. Rendering never writes memory.
 */
export function primaryAgentDisplayLabel(
  agentId: string | null | undefined,
  agents: readonly PrimaryAgentDefinition[] | undefined,
  t: (key: string) => string,
): string {
  const id = normalizeAgentId(agentId);
  const agent = agents?.find((candidate) => candidate.id === id);
  if (agent) return primaryAgentDisplayName(agent, t);
  return id === BUILTIN_PRIMARY_AGENT_ID ? t("primaryAgent.builtinName") : id;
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
