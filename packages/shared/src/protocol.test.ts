import { describe, expect, it } from "vitest";
import {
  IPC,
  IPC_WHITELIST,
  PROPOSAL_KINDS,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  modeForProposalKind,
  normalizeAgentId,
  normalizeGlobalPermissionMode,
  normalizeMode,
  normalizeProposalKind,
  proposalKindForMode,
  isCommandShellCatalog,
  isCommandShellOption,
  isGlobalPermissionMode,
  resolveEffectivePermissionMode,
  isToolsOutputParams,
  AGENT_COMPACT_RPC_TIMEOUT_MS,
  COMMAND_RPC_BUFFER_MS,
  COMPACTION_SUMMARY_MAX_RETRIES,
  COMPACTION_SUMMARY_RETRY_BUDGET_MS,
  STREAM_IDLE_TIMEOUT_MS,
  TOOL_QUEUE_WAIT_MS,
  WORKTREE_DELEGATE_RPC_TIMEOUT_MS,
  rpcTimeoutMs,
  type PlanExecution,
  type PlanArtifact,
  type PlanResolveRequest,
  type ScheduledTask,
  type CommandShellCatalog,
  type ToolsOutputParams,
} from "./index.js";

describe("Primary Agent protocol contracts", () => {
  it("uses protocol v11/schema v16 and exposes the primary-agent, schedule, and shell channels", () => {
    expect(PROTOCOL_VERSION).toBe(11);
    expect(SCHEMA_VERSION).toBe(16);
    // Unified agent channels (ADR 0354) ride the same whitelist.
    expect(IPC.invoke.agentCatalog).toBe("pi-desktop/agent/catalog");
    expect(IPC.invoke.agentOrganizationSet).toBe("pi-desktop/agent/organization/set");
    expect(IPC.invoke.agentReveal).toBe("pi-desktop/agent/reveal");
    expect(IPC.event.agentChanged).toBe("pi-desktop/agent/event/changed");
    for (const channel of [
      IPC.invoke.agentCatalog,
      IPC.invoke.agentList,
      IPC.invoke.agentRead,
      IPC.invoke.agentCreate,
      IPC.invoke.agentUpdate,
      IPC.invoke.agentRemove,
      IPC.invoke.agentSetEnabled,
      IPC.invoke.agentResetEnabled,
      IPC.invoke.agentTransfer,
      IPC.invoke.agentReveal,
      IPC.invoke.agentOrganizationGet,
      IPC.invoke.agentOrganizationSet,
      IPC.event.agentChanged,
    ]) {
      expect(IPC_WHITELIST.has(channel)).toBe(true);
    }
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledList)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledCreate)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledUpdate)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledDelete)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledRun)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledExecute)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.scheduledListRuns)).toBe(true);
    expect(IPC.invoke.providersRefreshModelCatalog).toBe(
      "pi-desktop/providers/refreshModelCatalog",
    );
    expect(IPC_WHITELIST.has(IPC.invoke.providersRefreshModelCatalog)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.windowSetWorkPanelChatWidth)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.event.windowWorkPanelResize)).toBe(true);
    expect(IPC.invoke.agentRebuildContext).toBe(
      "pi-desktop/agent/rebuildContext",
    );
    expect(IPC_WHITELIST.has(IPC.invoke.agentRebuildContext)).toBe(true);
    expect(IPC.invoke.agentUndoContextRebuild).toBe(
      "pi-desktop/agent/undoContextRebuild",
    );
    expect(IPC_WHITELIST.has(IPC.invoke.agentUndoContextRebuild)).toBe(true);
    expect(IPC.invoke.appOpenFeedback).toBe("pi-desktop/app/openFeedback");
    expect(IPC.invoke.commandShellList).toBe("pi-desktop/commandShell/list");
    expect(IPC_WHITELIST.has(IPC.invoke.commandShellList)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.appOpenFeedback)).toBe(true);
    expect(IPC.invoke.fsOpen).toBe("pi-desktop/fs/open");
    expect(IPC_WHITELIST.has(IPC.invoke.fsOpen)).toBe(true);
    expect(IPC.invoke.statsGetTokenUsageHistory).toBe(
      "pi-desktop/stats/getTokenUsageHistory",
    );
    expect(IPC_WHITELIST.has(IPC.invoke.statsGetTokenUsageHistory)).toBe(true);
    expect(IPC.invoke.fsReadImageDataUrl).toBe("pi-desktop/fs/readImageDataUrl");
    expect(IPC_WHITELIST.has(IPC.invoke.fsReadImageDataUrl)).toBe(true);
    expect(IPC.invoke.networkProxyTest).toBe("pi-desktop/network/testProxy");
    expect(IPC_WHITELIST.has(IPC.invoke.networkProxyTest)).toBe(true);
    expect(IPC.invoke.modelConfigImportScan).toBe("pi-desktop/modelConfig/importScan");
    expect(IPC.invoke.modelConfigImportRun).toBe("pi-desktop/modelConfig/importRun");
    expect(IPC_WHITELIST.has(IPC.invoke.modelConfigImportScan)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.modelConfigImportRun)).toBe(true);
    expect(IPC.invoke.projectClone).toBe("pi-desktop/project/clone");
    expect(IPC_WHITELIST.has(IPC.invoke.projectClone)).toBe(true);
    expect(IPC.invoke.speechTranscribe).toBe("pi-desktop/speech/transcribe");
    expect(IPC_WHITELIST.has(IPC.invoke.speechTranscribe)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.speechSynthesize)).toBe(true);
    expect(IPC_WHITELIST.has(IPC.invoke.speechGetStatus)).toBe(true);
  });

  it("exposes the vendor-account OAuth channels through the preload whitelist", () => {
    expect(IPC.invoke.providersOauthStart).toBe(
      "pi-desktop/providers/oauth/start",
    );
    for (const channel of [
      IPC.invoke.providersOauthVendors,
      IPC.invoke.providersOauthStart,
      IPC.invoke.providersOauthRespond,
      IPC.invoke.providersOauthCancel,
      IPC.invoke.providersOauthDelete,
      IPC.event.providersOauth,
    ]) {
      expect(IPC_WHITELIST.has(channel)).toBe(true);
    }
  });

  it("normalizes removed modes onto the builtin default instance and keeps agent as a user id", () => {
    // `agent` names the Agent type, not the builtin instance: it must survive
    // normalization so a user definition that owns that id stays reachable.
    expect(normalizeMode("chat")).toBe("default");
    expect(normalizeMode("plan")).toBe("default");
    expect(normalizeMode("goal")).toBe("default");
    expect(normalizeMode("agent")).toBe("agent");
    expect(normalizeMode(undefined)).toBe("default");
    expect(normalizeMode("code-reviewer")).toBe("code-reviewer");
    expect(normalizeAgentId("agent")).toBe("agent");
    expect(normalizeAgentId("default")).toBe("default");
    expect(normalizeAgentId(" plan ")).toBe("default");
  });
  it("keeps the legacy contract-kind helpers reading as compat shims (D198)", () => {
    expect(PROPOSAL_KINDS).toEqual(["plan", "goal"]);
    expect(proposalKindForMode("plan")).toBe("plan");
    expect(proposalKindForMode("goal")).toBe("goal");
    // Agent negotiates no contract, so it has no kind.
    expect(proposalKindForMode("agent")).toBeNull();
    expect(modeForProposalKind("goal")).toBe("goal");
    expect(modeForProposalKind("plan")).toBe("plan");
    // Rows written before the discriminator existed are Plan by definition.
    expect(normalizeProposalKind(undefined)).toBe("plan");
    expect(normalizeProposalKind("nonsense")).toBe("plan");
    expect(normalizeProposalKind("goal")).toBe("goal");
  });

  it("keeps scheduled runs on the ordinary Agent identity", () => {
    const task: ScheduledTask = {
      id: "task-1",
      title: "Agent task",
      prompt: "inspect",
      cadence: "manual",
      agentId: "agent",
      enabled: true,
      permissionMode: "accept-edits",
      thinkingLevel: "high",
      providerId: "provider-1",
      modelId: "model-1",
      workspacePath: "C:/work/project",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(task.agentId).toBe("agent");
    expect(task).toMatchObject({
      permissionMode: "accept-edits",
      thinkingLevel: "high",
      providerId: "provider-1",
      modelId: "model-1",
      workspacePath: "C:/work/project",
    });
  });

  it("keeps approval actions and target permission modes typed", () => {
    const request: PlanResolveRequest = {
      proposalId: "proposal-1",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "exit-call-1",
      action: "approve",
      targetPermissionMode: "accept-edits",
    };
    expect(request).toMatchObject({
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "exit-call-1",
      action: "approve",
      targetPermissionMode: "accept-edits",
    });
  });

  it("uses durable approval statuses separately from resolution actions", () => {
    const statuses = [
      "pending",
      "approved",
      "rejected",
      "expired",
      "interrupted",
    ] as const;
    expect(statuses).toContain("pending");
  });

  it("normalizes the plan approval permission fallback to ask", () => {
    expect(normalizeGlobalPermissionMode(undefined)).toBe("ask");
    expect(normalizeGlobalPermissionMode("invalid")).toBe("ask");
    expect(normalizeGlobalPermissionMode("ask")).toBe("ask");
    expect(normalizeGlobalPermissionMode("accept-edits")).toBe("accept-edits");
    expect(isGlobalPermissionMode("ask")).toBe(true);
    expect(isGlobalPermissionMode("invalid")).toBe(false);
  });

  it("resolves the effective session permission mode: explicit wins, inherit uses the global default, else fail-closed ask", () => {
    // Explicit session modes win over the global default in both directions.
    expect(resolveEffectivePermissionMode("ask", "auto")).toBe("ask");
    expect(resolveEffectivePermissionMode("accept-edits", "auto")).toBe("accept-edits");
    expect(resolveEffectivePermissionMode("auto", "ask")).toBe("auto");
    // `inherit` and unset session modes take the global default.
    expect(resolveEffectivePermissionMode("inherit", "auto")).toBe("auto");
    expect(resolveEffectivePermissionMode("inherit", "ask")).toBe("ask");
    expect(resolveEffectivePermissionMode(undefined, "accept-edits")).toBe("accept-edits");
    // An unrecognized session value is not trusted as a widening field: it
    // resolves through the global default like `inherit` does.
    expect(resolveEffectivePermissionMode("everything", "auto")).toBe("auto");
    // Neither source names a concrete mode -> fail-closed `ask`.
    expect(resolveEffectivePermissionMode("inherit", undefined)).toBe("ask");
    expect(resolveEffectivePermissionMode(undefined, undefined)).toBe("ask");
    expect(resolveEffectivePermissionMode("everything", "invalid")).toBe("ask");
    expect(resolveEffectivePermissionMode(null, 42)).toBe("ask");
  });

  it("keeps the artifact and queued execution wire shapes explicit", () => {
    const artifact: PlanArtifact = {
      relativePath: ".pi/plan/plan.md",
      sha256: "sha256",
      sizeBytes: 6,
    };
    const execution: PlanExecution = {
      id: "execution-1",
      proposalId: "proposal-1",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Plan",
      title: "Plan",
      question: "Approve?",
      artifact,
      targetPermissionMode: "auto",
      state: "queued",
    };
    expect(execution.artifact).toEqual(artifact);
    expect(execution.state).toBe("queued");
  });

  it("keeps command shell catalogs path-free and output identities explicit", () => {
    const catalog: CommandShellCatalog = {
      configuredId: "windows-powershell",
      effective: {
        id: "windows-powershell",
        label: "Windows PowerShell",
        dialect: "powershell",
        available: true,
        isDefault: true,
      },
      fallback: false,
      choices: [],
    };
    const output: ToolsOutputParams = {
      sessionId: "session-1",
      toolCallId: "tool-1",
      commandShellId: "windows-powershell",
      stream: "stdout",
      chunk: "ok",
    };
    expect(catalog.effective).not.toHaveProperty("path");
    expect(output).toMatchObject({
      sessionId: "session-1",
      toolCallId: "tool-1",
      commandShellId: "windows-powershell",
    });
    expect(isCommandShellOption(catalog.effective)).toBe(true);
    expect(isCommandShellCatalog(catalog)).toBe(true);
    expect(isToolsOutputParams(output)).toBe(true);
    expect(
      isCommandShellOption({ ...catalog.effective, dialect: "cmd" }),
    ).toBe(false);
    expect(
      isToolsOutputParams({ ...output, commandShellId: "not-a-shell" }),
    ).toBe(false);
  });

  it("leaves tool approval transport open until the user decides", () => {
    expect(rpcTimeoutMs("tools.execute", { toolName: "Bash" })).toBeUndefined();
    expect(
      rpcTimeoutMs("tools.execute", { toolName: "plugin_advisor_ask", timeoutMs: 5_000 }),
    ).toBeUndefined();
    expect(rpcTimeoutMs("tools.execute", { toolName: "Read" })).toBeUndefined();
    expect(rpcTimeoutMs("tools.execute", { toolName: "BrowserPreview" })).toBeUndefined();
    expect(rpcTimeoutMs("tools.abort", { sessionId: "s", toolCallId: "t" })).toBe(
      130_000,
    );
  });

  it("lets a subagent worktree merge outlast its permit waits (ADR 0329)", () => {
    for (const method of ["worktree.delegate.create", "worktree.delegate.settle"]) {
      expect(rpcTimeoutMs(method, {})).toBe(WORKTREE_DELEGATE_RPC_TIMEOUT_MS);
    }
    expect(WORKTREE_DELEGATE_RPC_TIMEOUT_MS).toBeGreaterThan(5_000 + TOOL_QUEUE_WAIT_MS + 3 * 120_000);
    expect(rpcTimeoutMs("worktree.merge", {})).toBe(130_000);
  });

  it("outlasts the whole model request a manual compaction spends (#795)", () => {
    // One summary prompt plus the sidecar's retry budget: every attempt that
    // stops producing events is cut by the stream watchdog, and each retry pays
    // its backoff wait. A flat 130s fired on a ~158s compaction, so Electron
    // reported a failure while the sidecar persisted the checkpoint anyway.
    expect(STREAM_IDLE_TIMEOUT_MS).toBe(180_000);
    expect(COMPACTION_SUMMARY_MAX_RETRIES).toBe(3);
    expect(COMPACTION_SUMMARY_RETRY_BUDGET_MS).toBe(14_000);
    expect(AGENT_COMPACT_RPC_TIMEOUT_MS).toBe(
      (1 + COMPACTION_SUMMARY_MAX_RETRIES) * STREAM_IDLE_TIMEOUT_MS +
        COMPACTION_SUMMARY_RETRY_BUDGET_MS +
        COMMAND_RPC_BUFFER_MS,
    );
    expect(AGENT_COMPACT_RPC_TIMEOUT_MS).toBe(744_000);
    expect(rpcTimeoutMs("agent.compact", { sessionId: "s" })).toBe(
      AGENT_COMPACT_RPC_TIMEOUT_MS,
    );
    // The deadline is per-method on purpose: widening the global default would
    // hide a genuinely lost reply on every other call.
    expect(rpcTimeoutMs("agent.getStatus", { sessionId: "s" })).toBe(130_000);
  });

  it("leaves a whole cloud sync unbounded and observable after navigation", () => {
    // The Host owns sync execution; progress is supplementary, and navigating
    // away from Settings must not impose a transport deadline on that request.
    expect(IPC.event.configSyncProgress).toBe(
      "pi-desktop/configSync/event/progress",
    );
    expect(IPC_WHITELIST.has(IPC.event.configSyncProgress)).toBe(true);
    expect(rpcTimeoutMs("configSync.syncNow", {})).toBeUndefined();
    expect(rpcTimeoutMs("configSync.getState", {})).toBe(130_000);
  });
});
