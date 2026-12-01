import {
  resolvePrimaryAgentFromCatalog,
  type PrimaryAgentCatalog,
  type PrimaryAgentId,
} from "@pi-desktop/shared";

/**
 * The primary Agent a session launches with.
 *
 * The persona prompt is always present: the builtin product prompt is an
 * explicit value, not an omission the runtime has to reinterpret. Only the
 * persona crosses the core seam: model, permission, tools, MCP, and subagent
 * configuration never vary by Agent.
 */
export type PrimaryAgentLaunchResolution = {
  agentId: PrimaryAgentId;
  primaryAgentPrompt: string;
};

/** Why a request could not be answered by an active definition. */
export type PrimaryAgentFallbackReason = "missing" | "disabled" | "unavailable";

/** Effective catalog, or `undefined` when the host could not answer at all. */
export type PrimaryAgentCatalogLoad = (
  projectPath: string | undefined,
) => Promise<PrimaryAgentCatalog | undefined>;

export type PrimaryAgentResolverLogger = {
  /** The catalog could not be read; the builtin persona applies. */
  unavailable: (error?: unknown) => void;
  /** The catalog answered but holds no definition for the requested id. */
  missing: () => void;
};

/**
 * Resolve the selected primary Agent against the catalog for this session's
 * project.
 *
 * The catalog is the only authority, including for the builtin id: a user
 * definition that shadows `agent` must launch with its prompt, so the builtin
 * id is never short-circuited. A context file such as `SYSTEM.md` is not a
 * persona layer in Desktop, so an unreadable catalog or an unknown id resolves
 * to the original builtin product prompt explicitly rather than to whatever
 * file happens to be on disk or to an omission the runtime fills in.
 */
export type PrimaryAgentLaunchDependencies = {
  /** The selected agent id, already normalized from session/settings state. */
  agentId: string;
  /** The project whose definitions resolve first; undefined for no project. */
  projectPath?: string;
  loadCatalog: PrimaryAgentCatalogLoad;
  logger: PrimaryAgentResolverLogger;
};

export async function resolvePrimaryAgentLaunch({
  agentId,
  projectPath,
  loadCatalog,
  logger,
}: PrimaryAgentLaunchDependencies): Promise<PrimaryAgentLaunchResolution> {
  return (await resolveAgainstCatalog(agentId, () => loadCatalog(projectPath), logger)).resolved;
}

/**
 * The persona payload for a continued native (imported pi) session.
 *
 * A native session has no Desktop session row, so there is no stored Agent
 * identity and no product Agent selector: the configured default applies,
 * resolved against the global catalog. Its `cwd` is not a Desktop project,
 * and it is never scanned as a local directory; the global level is the safe
 * fallback the product documents.
 *
 * Only the persona crosses this seam. `APPEND_SYSTEM.md` is not resolved
 * here: the host adapter owns that layer and applies the trusted
 * project-over-global precedence against the session's validated cwd, so a
 * caller-supplied global value can never pre-empt a project file.
 */
export type NativePiAgentPromptDependencies = {
  /** Configured default from settings; builtin when absent or unusable. */
  configuredAgentId?: string;
  loadCatalog: () => Promise<PrimaryAgentCatalog | undefined>;
  logger: PrimaryAgentResolverLogger;
};

export type NativePiAgentPrompt = {
  agentId: PrimaryAgentId;
  primaryAgentPrompt: string;
};

export async function resolveNativePiAgentPrompt({
  configuredAgentId,
  loadCatalog,
  logger,
}: NativePiAgentPromptDependencies): Promise<NativePiAgentPrompt> {
  const { resolved } = await resolveAgainstCatalog(configuredAgentId, loadCatalog, logger);
  return {
    agentId: resolved.agentId,
    primaryAgentPrompt: resolved.primaryAgentPrompt,
  };
}

/** Shared resolution plus the log decision; prompt text never reaches a log. */
async function resolveAgainstCatalog(
  requestedId: string | undefined,
  loadCatalog: () => Promise<PrimaryAgentCatalog | undefined>,
  logger: PrimaryAgentResolverLogger,
): Promise<{ resolved: PrimaryAgentLaunchResolution; reason?: PrimaryAgentFallbackReason }> {
  let catalog: PrimaryAgentCatalog | undefined;
  let readFailed = false;
  try {
    catalog = await loadCatalog();
  } catch (error) {
    readFailed = true;
    logger.unavailable(error);
  }
  // A host that answers "no catalog" is the same state as a read failure:
  // neither yields a definition, so the builtin product prompt applies.
  if (!catalog && !readFailed) logger.unavailable(undefined);
  const outcome = resolvePrimaryAgentFromCatalog(catalog, requestedId ?? "");
  // A definition the user switched off is unavailable to launch just like a
  // missing one; the builtin persona still resolves, never a blank prompt.
  if (outcome.fallbackReason === "missing" || outcome.fallbackReason === "disabled") {
    logger.missing();
  }
  return {
    resolved: {
      agentId: outcome.agentId,
      primaryAgentPrompt: outcome.primaryAgentPrompt,
    },
    ...(outcome.fallbackReason ? { reason: outcome.fallbackReason } : {}),
  };
}
