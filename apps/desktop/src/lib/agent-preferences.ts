import type { AppSettings, AgentDefinition } from "@pi-desktop/shared";
import { normalizeAgentId } from "@pi-desktop/shared";
import { normalizeProjectPath, type ProjectMeta } from "./sidebar-preferences";

/**
 * Preference state the remembered agent lives in (renderer only).
 *
 * The persisted field names (`lastPrimaryAgentId`, per-project
 * `primaryAgentId`, the settings `defaultAgentId`/`defaultMode` echoes) are
 * the stored-history compatibility seam: existing user choices keep resolving
 * after the rename, and nothing here is written back under a new key.
 */
type AgentMemoryState = {
  lastPrimaryAgentId?: string;
  projectMeta?: Record<string, ProjectMeta>;
};
type AgentPreferenceSource = AgentMemoryState & {
  settings?: Pick<AppSettings, "defaultAgentId" | "defaultMode">;
};

/** A session's stored id takes precedence; this resolves only new-task choices. */
export function preferredAgentId(
  state: AgentPreferenceSource,
  projectPath?: string | null,
): string {
  const key = normalizeProjectPath(projectPath);
  return normalizeAgentId(
    (key ? state.projectMeta?.[key]?.primaryAgentId : undefined) ??
      state.lastPrimaryAgentId ?? state.settings?.defaultAgentId ?? state.settings?.defaultMode,
  );
}

/**
 * Composer resolution for the visible chip: an existing session's stored agent
 * wins over a pending draft, which wins over the remembered pick.
 */
export function composerAgentId(
  activeSessionAgentId: string | undefined,
  draftAgentId: string | undefined,
  state: AgentPreferenceSource,
  projectPath?: string | null,
): string {
  return normalizeAgentId(
    activeSessionAgentId ?? draftAgentId ?? preferredAgentId(state, projectPath),
  );
}

/**
 * Record an explicit picker choice. A project-scoped agent is confined to the
 * owning project; a builtin/global choice applies everywhere and replaces the
 * project's older pick, so the latest explicit choice in that project wins.
 */
export function rememberAgentPreference(
  state: AgentMemoryState,
  agent: Pick<AgentDefinition, "id" | "scope">,
  projectPath?: string | null,
): Pick<AgentMemoryState, "lastPrimaryAgentId" | "projectMeta"> {
  const key = normalizeProjectPath(projectPath);
  if (agent.scope === "project") {
    if (!key) return {};
    return {
      projectMeta: {
        ...state.projectMeta,
        [key]: { ...state.projectMeta?.[key], primaryAgentId: agent.id },
      },
    };
  }
  return {
    lastPrimaryAgentId: agent.id,
    ...(key ? { projectMeta: withoutProjectAgent(state.projectMeta, key) } : {}),
  };
}

/**
 * Forget remembered picks after the user explicitly changes the Settings
 * default. Future sessions then follow the configured default instead of an
 * older project/global pick; other project metadata is preserved and existing
 * sessions keep their own stored agent.
 */
export function resetRememberedAgentDefaults(
  state: AgentMemoryState,
): Pick<AgentMemoryState, "lastPrimaryAgentId" | "projectMeta"> {
  const projectMeta: Record<string, ProjectMeta> = {};
  for (const [key, meta] of Object.entries(state.projectMeta ?? {})) {
    const { primaryAgentId: _ignored, ...rest } = meta;
    if (Object.keys(rest).length > 0) projectMeta[key] = rest;
  }
  return { lastPrimaryAgentId: undefined, projectMeta };
}

function withoutProjectAgent(
  projectMeta: Record<string, ProjectMeta> | undefined,
  key: string,
): Record<string, ProjectMeta> | undefined {
  const entry = projectMeta?.[key];
  if (!projectMeta || !entry || entry.primaryAgentId === undefined) return projectMeta;
  const { primaryAgentId: _ignored, ...rest } = entry;
  const next = { ...projectMeta };
  if (Object.keys(rest).length === 0) delete next[key];
  else next[key] = rest;
  return next;
}
