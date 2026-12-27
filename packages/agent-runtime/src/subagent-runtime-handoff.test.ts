import { afterEach, describe, expect, it, vi } from "vitest";

const protection = vi.hoisted(() => ({
  override: undefined as
    | undefined
    | ((input: unknown) => unknown | Promise<unknown>),
  calls: 0,
}));

vi.mock("./subagent-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-context.js")>();
  return {
    ...actual,
    prepareDelegateTurnContext: async (
      input: Parameters<typeof actual.prepareDelegateTurnContext>[0],
    ) => {
      protection.calls += 1;
      const override = protection.override;
      if (override) return override(input);
      return actual.prepareDelegateTurnContext(input);
    },
  };
});
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentDefinition, UiMessage } from "@pi-desktop/shared";
import { delegateRequestTokens } from "./subagent-context.js";

const { SubagentRun } = await import("./subagent.js");

type SubagentRunInstance = InstanceType<typeof SubagentRun>;
import type { InstalledSubagentHandoff } from "./subagent-handoff.js";
import { seedHandoffCheckpointMessages } from "./delegation-history.js";
import { buildProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";
import type { SubagentSelfHandoffSettings } from "@pi-desktop/shared";
import { contextBudgetLimitsFor } from "./context-budget.js";

/**
 * Focused runtime-owned handoff guards for a delegate run: cancellation
 * mid-summary installs nothing and charges nothing, a model-identity change
 * mid-flight discards the reply, a committed install reports truthfully even
 * if identity moves during persistence, and an installed boundary persists
 * into a resumable checkpoint. Persistence is durable-first: the write
 * must succeed before the context is replaced, so a failed or refused write
 * retains the original context while still reporting the failure.
 */

const provider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
};

const TASK = "Find where the permission dialog is rendered.";
const BODY = "Dialog located in PermissionDialog.tsx; next add the regression test.";

function definition(): AgentDefinition {
  return {
    id: "explorer",
    name: "explorer",
    description: "Search the workspace and report findings.",
    tools: ["Read"],
    prompt: "Find the answer and report it.",
    scope: "builtin",
  };
}

type DelegateAgent = {
  state: { messages: AgentMessage[]; model: Model<Api>; tools: unknown[]; systemPrompt?: string; thinkingLevel?: string };
  prepareNextTurnWithContext?: (
    turn: unknown,
    signal: AbortSignal,
  ) => Promise<{ context?: { messages: AgentMessage[] } } | undefined>;
};

function providerWith(contextWindow: number, maxTokens: number): RuntimeProviderConfig {
  return {
    ...provider,
    modelConfig: {
      source: "generic",
      name: "Local Catalog Model",
      baseUrl: "http://127.0.0.1:11434/v1",
      reasoning: false,
      thinkingLevelMap: { minimal: null, xhigh: null, max: null },
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens,
    },
  };
}

function createRun(
  signal?: AbortSignal,
  onHandoffInstalled?: (i: InstalledSubagentHandoff) => Promise<void>,
  options: {
    provider?: RuntimeProviderConfig;
    selfHandoff?: SubagentSelfHandoffSettings;
    ephemeral?: boolean;
  } = {},
) {
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-runtime-handoff",
    turnId: "turn-1",
    parentToolCallId: "task-1",
    task: TASK,
    provider: options.provider ?? provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools: [],
    selfHandoff: options.selfHandoff ?? { kind: "tool-calls", value: 1 },
    ...(signal ? { signal } : {}),
    ...(onHandoffInstalled ? { onHandoffInstalled } : {}),
    ...(options.ephemeral ? { handoffPersistence: "ephemeral" as const } : {}),
    onEvent: () => undefined,
  });
  return { run, agent: (run as unknown as { agent: DelegateAgent }).agent };
}

function seed(agent: DelegateAgent): void {
  agent.state.messages = [
    { role: "system", content: "You are the explorer subagent.", timestamp: 0 },
    { role: "user", content: TASK, timestamp: 1 },
  ];
}

function recordToolCalls(run: SubagentRunInstance, count: number): void {
  const handleEvent = (run as unknown as { handleEvent: (e: unknown) => void }).handleEvent.bind(run);
  for (let i = 0; i < count; i += 1) {
    handleEvent({ type: "tool_execution_start", toolCallId: `c-${i}`, toolName: "Read", args: {} });
  }
}

function boundary(agent: DelegateAgent, signal?: AbortSignal) {
  return agent.prepareNextTurnWithContext!({ toolResults: [] }, signal ?? new AbortController().signal);
}

function reply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

function installModels(
  run: SubagentRunInstance,
  completeSimple: (model: Model<Api>, context: Context, options?: unknown) => Promise<AssistantMessage>,
): void {
  const models = { completeSimple } as unknown as Models;
  (run as unknown as { handoffModelsFactory?: () => Models }).handoffModelsFactory = () => models;
}

function handoffState(run: SubagentRunInstance) {
  return (run as unknown as { handoffState: { handoffs: number; failures: number; requested: boolean } }).handoffState;
}

function textOf(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

afterEach(() => {
  protection.override = undefined;
  protection.calls = 0;
});

/** Seed a segment whose tool result alone blows the small model's hard limit. */
function seedOversizedSegment(agent: DelegateAgent, characters: number): void {
  agent.state.messages = [
    { role: "system", content: "You are the explorer subagent.", timestamp: 0 },
    { role: "user", content: TASK, timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "reading the file" }],
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      stopReason: "toolUse",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: 2,
    } as AgentMessage,
    {
      role: "toolResult",
      toolCallId: "read-1",
      toolName: "Read",
      content: [{ type: "text", text: "x".repeat(characters) }],
      isError: false,
      timestamp: 3,
    } as AgentMessage,
  ];
}

function fullRequestTokens(agent: DelegateAgent): number {
  return delegateRequestTokens({
    messages: agent.state.messages,
    model: agent.state.model,
    systemPrompt: agent.state.systemPrompt,
    tools: agent.state.tools,
  });
}

describe("SubagentRun runtime-owned handoff guards", () => {
  it("cancellation mid-summary installs nothing and charges no failure", async () => {
    const controller = new AbortController();
    const { run, agent } = createRun(controller.signal);
    seed(agent);
    recordToolCalls(run, 1);
    let sends = 0;
    installModels(run, (_model, _context, options) => {
      sends += 1;
      return new Promise<AssistantMessage>((resolve) => {
        const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
        signal?.addEventListener("abort", () => resolve({ ...reply(""), stopReason: "aborted" } as AssistantMessage), { once: true });
      });
    });

    const pending = boundary(agent, controller.signal);
    controller.abort();
    await pending;

    expect(sends).toBe(1);
    expect(handoffState(run).handoffs).toBe(0);
    expect(handoffState(run).failures).toBe(0);
    expect(handoffState(run).requested).toBe(false);
    expect(agent.state.messages.map(textOf).join("\n")).not.toContain("[Delegated-task handoff");
    expect(agent.state.messages.map(textOf).join("\n")).toContain(TASK);
  });

  it("a model-identity change mid-flight discards the reply and installs nothing", async () => {
    const { run, agent } = createRun();
    seed(agent);
    recordToolCalls(run, 1);
    installModels(run, async (model) => {
      // A fallback lands while the summary request is in flight.
      (run as unknown as { provider: RuntimeProviderConfig }).provider = { ...provider, modelId: "other-model" };
      (run as unknown as { invalidateHandoffIdentity: () => void }).invalidateHandoffIdentity();
      void model;
      return reply(BODY);
    });

    await boundary(agent);

    expect(handoffState(run).handoffs).toBe(0);
    expect(agent.state.messages.map(textOf).join("\n")).not.toContain("[Delegated-task handoff");
  });

  // The install callback's own pre-write freshness gate is the child's
  // counterpart of the main transaction's typed outcome: when identity
  // goes stale or the run is cancelled BETWEEN the runner's last probe
  // and that gate, the refusal must settle aborted (uncharged, streak
  // unreset) rather than charge as a failed install. The runner probes
  // `isCurrent` three times on a single-send success path (pre-send,
  // post-send, pre-install); the gate is the fourth probe.
  function staleAtInstallGate(run: SubagentRunInstance, action: () => void): void {
    const internal = run as unknown as {
      isHandoffCurrent: (identity: number, modelId: string, providerId: string) => boolean;
    };
    const original = internal.isHandoffCurrent.bind(run);
    let probes = 0;
    internal.isHandoffCurrent = (identity, modelId, providerId) => {
      probes += 1;
      if (probes === 4) action();
      return original(identity, modelId, providerId);
    };
  }

  it("identity going stale at the pre-write gate settles stale uncharged and never writes", async () => {
    const onHandoffInstalled = vi.fn(async (_installed: InstalledSubagentHandoff) => {});
    const { run, agent } = createRun(undefined, onHandoffInstalled);
    seed(agent);
    recordToolCalls(run, 1);
    handoffState(run).failures = 2;
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));
    staleAtInstallGate(run, () => {
      (run as unknown as { invalidateHandoffIdentity: () => void }).invalidateHandoffIdentity();
    });

    await boundary(agent);

    expect(onHandoffInstalled).not.toHaveBeenCalled();
    expect(agent.state.messages).toBe(before);
    expect(handoffState(run).handoffs).toBe(0);
    // Discarded stale attempt: neither charged nor reset.
    expect(handoffState(run).failures).toBe(2);
    expect(handoffState(run).requested).toBe(false);
  });

  it("a cancel at the pre-write gate settles cancelled uncharged and never writes", async () => {
    const controller = new AbortController();
    const onHandoffInstalled = vi.fn(async (_installed: InstalledSubagentHandoff) => {});
    const { run, agent } = createRun(controller.signal, onHandoffInstalled);
    seed(agent);
    recordToolCalls(run, 1);
    handoffState(run).failures = 2;
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));
    staleAtInstallGate(run, () => {
      // The run settles cancelled at the gate: finished and its signal
      // aborted, with the runner itself undisposed -- the explicit
      // `cancelled` variant (not `disposed`, not stale-identity).
      (run as unknown as { finished: boolean }).finished = true;
      controller.abort();
    });

    await boundary(agent, controller.signal);

    expect(onHandoffInstalled).not.toHaveBeenCalled();
    expect(agent.state.messages).toBe(before);
    expect(handoffState(run).handoffs).toBe(0);
    expect(handoffState(run).failures).toBe(2);
    expect(handoffState(run).requested).toBe(false);
  });

  it("missing persistence in durable mode refuses instead of silently installing", async () => {
    // No onHandoffInstalled and no ephemeral declaration -- the shape a
    // production wiring bug would take. The install must refuse: context
    // and generation retained, failure reported on the run.
    const { run, agent } = createRun();
    seed(agent);
    recordToolCalls(run, 1);
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));

    await boundary(agent);

    expect(agent.state.messages).toBe(before);
    expect(handoffState(run).handoffs).toBe(0);
    expect(handoffState(run).failures).toBe(1);
    const result = (
      run as unknown as {
        result: (status: string, report: string) => {
          handoffCheckpointError?: { code: string; message: string };
        };
      }
    ).result("completed", "done");
    expect(result.handoffCheckpointError).toMatchObject({
      code: "SUBAGENT_HANDOFF_CHECKPOINT_FAILED",
      message: expect.stringContaining("not configured"),
    });
  });

  it("the explicitly declared ephemeral mode installs in memory only", async () => {
    const { run, agent } = createRun(undefined, undefined, { ephemeral: true });
    seed(agent);
    recordToolCalls(run, 1);
    installModels(run, async () => reply(BODY));

    await boundary(agent);

    expect(agent.state.messages.map(textOf).join("\n")).toContain("[Delegated-task handoff 1]");
    expect(handoffState(run).handoffs).toBe(1);
    const result = (
      run as unknown as {
        result: (status: string, report: string) => {
          handoffCheckpointError?: { code: string };
        };
      }
    ).result("completed", "done");
    expect(result.handoffCheckpointError).toBeUndefined();
  });

  it("cancellation during the durable write that then resolves keeps the committed install", async () => {
    const controller = new AbortController();
    let writeEnteredSignal: (() => void) | undefined;
    const writeEntered = new Promise<void>((resolve) => {
      writeEnteredSignal = resolve;
    });
    let releaseWrite: (() => void) | undefined;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const { run, agent } = createRun(controller.signal, async (_installed) => {
      writeEnteredSignal?.();
      await writeGate;
    });
    seed(agent);
    recordToolCalls(run, 1);
    installModels(run, async () => reply(BODY));

    const pending = boundary(agent, controller.signal);
    await writeEntered;
    controller.abort();
    releaseWrite?.();
    await pending;

    // The write resolved -- it is the commit point. The replacement
    // stands with its record (truthfully installed, no fake rollback);
    // the cancel landed after the durable side committed.
    expect(agent.state.messages.map(textOf).join("\n")).toContain("[Delegated-task handoff 1]");
    expect(handoffState(run).handoffs).toBe(1);
  });

  it("cancellation during a durable write that then rejects retains the original context", async () => {
    const controller = new AbortController();
    let writeEnteredSignal: (() => void) | undefined;
    const writeEntered = new Promise<void>((resolve) => {
      writeEnteredSignal = resolve;
    });
    let rejectWrite: ((error: Error) => void) | undefined;
    const writeGate = new Promise<void>((_resolve, reject) => {
      rejectWrite = reject;
    });
    const { run, agent } = createRun(controller.signal, async (_installed) => {
      writeEnteredSignal?.();
      await writeGate;
    });
    seed(agent);
    recordToolCalls(run, 1);
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));

    const pending = boundary(agent, controller.signal);
    await writeEntered;
    controller.abort();
    rejectWrite?.(new Error("write aborted"));
    await pending;

    // Pre-commit: nothing was validly saved, so the original context
    // stands untouched and no generation is claimed -- even though the
    // cancel raced the write. The write REJECTED, so this is a genuine
    // pre-commit failure: charged exactly once (no generic masking of a
    // write rejection as a cancellation just because a cancel raced it).
    expect(agent.state.messages).toBe(before);
    expect(handoffState(run).handoffs).toBe(0);
    expect(handoffState(run).failures).toBe(1);
    expect(agent.state.messages.map(textOf).join("\n")).not.toContain("[Delegated-task handoff");
  });

  it("a failed durable write retains the original context and claims no generation", async () => {
    const onHandoffInstalled = vi.fn(async (_installed: InstalledSubagentHandoff) => {
      throw new Error("the device rejected the checkpoint");
    });
    const { run, agent } = createRun(undefined, onHandoffInstalled);
    seed(agent);
    recordToolCalls(run, 1);
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));

    await boundary(agent);

    expect(onHandoffInstalled).toHaveBeenCalledTimes(1);
    expect(agent.state.messages).toBe(before);
    expect(agent.state.messages.map(textOf).join("\n")).not.toContain("[Delegated-task handoff");
    expect(handoffState(run).handoffs).toBe(0);
    expect(handoffState(run).failures).toBe(1);
    const result = (
      run as unknown as {
        result: (status: string, report: string) => {
          handoffCheckpointError?: { code: string; message: string };
        };
      }
    ).result("completed", "done");
    expect(result.handoffCheckpointError).toMatchObject({
      code: "SUBAGENT_HANDOFF_CHECKPOINT_FAILED",
      message: "the device rejected the checkpoint",
    });
  });

  it("a write refusal (no persisted boundary row) retains the original context", async () => {
    // The production writer refuses when the absorbed ids name no persisted
    // child row; simulated here at the callback boundary.
    const onHandoffInstalled = vi.fn(async (_installed: InstalledSubagentHandoff) => {
      throw new Error("The installed handoff boundary has no persisted child row to name.");
    });
    const { run, agent } = createRun(undefined, onHandoffInstalled);
    seed(agent);
    recordToolCalls(run, 1);
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));

    await boundary(agent);

    expect(agent.state.messages).toBe(before);
    expect(handoffState(run).handoffs).toBe(0);
  });

  it("identity moving during the durable write keeps the committed install (no fake rollback)", async () => {
    let writeEnteredSignal: (() => void) | undefined;
    const writeEntered = new Promise<void>((resolve) => {
      writeEnteredSignal = resolve;
    });
    let releaseWrite: (() => void) | undefined;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const { run, agent } = createRun(undefined, async (_installed) => {
      writeEnteredSignal?.();
      await writeGate;
    });
    seed(agent);
    recordToolCalls(run, 1);
    const before = agent.state.messages;
    installModels(run, async () => reply(BODY));

    const pending = boundary(agent);
    await writeEntered;
    (run as unknown as { invalidateHandoffIdentity: () => void }).invalidateHandoffIdentity();
    releaseWrite?.();
    await pending;

    // The durable write succeeded, which is the commit point: the
    // checkpoint record exists, so the in-memory replacement stands with
    // it — truthfully installed, never a fake rollback to the old context
    // while the chain claims generation 1. (A stale/cancel signal arriving
    // BEFORE the write is the abandon case: no write, no replace.)
    expect(agent.state.messages).not.toBe(before);
    expect(agent.state.messages.map(textOf).join("\n")).toContain("[Delegated-task handoff 1]");
    expect(handoffState(run).handoffs).toBe(1);
  });

  it("a committed install reports truthfully even if identity moves during persistence", async () => {
    let seen: InstalledSubagentHandoff | undefined;
    const { run, agent } = createRun(undefined, async (installed) => {
      seen = installed;
      // Identity moves only after the callback committed the install.
      (run as unknown as { invalidateHandoffIdentity: () => void }).invalidateHandoffIdentity();
    });
    seed(agent);
    recordToolCalls(run, 1);
    installModels(run, async () => reply(BODY));

    await boundary(agent);

    expect(seen).toBeDefined();
    expect(handoffState(run).handoffs).toBe(1);
    expect(agent.state.messages.map(textOf).join("\n")).toContain("[Delegated-task handoff 1]");
  });

  it("persists the installed boundary into a resumable checkpoint seed", async () => {
    let seen: InstalledSubagentHandoff | undefined;
    const { run, agent } = createRun(undefined, async (installed) => {
      seen = installed;
    });
    seed(agent);
    // A persisted row identity for the boundary cursor.
    const handleEvent = (run as unknown as { handleEvent: (e: unknown) => void }).handleEvent.bind(run);
    handleEvent({ type: "tool_execution_start", toolCallId: "read-1", toolName: "Read", args: {} });
    handleEvent({ type: "tool_execution_end", toolCallId: "read-1", result: { content: [{ type: "text", text: "body" }] }, isError: false });
    // Rows and the checkpoint boundary speak the execution id minted for
    // the raw provider id "read-1"; the live call above kept the raw id.
    const executionId = run.toolIdentity.activeExecutionIdFor("read-1")!;
    expect(run.toolIdentity.providerIdFor(executionId)).toBe("read-1");
    installModels(run, async () => reply(BODY));

    await boundary(agent);

    expect(seen).toBeDefined();
    expect(seen!.absorbedRowIds).toContain(executionId);

    const rows: UiMessage[] = [
      { id: executionId, role: "tool", content: "", createdAt: new Date(1_700_000_000_000).toISOString(), status: "complete", parentToolCallId: "task-1", agentName: "explorer", toolCallId: executionId, toolName: "Read", providerToolCallId: "read-1", toolResult: { content: [{ type: "text", text: "body" }] } },
      { id: "after-1", role: "assistant", content: "work after the rollover", createdAt: new Date(1_700_000_000_000).toISOString(), status: "complete", parentToolCallId: "task-1", agentName: "explorer" },
    ];
    const seeded = seedHandoffCheckpointMessages({
      checkpoint: {
        version: 1,
        delegateSessionId: "chain-1",
        delegationId: "delegation-1",
        sourceToolCallId: "task-1",
        agentName: "explorer",
        generation: seen!.generation,
        throughRowId: executionId,
        summary: seen!.summary,
        originalTask: TASK,
        directives: [],
        installedAt: new Date(seen!.installedAt).toISOString(),
      },
      rows,
      directives: [],
      provider,
      model: buildProviderModel(provider),
      budget: contextBudgetLimitsFor({ contextWindow: 1_000_000, maxTokens: 32_000 }),
    });
    expect(seeded).toBeDefined();
    const texts = seeded!.map(textOf);
    expect(texts.join("\n")).toContain(TASK);
    expect(texts.join("\n")).toContain("[Delegated-task handoff 1]");
    expect(texts.join("\n")).toContain("work after the rollover");
  });

  it("does not send a duplicate summary request at the identical next boundary after failure", async () => {
    const { run, agent } = createRun();
    seed(agent);
    recordToolCalls(run, 1);
    const completeSimple = vi.fn(async () => reply("   "));
    installModels(run, completeSimple);

    await boundary(agent);
    expect(completeSimple).toHaveBeenCalledTimes(3);

    // No new work and no new content: the identical-boundary fingerprint
    // suppresses a repeat send.
    await boundary(agent);
    expect(completeSimple).toHaveBeenCalledTimes(3);
    expect(handoffState(run).handoffs).toBe(0);
  });

  it("F3: a tool-calls trigger over the hard limit by full request size sends no summary", async () => {
    const small = providerWith(4_000, 1_000);
    const { run, agent } = createRun(undefined, undefined, {
      provider: small,
      selfHandoff: { kind: "tool-calls", value: 1 },
    });
    seedOversizedSegment(agent, 60_000);
    recordToolCalls(run, 1);
    // The full request (system + schemas + untruncated tool result) is over
    // the hard limit, even though the serialized summary form truncates the
    // tool result to 2,000 chars and would measure far below it.
    const hardLimit = contextBudgetLimitsFor(buildProviderModel(small)).hardLimit;
    expect(fullRequestTokens(agent)).toBeGreaterThanOrEqual(hardLimit);
    const completeSimple = vi.fn(async () => reply(BODY));
    installModels(run, completeSimple);
    // Protection is independently neutralized so this boundary only proves
    // the handoff guard (no real transport is ever reached).
    protection.override = () => ({ kind: "unchanged" as const });

    await boundary(agent);

    expect(completeSimple).not.toHaveBeenCalled();
    expect(handoffState(run).handoffs).toBe(0);
    expect(agent.state.messages.map(textOf).join("\n")).not.toContain("[Delegated-task handoff");
  });

  it("F3: a runtime trigger over the hard limit by full request size sends no summary", async () => {
    const small = providerWith(4_000, 1_000);
    const { run, agent } = createRun(undefined, undefined, {
      provider: small,
      selfHandoff: { kind: "runtime", value: 1 },
    });
    seedOversizedSegment(agent, 60_000);
    (run as unknown as { handoffState: { segmentStartedAt: number } }).handoffState.segmentStartedAt =
      Date.now() - 2_000;
    const hardLimit = contextBudgetLimitsFor(buildProviderModel(small)).hardLimit;
    expect(fullRequestTokens(agent)).toBeGreaterThanOrEqual(hardLimit);
    const completeSimple = vi.fn(async () => reply(BODY));
    installModels(run, completeSimple);
    protection.override = () => ({ kind: "unchanged" as const });

    await boundary(agent);

    expect(completeSimple).not.toHaveBeenCalled();
    expect(handoffState(run).handoffs).toBe(0);
  });

  it("F3: a non-token trigger below the hard limit still summarizes", async () => {
    const { run, agent } = createRun(undefined, undefined, {
      selfHandoff: { kind: "tool-calls", value: 1 },
      ephemeral: true,
    });
    seed(agent);
    recordToolCalls(run, 1);
    const completeSimple = vi.fn(async () => reply(BODY));
    installModels(run, completeSimple);

    await boundary(agent);

    expect(completeSimple).toHaveBeenCalledTimes(1);
    expect(handoffState(run).handoffs).toBe(1);
    expect(agent.state.messages.map(textOf).join("\n")).toContain("[Delegated-task handoff 1]");
  });

  it("F3: an unknown full-request measurement fails closed (no summary send)", async () => {
    const { run, agent } = createRun();
    seed(agent);
    recordToolCalls(run, 1);
    (run as unknown as { measureRequestTokens: () => number | undefined }).measureRequestTokens =
      () => undefined;
    const completeSimple = vi.fn(async () => reply(BODY));
    installModels(run, completeSimple);
    protection.override = () => ({ kind: "unchanged" as const });

    await boundary(agent);

    expect(completeSimple).not.toHaveBeenCalled();
    expect(handoffState(run).handoffs).toBe(0);
  });
});
