/**
 * Renderer-side query and provenance rules for unified agent capability rows.
 * The transport shape comes from `@pi-desktop/shared`; this module only
 * decides which scope a row writes and how a local optimistic toggle should
 * be labelled until the host reload confirms it.
 *
 * Enablement mirrors the former primary seam for every agent row: a global
 * row toggles the global default without a project, and only this project's
 * override when a project context is selected; a project row toggles its own
 * record. Organization is never touched here — a project view that disables
 * an intermediate agent blocks delegation through it but cannot damage the
 * stored parent map.
 */
import type {
  AgentDefinition,
  AgentEnabledQuery,
} from "@pi-desktop/shared";

export type AgentRowLevel = "global" | "project";

/**
 * A global row without a project context toggles the global default. In a
 * project context it toggles only that project's override; a project row
 * always carries its owning project. This mirrors the skills page's scope rule.
 */
export function agentEnabledQuery(
  level: AgentRowLevel,
  projectPath: string | null,
): AgentEnabledQuery {
  if (level === "project" && projectPath) return { level, projectPath };
  if (level === "global" && projectPath) return { level, projectPath };
  return { level };
}

/** Presence of a stored override decides this, never boolean equality. */
export function isAgentOverridden(agent: AgentDefinition): boolean {
  return agent.enabledSource === "override";
}

/**
 * The host prunes a project override when it becomes equal to the global
 * default. Applying the same rule locally keeps the badge honest during the
 * optimistic update; the following catalog load is the source of truth.
 */
export function agentProvenanceAfterToggle(
  agent: AgentDefinition,
  enabled: boolean,
): Pick<AgentDefinition, "enabled" | "enabledSource"> {
  if (agent.enabledSource === undefined) return { enabled };
  const globalDefault = agent.globalEnabled ?? true;
  return {
    enabled,
    enabledSource: enabled === globalDefault ? "inherited" : "override",
  };
}
