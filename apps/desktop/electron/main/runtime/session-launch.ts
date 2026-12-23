import { join } from "node:path";
import {
  DEFAULT_AGENT_ID,
  ErrorCodes as SharedErrorCodes,
  availableAgents,
  isActiveInProject,
  isCommandShellCatalog,
  JEV_API_KEY_SECRET_REF,
  imageGenerationBindings,
  isImageGenerationModel,
  resolveAgentLaunch,
  resolveEffectivePermissionMode,
  normalizeAgentId,
  normalizeSubagentWakeupSettings,
  normalizeSubagentSelfHandoffSettings,
  normalizeMainSelfHandoffSettings,
  trustedExtensionAgentKeyFromProviderId,
  type AgentCatalog,
  type CommandShellCatalog,
  type McpServerRecord,
  type ModelBinding,
  type ModelSelectionSource,
  type Mode,
  type AgentId,
  type Risk,
  type SessionThinkingLevel,
  type SubagentWakeupSettings,
  type SubagentSelfHandoffSettings,
  type MainSelfHandoffSettings,
  type UserSkillRecord,
} from "@pi-desktop/shared";
import {
  fetchAgentCatalog,
  isExplicitModelSelection,
  knownProviderModelIds,
  rootAgentPinCandidates,
} from "@pi-desktop/host-runtime";
import {
  capabilitiesFromModelConfig,
  findSubagentProviderSource,
  resolveThinkingIntent,
  loadAppendSystemPrompt,
  loadInstructionChain,
  modelConfigWithBinding,
  optionalProviderHeaders,
  resolveAgentProviders,
  visionFromModelConfig,
} from "@pi-desktop/agent-runtime";
import { builtinSkills } from "../builtin-skills";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import type { UserMcpRuntime } from "../user-mcp";
import type { RuntimeState } from "./context";
import type { RuntimeProvider } from "./provider-catalog";
import type { LoadedSkillDocument } from "../skill-document";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { loadRemoteWorkspaceInstructions } from "../remote/remote-workspace-instructions.js";
import {
  resolveSessionAgentLaunch,
  type SessionAgentLaunchResolution,
} from "./agent-launch.js";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
  SHELL_NOT_FOUND: "SHELL_NOT_FOUND",
  PLAN_EXECUTION_INTERRUPTED: "PLAN_EXECUTION_INTERRUPTED",
  PLAN_PERMISSION_MODE_REQUIRED: "PLAN_PERMISSION_MODE_REQUIRED",
} as const;

export type SessionLaunchRuntimeDependencies = {
  runtimeState: RuntimeState;
  logger: Logger;
  userMcp: UserMcpRuntime;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  dataDir: string;
  vendorOAuth: VendorOAuth;
  modelsDevCatalog: ModelsDevCatalog;
  getWorkspacePath: () => string | null;
  pluginActiveInProject: (
    pluginId: string,
    projectPath: string | null | undefined,
  ) => boolean;
  bindingForModel: (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ) => ModelBinding | undefined;
  effectiveSubagentModelConfig: (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0],
  ) => {
    modelConfig: ReturnType<typeof modelConfigWithBinding>;
    capabilities: ReturnType<typeof capabilitiesFromModelConfig>;
  };
  normalizeThinkingLevel: (value: unknown) => SessionThinkingLevel;
};

export function createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
}: SessionLaunchRuntimeDependencies) {
  const isHostUnavailable = (error: unknown): boolean =>
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE;
  async function refreshUserMcp(
    projectPath: string | null | undefined = getWorkspacePath(),
  ): Promise<McpServerRecord[]> {
    // A dead transport is expected during shutdown and between supervised
    // restarts, and it rejects every call — warning about it would file the
    // routine case under the same log line as a registry that cannot be read.
    // The guard skips the calls that have not started; the catch covers the ones
    // already in flight when the transport closed.
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.active", {
        projectPath: projectPath ?? null,
      });
      const servers = result.servers ?? [];
      userMcp.setRecords(servers);
      return servers;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "mcp active list failed", { data: String(error) });
      }
      return [];
    }
  }

  /** The user's own skills, filtered to the ones a session on this project sees. */
  async function activeUserSkills(
    projectPath: string | undefined,
  ): Promise<UserSkillRecord[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ skills: UserSkillRecord[] }>("skills.active", {
        projectPath: projectPath ?? null,
      });
      return result.skills ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "skills list failed", { data: String(error) });
      }
      return [];
    }
  }

  /**
   * The unified agent catalog for one project scope, fetched fresh on every
   * launch so definition or organization edits take effect on the next prompt
   * (and a changed catalog cannot reuse-match a stale runtime). A remote
   * workspace is never scanned as a local directory: its catalog resolves at
   * the global level. Returns `undefined` when the host cannot answer —
   * callers degrade to the shipped builtin definition explicitly, never to
   * an empty fake catalog.
   */
  async function agentCatalogForProject(
    projectPath: string | undefined,
  ): Promise<AgentCatalog | undefined> {
    if (!runtimeState.host?.isAvailable()) return undefined;
    try {
      return await fetchAgentCatalog(runtimeState.host!, projectPath);
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "agent catalog failed", { data: String(error) });
      }
      return undefined;
    }
  }

  /** Built-in skill activation is host-owned and defaults on. */
  async function disabledBuiltinSkills(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) {
      throw new Error("host unavailable while reading built-in skill activation");
    }
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "skills.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin skill state failed", {
          data: String(error),
        });
      }
      throw error;
    }
  }

  /**
   * Load one of the user's own skill documents by id, or `null` if there is no
   * such skill — so the caller can fall through to the plugin catalog.
   *
   * The scope check is repeated here rather than trusted from the catalog: a
   * session can outlive the prompt that listed the skill, and re-scoping a skill
   * mid-session should take effect immediately.
   */
  async function loadUserSkillBody(
    id: string,
    projectPath: string | null,
  ): Promise<LoadedSkillDocument | null> {
    if (!runtimeState.host || id.includes("/")) return null;
    const result = await runtimeState.host!.call<{
      skill: UserSkillRecord | null;
      body: string | null;
    }>("skills.read", { id, projectPath });
    const skill = result.skill;
    if (!skill || typeof result.body !== "string") return null;
    if (!isActiveInProject(skill, projectPath)) {
      throw new Error(`skill "${id}" is not enabled for this project`);
    }
    return { id: skill.id, name: skill.name, body: result.body, location: skill.path };
  }

  async function resolveEffectiveCommandShell(): Promise<CommandShellCatalog> {
    if (!runtimeState.host) throw new Error("host unavailable");
    const catalog = await runtimeState.host!.call<CommandShellCatalog>("commandShells.list");
    if (!isCommandShellCatalog(catalog)) {
      throw Object.assign(new Error("Host returned an invalid command shell catalog"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (!catalog.effective || !catalog.effective.available) {
      throw Object.assign(
        new Error("No available command shell is configured for this session"),
        { errorCode: ErrorCodes.SHELL_NOT_FOUND },
      );
    }
    return catalog;
  }

  /**
   * The worktree root of an isolated session, resolved by host-core from its
   * own registry; `undefined` for every other session. A missing worktree
   * fails the launch instead of silently falling back to the main checkout.
   */
  async function isolatedWorkspaceRoot(
    sessionId: string,
    session: { worktree?: unknown } | null | undefined,
  ): Promise<string | undefined> {
    if (!session?.worktree) return undefined;
    if (!runtimeState.host) throw new Error("host unavailable");
    const result = await runtimeState.host.call<{ path?: string }>("worktree.location", {
      sessionId,
    });
    const root = typeof result.path === "string" ? result.path.trim() : "";
    if (!root) throw new Error("isolated worktree location unavailable");
    return root;
  }
  /**
   * Resolve the selected Agent against the unified catalog for this session's
   * project. The catalog is the only authority — including for the builtin
   * id, which a user definition may shadow — and the shipped builtin
   * definition is the explicit fallback when the catalog cannot answer. A
   * remote workspace is never scanned as a local directory: its Agent scope
   * is the global level. See `resolveSessionAgentLaunch` for the contract.
   */
  async function primaryAgentLaunch(
    sessionId: string,
    agentId: AgentId,
    scopeProjectPath: string | undefined,
    catalog?: AgentCatalog,
  ): Promise<SessionAgentLaunchResolution> {
    return resolveSessionAgentLaunch({
      agentId,
      projectPath: scopeProjectPath,
      loadCatalog: async (projectPath) => catalog ?? (await agentCatalogForProject(projectPath)),
      logger: {
        unavailable: (error) =>
          logger.app("session", "warn", "agent catalog unavailable; using builtin agent", {
            sessionId,
            data: { agentId, ...(error ? { error: String(error) } : {}) },
          }),
        missing: () =>
          logger.app("session", "warn", "agent not found; using builtin agent", {
            sessionId,
            data: { agentId },
          }),
      },
    });
  }

  async function resolveAgentRuntimeLaunch(
    sessionId: string,
    session: any,
    settings: any,
    overrides: {
      agentId?: AgentId;
      /** @deprecated Legacy session modes normalize to the primary Agent. */
      mode?: Mode;
      turnId?: string;
      providerId?: string;
      modelId?: string;
      /**
       * Where the session's stored model choice came from; only `"user"`
       * outranks the launched agent's stored model preference.
       */
      modelSelectionSource?: ModelSelectionSource | null;
      thinkingLevel?: SessionThinkingLevel;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    await modelsDevCatalog.ensureLoaded();
    const remoteWorkspace = session.remoteWorkspace as { hostKey: string; path: string } | undefined;
    const remoteBoot = remoteWorkspace ? getActiveRemoteHostsBoot() : null;
    if (remoteWorkspace && !remoteBoot) throw new Error("remote host unavailable");
    const commandShell = remoteWorkspace
      ? await remoteBoot!.workspaceCommandShell(remoteWorkspace.hostKey)
      : (await resolveEffectiveCommandShell()).effective!;
    const providers = await runtimeState.host!.call<{ providers: RuntimeProvider[] }>(
      "providers.list",
      { includeDisabled: false },
    );
    for (const row of providers.providers) modelsDevCatalog.configureAccount(row);
    // The unified catalog is fetched before provider selection because the
    // root definition's own model preference participates in it (ADR 0354).
    // A remote workspace resolves at the global level, never a local scan.
    const catalogScopeProjectPath = remoteWorkspace
      ? undefined
      : typeof session.projectPath === "string" && session.projectPath.trim()
        ? session.projectPath.trim()
        : undefined;
    const agentCatalog = await agentCatalogForProject(catalogScopeProjectPath);
    const rootAgentId = normalizeAgentId(
      overrides.agentId ?? overrides.mode ?? session.agentId ?? session.mode ??
        settings.defaultAgentId ??
        settings.defaultMode ??
        DEFAULT_AGENT_ID,
    );
    const rootAgentLaunch = await primaryAgentLaunch(
      sessionId,
      rootAgentId,
      catalogScopeProjectPath,
      agentCatalog,
    );
    const requestedProviderId = overrides.providerId ?? session.providerId;
    const extensionAgentKey = requestedProviderId
      ? trustedExtensionAgentKeyFromProviderId(requestedProviderId)
      : undefined;
    // Root model precedence (ADR 0354): an explicit user choice outranks the
    // launched agent's stored preference, which outranks the environment
    // default. Only a `modelSelectionSource: "user"` marker (stored, or the
    // per-turn override's own marker) counts as explicit; a per-turn
    // provider/model alone (automatic send paths carry one) never does, and
    // an automatic stored value never defeats the agent's pin. A pin naming
    // a provider with no enabled row is skipped, never fatal. An explicit
    // user choice naming a missing provider keeps the prior fail-closed
    // behavior (the `!` lookup yields undefined and the no-provider error
    // below fires) rather than silently substituting the agent's pin.
    const explicitUserModel = isExplicitModelSelection(
      {
        modelSelectionSource: session.modelSelectionSource,
        providerId: session.providerId,
        modelId: session.modelId,
      },
      overrides,
    );
    // A pin names its provider by id, vendor key, or display name (the
    // spelling a person writes in a definition); resolve it against the
    // enabled rows the same way delegate bindings resolve theirs, and
    // carry the row id forward so selection below stays by-id. Candidates
    // are tried in [model, ...fallbackModels] order: a pin the provider is
    // no longer known to offer (or a vendor account cannot serve) is
    // skipped for the next fallback instead of silently launching on a
    // delisted model. When every candidate resolved to a row but none is
    // offered, fail diagnosably; an unknown model list never rejects a pin.
    let agentPin: { providerId: string; modelId: string } | undefined;
    let chosenVendorBinding: Awaited<ReturnType<VendorOAuth["bindingFor"]>> | undefined;
    if (!extensionAgentKey && !explicitUserModel) {
      const enabled = providers.providers.filter((item) => item.enabled !== false);
      const candidates = rootAgentPinCandidates(rootAgentLaunch.agentDefinition, (providerId) =>
        findSubagentProviderSource(providerId, enabled),
      );
      for (const { pin, row } of candidates) {
        const known = knownProviderModelIds(row);
        if (known && !known.has(pin.modelId.trim().toLowerCase())) continue;
        if (row.authKind === OAUTH_AUTH_KIND) {
          const binding = await vendorOAuth.bindingFor(row.id, pin.modelId).catch(() => undefined);
          if (!binding) continue;
          chosenVendorBinding = binding;
        }
        agentPin = pin;
        break;
      }
      if (!agentPin && candidates.length > 0) {
        throw Object.assign(
          new Error(
            `Agent "${rootAgentLaunch.agentId}" model pins are not offered by their providers: ${candidates
              .map(({ pin }) => `${pin.providerId}/${pin.modelId}`)
              .join(", ")}`,
          ),
          { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED },
        );
      }
    }
    const provider: RuntimeProvider = extensionAgentKey
      ? {
          id: requestedProviderId!,
          name: "Plugin agent",
          modelId: overrides.modelId ?? session.modelId,
          authKind: "none",
          extensionAgentKey,
        }
      : explicitUserModel && requestedProviderId
        ? providers.providers.find((item) => item.id === requestedProviderId && item.enabled !== false)!
        : agentPin
          ? providers.providers.find((item) => item.id === agentPin.providerId && item.enabled !== false)!
          : requestedProviderId
            ? providers.providers.find((item) => item.id === requestedProviderId && item.enabled !== false)!
            :
            providers.providers.find((item) => item.id === settings.defaultProviderId) ||
            providers.providers.find(
              (item) => item.hasSecret || item.hasOauth || item.authKind === "none",
            ) ||
            providers.providers[0];
    if (!provider) {
      throw Object.assign(new Error("No provider configured"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    modelsDevCatalog.configureAccount(provider);
    // Plugin-owned agents resolve credentials and transport inside the trusted
    // extension; the host never reads or injects a secret for them.
    const isExtensionAgent = Boolean(extensionAgentKey);
    const isVendorAccount = !isExtensionAgent && provider.authKind === OAUTH_AUTH_KIND;
    const secret = isExtensionAgent || isVendorAccount
      ? { value: undefined }
      : await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
          id: provider.id,
        });
    if (!secret.value && !isExtensionAgent && !isVendorAccount && provider.authKind !== "none") {
      throw Object.assign(new Error("Provider API key missing"), {
        errorCode: ErrorCodes.PROVIDER_SECRET_MISSING,
      });
    }
    const modelId = isExtensionAgent
      ? overrides.modelId ?? session.modelId
      : (provider.id === requestedProviderId && explicitUserModel
        ? overrides.modelId ?? session.modelId
        : undefined) ||
      (agentPin?.providerId === provider.id ? agentPin.modelId : undefined) ||
      (provider.id === requestedProviderId
        ? overrides.modelId ?? session.modelId
        : undefined) ||
      (provider.id === settings.defaultProviderId
        ? settings.defaultModelId
        : undefined) ||
      provider.models?.[0]?.id ||
      provider.defaultModelId;
    if (!modelId) {
      throw Object.assign(new Error("No model selected for provider"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    if (isImageGenerationModel(
      imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration),
      provider.id,
      modelId,
    )) {
      throw Object.assign(new Error("The image model cannot be used for conversation; select a chat model"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    // The authenticated collection owns a vendor account's available model IDs
    // and wire endpoint. models.dev owns metadata; one account can span multiple
    // wire APIs and gateway catalogs.
    const vendorBinding =
      isVendorAccount && chosenVendorBinding && agentPin?.providerId === provider.id && agentPin.modelId === modelId
        ? chosenVendorBinding
        : isVendorAccount
          ? await vendorOAuth.bindingFor(provider.id, modelId).catch(() => undefined)
          : undefined;
    if (isVendorAccount && !vendorBinding) {
      throw Object.assign(
        new Error(`Vendor account does not offer model "${modelId}"`),
        { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED },
      );
    }
    const storedModel = bindingForModel(provider, modelId);
    const apiStyle = vendorBinding?.apiStyle ?? provider.apiStyle;
    const baseUrl = vendorBinding?.baseUrl ?? provider.baseUrl;
    const catalogModelConfig = vendorBinding?.modelConfig ??
      catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl,
        apiStyle,
        modelId,
      });
    const modelConfig = catalogModelConfig;
    const thinkingIntent = resolveThinkingIntent(
      { ...capabilitiesFromModelConfig(modelConfig), modelConfig },
      normalizeThinkingLevel(
        overrides.thinkingLevel ??
          (provider.id === requestedProviderId ? session.thinkingLevel : undefined) ??
          rootAgentLaunch.agentDefinition.thinkingLevel ??
          storedModel?.defaultThinkingLevel,
      ),
    );
    const thinkingLevel = thinkingIntent.level;
    const thinkingModelConfig = thinkingIntent.modelConfig ?? modelConfig;
    const thinkingCapabilities = capabilitiesFromModelConfig(thinkingModelConfig);
    const projectPath =
      typeof session.projectPath === "string" && session.projectPath.trim()
        ? session.projectPath.trim()
        : undefined;
    const localInstructionRoot = remoteWorkspace ? undefined : projectPath;
    // ADR 0329: an isolated session reads and writes files in its worktree.
    // `projectPath` stays the project identity (memory, skills, plugins, MCP,
    // subagents, group context); only files follow `workspaceRoot`. Remote
    // workspaces are never isolated.
    const workspaceRoot = remoteWorkspace
      ? undefined
      : await isolatedWorkspaceRoot(sessionId, session);
    let projectInstructions = await loadInstructionChain(
      remoteWorkspace ? undefined : (workspaceRoot ?? projectPath),
    );
    if (remoteWorkspace) {
      projectInstructions = await loadRemoteWorkspaceInstructions(
        remoteBoot!.workspaceFiles, remoteWorkspace, projectInstructions,
      );
    }
    // APPEND_SYSTEM.md only (issue #542): additive user instructions, resolved
    // once per launch and in a separate layer from the primary Agent persona.
    // A change retires the runtime through the reuse match. `SYSTEM.md` is
    // retired: the persona comes from the Agent catalog, never a context file.
    // A remote workspace root is not a local directory, so its project layer
    // is never scanned; `localInstructionRoot` is already undefined there.
    const appendSystemPrompt = await loadAppendSystemPrompt(localInstructionRoot);
    let projectMemory: string | undefined;
    if (projectPath) {
      try {
        const result = await runtimeState.host!.call<{
          context?: {
            roots?: Array<{ path?: string }>;
            instructions?: string;
            memory?: { content?: string };
          } | null;
        }>("project.group.context", { path: projectPath });
        const groupRoots = result.context?.roots ?? [];
        // An isolated session's root is its worktree; the group's other roots
        // are outside it and are not advertised (ADR 0329).
        const groupRootGuide = !workspaceRoot && groupRoots.length > 1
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
              ...(groupRootGuide
                ? [{ source: "ChatGPT Project folders", content: groupRootGuide }]
                : []),
              ...(groupInstructions
                ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
                : []),
            ],
          };
        }
        const groupMemory = result.context?.memory?.content?.trim();
        if (groupMemory) projectMemory = groupMemory;
        if (!result.context) {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        }
      } catch {
        // Project context is best effort; it must never prevent a session launch.
        try {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        } catch {
          // Legacy memory is also best effort.
        }
      }
    }
    sessionProjects.set(sessionId, projectPath ?? null);
    // Everything below is filtered by activation scope: a plugin, MCP server or
    // skill limited to certain projects must be invisible to a session on any
    // other one — not merely refused when called, since a tool the model can see
    // is a tool it will try.
    const userSkills = await activeUserSkills(projectPath);
    await refreshUserMcp(projectPath);
    const userMcpTools = await userMcp.toolsForProject(projectPath ?? null);
    // Skill catalog (D174): only id/name/description cross to the sidecar; the
    // document body is fetched on demand through the local `Skill` tool. Host
    // skills come first so a plugin's entry reads as a refinement of them, and
    // the user's own skills come last so they win a name clash in the model's
    // reading order.
    const pluginSkills = [
      ...builtinSkills({
        workspacePath: projectPath,
        pluginPaths: plugins.listLoaded().map((loaded) => loaded.path),
        disabledIds: await disabledBuiltinSkills(),
      }),
      ...plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      ...userSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
    ];
    // Delegates (ADR 0354): the unified catalog fetched above is the only
    // definition source — no local Markdown scan, no separate builtin merge.
    // It is re-read per launch so editing a definition or the organization
    // takes effect on the next prompt, and every pinned model is resolved
    // here because credentials and the models.dev catalog live on this side.
    // Availability (enabled in this project) is already applied by the
    // catalog projection; a delegate the model can see is one it will try.
    const subagentBindings = await resolveAgentProviders({
      definitions: availableAgents(rootAgentLaunch.agentCatalog),
      providers: providers.providers,
      getSecret: async (id: string) =>
        (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
      resolveVendorBinding: (pinned, pinnedModelId) =>
        vendorOAuth.bindingFor(pinned.id, pinnedModelId),
      resolveModel: async (pinned, pinnedModelId) => {
        const catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
          providerId: pinned.id,
          vendorKey: pinned.vendorKey,
          baseUrl: pinned.baseUrl,
          apiStyle: pinned.apiStyle,
          modelId: pinnedModelId,
        });
        const configuredProvider = providers.providers.find(
          (candidate) => candidate.id === pinned.id,
        );
        return configuredProvider
          ? effectiveSubagentModelConfig(
              configuredProvider,
              pinnedModelId,
              catalogModelConfig,
            )
          : {
              modelConfig: catalogModelConfig,
              capabilities: capabilitiesFromModelConfig(catalogModelConfig),
            };
      },
    });
    // Delegation model catalog: every model binding flagged
    // `availableForSubagents` is pre-resolved so the system prompt can list
    // them and the parent agent can pass them to `Task.model` without an
    // extra RPC round-trip. Statically pinned entries from definitions take
    // precedence — they were resolved above with stricter diagnostics.
    const subagentModelKeys: string[] = [];
    for (const row of providers.providers) {
      if (!row.enabled) continue;
      for (const binding of row.models ?? []) {
        if (!binding.availableForSubagents) continue;
        let key = `${row.vendorKey ?? row.name}/${binding.id}`;
        // Two provider rows can share a vendor alias. Opting in one row must
        // not authorize the credential-bearing pin resolved from another row.
        if (subagentBindings.providers[key]?.id && subagentBindings.providers[key].id !== row.id) {
          key = `${row.id}/${binding.id}`;
        }
        if (subagentBindings.providers[key]) {
          subagentModelKeys.push(key);
          continue; // already resolved, and independently opted in
        }
        const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
        let apiKey = "";
        if (!isVendorAccount && row.authKind !== "none") {
          try {
            apiKey =
              (
                await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
                  id: row.id,
                })
              ).value ?? "";
          } catch {
            continue; // skip if secret unavailable
          }
          if (!apiKey) continue;
        }
        let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
        if (isVendorAccount) {
          const vb = await vendorOAuth.bindingFor(row.id, binding.id);
          if (!vb) continue;
          catalogModelConfig =
            vb.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
              providerId: row.id,
            vendorKey: row.vendorKey,
              baseUrl: vb.baseUrl ?? row.baseUrl,
              apiStyle: vb.apiStyle ?? row.apiStyle,
              modelId: binding.id,
            });
        } else {
          catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
            providerId: row.id,
            vendorKey: row.vendorKey,
            baseUrl: row.baseUrl,
            apiStyle: row.apiStyle,
            modelId: binding.id,
          });
        }
        const effective = effectiveSubagentModelConfig(
          row,
          binding.id,
          catalogModelConfig,
        );
        const mc = effective.modelConfig;
        const caps = effective.capabilities;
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
          supportsReasoning: caps.supportsReasoning,
          supportedThinkingLevels: [...caps.supportedThinkingLevels],
          ...(mc ? { modelConfig: mc } : {}),
        };
        subagentModelKeys.push(key);
      }
    }

    const subagentDiagnostics = [
      ...rootAgentLaunch.agentCatalog.diagnostics.map((diagnostic) => diagnostic.message),
      ...subagentBindings.diagnostics,
    ];
    if (subagentDiagnostics.length > 0) {
      logger.app("session", "warn", "agent definitions have problems", {
        sessionId,
        data: { diagnostics: subagentDiagnostics },
      });
    }
    // Bind the vendor-account rows this turn is allowed to sign requests with:
    // the session's own provider plus any row a pinned subagent resolved to. The
    // sidecar may then ask main for request auth, but only for a row named here,
    // and the set is rewritten on every launch.
    runtimeState.sidecar?.setVendorAuthBindings(
      sessionId,
      [
        provider.id,
        ...Object.values(subagentBindings.providers).map((binding) => binding.id),
      ]
        .map((id) => providers.providers.find((row) => row.id === id))
        .flatMap((row) =>
          row?.authKind === OAUTH_AUTH_KIND
            ? [{ providerId: row.id }]
            : [],
        ),
    );
    // The root definition was resolved with the catalog fetched above (the
    // same object the delegate bindings were projected from), so persona,
    // tools, model preference, and delegation all describe one snapshot.
    const primaryAgent = rootAgentLaunch;
    // Authoritative session permission ceiling for delegated work: the
    // persisted session mode, with `inherit` resolved against the global
    // default exactly as primary permission semantics resolve it. Always a
    // concrete mode (fail-closed `ask` when neither source names one) so a
    // reused runtime refreshes its seeded ceiling on every launch instead
    // of dropping it. A renderer-supplied per-turn override never widens
    // this: `permissionMode` on `agent.prompt` stays a separate record.
    const sessionPermissionScope = resolveEffectivePermissionMode(
      session.permissionMode,
      settings?.defaultPermissionMode,
    );
    let jevApiKey: string | undefined;
    if (settings.jevEnabled === true) {
      try {
        const saved = await runtimeState.host!.call<{ value?: string | null }>(
          "secrets.getForRuntime",
          { secretRef: JEV_API_KEY_SECRET_REF },
        );
        if (typeof saved.value === "string" && saved.value.trim().length > 0) {
          jevApiKey = saved.value;
        }
      } catch {
        logger.app("session", "warn", "Jev API key could not be loaded", {
          sessionId,
        });
      }
    }
    return {
      providerId: provider.id,
      modelId,
      projectPath,
      workspaceRoot,
      sidecarParams: {
        sessionId,
        agentId: primaryAgent.agentId,
        // Session permission ceiling seeded at launch; a reused runtime
        // refreshes it from these params on every launch (never omitted).
        sessionPermissionScope,
        // Canonical definition + catalog (ADR 0354): the runtime derives
        // persona, tools, delegation, and delegate model pins from these.
        // The persona is always an explicit value: the builtin product
        // prompt when no definition resolved, never an omission.
        agentDefinition: primaryAgent.agentDefinition,
        agentCatalog: primaryAgent.agentCatalog,
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel,
        infiniteProviderRetry: settings.infiniteProviderRetry === true,
        // Persistent wake defaults: normalized once here so every runtime —
        // fresh or reused — starts from the configured base, and `TaskWait`
        // merges only the fields its own call validly overrides.
        subagentWakeup: normalizeSubagentWakeupSettings(
          (settings as { subagentWakeup?: SubagentWakeupSettings }).subagentWakeup,
        ),
        // Delegate self-handoff: one normalized trigger for every delegate
        // this session spawns; absent settings normalize to off.
        subagentSelfHandoff: normalizeSubagentSelfHandoffSettings(
          (settings as { subagentSelfHandoff?: SubagentSelfHandoffSettings })
            .subagentSelfHandoff,
        ),
        // Main-session auto self-handoff: one normalized trigger for the
        // main session only; delegates never read it. Absent is off.
        mainSelfHandoff: normalizeMainSelfHandoffSettings(
          (settings as { mainSelfHandoff?: MainSelfHandoffSettings })
            .mainSelfHandoff,
        ),
        // Continue-on-text: delegated loops keep running after an ordinary
        // text turn until they call the terminate tool. Absent means false,
        // which is the passive behavior older settings documents had.
        subagentContinueOnText:
          (settings as { subagentContinueOnText?: unknown })
            .subagentContinueOnText === true,
        ...(jevApiKey ? { jevApiKey } : {}),
        commandShell,
        scratchDir: join(dataDir, "scratch", sessionId),
        attachmentsDir: join(dataDir, "attachments"),
        projectPath,
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        appendSystemPrompt,
        projectInstructions,
        projectMemory,
        provider: {
          id: provider.id,
          name: provider.name,
          vendorKey: provider.vendorKey,
          baseUrl,
          modelId,
          apiKey: secret.value || "",
          authKind: provider.authKind,
          extensionAgentKey: provider.extensionAgentKey,
          apiStyle,
          ...optionalProviderHeaders(provider.headers),
          supportsReasoning: thinkingCapabilities.supportsReasoning,
          supportsVision: visionFromModelConfig(modelConfig),
          supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
          ...(thinkingModelConfig ? { modelConfig: thinkingModelConfig } : {}),
        },
        pluginTools: [
          ...plugins
            .getTools()
            .filter((tool) => pluginActiveInProject(tool.pluginId, projectPath))
            .map((tool) => ({
              name: tool.fullName,
              description: tool.description,
              parameters: tool.schema ?? { type: "object", properties: {} },
              ...(tool.risk === "low" || tool.risk === "medium" || tool.risk === "high"
                ? { risk: tool.risk as Risk }
                : {}),
              // Plan-safe action list rides along so the plugin runner can
              // enforce the per-action restriction at execute time (ADR 0211).
              ...(tool.planSafeActions && tool.planSafeActions.length > 0
                ? { planSafeActions: tool.planSafeActions }
                : {}),
            })),
          ...userMcpTools.map((tool) => ({
            name: tool.fullName,
            mcpServerId: tool.serverId,
            description: tool.description,
            parameters: tool.schema ?? { type: "object", properties: {} },
          })),
        ],
        // Plugin skills (D174): only the catalog crosses to the sidecar; the
        // document body is fetched on demand through the local `Skill` tool.
        pluginSkills,
        // Trusted extensions enabled for this project (spec 16 §3.2). The set
        // is part of the runtime match, so a toggle retires the runtime.
        trustedExtensions: plugins
          .getAgentExtensions()
          .filter((extension) => pluginActiveInProject(extension.pluginId, projectPath))
          .map((extension) => ({
            id: extension.id,
            entry: extension.entry,
            label: extension.pluginName,
            source: "plugin" as const,
            root: extension.root,
          })),
        subagentProviders: subagentBindings.providers,
        subagentModelKeys,
      },
    };
  }
  return {
    refreshUserMcp,
    activeUserSkills,
    agentCatalogForProject,
    disabledBuiltinSkills,
    loadUserSkillBody,
    resolveEffectiveCommandShell,
    resolveAgentRuntimeLaunch,
  };
}
