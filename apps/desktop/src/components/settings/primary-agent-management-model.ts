/**
 * Renderer-side query and provenance rules for primary-Agent capability rows.
 * The transport shape comes from `@pi-desktop/shared`; this module only decides
 * which scope a row writes and how a local optimistic toggle should be labelled
 * until the host reload confirms it.
 */
import type {
  PrimaryAgentDefinition,
  PrimaryAgentEnabledQuery,
} from "@pi-desktop/shared";

export type PrimaryAgentRowLevel = "global" | "project";

/**
 * A global row without a project context toggles the global default. In a
 * project context it toggles only that project's override; a project row always
 * carries its owning project. This mirrors the skills page's scope rule.
 */
export function primaryAgentEnabledQuery(
  level: PrimaryAgentRowLevel,
  projectPath: string | null,
): PrimaryAgentEnabledQuery {
  if (level === "project" && projectPath) return { level, projectPath };
  if (level === "global" && projectPath) return { level, projectPath };
  return { level };
}

/** Presence of a stored override decides this, never boolean equality. */
export function isPrimaryAgentOverridden(
  agent: PrimaryAgentDefinition,
): boolean {
  return agent.enabledSource === "override";
}

/**
 * The host prunes a project override when it becomes equal to the global
 * default. Applying the same rule locally keeps the badge honest during the
 * optimistic update; the following catalog load is the source of truth.
 */
export function primaryAgentProvenanceAfterToggle(
  agent: PrimaryAgentDefinition,
  enabled: boolean,
): Pick<PrimaryAgentDefinition, "enabled" | "enabledSource"> {
  if (agent.enabledSource === undefined) return { enabled };
  const globalDefault = agent.globalEnabled ?? true;
  return {
    enabled,
    enabledSource: enabled === globalDefault ? "inherited" : "override",
  };
}
