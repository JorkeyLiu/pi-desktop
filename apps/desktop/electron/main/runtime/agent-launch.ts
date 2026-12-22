import {
  resolveAgentLaunch,
  type AgentCatalog,
  type AgentDefinition,
  type AgentLaunchFallbackReason,
} from "@pi-desktop/shared";

/**
 * The unified Agent a session launches with (ADR 0354).
 *
 * One definition carries the persona prompt plus tools and model
 * preferences — there is no prompt-only primary family anymore. The
 * canonical `agentDefinition` crosses to the runtime alongside the full
 * `agentCatalog`.
 */
export type SessionAgentLaunchResolution = {
  agentId: string;
  agentDefinition: AgentDefinition;
  agentCatalog: AgentCatalog;
};

/** Effective catalog, or `undefined` when the host could not answer at all. */
export type AgentCatalogLoad = (
  projectPath: string | undefined,
) => Promise<AgentCatalog | undefined>;

export type AgentResolverLogger = {
  /** The catalog could not be read; the builtin definition applies. */
  unavailable: (error?: unknown) => void;
  /** The catalog answered but holds no available definition for the requested id. */
  missing: () => void;
};

/**
 * Resolve the selected Agent against the unified catalog for this session's
 * project.
 *
 * The catalog is the only authority, including for the builtin id: a
 * user/project definition that shadows `default` launches with its own
 * prompt, tools, and model preference. An unreadable catalog resolves to
 * the shipped builtin `default` definition explicitly (never an empty fake
 * catalog, which would silently revoke delegates or invent new ones), and a
 * missing/disabled id falls back to the enabled builtin row. A context file
 * such as `SYSTEM.md` is not a persona layer in Desktop.
 */
export type SessionAgentLaunchDependencies = {
  /** The selected agent id, already normalized from session/settings state. */
  agentId: string;
  /** The project whose definitions resolve first; undefined for no project. */
  projectPath?: string;
  loadCatalog: AgentCatalogLoad;
  logger: AgentResolverLogger;
};

export async function resolveSessionAgentLaunch({
  agentId,
  projectPath,
  loadCatalog,
  logger,
}: SessionAgentLaunchDependencies): Promise<SessionAgentLaunchResolution> {
  return (await resolveAgainstCatalog(agentId, () => loadCatalog(projectPath), logger)).resolved;
}

/**
 * The persona payload for a continued native (imported pi) session.
 *
 * A native session has no Desktop session row, so there is no stored Agent
 * identity and no product Agent selector: the configured default applies,
 * resolved against the global catalog. Its `cwd` is not a Desktop project,
 * and it is never scanned as a local directory; the global level is the safe
 * fallback the product documents. The canonical definition and catalog
 * travel with it so the host adapter can reconfigure the runtime from the
 * same unified shape.
 */
export type NativePiAgentLaunchDependencies = {
  /** Configured default from settings; builtin when absent or unusable. */
  configuredAgentId?: string;
  loadCatalog: () => Promise<AgentCatalog | undefined>;
  logger: AgentResolverLogger;
};

export type NativePiAgentLaunch = {
  agentId: string;
  agentDefinition: AgentDefinition;
  agentCatalog: AgentCatalog;
};

export async function resolveNativePiAgentLaunch({
  configuredAgentId,
  loadCatalog,
  logger,
}: NativePiAgentLaunchDependencies): Promise<NativePiAgentLaunch> {
  const { resolved } = await resolveAgainstCatalog(configuredAgentId, loadCatalog, logger);
  return resolved;
}

/** Shared resolution plus the log decision; prompt text never reaches a log. */
async function resolveAgainstCatalog(
  requestedId: string | undefined,
  loadCatalog: () => Promise<AgentCatalog | undefined>,
  logger: AgentResolverLogger,
): Promise<{ resolved: SessionAgentLaunchResolution; reason?: AgentLaunchFallbackReason }> {
  let catalog: AgentCatalog | undefined;
  let readFailed = false;
  try {
    catalog = await loadCatalog();
  } catch (error) {
    readFailed = true;
    logger.unavailable(error);
  }
  // A host that answers "no catalog" is the same state as a read failure:
  // neither yields a definition, so the builtin definition applies.
  if (!catalog && !readFailed) logger.unavailable(undefined);
  const outcome = resolveAgentLaunch(catalog, requestedId ?? "");
  // A definition the user switched off is unavailable to launch just like a
  // missing one; the builtin definition still resolves, never a blank prompt.
  if (outcome.fallbackReason === "missing" || outcome.fallbackReason === "disabled") {
    logger.missing();
  }
  return {
    resolved: {
      agentId: outcome.agentId,
      agentDefinition: outcome.definition,
      // `resolveAgentLaunch` on an absent catalog already substitutes the
      // builtin definition; keep the catalog echo consistent with it by
      // carrying the answered catalog, or a builtin-only one.
      agentCatalog: catalog ?? builtinOnlyCatalog(outcome.definition),
    },
    ...(outcome.fallbackReason ? { reason: outcome.fallbackReason } : {}),
  };
}

function builtinOnlyCatalog(definition: AgentDefinition): AgentCatalog {
  return {
    agents: [definition],
    organization: { parents: {} },
    diagnostics: [{ message: "agent catalog unavailable; using the builtin agent" }],
  };
}
