import type { AppSettings, PrimaryAgentDefinition } from "@pi-desktop/shared";
import { normalizeAgentId } from "@pi-desktop/shared";
import { normalizeProjectPath, type ProjectMeta } from "./sidebar-preferences";

/** Preference state the remembered primary Agent lives in (renderer only). */
type AgentMemoryState = {
  lastPrimaryAgentId?: string;
  projectMeta?: Record<string, ProjectMeta>;
};
type PrimaryAgentPreferenceSource = AgentMemoryState & {
  settings?: Pick<AppSettings, "defaultAgentId" | "defaultMode">;
};

/** A session's stored id takes precedence; this resolves only new-task choices. */
export function preferredPrimaryAgentId(
  state: PrimaryAgentPreferenceSource,
  projectPath?: string | null,
): string {
  const key = normalizeProjectPath(projectPath);
  return normalizeAgentId(
    (key ? state.projectMeta?.[key]?.primaryAgentId : undefined) ??
      state.lastPrimaryAgentId ?? state.settings?.defaultAgentId ?? state.settings?.defaultMode,
  );
}

/**
 * Composer resolution for the visible chip: an existing session's stored Agent
 * wins over a pending draft, which wins over the remembered pick.
 */
export function composerPrimaryAgentId(
  activeSessionAgentId: string | undefined,
  draftAgentId: string | undefined,
  state: PrimaryAgentPreferenceSource,
  projectPath?: string | null,
): string {
  return normalizeAgentId(
    activeSessionAgentId ?? draftAgentId ?? preferredPrimaryAgentId(state, projectPath),
  );
}
/**
 * Record an explicit picker choice. A project-scoped Agent is confined to the
 * owning project; a builtin/global choice applies everywhere and replaces the
 * project's older pick, so the latest explicit choice in that project wins.
 */
export function rememberPrimaryAgentPreference(
  state: AgentMemoryState,
  agent: Pick<PrimaryAgentDefinition, "id" | "scope">,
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
 * sessions keep their own stored Agent.
 */
export function resetRememberedPrimaryAgentDefaults(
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
