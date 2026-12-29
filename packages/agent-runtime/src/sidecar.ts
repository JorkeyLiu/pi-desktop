import { parseMcpServerIds, parseMcpToolNames } from "./mcp-tool-selection.js";
/**
 * Node pi agent sidecar.
 * Protocol: NDJSON JSON-RPC on stdio with Electron main.
 * Host access is proxied through main (single host-core process).
 */
import { randomUUID } from "node:crypto";
import type { ModelAuth } from "@earendil-works/pi-ai";
import { ParentHostProxy } from "./parent-host-proxy.js";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import { classifyAgentError } from "./agent-errors.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import {
  admitContextUndo,
  admitTaskFlowRebuild,
  parseContextRebuildAnchor,
  parseContextRebuildMode,
} from "./sidecar-rebuild-admission.js";
import { resolveAgentPromptForwarding } from "./sidecar-prompt.js";
import {
  assertTrustedStartupCompaction,
  compactionProvenanceForRead,
  hasCompactionProvenance,
} from "./compaction-trust.js";
import { resolveSubagentInputAttachments } from "./sidecar-subagent-input.js";
import { resolveAdmittedSessionPermissionScope } from "./sidecar-permission.js";
import {
  DesktopAgentRuntime,
  type PluginToolDef,
  type RuntimePrompt,
  type RuntimePromptAttachment,
  type RuntimeProviderConfig,
  type SteerModelBinding,
} from "./runtime.js";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import type { SessionMessageOrigin, TrustedExtensionSpec } from "@pi-desktop/shared";
import {
  delegationRunsForRead,
  delegationRunHistoryForDetail,
  hasIndependentDelegationRuns,
  runtimeProjectionForRead,
} from "@pi-desktop/shared";
import type { ProjectInstructions } from "./project-instructions.js";
import {
  normalizeSupportedThinkingLevels,
  normalizeThinkingLevel,
} from "./sidecar-config.js";
import { matchesExpectedTurnId } from "./turn-target.js";
import { applySubagentWakeupConfigure } from "./sidecar-subagent-wakeup.js";
import { applySubagentSelfHandoffConfigure } from "./sidecar-subagent-self-handoff.js";
import { applyNodeNetworkProxy } from "./node-proxy.js";
import { applyAdditiveDefaultCaCertificates } from "./system-ca.js";
import { NATIVE_PI_SESSION_PREFIX } from "./native-pi-session-id.js";
import {
  BUILTIN_DEFAULT_AGENT,
  CONTEXT_COMPACTION_RETIRED_MESSAGE,
  ErrorCodes,
  isCommandShellOption,
  normalizeAgentId,
  normalizeNetworkProxy,
  OAUTH_AUTH_KIND,
  NDJSON_HISTORY_ARRAY_PATHS,
  readNdjsonValues,
} from "@pi-desktop/shared";
import type {
  AgentEventEnvelope,
  AskToolResolution,
  AgentId,
  AgentCatalog,
  AgentDefinition,
  SubagentWakeupSettings,
  SubagentSelfHandoffSettings,
  MainSelfHandoffSettings,
  ContextCompactionRecord,
  ContextCompactionSettings,
  ContextRebuildMode,
  CommandShellOption,
  SessionThinkingLevel,
  UiMessage,
} from "@pi-desktop/shared";

type RuntimeMap = Map<string, DesktopAgentRuntime>;

type NativePiServiceFactory = typeof import("./native-pi-session.js")["nativePiService"];
let nativePiServiceFactory: NativePiServiceFactory | undefined;

async function getNativePiService() {
  if (!nativePiServiceFactory) {
    nativePiServiceFactory = (await import("./native-pi-session.js")).nativePiService;
  }
  return nativePiServiceFactory();
}

const runtimes: RuntimeMap = new Map();
const hostProxy = new ParentHostProxy();
const testRuntimeIds = new WeakMap<DesktopAgentRuntime, string>();
function testRuntimeIdentity(sessionId: string) {
  if (process.env.PI_DESKTOP_PLAN_UI_PROBE !== "1") {
    throw Object.assign(new Error("test runtime identity RPC is unavailable"), {
      rpcCode: -32601,
    });
  }
  const runtime = runtimes.get(sessionId);
  if (!runtime) {
    throw Object.assign(new Error("runtime not found for session"), {
      rpcCode: -32000,
      errorCode: "RUNTIME_NOT_FOUND",
    });
  }
  let runtimeId = testRuntimeIds.get(runtime);
  if (!runtimeId) {
    runtimeId = randomUUID();
    testRuntimeIds.set(runtime, runtimeId);
  }
  const status = runtime.getStatus();
  return {
    runtimeId,
    sessionId: runtime.sessionId,
    agentId: runtime.getAgentId(),
    modelId: status.modelId,
    status: {
      isRunning: status.isRunning,
      currentTurnId: status.currentTurnId,
      pendingToolConfirmations: status.pendingToolConfirmations,
    },
  };
}

type RuntimeParams = {
  sessionId: string;
  /** Resolved root agent definition selected at launch (ADR 0354). */
  agentDefinition?: AgentDefinition;
  /** Frozen catalog snapshot incl. organization for this execution tree. */
  agentCatalog?: AgentCatalog;
  /**
   * Projection a queued `agent.rebuildContext` installs.
   */
  rebuildMode?: ContextRebuildMode;
  /**
   * Last message an anchored `agent.rebuildContext` projects (inclusive).
   * Separate from `rebuildMode` for the same reason; absent is a tail rebuild.
   */
  rebuildAnchorMessageId?: string;
  /** Durable host turn ID for the prompt currently being executed. */
  turnId?: string;
  thinkingLevel?: SessionThinkingLevel;
  infiniteProviderRetry?: boolean;
  /** Opt-in TypeSafe classifier credential resolved by Electron main. */
  jevApiKey?: string;
  provider: RuntimeProviderConfig;
  commandShell: CommandShellOption;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387). */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Provider bindings for pinned models, keyed by `agentModelKey`. */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Opted-in override keys, separate from definition-only pinned bindings. */
  subagentModelKeys?: string[];
  scratchDir?: string;
  /** Session-bound workspace root supplied by Electron main. */
  projectPath?: string;
  remoteWorkspace?: { hostKey: string; path: string };
  /** An isolated session's worktree root, supplied by Electron main (ADR 0329). */
  workspaceRoot?: string;
  /** Additive `APPEND_SYSTEM.md` instructions resolved by Electron main. */
  appendSystemPrompt?: string;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  compactionSettings?: ContextCompactionSettings;
  /** Persistent delegation-wake defaults (AppSettings.subagentWakeup). */
  subagentWakeup?: SubagentWakeupSettings;
  /** Persistent delegate self-handoff trigger (AppSettings.subagentSelfHandoff). */
  subagentSelfHandoff?: SubagentSelfHandoffSettings;
  /** Main-session auto self-handoff trigger (AppSettings.mainSelfHandoff). */
  mainSelfHandoff?: MainSelfHandoffSettings;
  attachmentsDir?: string;
  /** Session permission ceiling seeded at launch (ask/accept-edits/auto); legacy alias: permissionMode. */
  sessionPermissionScope?: string;
  permissionMode?: string;
  userMessageId?: string;
  /**
   * The prompt text persisted for this turn when it differs from the model
   * text in `content`. Absent for legacy callers and identical prompts.
   */
  visibleText?: string;
  sessionMessage?: SessionMessageOrigin;
  attachments?: RuntimePromptAttachment[];
};

function write(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

/**
 * Attach the vendor-account auth resolver to a provider binding.
 *
 * The launch payload for an OAuth row carries no credential at all — main
 * strips it — so the sidecar hands pi-ai a callback that asks main for request
 * auth instead. Main answers only for a provider it bound to this session, and
 * only with a short-lived `ModelAuth`; the refresh token stays on its side.
 */
function withVendorAuth<T extends RuntimeProviderConfig>(
  sessionId: string,
  provider: T,
): T {
  if (provider?.authKind !== OAUTH_AUTH_KIND) return provider;
  return {
    ...provider,
    resolveAuth: () =>
      hostProxy.call<ModelAuth>("provider.resolveAuth", {
        sessionId,
        providerId: provider.id,
      }),
  };
}

function notify(method: string, params: unknown) {
  write({ jsonrpc: "2.0", method, params });
}

function respond(id: string | number, result?: unknown, error?: unknown) {
  if (error) write({ jsonrpc: "2.0", id, error });
  else write({ jsonrpc: "2.0", id, result });
}

async function runtimeFor(
  params: RuntimeParams,
  currentPrompt?: string,
): Promise<DesktopAgentRuntime> {
  const sessionId = String(params.sessionId);
  const agentDefinition = params.agentDefinition ?? BUILTIN_DEFAULT_AGENT;
  const agentId = normalizeAgentId(agentDefinition.id);
  if (!isCommandShellOption(params.commandShell) || !params.commandShell.available) {
    throw Object.assign(new Error("active command shell is invalid or unavailable"), {
      rpcCode: -32000,
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  const providerInput = params.provider;
  const provider = withVendorAuth(sessionId, {
    ...providerInput,
    supportsReasoning: providerInput?.supportsReasoning === true,
    supportedThinkingLevels: normalizeSupportedThinkingLevels(
      providerInput?.supportedThinkingLevels,
      providerInput?.supportsReasoning === true,
    ),
  });
  const thinkingLevel = normalizeThinkingLevel(params.thinkingLevel);
  const sessionPermissionScopeRaw = params.sessionPermissionScope ?? params.permissionMode;
  const sessionPermissionScope = sessionPermissionScopeRaw === "ask" || sessionPermissionScopeRaw === "accept-edits" || sessionPermissionScopeRaw === "auto" ? sessionPermissionScopeRaw : undefined;
  const pluginTools = params.pluginTools ?? [];
  const pluginSkills = params.pluginSkills ?? [];
  const trustedExtensions = params.trustedExtensions ?? [];
  const agentCatalog = params.agentCatalog;
  const subagentModelKeys = params.subagentModelKeys ?? [];
  const subagentProviders = Object.fromEntries(
    Object.entries(params.subagentProviders ?? {}).map(([key, pinned]) => [
      key,
      withVendorAuth(sessionId, pinned),
    ]),
  );
  if (
    !provider?.modelId ||
    (!provider.apiKey &&
      provider.authKind !== "none" &&
      provider.authKind !== OAUTH_AUTH_KIND)
  ) {
    throw Object.assign(new Error("model/provider not configured"), {
      rpcCode: -32000,
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  }

  const existing = runtimes.get(sessionId);
  if (existing?.getStatus().isRunning) {
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }
  const reusable = existing?.matches({
    agentDefinition,
    agentCatalog,
    provider,
    thinkingLevel,
    pluginTools,
    pluginSkills,
    trustedExtensions,
    subagentProviders,
    subagentModelKeys,
    mainSelfHandoff: params.mainSelfHandoff,
    jevApiKey: params.jevApiKey,
    projectInstructions: params.projectInstructions,
    appendSystemPrompt: params.appendSystemPrompt,
    projectMemory: params.projectMemory,
    projectPath: params.projectPath,
    remoteWorkspace: params.remoteWorkspace,
    workspaceRoot: params.workspaceRoot,
    commandShell: params.commandShell,
  })
    ? existing
    : undefined;
  if (existing && !reusable) {
    // A config change must never silently dispose children that are still
    // running: refuse the launch and keep them observable instead of aborting
    // them behind the caller's back.
    if (existing.hasRunningDelegations()) {
      throw Object.assign(new Error("session already has an active turn"), {
        rpcCode: -32000,
        errorCode: "AGENT_BUSY",
      });
    }
    await existing.dispose();
    runtimes.delete(sessionId);
  }
  if (reusable) {
    reusable.setPluginSkills(pluginSkills);
    reusable.setCompactionSettings(params.compactionSettings);
    reusable.setInfiniteProviderRetry(params.infiniteProviderRetry === true);
    reusable.setSubagentWakeup(params.subagentWakeup);
    reusable.setSubagentSelfHandoff(params.subagentSelfHandoff);
    reusable.setSessionPermissionScope(sessionPermissionScope);
    reusable.setAgentDefinition(agentDefinition);
    return reusable;
  }

  let history: UiMessage[] = [];
  let compaction: ContextCompactionRecord | undefined;
  let compactions: ContextCompactionRecord[] | undefined;
  let compactionProvenanceVerified = false;
  let independentDelegationRunsBoot = false;
  let independentDelegationRunHistory: ReturnType<
    typeof delegationRunHistoryForDetail
  >;
  {
    // Cold start only: this one unbounded, unscoped read asks the host for
    // the runtime projection (child tool bodies excluded, shells marked)
    // and for the independent delegation-run path (`delegationRuns`),
    // which additionally omits every non-structural child row instead of
    // shelling it. It also opts in to `compactionProvenance`: a matching
    // host declares that the checkpoint chain it served is the validated
    // chain, and the startup compaction trust gate below refuses the boot
    // when a non-empty chain arrives without that declaration (an older
    // host serving a possibly unsafe cached chain) or with a chain shape
    // the declaration cannot authenticate. A host that predates any flag
    // ignores it and answers with the full legacy transcript, which the
    // runtime handles unchanged when no chain is served.
    // The independent path counts only when this boot both opted in and
    // the answer echoes the literal `delegationRuns: true`; an echo on a
    // read that never opted in (or any malformed echo) stays legacy, so
    // older `runtimeProjection` handling can never mistake it for a boot
    // whose omitted rows must be fetched on resume. There is deliberately
    // no catch here: a failed history load (disk/host error) must surface
    // as a failed launch, never as an empty seed a new prompt could then
    // overwrite durable history on top of. A genuinely new session still
    // answers `session: null` below and starts empty.
    const bootRuntimeProjection =
      runtimeProjectionForRead({ runtimeProjection: true }) === true;
    const bootDelegationRuns =
      delegationRunsForRead({
        delegationRuns: true,
        runtimeProjection: true,
      }) === true;
    const bootCompactionProvenance =
      compactionProvenanceForRead({ compactionProvenance: true }) === true;
    const detail = await hostProxy.call<{
      session?: {
        messages?: UiMessage[];
        compaction?: ContextCompactionRecord;
        /** Full checkpoint chain, oldest first: undo availability depends on it. */
        compactions?: ContextCompactionRecord[];
        delegationRuns?: unknown;
        delegationRunHistory?: unknown;
        compactionProvenance?: unknown;
      } | null;
    }>("session.get", {
      id: sessionId,
      ...(bootRuntimeProjection ? { runtimeProjection: true } : {}),
      ...(bootDelegationRuns ? { delegationRuns: true } : {}),
      ...(bootCompactionProvenance ? { compactionProvenance: true } : {}),
    });
    const bootSession = detail?.session ?? null;
    independentDelegationRunsBoot =
      bootDelegationRuns &&
      bootSession !== null &&
      hasIndependentDelegationRuns(bootSession);
    if (independentDelegationRunsBoot && bootSession !== null) {
      // The echo alone is not a complete independent answer: without the
      // validated per-call summaries the runtime cannot seed the stats
      // the legacy shells carried nor prove a later fetch complete, so
      // refuse the bootstrap here (failed launch, like any failed cold
      // load) instead of handing the runtime a partial contract.
      independentDelegationRunHistory = delegationRunHistoryForDetail(
        bootSession,
      );
      if (independentDelegationRunHistory === undefined) {
        throw new Error(
          "independent delegation-run boot refused: the host echoed delegationRuns without valid delegationRunHistory summaries",
        );
      }
    }
    // Startup compaction trust gate (ADR 0365): a non-empty checkpoint
    // chain may be installed on the first request only when this boot
    // opted in, the host echoed the literal `compactionProvenance: true`,
    // and the chain shape validates (mandatory source per record, base
    // naming the previous record in the chain, active checkpoint
    // agreeing with the chain tail). The echo alone never authenticates
    // the shape, and an invalid chain fails the boot closed — it is
    // never silently truncated to a valid prefix, because history may
    // already be prefix-truncated behind that prefix. An empty chain
    // needs no echo: the complete raw history serves instead.
    compactionProvenanceVerified =
      bootCompactionProvenance &&
      bootSession !== null &&
      hasCompactionProvenance(bootSession);
    assertTrustedStartupCompaction({
      compaction: detail?.session?.compaction,
      compactions: detail?.session?.compactions,
      compactionProvenance: compactionProvenanceVerified ? true : undefined,
    });
    let restoredMessages = detail?.session?.messages ?? [];
    // The current prompt is sent separately below. Exclude its persisted row
    // before attachment hydration so it cannot consume the history byte budget.
    if (currentPrompt !== undefined && params.userMessageId) {
      restoredMessages = restoredMessages.filter((message) =>
        message.role !== "user" || message.id !== params.userMessageId,
      );
    }
    history = await hydrateAttachmentHistory(restoredMessages, {
      scratchDir: params.scratchDir,
      projectPath: params.remoteWorkspace ? undefined : params.projectPath,
      attachmentsDir: params.attachmentsDir,
    });
    compaction = detail?.session?.compaction;
    compactions = detail?.session?.compactions;
  }
  // Older callers without a stable message id retain the previous content match.
  if (currentPrompt !== undefined && !params.userMessageId) {
    const last = history.at(-1);
    if (last?.role === "user" && last.content === currentPrompt) {
      history = history.slice(0, -1);
    }
  }
  const runtime = new DesktopAgentRuntime({
    host: hostProxy,
    sessionId,
    agentDefinition,
    agentCatalog,
    turnId: params.turnId,
    provider,
    commandShell: params.commandShell,
    thinkingLevel,
    sessionPermissionScope,
    resolveSessionPermissionScope: () =>
      resolveAdmittedSessionPermissionScope((method, params) => hostProxy.call(method, params), sessionId),
    infiniteProviderRetry: params.infiniteProviderRetry === true,
    jevApiKey: params.jevApiKey,
    history,
    ...(independentDelegationRunsBoot && independentDelegationRunHistory
      ? { delegationRunHistory: independentDelegationRunHistory }
      : {}),
    ...(independentDelegationRunsBoot
      ? { historyFromIndependentDelegationRuns: true as const }
      : {}),
    compaction,
    compactions,
    ...(compactionProvenanceVerified
      ? { compactionProvenance: true as const }
      : {}),
    attachmentsDir: params.attachmentsDir,
    compactionSettings: params.compactionSettings,
    subagentWakeup: params.subagentWakeup,
    subagentSelfHandoff: params.subagentSelfHandoff,
    mainSelfHandoff: params.mainSelfHandoff,
    pluginTools,
    pluginSkills,
    trustedExtensions,
    subagentProviders,
    subagentModelKeys,
    projectPath: params.projectPath,
    remoteWorkspace: params.remoteWorkspace,
    workspaceRoot: params.workspaceRoot,
    appendSystemPrompt: params.appendSystemPrompt,
    projectInstructions: params.projectInstructions,
    projectMemory: params.projectMemory,
    scratchDir:
      typeof params.scratchDir === "string" && params.scratchDir
        ? params.scratchDir
        : undefined,
    onEvent: (envelope: AgentEventEnvelope) => notify("agent.event", envelope),
    onDiagnostic: (diagnostic) => notify("agent.diagnostic", diagnostic),
  });
  runtimes.set(sessionId, runtime);
  // Load failures are diagnostics, never a failed prompt (spec 16 §4.4).
  await runtime.loadTrustedExtensions().catch(() => undefined);
  if (provider.extensionAgentKey) {
    const activated = await runtime.activateTrustedExtensionAgent(
      provider.extensionAgentKey,
      provider.modelId,
    );
    if (!activated) {
      throw Object.assign(new Error("plugin agent is not available"), {
        rpcCode: -32000,
        errorCode: "MODEL_NOT_CONFIGURED",
      });
    }
  }
  return runtime;
}

function classifiedRuntimeError(err: unknown) {
  const candidate = err as {
    code?: unknown;
    message?: unknown;
    retriable?: unknown;
    details?: unknown;
    errorCode?: unknown;
  };
  if (
    typeof candidate?.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retriable === "boolean"
  ) {
    return {
      code: candidate.code,
      message: candidate.message,
      retriable: candidate.retriable,
      ...(candidate.details !== undefined ? { details: candidate.details } : {}),
    };
  }
  const errorCode = candidate?.errorCode;
  if (typeof errorCode === "string") {
    return {
      code: errorCode,
      message: err instanceof Error ? err.message : String(err),
      retriable: false,
    };
  }
  return classifyAgentError(err);
}

// Host notifications (permissions.request never reaches us — main forwards
// it to the renderer directly; re-emitting it here would duplicate the
// permission dialog delivery).

async function handle(method: string, params: any): Promise<unknown> {
  switch (method) {
    case "sidecar.configure": {
      // Main owns host-core; sidecar only keeps config metadata.
      if (params && typeof params === "object" && "networkProxy" in params) {
        applyNodeNetworkProxy(
          normalizeNetworkProxy(params.networkProxy),
          process.env,
          typeof params.systemProxyRelayUrl === "string"
            ? params.systemProxyRelayUrl
            : undefined,
        );
      }
      // Persistent wake defaults: a settings save carrying the field refreshes
      // every live runtime through the existing setter (in-flight waits
      // rebind, per-call overrides and explicit timeouts preserved); a payload
      // without the field leaves waits untouched. Future launches read the
      // same persisted values and normalize identically.
      applySubagentWakeupConfigure(runtimes, params);
      applySubagentSelfHandoffConfigure(runtimes, params);
      return { ok: true, mode: "host-proxy" };
    }
    case "sidecar.health":
      return { ok: true, runtimes: runtimes.size };
    case "native.session.list": {
      const service = await getNativePiService();
      return { sessions: await service.list() };
    }
    case "native.session.search": {
      const service = await getNativePiService();
      return service.search(String(params.query ?? ""));
    }
    case "native.session.get": {
      const service = await getNativePiService();
      return {
        session: service.detail(String(params.id ?? ""), {
          messageBefore: params.messageBefore,
          messageLimit: params.messageLimit,
          messageAround: params.messageAround,
          contentLimit: params.contentLimit,
        }),
      };
    }
    case "native.session.fork": {
      const service = await getNativePiService();
      return {
        session: service.fork({
          id: String(params.id ?? ""),
          title: typeof params.title === "string" ? params.title : undefined,
          throughMessageId:
            typeof params.throughMessageId === "string" ? params.throughMessageId : undefined,
        }),
      };
    }
    case "agent.testRuntimeIdentity": {
      return testRuntimeIdentity(String(params.sessionId ?? ""));
    }
    case "agent.prompt": {
      const sessionId = String(params.sessionId);
      const forwarded = resolveAgentPromptForwarding(params);
      const content = forwarded.text;
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        const service = await getNativePiService();
        return service.prompt(
          sessionId,
          content,
          (envelope) => notify("native.agent.event", envelope),
          typeof params.userMessageId === "string" ? params.userMessageId : undefined,
          {
            agentId: params.agentDefinition?.id as AgentId | undefined,
            prompt: params.agentDefinition?.prompt,
            appendSystemPrompt:
              typeof params.appendSystemPrompt === "string"
                ? params.appendSystemPrompt
                : undefined,
          },
        );
      }
      const turnId =
        typeof params.turnId === "string" && params.turnId.trim()
          ? params.turnId
          : randomUUID();
      const attachments = Array.isArray(params.attachments)
        ? (params.attachments as RuntimePromptAttachment[])
        : undefined;
      // Restore matching compares against the persisted row, which holds the
      // visible text when one was forwarded; with a user message id the
      // match is by id and this text is not consulted.
      const runtime = await runtimeFor(params, forwarded.restoreText);
      const userMessageId =
        typeof params.userMessageId === "string" && params.userMessageId
          ? params.userMessageId
          : undefined;
      // A `permissionMode` override on `agent.prompt` is the per-turn ceiling
      // from spec §7.3 (R1 leftover). The sidecar accepts it so callers do not
      // have to guard the field, but tool-approval enforcement still consults
      // the session's stored agent inside host-core. Once host-core
      // `session.beginTurn` accepts a per-turn override, this record will drive
      // the enforcement gate; until then it stays a documented stub.
      if (typeof params.permissionMode === "string" && params.permissionMode) {
        // Log-only stub: observable in the sidecar log without affecting
        // execution. Deliberately omitted from user-visible events.
        void params.permissionMode;
      }
      const prompt: RuntimePrompt = {
        text: content,
        ...(forwarded.visibleText !== undefined
          ? { visibleText: forwarded.visibleText }
          : {}),
        mcpServerIds: parseMcpServerIds(params.mcpServerIds),
        mcpToolNames: parseMcpToolNames(params.mcpToolNames),
        attachments,
        ...(params.sessionMessage ? { sessionMessage: params.sessionMessage as SessionMessageOrigin } : {}),
      };
      void runtime.prompt(prompt, userMessageId, turnId).catch((err) => {
        // Rejected-prompt path (pre-flight/transport failures). Streamed
        // provider errors surface via stopReason "error" and are classified
        // and emitted by the runtime itself.
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.steeringContext":
    case "agent.steer": {
      const runtime = runtimes.get(String(params.sessionId ?? ""));
      if (!runtime) {
        throw Object.assign(new Error("No active turn to steer"), { errorCode: "TURN_NOT_FOUND" });
      }
      const expectedTurnId = String(params.expectedTurnId ?? "");
      if (method === "agent.steeringContext") return runtime.steeringContext(expectedTurnId);
      const providerInput = params.provider as RuntimeProviderConfig | undefined;
      let steerBinding: SteerModelBinding | undefined;
      // A steer may carry the send-time model selection resolved by Electron
      // main. A malformed binding never blocks the steer itself: it is
      // ignored and the running binding stays.
      if (providerInput && typeof providerInput.modelId === "string" && providerInput.modelId.length > 0) {
        steerBinding = {
          provider: withVendorAuth(String(params.sessionId ?? ""), {
            ...providerInput,
            supportsReasoning: providerInput.supportsReasoning === true,
            supportedThinkingLevels: normalizeSupportedThinkingLevels(
              providerInput.supportedThinkingLevels,
              providerInput.supportsReasoning === true,
            ),
          }),
          thinkingLevel: normalizeThinkingLevel(params.thinkingLevel),
        };
      }
      return runtime.steer(
        { text: String(params.content ?? ""), attachments: params.attachments, mcpServerIds: parseMcpServerIds(params.mcpServerIds), mcpToolNames: parseMcpToolNames(params.mcpToolNames) },
        expectedTurnId,
        params.message,
        steerBinding,
      );
    }
    case "agent.compact": {
      // Retired compatibility surface (ADR 0355): no runtime is created, no
      // provider request is made, and nothing is mutated or aliased to a rebuild.
      throw Object.assign(new Error(CONTEXT_COMPACTION_RETIRED_MESSAGE), {
        errorCode: ErrorCodes.CONTEXT_COMPACTION_RETIRED,
      });
    }
    case "agent.rebuildContext": {
      // A rebuild queues on the session's live runtime and installs at that
      // runtime's own safe boundary, so admission must not pass through the
      // launch path: its busy guard refuses an active turn, and its config
      // comparison can relaunch a runtime mid-turn. Reuse the running runtime
      // as-is; only a session that never launched creates one here.
      // The projection rides in `rebuildMode`, never in `mode`: that field is
      // the launch payload's deprecated Agent identity echo. The optional
      // anchor rides in `rebuildAnchorMessageId` for the same reason.
      const rebuild = await admitTaskFlowRebuild(
        runtimes,
        String(params.sessionId ?? ""),
        () => runtimeFor(params),
        parseContextRebuildMode(params.rebuildMode),
        parseContextRebuildAnchor(params.rebuildAnchorMessageId),
      );
      return { accepted: rebuild.accepted };
    }
    case "agent.undoContextRebuild": {
      // Same admission as a rebuild: undo mutates the live context line, so it
      // queues on the running runtime and installs at that runtime's own safe
      // boundary. A relaunch would lose the rebuild it is meant to invert.
      const undo = await admitContextUndo(
        runtimes,
        String(params.sessionId ?? ""),
        () => runtimeFor(params),
      );
      return { accepted: undo.accepted };
    }
    case "agent.abort": {
      const sessionId = String(params.sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).abort(sessionId, turnId);
      }
      const runtime = runtimes.get(sessionId);
      if (!matchesExpectedTurnId(runtime?.getStatus().currentTurnId, turnId)) return { ok: false, aborted: false };
      if (runtime && runtimes.get(sessionId) === runtime && matchesExpectedTurnId(runtime.getStatus().currentTurnId, turnId)) {
        await runtime.abort();
      }
      return { ok: true };
    }
    case "agent.stopSubagents": {
      // Emergency per-child stop (card/tab-footer/dock stop handle). Exactly one id is
      // accepted: there is no stop-all sidecar form. A native-Pi session has
      // no entry in `runtimes`, so it fails here as no active runtime rather
      // than reaching any child. The kernel re-filters to running records.
      const sessionId = String(params.sessionId ?? "");
      const runtime = sessionId ? runtimes.get(sessionId) : undefined;
      if (!runtime) throw new Error("No active runtime for this session");
      const ids = params.delegationIds;
      if (!Array.isArray(ids) || ids.length !== 1 || ids.some((id) => typeof id !== "string" || !id.trim())) {
        throw new Error("Invalid delegation IDs");
      }
      const result = await runtime.stopSubagents([ids[0].trim()]);
      return { pending: result.details.stopPending?.flatMap((record) => typeof record.delegationId === "string" ? [record.delegationId] : []) ?? [] };
    }
    case "agent.steerSubagent": {
      // User-direct steering of a running delegation at any depth
      // (ADR 0353). A native-Pi session has no runtime entry and fails here.
      // The runtime owns session/turn/liveness validation and idempotency.
      const sessionId = String(params.sessionId ?? "");
      const runtime = sessionId ? runtimes.get(sessionId) : undefined;
      if (!runtime) throw new Error("No active runtime for this session");
      const attachments = resolveSubagentInputAttachments(params);
      return runtime.steerSubagent({
        sessionId,
        delegationId: String(params.delegationId ?? ""),
        content: String(params.content ?? ""),
        messageId: String(params.messageId ?? ""),
        ...(typeof params.expectedTurnId === "string" ? { expectedTurnId: params.expectedTurnId } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }
    case "agent.continueSubagent": {
      // User-direct continuation of a settled delegation chain (ADR 0353).
      // After a sidecar restart no runtime exists: a complete launch payload
      // lazily creates one (history restored, no prompt/turn) so the resume
      // can proceed; steering a dead run never initializes one.
      const sessionId = String(params.sessionId ?? "");
      let runtime = sessionId ? runtimes.get(sessionId) : undefined;
      if (!runtime && sessionId && params.provider?.modelId) runtime = await runtimeFor(params);
      if (!runtime) throw new Error("No active runtime for this session");
      const continueScope = params.sessionPermissionScope;
      if (continueScope === "ask" || continueScope === "accept-edits" || continueScope === "auto") runtime.setSessionPermissionScope(continueScope);
      const attachments = resolveSubagentInputAttachments(params);
      return runtime.continueSubagent({
        sessionId,
        delegationId: String(params.delegationId ?? ""),
        content: String(params.content ?? ""),
        messageId: String(params.messageId ?? ""),
        ...(typeof params.expectedTurnId === "string" ? { expectedTurnId: params.expectedTurnId } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }
    case "agent.stop": {
      const sessionId = String(params.sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).abort(sessionId, turnId);
      }
      const runtime = runtimes.get(sessionId);
      if (!matchesExpectedTurnId(runtime?.getStatus().currentTurnId, turnId)) {
        return { requested: false };
      }
      return runtime?.requestGracefulStop() ?? { requested: false };
    }
    case "asktool.resolve": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for asktool request"), {
          errorCode: "ASKTOOL_NOT_FOUND",
        });
      }
      return runtime.resolveAskTool(params as AskToolResolution);
    }
    case "extensions.command.run": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for session"), {
          rpcCode: -32000,
          errorCode: "RUNTIME_NOT_FOUND",
        });
      }
      return runtime.runTrustedExtensionCommand(
        String(params.name ?? ""),
        String(params.args ?? ""),
      );
    }
    case "agent.getStatus": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).status(sessionId);
      }
      const runtime = runtimes.get(sessionId);
      return {
        status: runtime?.getStatus() ?? {
          sessionId,
          isRunning: false,
          pendingToolConfirmations: 0,
          // No live runtime owns any run: the authoritative empty set.
          executingDelegationIds: [],
        },
      };
    }
    case "agent.disposeSession": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        (await getNativePiService()).dispose(sessionId);
        return { ok: true };
      }
      const runtime = runtimes.get(sessionId);
      if (runtime) {
        await runtime.dispose();
        runtimes.delete(sessionId);
      }
      return { ok: true };
    }
    default:
      throw Object.assign(new Error(`method not found: ${method}`), {
        rpcCode: -32601,
      });
  }
}

readNdjsonValues(process.stdin, { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS }, {
  onInvalid: (byteLength) => {
    process.stderr.write(`[agent-sidecar] Invalid NDJSON frame (${byteLength} bytes)\n`);
  },
  onValue: async (value) => {
    const msg = value as any;
    if (!msg || typeof msg !== "object") return;
    // Responses to host.proxy requests from parent
    if (hostProxy.handleParentMessage(msg)) return;

    if (!msg.method || msg.id === undefined) return;
    try {
      const result = await handle(msg.method, msg.params ?? {});
      respond(msg.id, result);
    } catch (err: any) {
      // Restore validation can fail before a runtime/stream exists. Preserve its
      // safe provenance in the existing RPC error data instead of flattening it.
      const local = readLocalRequestErrorDetails(err) ? classifyAgentError(err) : undefined;
      respond(msg.id, undefined, {
        code: err.rpcCode ?? -32000,
        message: local?.message ?? (err instanceof Error ? err.message : String(err)),
        data: local
          ? { errorCode: local.code, retriable: local.retriable, details: local.details }
          : { errorCode: err.errorCode ?? "INTERNAL" },
      });
    }
  },
});

// A rejected promise nobody awaits (a stray async event handler, a background
// host call) must not take every session's runtime down with it: Node's
// default for `unhandledRejection` is to exit the process. Log and carry on;
// the affected session surfaces its own error through the normal event path.
process.on("exit", () => {
  nativePiServiceFactory?.().disposeAll();
});

process.on("unhandledRejection", (reason) => {
  const detail =
    reason instanceof Error
      ? `${reason.name}: ${reason.message}${reason.stack ? `\n${reason.stack}` : ""}`
      : String(reason);
  process.stderr.write(`[agent-sidecar] unhandled promise rejection: ${detail}\n`);
});

const bootProxy = process.env.PI_DESKTOP_PROXY_JSON;
if (bootProxy) {
  try {
    applyNodeNetworkProxy(normalizeNetworkProxy(JSON.parse(bootProxy)));
  } catch {
    // Invalid boot payload is ignored; sidecar.configure will replace it.
  }
}
// The default TLS context is configured before any provider request can be
// issued, so the merged CA set covers every transport this sidecar builds.
applyAdditiveDefaultCaCertificates();
process.stderr.write("[agent-sidecar] ready (host-proxy mode)\n");
