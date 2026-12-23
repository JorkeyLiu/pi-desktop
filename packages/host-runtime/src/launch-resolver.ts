import { join } from "node:path";

import {
  ErrorCodes,
  OAUTH_AUTH_KIND,
  availableAgents,
  isActiveInProject,
  isCommandShellCatalog,
  normalizeAgentId,
  normalizeSubagentWakeupSettings,
  normalizeSubagentSelfHandoffSettings,
  normalizeMainSelfHandoffSettings,
  resolveAgentLaunch,
  resolveBindingLimits,
  trustedExtensionAgentKeyFromProviderId,
  type AgentCatalog,
  type AgentDefinition,
  type CommandShellCatalog,
  type ModelBinding,
  type ModelSelectionSource,
  type Mode,
  type AgentId,
  type SessionThinkingLevel,
  type SubagentWakeupSettings,
  type SubagentSelfHandoffSettings,
  type MainSelfHandoffSettings,
  type UserSkillRecord,
} from "@pi-desktop/shared";
import {
  capabilitiesFromModelConfig,
  genericModelConfig,
  loadAppendSystemPrompt,
  loadInstructionChain,
  modelConfigWithBinding,
  optionalProviderHeaders,
  findSubagentProviderSource,
  resolveAgentProviders,
  resolveThinkingIntent,
  visionFromModelConfig,
  type RuntimeProviderConfig,
} from "@pi-desktop/agent-runtime";

import {
  fallbackAgentCatalog,
  fetchAgentCatalog,
  isExplicitModelSelection,
  knownProviderModelIds,
  rootAgentPinCandidates,
} from "./agent-catalog.js";
import type { HostRpc } from "./host-ports.js";

/** A provider row as `providers.list` returns it. */
export type HostProviderRecord = {
  id: string;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  modelId?: string;
  models?: ModelBinding[];
  defaultModelId?: string;
  authKind?: string;
  apiStyle?: string;
  hasSecret?: boolean;
  hasOauth?: boolean;
  headers?: Record<string, string>;
  enabled?: boolean;
};

export type LaunchOverrides = {
  /**
   * Primary Agent identity for this launch. Newer callers pass `agentId`; the
   * legacy `mode` field is still accepted as an input fallback.
   */
  agentId?: AgentId;
  /** @deprecated Use `agentId`; legacy session modes normalize to it. */
  mode?: Mode;
  turnId?: string;
  providerId?: string;
  modelId?: string;
  /**
   * Where the model choice came from (`"user"` explicit, `"agent"` definition
   * pin, `"default"` environment). Only `"user"` — stored on the session or
   * carried by this per-turn override's own marker — outranks the launched
   * agent's stored model preference; see `resolveModelSelectionSource`.
   */
  modelSelectionSource?: ModelSelectionSource | null;
  thinkingLevel?: SessionThinkingLevel;
};

/** What a turn needs to start: the provider identity and the sidecar payload. */
export type ResolvedLaunch = {
  providerId: string;
  modelId: string;
  projectPath?: string;
  sidecarParams: Record<string, unknown> & {
    sessionId: string;
    /** Primary Agent identity the session runs under. */
    agentId: AgentId;
    /** Canonical root definition resolved from the Host catalog. */
    agentDefinition: AgentDefinition;
    /** The full unified catalog for this project scope. */
    agentCatalog: AgentCatalog;
    /** `APPEND_SYSTEM.md` text for this workspace, when the user wrote one. */
    appendSystemPrompt?: string;
    provider: RuntimeProviderConfig & { supportsVision?: boolean };
  };
};

export interface LaunchResolver {
  resolve(
    sessionId: string,
    session: Record<string, unknown>,
    settings: Record<string, unknown>,
    overrides?: LaunchOverrides,
  ): Promise<ResolvedLaunch>;
}

export type ModelCatalogPort = {
  /** Catalog metadata for a provider model, or `undefined` for a generic shape. */
  modelConfig(
    provider: Pick<HostProviderRecord, "vendorKey" | "baseUrl">,
    modelId: string,
  ): ReturnType<typeof genericModelConfig> | undefined;
};

export type HeadlessLaunchResolverOptions = {
  getHost: () => HostRpc | null;
  dataDir: string;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
  /** Optional models.dev snapshot; without it every model runs on the generic transport shape. */
  catalog?: ModelCatalogPort;
};

const SESSION_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"] as const;

function normalizeThinkingLevel(value: unknown): SessionThinkingLevel {
  return typeof value === "string" &&
    (SESSION_THINKING_LEVELS as readonly string[]).includes(value)
    ? (value as SessionThinkingLevel)
    : "off";
}

function launchError(message: string, errorCode: string): Error {
  return Object.assign(new Error(message), { errorCode });
}

function isHostUnavailable(error: unknown): boolean {
  return (error as { errorCode?: string } | null)?.errorCode === ErrorCodes.HOST_UNAVAILABLE;
}

/**
 * Launch resolution for a headless Host. It is the desktop's
 * `resolveAgentRuntimeLaunch` minus the surfaces a headless machine does not
 * have: no plugin tools, no user MCP relay, no plugin agents, no vendor OAuth
 * accounts. Everything else — provider rows and secrets, the effective
 * command shell, project instructions and memory, the user's skills, and the
 * unified agent catalog — comes from the same host-core registries. Agents
 * are never scanned from local Markdown directories here: the catalog is the
 * only authority, and its root resolution, delegation reachability, tools,
 * and model preferences all follow the shared `AgentDefinition` contract.
 */
export function createHeadlessLaunchResolver(options: HeadlessLaunchResolverOptions): LaunchResolver {
  const { getHost, dataDir, log } = options;

  function requireHost(): HostRpc {
    const host = getHost();
    if (!host) throw launchError("host unavailable", ErrorCodes.HOST_UNAVAILABLE);
    return host;
  }

  async function activeUserSkills(projectPath: string | undefined): Promise<UserSkillRecord[]> {
    try {
      const result = await requireHost().call<{ skills: UserSkillRecord[] }>("skills.active", {
        projectPath: projectPath ?? null,
      });
      return result.skills ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) log("warn", "skills list failed", { error: String(error) });
      return [];
    }
  }

  async function resolveEffectiveCommandShell(): Promise<CommandShellCatalog> {
    const catalog = await requireHost().call<CommandShellCatalog>("commandShells.list");
    if (!isCommandShellCatalog(catalog)) {
      throw launchError("Host returned an invalid command shell catalog", "COMMAND_SHELL_INVALID");
    }
    if (!catalog.effective || !catalog.effective.available) {
      throw launchError("No available command shell is configured for this session", "SHELL_NOT_FOUND");
    }
    return catalog;
  }

  /**
   * The unified catalog for this launch, fetched fresh on every resolve so
   * definition or organization edits take effect on the next prompt (and a
   * changed catalog cannot reuse-match a stale runtime). An unreadable
   * catalog degrades to the shipped builtin catalog explicitly — logged,
   * never an empty fake that would silently revoke every delegate or,
   * worse, invent new ones.
   */
  async function resolveAgentCatalog(projectPath: string | undefined): Promise<AgentCatalog> {
    try {
      return await fetchAgentCatalog(requireHost(), projectPath);
    } catch (error) {
      if (!isHostUnavailable(error)) {
        log("warn", "agent catalog unreadable; using the builtin agents", {
          error: String(error),
        });
      }
      return fallbackAgentCatalog();
    }
  }

  function catalogModelConfig(provider: HostProviderRecord, modelId: string, baseUrl: string | undefined) {
    return options.catalog?.modelConfig({ vendorKey: provider.vendorKey, baseUrl }, modelId)
      ?? genericModelConfig(modelId, baseUrl ?? "");
  }

  function bindingForModel(provider: Pick<HostProviderRecord, "models">, modelId: string): ModelBinding | undefined {
    return provider.models?.find((binding) => binding.id.trim().toLowerCase() === modelId.trim().toLowerCase());
  }

  function effectiveModelConfig(provider: HostProviderRecord, modelId: string, baseUrl: string | undefined) {
    const storedModel = bindingForModel(provider, modelId);
    const resolvedLimits = resolveBindingLimits(catalogModelConfig(provider, modelId, baseUrl), storedModel);
    const modelConfig = modelConfigWithBinding(resolvedLimits.catalogConfig, resolvedLimits.binding);
    return { modelConfig, capabilities: capabilitiesFromModelConfig(modelConfig), storedModel };
  }

  async function getSecret(providerId: string): Promise<string | undefined> {
    const secret = await requireHost().call<{ value?: string }>("providers.getSecret", { id: providerId });
    return secret?.value;
  }

  async function resolve(
    sessionId: string,
    session: Record<string, unknown>,
    settings: Record<string, unknown>,
    overrides: LaunchOverrides = {},
  ): Promise<ResolvedLaunch> {
    const host = requireHost();
    const commandShell = (await resolveEffectiveCommandShell()).effective!;
    const providers = await host.call<{ providers: HostProviderRecord[] }>("providers.list", {
      includeDisabled: false,
    });
    const projectPath =
      typeof session.projectPath === "string" && session.projectPath.trim() ? session.projectPath.trim() : undefined;

    // Root agent identity: the explicit selection wins, then the session's
    // stored id, then the configured default. The legacy mode fields stay as
    // input fallbacks only — a stored `plan`/`goal` value folds onto the
    // builtin identity and never outranks a real selection. The catalog is
    // fetched before provider selection because the root definition's own
    // model preference participates in it (ADR 0354): a missing or disabled
    // definition falls back to the builtin `default` with a non-blank prompt.
    const requestedAgentId = normalizeAgentId(
      overrides.agentId ??
        session.agentId ??
        settings.defaultAgentId ??
        overrides.mode ??
        session.mode ??
        settings.defaultMode,
    );
    const agentCatalog = await resolveAgentCatalog(projectPath);
    const rootAgent = resolveAgentLaunch(agentCatalog, requestedAgentId);
    if (rootAgent.fallbackReason) {
      log("warn", "agent fell back to the builtin default", {
        requestedAgentId,
        fallbackReason: rootAgent.fallbackReason,
      });
    }
    if (agentCatalog.diagnostics.length > 0) {
      log("warn", "agent catalog has problems", {
        sessionId,
        diagnostics: agentCatalog.diagnostics.map((diagnostic) => diagnostic.message),
      });
    }

    const sessionProviderId = typeof session.providerId === "string" ? session.providerId : undefined;
    const sessionModelId = typeof session.modelId === "string" ? session.modelId : undefined;
    const requestedProviderId = overrides.providerId ?? sessionProviderId;
    if (requestedProviderId && trustedExtensionAgentKeyFromProviderId(requestedProviderId)) {
      throw launchError("Plugin agents are not available on a headless host", ErrorCodes.MODEL_NOT_CONFIGURED);
    }
    // Root model precedence (ADR 0354): an explicit user choice outranks the
    // launched agent's stored preference, which outranks the environment
    // default. Only a `modelSelectionSource: "user"` marker (stored, or the
    // per-turn override's own marker) counts as explicit; a per-turn
    // provider/model alone (automatic send paths carry one) never does, and
    // an automatic stored value never defeats the agent's own pin. A pin
    // naming a provider with no enabled row is skipped, never fatal.
    const explicitUserModel = isExplicitModelSelection(
      { modelSelectionSource: session.modelSelectionSource, providerId: sessionProviderId, modelId: sessionModelId },
      overrides,
    );
    // A pin names its provider by id, vendor key, or display name; resolve
    // it against the enabled rows the same way delegate bindings do, and
    // carry the row id forward so selection below stays by-id. Candidates
    // are tried in [model, ...fallbackModels] order: a pin whose model the
    // provider is no longer known to offer is skipped for the next fallback
    // instead of silently launching on a delisted model. When every
    // candidate resolved to a row but none is offered, fail diagnosably;
    // an unknown model list never rejects a pin.
    let agentPin: { providerId: string; modelId: string } | undefined;
    if (!explicitUserModel) {
      const enabled = providers.providers.filter((item) => item.enabled !== false);
      const candidates = rootAgentPinCandidates(rootAgent.definition, (providerId) =>
        findSubagentProviderSource(providerId, enabled),
      );
      for (const { pin, row } of candidates) {
        const known = knownProviderModelIds(row);
        if (known && !known.has(pin.modelId.trim().toLowerCase())) continue;
        agentPin = pin;
        break;
      }
      if (!agentPin && candidates.length > 0) {
        throw launchError(
          `Agent "${rootAgent.agentId}" model pins are not offered by their providers: ${candidates
            .map(({ pin }) => `${pin.providerId}/${pin.modelId}`)
            .join(", ")}`,
          ErrorCodes.MODEL_NOT_CONFIGURED,
        );
      }
    }
    const defaultProviderId = typeof settings.defaultProviderId === "string" ? settings.defaultProviderId : undefined;
    const defaultModelId = typeof settings.defaultModelId === "string" ? settings.defaultModelId : undefined;
    const provider =
      (explicitUserModel && requestedProviderId
        ? providers.providers.find((item) => item.id === requestedProviderId)
        : undefined) ||
      (agentPin
        ? providers.providers.find((item) => item.id === agentPin.providerId)
        : undefined) ||
      providers.providers.find((item) => item.id === (explicitUserModel ? requestedProviderId : sessionProviderId)) ||
      providers.providers.find((item) => item.id === defaultProviderId) ||
      providers.providers.find((item) => item.hasSecret || item.authKind === "none") ||
      providers.providers[0];
    if (!provider) throw launchError("No provider configured", ErrorCodes.MODEL_NOT_CONFIGURED);
    if (provider.authKind === OAUTH_AUTH_KIND) {
      throw launchError(
        "Vendor account sign-in is not available on a headless host; configure an API key provider",
        ErrorCodes.MODEL_NOT_CONFIGURED,
      );
    }
    const secretValue = provider.authKind === "none" ? undefined : await getSecret(provider.id);
    if (!secretValue && provider.authKind !== "none") {
      throw launchError("Provider API key missing", ErrorCodes.PROVIDER_SECRET_MISSING);
    }
    const isRequestedProvider = provider.id === requestedProviderId;
    const isAgentPinProvider = agentPin?.providerId === provider.id;
    const modelId =
      (isRequestedProvider && explicitUserModel ? overrides.modelId ?? sessionModelId : undefined) ||
      (isAgentPinProvider ? agentPin?.modelId : undefined) ||
      (isRequestedProvider ? overrides.modelId ?? sessionModelId : undefined) ||
      (provider.id === defaultProviderId ? defaultModelId : undefined) ||
      provider.models?.[0]?.id ||
      provider.defaultModelId;
    if (!modelId) throw launchError("No model selected for provider", ErrorCodes.MODEL_NOT_CONFIGURED);

    const { modelConfig, capabilities, storedModel } = effectiveModelConfig(provider, modelId, provider.baseUrl);
    const thinkingIntent = resolveThinkingIntent(
      { ...capabilities, modelConfig },
      normalizeThinkingLevel(
        overrides.thinkingLevel ??
          (provider.id === requestedProviderId ? session.thinkingLevel : undefined) ??
          rootAgent.definition.thinkingLevel ??
          storedModel?.defaultThinkingLevel,
      ),
    );
    const thinkingLevel = thinkingIntent.level;
    const thinkingModelConfig = thinkingIntent.modelConfig ?? modelConfig;
    const thinkingCapabilities = capabilitiesFromModelConfig(thinkingModelConfig);
    let projectInstructions = await loadInstructionChain(projectPath);
    let projectMemory: string | undefined;
    if (projectPath) {
      try {
        const result = await host.call<{
          context?: { roots?: Array<{ path?: string }>; instructions?: string; memory?: { content?: string } } | null;
        }>("project.group.context", { path: projectPath });
        const groupRoots = result.context?.roots ?? [];
        const groupRootGuide =
          groupRoots.length > 1
            ? [
                `Primary root: ${groupRoots[0]?.path ?? projectPath}`,
                ...groupRoots.slice(1).map((root) => `Additional root: ${root.path}`),
                "Use an absolute path when reading or editing an additional root.",
              ].join("\n")
            : "";
        const groupInstructions = result.context?.instructions?.trim();
        if (groupRootGuide || groupInstructions) {
          projectInstructions = {
            entries: [
              ...(projectInstructions?.entries ?? []),
              ...(groupRootGuide ? [{ source: "ChatGPT Project folders", content: groupRootGuide }] : []),
              ...(groupInstructions ? [{ source: "ChatGPT Project instructions", content: groupInstructions }] : []),
            ],
          };
        }
        const groupMemory = result.context?.memory?.content?.trim();
        if (groupMemory) projectMemory = groupMemory;
        if (!result.context) {
          const legacy = await host.call<{ memory?: { content?: string } }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        }
      } catch {
        try {
          const legacy = await host.call<{ memory?: { content?: string } }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        } catch {
          // Project memory is best effort; it must never prevent a session launch.
        }
      }
    }

    // `APPEND_SYSTEM.md` is the one context file that participates alongside
    // the persona: it is appended after the composed prompt and before the
    // project instruction chain, so the user's own AGENTS.md chain keeps the
    // last word. `SYSTEM.md` replacement is not part of this seam.
    const appendSystemPrompt = await loadAppendSystemPrompt(projectPath);
    const userSkills = (await activeUserSkills(projectPath)).filter((skill) => isActiveInProject(skill, projectPath ?? null));
    const pluginSkills = userSkills.map((skill) => ({ id: skill.id, name: skill.name, description: skill.description }));

    // Delegate bindings, resolved once from the same catalog: every pinned
    // model (the root agent's included — a delegate of the same definition
    // resolves its pin here too) plus every binding opted in for delegation.
    // A definition with no pin resolves at spawn time against the session
    // provider above; the explicit root choice never rewrites a delegate's
    // own pin.
    const subagentBindings = await resolveAgentProviders({
      definitions: availableAgents(agentCatalog),
      providers: providers.providers,
      getSecret,
      resolveModel: async (pinned, pinnedModelId) => {
        const row = providers.providers.find((candidate) => candidate.id === pinned.id);
        const resolved = effectiveModelConfig(row ?? { ...pinned, models: [] }, pinnedModelId, pinned.baseUrl);
        return { modelConfig: resolved.modelConfig, capabilities: resolved.capabilities };
      },
    });
    const subagentModelKeys: string[] = [];
    for (const row of providers.providers) {
      if (!row.enabled) continue;
      for (const binding of row.models ?? []) {
        if (!binding.availableForSubagents) continue;
        let key = `${row.vendorKey ?? row.name}/${binding.id}`;
        if (subagentBindings.providers[key]?.id && subagentBindings.providers[key].id !== row.id) {
          key = `${row.id}/${binding.id}`;
        }
        if (subagentBindings.providers[key]) {
          subagentModelKeys.push(key);
          continue;
        }
        if (row.authKind === OAUTH_AUTH_KIND) continue;
        let apiKey = "";
        if (row.authKind !== "none") {
          try {
            apiKey = (await getSecret(row.id)) ?? "";
          } catch {
            continue;
          }
          if (!apiKey) continue;
        }
        const effective = effectiveModelConfig(row, binding.id, row.baseUrl);
        subagentBindings.providers[key] = {
          id: row.id,
          name: row.name,
          ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
          ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
          modelId: binding.id,
          apiKey,
          ...(row.authKind ? { authKind: row.authKind } : {}),
          ...(row.apiStyle ? { apiStyle: row.apiStyle } : {}),
          ...optionalProviderHeaders(row.headers),
          supportsReasoning: effective.capabilities.supportsReasoning,
          supportedThinkingLevels: [...effective.capabilities.supportedThinkingLevels],
          modelConfig: effective.modelConfig,
        };
        subagentModelKeys.push(key);
      }
    }
    const subagentDiagnostics = subagentBindings.diagnostics;
    if (subagentDiagnostics.length > 0) {
      log("warn", "agent definitions have problems", { sessionId, diagnostics: subagentDiagnostics });
    }

    return {
      providerId: provider.id,
      modelId,
      projectPath,
      sidecarParams: {
        sessionId,
        agentId: rootAgent.agentId,
        // Canonical unified definition + catalog (ADR 0354): the runtime
        // derives persona, tools, delegation, and delegate model pins from
        // these.
        agentDefinition: rootAgent.definition,
        agentCatalog,
        ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel,
        infiniteProviderRetry: settings.infiniteProviderRetry === true,
        // Persistent wake defaults, normalized once (see session-launch).
        subagentWakeup: normalizeSubagentWakeupSettings(
          (settings as { subagentWakeup?: SubagentWakeupSettings }).subagentWakeup,
        ),
        // Delegate self-handoff, normalized once (see session-launch).
        subagentSelfHandoff: normalizeSubagentSelfHandoffSettings(
          (settings as { subagentSelfHandoff?: SubagentSelfHandoffSettings })
            .subagentSelfHandoff,
        ),
        // Main-session auto self-handoff, normalized once (see
        // session-launch); absent settings normalize to off.
        mainSelfHandoff: normalizeMainSelfHandoffSettings(
          (settings as { mainSelfHandoff?: MainSelfHandoffSettings })
            .mainSelfHandoff,
        ),
        // Continue-on-text, read the same way as session-launch: absent or
        // non-boolean means the passive loop older documents had.
        subagentContinueOnText:
          (settings as { subagentContinueOnText?: unknown })
            .subagentContinueOnText === true,
        commandShell,
        scratchDir: join(dataDir, "scratch", sessionId),
        attachmentsDir: join(dataDir, "attachments"),
        projectPath,
        projectInstructions,
        projectMemory,
        provider: {
          id: provider.id,
          name: provider.name,
          vendorKey: provider.vendorKey,
          baseUrl: provider.baseUrl,
          modelId,
          apiKey: secretValue || "",
          authKind: provider.authKind,
          apiStyle: provider.apiStyle,
          ...optionalProviderHeaders(provider.headers),
          supportsReasoning: thinkingCapabilities.supportsReasoning,
          supportsVision: visionFromModelConfig(modelConfig),
          supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
          modelConfig: thinkingModelConfig,
        },
        pluginTools: [],
        pluginSkills,
        trustedExtensions: [],
        subagentProviders: subagentBindings.providers,
        subagentModelKeys,
      },
    };
  }

  return { resolve };
}
