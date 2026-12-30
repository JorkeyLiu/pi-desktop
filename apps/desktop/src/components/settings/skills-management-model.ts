import type {
  AgentCapabilityLevel,
  AgentCapabilityQuery,
  UserSkillRecord,
} from "@pi-desktop/shared";

/**
 * The flattened Skills page has no management mode: the selected project
 * (when the picker names one) is the only scope. Global rows resolve
 * against it so their switches write per-project overrides; with no
 * project selected they resolve context-free.
 */

/**
 * A user skill row as the settings page consumes it. The backend populates
 * `enabledSource`/`globalEnabled` only on global rows listed with a project
 * context; project rows and context-free global rows omit both fields.
 */
export type ManagedUserSkill = UserSkillRecord & {
  enabledSource?: "inherited" | "override";
  globalEnabled?: boolean;
};

export const SKILLS_GLOBAL_PATH = "~/.agents/skills";

export function projectSkillsPath(projectPath: string | null): string {
  return projectPath ? `${projectPath}/.agents/skills` : "<project-root>/.agents/skills";
}

/**
 * True only when the host reports a stored per-project override. Override
 * state is never inferred from boolean equality: a stored override can equal
 * the global default (and the toggle write path prunes only at write time),
 * so only the field decides.
 */
export function isSkillOverrideForProject(skill: ManagedUserSkill): boolean {
  return skill.enabledSource === "override";
}

/**
 * The query for the global column. With a selected project it pairs the
 * global level with that project so rows carry override provenance;
 * without one it is the context-free global list.
 */
export function globalSkillsQuery(
  projectPath: string | null,
): AgentCapabilityQuery {
  if (projectPath) return { level: "global", projectPath };
  return { level: "global" };
}

/** The query for the project column, or null when no project is selected. */
export function projectSkillsQuery(projectPath: string | null): AgentCapabilityQuery | null {
  return projectPath ? { level: "project", projectPath } : null;
}

export type SkillsScope = {
  projectPath: string | null;
};

export function sameSkillsScope(a: SkillsScope, b: SkillsScope): boolean {
  return (a.projectPath ?? null) === (b.projectPath ?? null);
}

export type SkillWriteDestination =
  | { ok: true; level: "global"; projectPath?: undefined }
  | { ok: true; level: "project"; projectPath: string }
  | { ok: false; error: "select-project-first" };

/**
 * Where a newly created skill lands, resolved from the level the user
 * picked in the create sheet's Global / Project selector and the project
 * snapshot taken when the sheet opened. Global stays the default (the
 * former always-global behavior); Project without a snapshot project is
 * an error the caller must surface — never a silent global fallback and
 * never a hidden workspace project.
 */
export function skillCreateDestination(
  requestedLevel: AgentCapabilityLevel,
  snapshotProjectPath: string | null,
): SkillWriteDestination {
  if (requestedLevel === "global") return { ok: true, level: "global" };
  if (snapshotProjectPath) {
    return { ok: true, level: "project", projectPath: snapshotProjectPath };
  }
  return { ok: false, error: "select-project-first" };
}

/**
 * Toggle context for one row. A global row with a selected project toggles
 * only that project's override of the skill; every other row toggles its
 * own level record without a project context.
 */
/**
 * Owner-correct addressing for editor reads and editor Reveal. A global
 * skill is addressed context-free so its record carries the global
 * default — never a selected project's override folded into `enabled`
 * (list toggles keep using toggleQueryForRow's project context, which
 * exists precisely to write that override). A project skill resolves
 * only against the one project path supplied here: the editor snapshot
 * for sheet actions, the captured scope when the sheet opens.
 */
export function skillOwnerQuery(
  scope: SkillsScope,
  rowLevel: AgentCapabilityLevel,
): AgentCapabilityQuery {
  if (rowLevel === "project" && scope.projectPath) {
    return { level: "project", projectPath: scope.projectPath };
  }
  return { level: rowLevel };
}

export function toggleQueryForRow(
  scope: SkillsScope,
  rowLevel: AgentCapabilityLevel,
): AgentCapabilityQuery {
  if (rowLevel === "global" && scope.projectPath) {
    return { level: "global", projectPath: scope.projectPath };
  }
   if (rowLevel === "project" && scope.projectPath) {
     return { level: "project", projectPath: scope.projectPath };
   }
   return { level: rowLevel };
 }
 
/**
 * The provenance a project-context global row carries right after its switch
 * flips. The host toggle prunes the stored override exactly when the new value
 * equals the global default (see host-core `CapabilityState::set_enabled`),
 * and any other write path leaves the stored presence for the next load to
 * report — so this prediction is exact for the toggle call itself.
 */
export function provenanceAfterToggle(
  skill: ManagedUserSkill,
  next: boolean,
): Pick<ManagedUserSkill, "enabled" | "enabledSource"> {
  if (skill.enabledSource === undefined) return { enabled: next };
  const globalDefault = skill.globalEnabled ?? true;
  return { enabled: next, enabledSource: next === globalDefault ? "inherited" : "override" };
}

/**
 * Stamps every load so a slow fetch for a previous scope can never overwrite
 * the current one, and stamps every mutation so a response that lands after a
 * scope switch reloads instead of patching rows it no longer owns.
 */
export function createSkillsScopeGuard() {
  let token = 0;
  let current: SkillsScope = { projectPath: null };
  return {
    update(scope: SkillsScope): number {
      current = { projectPath: scope.projectPath ?? null };
      token += 1;
      return token;
    },
    capture(): { scope: SkillsScope; token: number } {
      return { scope: current, token };
    },
    isCurrent(captured: { token: number }): boolean {
      return captured.token === token;
    },
    current(): SkillsScope {
      return current;
    },
  };
}

export type SkillsScopeGuard = ReturnType<typeof createSkillsScopeGuard>;
