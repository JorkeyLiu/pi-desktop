import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  type CommandShellOption,
  type ContextCompactionRecord,
  type PrimaryAgentId,
  type SessionThinkingLevel,
  type UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { PluginToolDef, RuntimeProviderConfig } from "./runtime.js";
import { admitTaskFlowRebuild } from "./sidecar-rebuild-admission.js";
import { buildSessionContext } from "./session-context.js";
import {
  TASK_FLOW_RETAINED_TAIL_SHAPE,
  TASK_FLOW_REASONING_STANDIN,
  TASK_FLOW_SUMMARY_MARKER,
} from "./task-flow-projection.js";
import { TASK_FLOW_BOUNDARY_NOTICE } from "./task-flow-rebuild.js";
import { replayRetainedTail } from "./compaction-tail.js";

const provider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
  modelConfig: {
    source: "generic",
    name: "Local Catalog Model",
    baseUrl: "https://catalog.invalid/v1",
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 256_000,
    maxTokens: 32_000,
  },
};

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

const history: UiMessage[] = [
  {
    id: "old-user",
    role: "user",
    content: "older task context",
    createdAt: "2026-07-28T00:00:00Z",
    status: "complete",
  },
  {
    id: "recent-user",
    role: "user",
    content: "continue the task",
    createdAt: "2026-07-28T00:00:01Z",
    status: "complete",
  },
];

function createRuntime(overrides: {
  history?: UiMessage[];
  compaction?: ContextCompactionRecord;
  compactions?: ContextCompactionRecord[];
  host?: { call: ReturnType<typeof vi.fn>; onNotification?: ReturnType<typeof vi.fn> };
  onEvent?: (envelope: unknown) => void;
  provider?: RuntimeProviderConfig;
  pluginTools?: PluginToolDef[];
} = {}) {
  return new DesktopAgentRuntime({
    host: (overrides.host ?? {
      call: vi.fn().mockResolvedValue(undefined),
      onNotification: vi.fn(() => () => {}),
    }) as never,
    sessionId: "session-1",
    provider: overrides.provider ?? provider,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history: overrides.history ?? history,
    compaction: overrides.compaction,
    compactions: overrides.compactions,
    projectPath: undefined,
    workspaceRoot: undefined,
    scratchDir: undefined,
    pluginTools: overrides.pluginTools,
    onEvent: overrides.onEvent ?? vi.fn(),
  });
}

/** Past the hard boundary, so a checkpoint cannot be installed as-is. */
function overBudget() {
  return {
    tokens: 240_000,
    hardLimit: 224_000,
    requestHeadroom: 32_000,
    keepRecentTokens: 1,
  };
}

function budget(tokens: number) {
  return {
    tokens,
    hardLimit: 200_000,
    requestHeadroom: 10_000,
    keepRecentTokens: 1,
  };
}

function plainCheckpoint(): ContextCompactionRecord {
  return {
    id: "plain-1",
    summary: "plain summary",
    throughMessageId: "recent-user",
    tokensBefore: 100,
    retainedTail: [],
    details: { strategy: "summary", generation: 1 },
    providerId: "local",
    modelId: "local-model",
    createdAt: "2026-07-28T00:00:02Z",
  };
}

function eventsOf(onEvent: ReturnType<typeof vi.fn>) {
  return onEvent.mock.calls.map(([envelope]) => (envelope as { event: any }).event);
}

/** Indexes of request messages that carry the fixed rebuild boundary notice. */
function noticeIndexes(messages: readonly AgentMessage[]): number[] {
  return messages.flatMap((message, index) =>
    JSON.stringify(message).includes(TASK_FLOW_BOUNDARY_NOTICE)
      ? [index]
      : [],
  );
}

function appendedCheckpoints(host: {
  call: ReturnType<typeof vi.fn>;
}): ContextCompactionRecord[] {
  return host.call.mock.calls
    .filter(([method]) => method === "session.appendCompaction")
    .map(([, payload]) => (payload as { compaction: ContextCompactionRecord }).compaction);
}

const nextTurn = {
  context: { systemPrompt: "base", messages: [], tools: [] },
  newMessages: [],
};

describe("DesktopAgentRuntime task-flow context rebuild", () => {
  it("rebuilds immediately on an idle session and reports the applied checkpoint", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const generateCompaction = vi.spyOn(runtime as any, "generateCompaction");

    const accepted = await runtime.rebuildContext();

    expect(accepted).toBe(true);
    const events = eventsOf(onEvent);
    expect(events.filter((event) => event.type === "compaction_start")).toEqual([
      { type: "compaction_start", reason: "manual", strategy: "task_flow" },
    ]);
    const ends = events.filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      reason: "manual",
      ok: true,
      strategy: "task_flow",
    });
    expect(ends[0].mark).toMatchObject({
      strategy: "task_flow",
      summarized: false,
    });
    expect(ends[0].mark.taskFlow).toMatchObject({
      version: 1,
      preservedUsers: 2,
    });

    const checkpoint = host.call.mock.calls.find(
      ([method]) => method === "session.appendCompaction",
    )?.[1].compaction;
    expect(checkpoint.summary).toBe(TASK_FLOW_SUMMARY_MARKER);
    expect(checkpoint.details).toMatchObject({
      strategy: "task_flow",
      retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
      retainedTailMode: "completed_turn",
    });
    expect(checkpoint.usage).toBeUndefined();
    expect(generateCompaction).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("states every boundary fact once in a fixed, non-narrative notice", () => {
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "rebuilt deterministically as task flow",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "original user and assistant messages are retained",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "omit raw inputs, results, and thinking",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain("past execution receipts");
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "is an outstanding call to answer",
    );
    // Same authority as every other runtime context frame: context, never a
    // user instruction.
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "not an instruction from the user",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain("normal, full conversation");
  });

  it("tells the next request exactly once that its history is a task-flow rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(noticeIndexes(messages)).toHaveLength(1);
    const noticeIndex = noticeIndexes(messages)[0]!;
    const notice = messages[noticeIndex]!;
    expect(notice.role).toBe("user");
    expect((notice as { content?: unknown }).content).toEqual([
      { type: "text", text: TASK_FLOW_BOUNDARY_NOTICE },
    ]);
    // It closes the projected history: the projection is complete before it.
    expect(
      JSON.stringify(messages.slice(0, noticeIndex)),
    ).toContain("continue the task");
    expect(JSON.stringify(messages.slice(noticeIndex + 1))).not.toContain(
      "older task context",
    );
    // The summary marker the model must never read stays out of the request.
    expect(JSON.stringify(messages)).not.toContain(TASK_FLOW_SUMMARY_MARKER);
    // The persisted tail carries the same single notice, last.
    const tail = checkpoint.retainedTail as AgentMessage[];
    expect(noticeIndexes(tail)).toEqual([tail.length - 1]);
    await runtime.dispose();
  });

  it("estimates the candidate request that actually carries the notice", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    const measured: { notices: number; tokens: number }[] = [];
    const estimate = (runtime as any).contextBudget.bind(runtime);
    vi.spyOn(runtime as any, "contextBudget").mockImplementation(
      (input: unknown) => {
        const result = estimate(input as AgentMessage[]) as { tokens: number };
        measured.push({
          notices: noticeIndexes(input as AgentMessage[]).length,
          tokens: result.tokens,
        });
        return result;
      },
    );
    expect(await runtime.rebuildContext()).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    const afterTokens = (
      checkpoint.details as {
        contextUsage: { beforeTokens: number; afterTokens: number };
      }
    ).contextUsage.afterTokens;
    // The recorded "after" number is this runtime's own estimate of a candidate
    // request that already contains the notice — not a count or a provider
    // figure, and not the estimate of a tail that omits it.
    expect(
      measured.some(
        (sample) => sample.notices === 1 && sample.tokens === afterTokens,
      ),
    ).toBe(true);
    await runtime.dispose();
  });

  it("keeps the notice ahead of later raw user input", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    (runtime as any).appendLiveEntry("after-rebuild", {
      role: "user",
      content: [{ type: "text", text: "new work after the rebuild" }],
      timestamp: 9_000,
    } as AgentMessage);

    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    const noticeIndex = noticeIndexes(messages)[0]!;
    expect(
      messages.findIndex((message) =>
        JSON.stringify(message).includes("continue the task"),
      ),
    ).toBeLessThan(noticeIndex);
    const after = messages.slice(noticeIndex + 1);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ role: "user" });
    expect(JSON.stringify(after[0])).toContain("new work after the rebuild");
    await runtime.dispose();
  });

  it("never duplicates the notice across a repeated rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);

    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(noticeIndexes(messages)).toHaveLength(1);
    const checkpoints = appendedCheckpoints(host);
    expect(checkpoints).toHaveLength(2);
    for (const checkpoint of checkpoints) {
      expect(noticeIndexes(checkpoint.retainedTail as AgentMessage[])).toHaveLength(1);
    }
    await runtime.dispose();
  });

  it("keeps preserved tool pairs and reasoning replay while adding the notice", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const pairHistory: UiMessage[] = [
      {
        id: "old-user",
        role: "user",
        content: "older task context",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "skill-user",
        role: "user",
        content: "load the skill",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "skill-assistant",
        role: "assistant",
        content: "Loading the skill now.",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
      {
        id: "skill-result",
        role: "tool",
        content: "skill document body",
        toolCallId: "call-skill",
        toolName: "Skill",
        toolArgs: { name: "demo" },
        createdAt: "2026-07-28T00:00:03Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ host, history: pairHistory });
    vi.spyOn(runtime as any, "reasoningReplayIdentity").mockReturnValue({
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      requiresCompletionsReasoningReplay: true,
    });

    expect(await runtime.rebuildContext()).toBe(true);

    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    const callIndex = messages.findIndex(
      (message) =>
        message.role === "assistant" &&
        ((message as { content?: unknown[] }).content ?? []).some(
          (block) =>
            (block as { type?: string; id?: string }).type === "toolCall" &&
            (block as { id?: string }).id === "call-skill",
        ),
    );
    // The kept pair stays a pair: the notice never enters between them.
    expect(messages[callIndex + 1]!.role).toBe("toolResult");
    expect((messages[callIndex + 1] as { toolCallId?: string }).toolCallId).toBe(
      "call-skill",
    );
    expect(noticeIndexes(messages)[0]!).toBeGreaterThan(callIndex + 1);
    // Strict reasoning relays keep their fixed stand-in on every assistant; the
    // notice adds no fabricated assistant reasoning of its own.
    const assistants = messages.filter((message) => message.role === "assistant");
    expect(assistants.length).toBeGreaterThan(0);
    for (const assistant of assistants) {
      expect((assistant.content as unknown[])[0]).toMatchObject({
        type: "thinking",
        thinking: TASK_FLOW_REASONING_STANDIN,
      });
    }

    // The tail itself is provider-valid: nothing the notice added is dropped.
    const tail = appendedCheckpoints(host)[0]!.retainedTail as AgentMessage[];
    expect(replayRetainedTail(tail)?.length).toBe(tail.length);
    await runtime.dispose();
  });

  it("persists the before/after estimate and emits its mark after the append", async () => {
    const order: string[] = [];
    const host = {
      call: vi.fn(async () => {
        order.push("append");
        return undefined;
      }),
    };
    const onEvent = vi.fn((envelope: unknown) => {
      const event = (envelope as { event: { type: string } }).event;
      if (event.type === "compaction_end") order.push("compaction_end");
    });
    const runtime = createRuntime({ host, onEvent });
    // The three readings are: the operation's initial estimate, the candidate
    // installed by persistCheckpoint, and the current view it replaced.
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce(budget(90_000))
      .mockReturnValueOnce(budget(30_000))
      .mockReturnValueOnce(budget(90_000));

    expect(await runtime.rebuildContext()).toBe(true);

    const expected = {
      version: 1,
      beforeTokens: 90_000,
      afterTokens: 30_000,
      measurement: "estimate",
    };
    const checkpoint = (
      host.call.mock.calls as unknown as [
        string,
        { compaction: ContextCompactionRecord },
      ][]
    ).find(([method]) => method === "session.appendCompaction")![1].compaction;
    expect(checkpoint.details).toMatchObject({
      contextUsage: expected,
      strategy: "task_flow",
    });
    const end = eventsOf(onEvent).find(
      (event) => event.type === "compaction_end",
    );
    expect(end.mark.contextUsage).toEqual(expected);
    expect(order).toEqual(["append", "compaction_end"]);
    await runtime.dispose();
  });

  it("compares a consecutive rebuild with the current context, not the first baseline", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce(budget(90_000))
      .mockReturnValueOnce(budget(40_000))
      .mockReturnValueOnce(budget(90_000))
      .mockReturnValueOnce(budget(40_000))
      .mockReturnValueOnce(budget(20_000))
      .mockReturnValueOnce(budget(40_000));

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);

    const usages = host.call.mock.calls
      .filter(([method]) => method === "session.appendCompaction")
      .map(([, payload]) => payload.compaction.details.contextUsage);
    expect(usages).toEqual([
      {
        version: 1,
        beforeTokens: 90_000,
        afterTokens: 40_000,
        measurement: "estimate",
      },
      {
        version: 1,
        beforeTokens: 40_000,
        afterTokens: 20_000,
        measurement: "estimate",
      },
    ]);
    await runtime.dispose();
  });

  it("leaves no metric on the caller's checkpoint when the candidate is oversized", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValueOnce(overBudget());
    const checkpoint = plainCheckpoint();

    expect(
      await (runtime as any).persistCheckpoint(checkpoint, "manual", false, true),
    ).toBe("oversized");
    expect(host.call).not.toHaveBeenCalled();
    expect(checkpoint.details).not.toHaveProperty("contextUsage");
    expect(
      eventsOf(onEvent).filter(
        (event) => event.type === "compaction_end" && event.ok,
      ),
    ).toHaveLength(0);
    await runtime.dispose();
  });

  it("leaves no metric on the caller's checkpoint when the append fails", async () => {
    const host = { call: vi.fn().mockRejectedValueOnce(new Error("append failed")) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce(budget(30_000))
      .mockReturnValueOnce(budget(90_000));
    const checkpoint = plainCheckpoint();

    expect(
      await (runtime as any).persistCheckpoint(checkpoint, "manual", false, false),
    ).toBe("failed");
    expect(checkpoint.details).not.toHaveProperty("contextUsage");
    const ends = eventsOf(onEvent).filter(
      (event) => event.type === "compaction_end",
    );
    expect(ends).toHaveLength(1);
    expect(ends[0].ok).toBe(false);
    expect(ends[0].mark).toBeUndefined();
    await runtime.dispose();
  });

  it("queues while streaming and installs at the next turn boundary, not before", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    const accepted = await runtime.rebuildContext();

    expect(accepted).toBe(true);
    // Accepted only: the start event belongs to the real execution boundary.
    expect(eventsOf(onEvent).filter((event) => event.type === "compaction_start")).toEqual([]);
    expect(host.call).not.toHaveBeenCalled();

    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const events = eventsOf(onEvent);
    expect(events.filter((event) => event.type === "compaction_start")).toEqual([
      { type: "compaction_start", reason: "manual", strategy: "task_flow" },
    ]);
    const ends = events.filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true, strategy: "task_flow" });
    // Every retained user turn appears exactly once, plus the one boundary
    // notice that frames the installed projection.
    const installed = agent.state.messages as AgentMessage[];
    for (const text of ["older task context", "continue the task"]) {
      expect(
        installed.filter((message) => JSON.stringify(message).includes(text)),
      ).toHaveLength(1);
    }
    expect(noticeIndexes(installed)).toHaveLength(1);
    await runtime.dispose();
  });

  it("coalesces duplicate accepted requests into one rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);

    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const starts = eventsOf(onEvent).filter((event) => event.type === "compaction_start");
    expect(starts).toHaveLength(1);
    expect(
      host.call.mock.calls.filter(([method]) => method === "session.appendCompaction"),
    ).toHaveLength(1);
    await runtime.dispose();
  });

  it("publishes the checkpoint before installing it in the live context", async () => {
    const order: string[] = [];
    const host = {
      call: vi.fn(async (method: string) => {
        order.push(`${method}:activeCompaction=${String((runtime as any).activeCompaction !== undefined)}`);
        return undefined;
      }),
    };
    const runtime = createRuntime({ host });

    await runtime.rebuildContext();

    expect(order).toEqual(["session.appendCompaction:activeCompaction=false"]);
    expect((runtime as any).activeCompaction).toBeDefined();
    await runtime.dispose();
  });

  it("reports an explicit failure instead of claiming a rebuild that cannot fit", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue(overBudget());
    const generateCompaction = vi.spyOn(runtime as any, "generateCompaction");

    expect(await runtime.rebuildContext()).toBe(false);

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      reason: "manual",
      ok: false,
      strategy: "task_flow",
    });
    expect(ends[0].error.message).toContain("safe model budget");
    expect(host.call).not.toHaveBeenCalled();
    // The rebuild never falls back to a model-generated summary.
    expect(generateCompaction).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("emits one cancellation for a queued rebuild that will not run", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    expect(await runtime.rebuildContext()).toBe(true);
    await runtime.abort();

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      reason: "manual",
      ok: false,
      strategy: "task_flow",
      error: { code: "TURN_ABORTED" },
    });
    expect((runtime as any).contextCheckpoints.queued).toBe(false);
    await runtime.dispose();
  });

  it("replays the projected tail after a restart instead of the marker summary", async () => {
    const retainedTail = [
      {
        role: "user",
        content: [{ type: "text", text: "older task context" }],
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "older answer" }],
        timestamp: 2,
      },
      {
        role: "user",
        content: [{ type: "text", text: "continue the task" }],
        timestamp: 3,
      },
    ];
    const compaction: ContextCompactionRecord = {
      id: "checkpoint-1",
      summary: TASK_FLOW_SUMMARY_MARKER,
      throughMessageId: "recent-user",
      tokensBefore: 120,
      retainedTail: retainedTail as unknown as AgentMessage[],
      details: {
        strategy: "task_flow",
        taskFlow: {
          version: 1,
          sourceMessages: 3,
          projectedMessages: 3,
          preservedUsers: 2,
          preservedAssistants: 1,
          droppedThinking: 0,
          toolReceipts: 0,
          hostedSearchReceipts: 0,
          delegations: 0,
          skillCalls: 0,
          askToolCalls: 0,
          todoWrites: 0,
          droppedMessages: 0,
          truncatedReceipts: 0,
        },
        retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
      providerId: "local",
      modelId: "local-model",
      createdAt: "2026-07-28T00:00:02Z",
    };
    const runtime = createRuntime({ compaction });

    const messages = buildSessionContext((runtime as any).entriesWithCompaction()).messages;

    // No compaction summary row: the model reads the real projected messages.
    expect(messages.map((message) => message.role)).not.toContain("compactionSummary");
    const serialized = messages.map((message) => JSON.stringify(message));
    expect(serialized.some((text) => text.includes("older task context"))).toBe(true);
    expect(serialized.some((text) => text.includes("older answer"))).toBe(true);
    await runtime.dispose();
  });

  it("derives every repeated rebuild from the raw transcript originals", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);

    const calls = host.call.mock.calls.filter(
      ([method]) => method === "session.appendCompaction",
    );
    expect(calls).toHaveLength(2);
    for (const [, payload] of calls) {
      const checkpoint = payload.compaction;
      expect(checkpoint.summary).toBe(TASK_FLOW_SUMMARY_MARKER);
      expect(
        JSON.stringify(checkpoint.retainedTail).includes("older task context"),
      ).toBe(true);
    }
    await runtime.dispose();
  });

  it("does not disturb a pending asktool question while rebuilding between turns", async () => {
    const runtime = createRuntime();
    const request = {
      requestId: "ask-1",
      questions: [{ question: "Which file?" }],
    };
    (runtime as any).pendingAskTools = new Map([
      ["ask-1", { request, resolve: vi.fn() }],
    ]);

    expect(await runtime.rebuildContext()).toBe(true);

    expect((runtime as any).pendingAskTools.size).toBe(1);
    await runtime.dispose();
  });
  it("admits a mid-turn rebuild on the live runtime, coalesces it, and applies at the boundary", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    const runtimes = new Map<string, DesktopAgentRuntime>([["session-1", runtime]]);
    const launch = vi.fn(async () => {
      throw new Error("rebuild admission must not relaunch the runtime");
    });

    // Admission is the RPC path: an active turn must be accepted, not refused.
    const first = await admitTaskFlowRebuild(runtimes, "session-1", launch);
    expect(first.accepted).toBe(true);
    expect(first.runtime).toBe(runtime);
    expect(runtimes.get("session-1")).toBe(runtime);
    expect(runtime.getStatus().isRunning).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    // Accepted only: the boundary has not been reached yet.
    expect(eventsOf(onEvent).filter((event) => event.type === "compaction_start")).toEqual([]);
    expect(host.call).not.toHaveBeenCalled();

    // A duplicate mid-turn request coalesces into the queued one.
    const second = await admitTaskFlowRebuild(runtimes, "session-1", launch);
    expect(second.accepted).toBe(true);
    expect(runtimes.get("session-1")).toBe(runtime);
    expect(launch).not.toHaveBeenCalled();

    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const starts = eventsOf(onEvent).filter((event) => event.type === "compaction_start");
    expect(starts).toEqual([{ type: "compaction_start", reason: "manual", strategy: "task_flow" }]);
    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ reason: "manual", ok: true, strategy: "task_flow" });
    expect(
      host.call.mock.calls.filter(([method]) => method === "session.appendCompaction"),
    ).toHaveLength(1);
    await runtime.dispose();
  });
  it("drains a rebuild queued mid-turn at the terminal agent_end boundary", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    expect(await runtime.rebuildContext()).toBe(true);
    expect((runtime as any).contextCheckpoints.queued).toBe(true);
    expect(eventsOf(onEvent)).toHaveLength(0);

    // pi delivers `agent_end` to awaited listeners before `finishRun()` clears
    // `isStreaming`, so the terminal boundary cannot be gated on that flag.
    expect(agent.state.isStreaming).toBe(true);
    await (runtime as any).handleAgentEvent({ type: "agent_end", messages: [] });

    const starts = eventsOf(onEvent).filter((event) => event.type === "compaction_start");
    expect(starts).toEqual([{ type: "compaction_start", reason: "manual", strategy: "task_flow" }]);
    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ reason: "manual", ok: true, strategy: "task_flow" });
    expect(
      host.call.mock.calls.filter(([method]) => method === "session.appendCompaction"),
    ).toHaveLength(1);
    expect((runtime as any).contextCheckpoints.queued).toBe(false);
    await runtime.dispose();
  });

  it("applies a queued rebuild and a steer binding to a keep-open continuation's first request", async () => {
    // A steer admitted after pi's last queue poll keeps the turn open; the
    // runtime retains it as the context tail, then `agent.continue()` starts a
    // fresh loop whose FIRST request has no completed turn for
    // `prepareNextTurn`. The rebuild queued mid-turn and the steer's model
    // binding must both land on that request, with the steer text exactly once
    // and no raw tool pair from before the boundary.
    const providerB: RuntimeProviderConfig = {
      ...provider,
      id: "other",
      name: "Other",
      modelId: "other-model",
      baseUrl: "http://127.0.0.1:9999/v2",
      apiKey: "other-key",
      authKind: "key",
    };
    const host = {
      call: vi.fn(async (method: string, _payload?: unknown) =>
        method === "tools.execute"
          ? { ok: true, content: { content: [{ type: "text", text: "probe output" }], details: {} } }
          : undefined),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({
      host,
      onEvent,
      pluginTools: [{ name: "plugin_demo_probe", description: "probe", parameters: {} }],
    });
    const generateCompaction = vi.spyOn(runtime as any, "generateCompaction");
    const requests: Array<{ modelId: string; messages: AgentMessage[] }> = [];
    const assistant = (content: unknown[], stopReason: string) => ({
      role: "assistant",
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: 2,
      content,
    }) as unknown as AssistantMessage;
    const fakeModels = {
      streamSimple: (model: unknown, context: { messages: AgentMessage[] }) => {
        requests.push({ modelId: (model as { id: string }).id, messages: [...context.messages] });
        const message = requests.length === 1
          ? assistant([
              { type: "text", text: "reading the task" },
              { type: "toolCall", id: "call-turn-1", name: "plugin_demo_probe", arguments: { RAW_CALL_ARG: "hidden" } },
            ], "toolUse")
          : assistant([{ type: "text", text: `reply-${requests.length}` }], "stop");
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: message.stopReason as never, message });
          stream.end(message);
        });
        return stream;
      },
    };
    // A binding switch rebuilds the transport registry; keep the scripted
    // transport observable while the request model stays the real loop value.
    Object.defineProperty(runtime as any, "models", {
      configurable: true,
      get: () => fakeModels,
      set: () => undefined,
    });

    try {
      await runtime.prompt("Start the task.", "initial-user", "turn-1");
      expect(requests).toHaveLength(2);

      const agent = (runtime as any).agent;
      const steerText = "Also answer with the other model.";
      (runtime as any).acceptingSteering = true;
      agent.state.isStreaming = true;
      runtime.steer(
        { text: steerText },
        "turn-1",
        {
          id: "steer-1",
          role: "user",
          content: steerText,
          createdAt: new Date().toISOString(),
          steering: true,
        } as UiMessage,
        { provider: providerB, thinkingLevel: "high" },
      );
      expect(await runtime.rebuildContext()).toBe(true);
      expect((runtime as any).contextCheckpoints.queued).toBe(true);
      // The runtime retains input admitted after pi's last poll as the context
      // tail and clears pi's queue copy, exactly as the keep-open path does.
      await (runtime as any).retainPendingSteering();
      agent.state.isStreaming = false;

      expect(agent.state.messages.at(-1)).toMatchObject({ role: "user", content: steerText });
      // The steer row is ordinary durable transcript input (Main persists the
      // steering echo), so the checkpoint may anchor on it. Capture the exact
      // pre-request entry set: the request hook must not append a synthetic
      // user row to raw truth, and must not anchor past a row it just wrote.
      const entriesBeforeRequest = (runtime as any).fullEntries.map(
        (entry: { id: string }) => entry.id,
      );
      await agent.continue();

      expect(requests).toHaveLength(3);
      const continuation = requests[2];
      expect(continuation.modelId).toBe("other-model");
      expect((runtime as any).provider.modelId).toBe("other-model");
      expect(((runtime as any).agent.state.model as { id: string }).id).toBe("other-model");

      // The rebuild installed before this request: the raw call and its result
      // are folded into a historical record, not replayed.
      expect(continuation.messages.some((message) => message.role === "toolResult")).toBe(false);
      expect(
        continuation.messages.some((message) =>
          message.role === "assistant" &&
          ((message as { content?: unknown[] }).content ?? []).some(
            (block) => typeof block === "object" && block !== null &&
              (block as { type?: string }).type === "toolCall",
          ),
        ),
      ).toBe(false);
      expect(JSON.stringify(continuation)).not.toContain("RAW_CALL_ARG");
      expect(JSON.stringify(continuation)).toContain("[historical tool record]");
      // The steered text is carried by this one request, exactly once.
      expect(JSON.stringify(continuation).split(steerText)).toHaveLength(2);
      expect((runtime as any).pendingSteering.size).toBe(0);
      expect((runtime as any).pendingSteerBinding).toBeUndefined();

      // Raw truth is unchanged at the boundary: the checkpoint anchors on an
      // entry that already existed (here the retained steer row itself), and
      // the projection read exactly that raw set, so the request hook never
      // wrote a synthetic user row the checkpoint could anchor past. The
      // continuation's own reply is appended afterwards and is not part of the
      // checkpoint.
      const compactionCall = host.call.mock.calls.find(
        ([method]) => method === "session.appendCompaction",
      );
      const checkpoint = (
        compactionCall?.[1] as { compaction: ContextCompactionRecord } | undefined
      )?.compaction;
      const taskFlowStats = (
        checkpoint?.details as { taskFlow?: { sourceMessages?: number } } | undefined
      )?.taskFlow;
      expect(checkpoint?.throughMessageId).toBe(entriesBeforeRequest.at(-1));
      expect(taskFlowStats?.sourceMessages).toBe(entriesBeforeRequest.length);
      // The projection was normalized with the binding the request is sent to,
      // not the model the steer switched away from.
      expect(checkpoint?.providerId).toBe("other");
      expect(checkpoint?.modelId).toBe("other-model");
      expect((runtime as any).pendingSteering.size).toBe(0);
      expect((runtime as any).pendingSteerBinding).toBeUndefined();

      // The rebuild is deterministic: one checkpoint, no summary model call.
      expect(generateCompaction).not.toHaveBeenCalled();
      expect(host.call.mock.calls.filter(([method]) => method === "session.appendCompaction")).toHaveLength(1);
      const starts = eventsOf(onEvent).filter((event) => event.type === "compaction_start");
      expect(starts).toEqual([{ type: "compaction_start", reason: "manual", strategy: "task_flow" }]);
      const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ reason: "manual", ok: true, strategy: "task_flow" });
    } finally {
      await runtime.dispose();
    }
  });
});
