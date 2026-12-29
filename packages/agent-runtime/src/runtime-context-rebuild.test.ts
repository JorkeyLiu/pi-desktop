import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  type CommandShellOption,
  type ContextCompactionRecord,
  contextCompactionMark,
  type MessageUsage,
  type AgentId,
  type SessionThinkingLevel,
  type UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { MessageEntry } from "./pi-runtime-types.js";
import type { PluginToolDef, RuntimeProviderConfig } from "./runtime.js";
import { admitTaskFlowRebuild } from "./sidecar-rebuild-admission.js";
import { buildSessionContext } from "./session-context.js";
import { estimateContextTokens } from "./pi-runtime-estimates.js";
import {
  TASK_FLOW_IMAGE_OMISSION_MARKER,
  TASK_FLOW_RETAINED_TAIL_SHAPE,
  TASK_FLOW_SUMMARY_MARKER,
} from "./task-flow-projection.js";
import { HYBRID_FLOW_SUMMARY_MARKER } from "./message-flow-projection.js";
import {
  HYBRID_BOUNDARY_NOTICE,
  TASK_FLOW_BOUNDARY_NOTICE,
} from "./task-flow-rebuild.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import { compactionSourceResponder } from "./compaction-source-test-fixture.js";
import { replayRetainedTail } from "./compaction-tail.js";

/** The runtime's ordered provider-safe transcript view. */
function transcriptEntries(runtime: DesktopAgentRuntime): MessageEntry[] {
  return (runtime as any).transcript.entries();
}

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
  onDiagnostic?: (diagnostic: unknown) => void;
  provider?: RuntimeProviderConfig;
  pluginTools?: PluginToolDef[];
} = {}) {
  // The durable read is the host's, not the fake's: a provided fake still
  // has its `getCompactionSource` answered from the same line the runtime
  // was seeded with, so captures phrase against durable rows.
  // The durable line is the test's own copy: rows a scenario sends after
  // construction are persisted (pushed here) exactly when the runtime
  // transcript takes them, modeling Main's own write.
  const durableMessages = [...(overrides.history ?? history)];
  const durable = compactionSourceResponder({
    messages: durableMessages,
    // Main stores the rows this runtime writes through
    // `session.appendMessage` (prompts, system frames), and the durable
    // line has to carry them for later captures to phrase against.
    persistSystemRows: true,
    compactions:
      overrides.compactions ?? (overrides.compaction ? [overrides.compaction] : []),
  });
  const provided = overrides.host;
  // Once the fake answers the durable read itself, its own line owns
  // appends too; feeding them to this seeded line as well would verify
  // them against the wrong rows.
  let hostServesLine = false;
  const call = provided
    ? vi.fn(async (method: string, payload: Record<string, unknown>, ...rest: unknown[]) => {
        // The fake sees every method first (order probes, capture faults,
        // gates). A fake that answers the durable read itself (its own
        // responder) keeps its answer; a fake that answers `undefined`
        // has no line, so the seeded durable line answers instead.
        const result = await (provided.call as unknown as (
          method: string,
          payload: Record<string, unknown>,
          ...rest: unknown[]
        ) => Promise<unknown>)(method, payload, ...rest);
        if (method === COMPACTION_SOURCE_METHOD) {
          if (result !== undefined) hostServesLine = true;
          return result !== undefined ? result : durable(method, payload);
        }
        if (hostServesLine) return result;
        if (method === "session.appendMessage") {
          await durable(method, payload);
        }
        if (method === "session.appendCompaction") {
          // An accepted append joins the durable chain the next capture
          // reads, exactly as the host persists it.
          await durable(method, payload);
        }
        return result;
      })
    : vi.fn(durable);
  const runtime = new DesktopAgentRuntime({
    host: {
      ...provided,
      call,
      onNotification: provided?.onNotification ?? vi.fn(() => () => {}),
    } as never,
    sessionId: "session-1",
    provider: overrides.provider ?? provider,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history: overrides.history ?? history,
    compaction: overrides.compaction,
    compactions: overrides.compactions,
    compactionProvenance: true,
    projectPath: undefined,
    onDiagnostic: overrides.onDiagnostic as never,
    workspaceRoot: undefined,
    scratchDir: undefined,
    pluginTools: overrides.pluginTools,
    onEvent: overrides.onEvent ?? vi.fn(),
  });
  (runtime as any).durableMessagesForTest = durableMessages;
  return runtime;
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
    source: {
      throughMessageId: "recent-user",
      prefixDigest: `sha256:${"a".repeat(64)}`,
      baseCheckpointId: null,
    },
    tokensBefore: 100,
    retainedTail: [],
    details: { strategy: "summary", generation: 1 },
    providerId: "local",
    modelId: "local-model",
    createdAt: "2026-07-28T00:00:02Z",
  };
}

/**
 * A raw turn whose reported usage describes a context the projection drops:
 * the provider counted the large tool payload below, so that number does not
 * describe any rewritten view of this history.
 */
const LARGE_TOOL_OUTPUT = Array.from(
  { length: 1_600 },
  (_, index) => `log line ${index}: ${"detail ".repeat(6)}`,
).join("\n");

function reportedUsage(totalTokens: number): MessageUsage {
  return {
    inputTokens: totalTokens,
    outputTokens: 0,
    totalTokens,
    usageOrigin: "pi",
    costStatus: "unknown",
  };
}

function staleAnchorHistory(totalTokens: number): UiMessage[] {
  const createdAt = (second: number) => `2026-07-28T00:00:0${second}Z`;
  return [
    {
      id: "old-user",
      role: "user",
      content: "older task context",
      createdAt: createdAt(0),
      status: "complete",
    },
    {
      id: "log-result",
      role: "tool",
      content: "scanned the app log",
      toolResult: { content: [{ type: "text", text: LARGE_TOOL_OUTPUT }] },
      toolCallId: "call-log",
      toolName: "Read",
      toolArgs: { path: "app.log" },
      createdAt: createdAt(1),
      status: "complete",
    },
    {
      id: "answered",
      role: "assistant",
      content: "short answer about the log",
      usage: reportedUsage(totalTokens),
      createdAt: createdAt(2),
      status: "complete",
    },
    {
      id: "recent-user",
      role: "user",
      content: "continue the task",
      createdAt: createdAt(3),
      status: "complete",
    },
  ];
}
/**
 * History for an anchored rebuild: anchoring on the `anchor-t2` tool row
 * projects everything through that folded Read turn, while the reply and
 * user message after it stay raw behind the checkpoint.
 */
function anchoredHistory(): UiMessage[] {
  const createdAt = (second: number) => `2026-07-28T00:00:0${second}Z`;
  return [
    {
      id: "anchor-u1",
      role: "user",
      content: "older task context",
      createdAt: createdAt(0),
      status: "complete",
    },
    {
      id: "anchor-a1",
      role: "assistant",
      content: "older answer",
      createdAt: createdAt(1),
      status: "complete",
    },
    {
      id: "anchor-u2",
      role: "user",
      content: "now inspect the log",
      createdAt: createdAt(2),
      status: "complete",
    },
    {
      id: "anchor-a2",
      role: "assistant",
      content: "Checking the log now.",
      createdAt: createdAt(3),
      status: "complete",
    },
    {
      id: "anchor-t2",
      role: "tool",
      content: "raw log body line",
      toolResult: { content: [{ type: "text", text: "raw log body line" }] },
      toolCallId: "call-raw",
      toolName: "Read",
      toolArgs: { path: "app.log" },
      createdAt: createdAt(4),
      status: "complete",
    },
    {
      id: "anchor-a3",
      role: "assistant",
      content: "Log inspected: all clear.",
      createdAt: createdAt(5),
      status: "complete",
    },
    {
      id: "anchor-u3",
      role: "user",
      content: "thanks, summarize",
      createdAt: createdAt(6),
      status: "complete",
    },
  ];
}

function contextUsageOf(record: ContextCompactionRecord): {
  beforeTokens: number;
  afterTokens: number;
} {
  return (record.details as {
    contextUsage: { beforeTokens: number; afterTokens: number };
  }).contextUsage;
}

/**
 * A long-lived session frame: the system message predates every recorded turn,
 * exactly as a restored journal row does. A frame composed today would sit
 * after this fixture's 2026 history and invalidate its usage on its own, which
 * is the case a rebuilt view must not depend on.
 */
const SESSION_START = 1_700_000_000_000;

function resumeLongSession(runtime: DesktopAgentRuntime): void {
  for (const message of (runtime as any).agent.state.messages as AgentMessage[]) {
    if (message.role === "system") {
      (message as { timestamp: number }).timestamp = SESSION_START;
    }
  }
}

function eventsOf(onEvent: ReturnType<typeof vi.fn>) {
  return onEvent.mock.calls.map(([envelope]) => (envelope as { event: any }).event);
}

/** Indexes of request messages that carry the fixed rebuild boundary notice. */
function noticeIndexes(messages: readonly AgentMessage[]): number[] {
  return messages.flatMap((message, index) =>
    JSON.stringify(message).includes(HYBRID_BOUNDARY_NOTICE)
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
    expect(checkpoint.summary).toBe(HYBRID_FLOW_SUMMARY_MARKER);
    expect(checkpoint.details).toMatchObject({
      strategy: "task_flow",
      retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
      retainedTailMode: "completed_turn",
    });
    expect(checkpoint.usage).toBeUndefined();
    await runtime.dispose();
  });

  it("idle rebuild files the capture's own source proof the host verified", async () => {
    // The default fake host serves the durable line (compactionSourceResponder),
    // so the idle live-fallback transaction's capture ends at the same last
    // row as the live snapshot: the real host would verify and accept this
    // source. Filing source-less would succeed too, but would throw away the
    // proof this transaction already took.
    const host = { call: vi.fn() };
    host.call.mockImplementation(
      compactionSourceResponder({ messages: history, compactions: [] }),
    );
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("recent-user");
    expect(checkpoint.source?.throughMessageId).toBe("recent-user");
    expect(checkpoint.source?.baseCheckpointId ?? null).toBeNull();
    expect(checkpoint.source?.prefixDigest).toMatch(/^sha256/);
    await runtime.dispose();
  });

  it("states every boundary fact once in a fixed, non-narrative notice", () => {
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "rebuilt deterministically as task flow",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "original user and assistant text is retained",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "images from that earlier history are omitted",
    );
    expect(TASK_FLOW_BOUNDARY_NOTICE).toContain(
      "paths and links the original message carried are preserved",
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

  it("tells the next request exactly once that its history is a hybrid rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    // An idle rebuild files at its projection boundary: no distinct
    // logical anchor is stamped.
    expect(checkpoint).not.toHaveProperty("logicalThroughMessageId");
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(noticeIndexes(messages)).toHaveLength(1);
    const noticeIndex = noticeIndexes(messages)[0]!;
    const notice = messages[noticeIndex]!;
    expect(notice.role).toBe("user");
    expect((notice as { content?: unknown }).content).toEqual([
      { type: "text", text: HYBRID_BOUNDARY_NOTICE },
    ]);
    // It closes the projected history: the projection is complete before it.
    expect(
      JSON.stringify(messages.slice(0, noticeIndex)),
    ).toContain("continue the task");
    expect(JSON.stringify(messages.slice(noticeIndex + 1))).not.toContain(
      "older task context",
    );
    // The summary marker the model must never read stays out of the request.
    expect(JSON.stringify(messages)).not.toContain(HYBRID_FLOW_SUMMARY_MARKER);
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
    (runtime as any).transcript.appendMessage("after-rebuild", {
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
    // A rebuild never fabricates reasoning: no thinking block is added to its
    // assistants, and the notice adds none of its own.
    const assistants = messages.filter((message) => message.role === "assistant");
    expect(assistants.length).toBeGreaterThan(0);
    for (const assistant of assistants) {
      expect(
        (assistant.content as unknown[]).some(
          (block) =>
            Boolean(block) &&
            typeof block === "object" &&
            (block as { type?: unknown }).type === "thinking",
        ),
      ).toBe(false);
    }

    // The tail itself is provider-valid: nothing the notice added is dropped.
    const tail = appendedCheckpoints(host)[0]!.retainedTail as AgentMessage[];
    expect(replayRetainedTail(tail)?.length).toBe(tail.length);
    await runtime.dispose();
  });

  it("persists the before/after estimate and emits its mark after the append", async () => {
    const order: string[] = [];
    const host = {
      call: vi.fn(async (method: string) => {
        if (method === "session.appendCompaction") order.push("append");
        return undefined;
      }),
    };
    const onEvent = vi.fn((envelope: unknown) => {
      const event = (envelope as { event: { type: string } }).event;
      if (event.type === "compaction_end") order.push("compaction_end");
    });
    const runtime = createRuntime({ host, onEvent });
    // Two readings: the boundary this rebuild replaces (the compaction baseline
    // plus the replayable raw rows after it) and the candidate it installs.
    // A rebuild never prices the projection already in force.
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce(budget(90_000))
      .mockReturnValueOnce(budget(30_000));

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
    // The emitted mark is the full derivation from the filed checkpoint,
    // not just its usage pair above.
    expect(end.mark).toEqual(contextCompactionMark(checkpoint));
    expect(order).toEqual(["append", "compaction_end"]);
    await runtime.dispose();
  });

  it("measures a rebuild against the current boundary, not the previous projection", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    // The boundary stays 100_000 for both rebuilds: the second one installs a
    // projection of the same conversation, so its total saving is unchanged
    // rather than the delta of the first projection.
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce(budget(100_000))
      .mockReturnValueOnce(budget(40_000))
      .mockReturnValueOnce(budget(100_000))
      .mockReturnValueOnce(budget(40_000));

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);

    const usages = host.call.mock.calls
      .filter(([method]) => method === "session.appendCompaction")
      .map(([, payload]) => (payload as {
        compaction: ContextCompactionRecord;
      }).compaction.details as { contextUsage: unknown });
    const expectedUsage = {
      version: 1,
      beforeTokens: 100_000,
      afterTokens: 40_000,
      measurement: "estimate",
    };
    const expectedDetails = {
      contextUsage: expectedUsage,
      strategy: "task_flow",
      retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
      retainedTailMode: "completed_turn",
    };
    expect(usages).toEqual([
      expect.objectContaining(expectedDetails),
      expect.objectContaining(expectedDetails),
    ]);
    const ends = eventsOf(onEvent).filter(
      (event) => event.type === "compaction_end" && event.ok,
    );
    expect(
      ends.map((event) => event.mark.contextUsage),
    ).toEqual([
      { version: 1, beforeTokens: 100_000, afterTokens: 40_000, measurement: "estimate" },
      { version: 1, beforeTokens: 100_000, afterTokens: 40_000, measurement: "estimate" },
    ]);
    await runtime.dispose();
  });

  it("prices the same boundary and candidate frame on both sides", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    const measured = vi
      .spyOn(runtime as any, "contextBudget")
      .mockReturnValue(budget(50_000));

    expect(await runtime.rebuildContext()).toBe(true);

    const frames = measured.mock.calls.map(
      ([messages]) => messages as AgentMessage[],
    );
    // Exactly two readings: the boundary (baseline plus raw rows) and the
    // candidate projection. Nothing else is priced.
    expect(frames).toHaveLength(2);
    const [boundary, candidate] = frames as [AgentMessage[], AgentMessage[]];
    // Both sides are read through the same request frame: the installed system
    // journal and the runtime's own system prompt and tool declarations.
    for (const frame of [boundary, candidate]) {
      expect(frame.some((message) => message.role === "system")).toBe(true);
    }
    expect(noticeIndexes(boundary)).toEqual([]);
    expect(noticeIndexes(candidate)).toHaveLength(1);
    expect(JSON.stringify(boundary)).toContain("continue the task");
    expect(JSON.stringify(candidate)).toContain("continue the task");
    await runtime.dispose();
  });

  it("keeps the same total saving across a repeated rebuild and grows it with new history", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const longThinking = Array.from(
      { length: 200 },
      (_, index) => `reasoning step ${index}`,
    ).join(" ");
    // Real estimator, no mock: the projection drops this thinking, so the saving
    // is real context, not a mock number.
    const thinkingHistory: UiMessage[] = [
      {
        id: "old-user",
        role: "user",
        content: "older task context",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "old-assistant",
        role: "assistant",
        content: "short answer",
        thinking: longThinking,
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ host, history: thinkingHistory });
    const usageOf = (record: ContextCompactionRecord) =>
      (record.details as {
        contextUsage: { beforeTokens: number; afterTokens: number };
      }).contextUsage;
    const savingOf = (usage: { beforeTokens: number; afterTokens: number }) =>
      usage.beforeTokens - usage.afterTokens;

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);

    const [first, second] = appendedCheckpoints(host).map(usageOf);
    // Nothing changed between the two rebuilds, so the figure is the overall
    // saving at this boundary — not the delta of the projection already in
    // force, which would make the second rebuild save nothing.
    expect(second).toEqual(first);
    expect(savingOf(first!)).toBeGreaterThan(0);

    (runtime as any).transcript.appendMessage("later-user", {
      role: "user",
      content: [{ type: "text", text: "new work after the rebuild" }],
      timestamp: 9_000,
    } as AgentMessage);
    (runtime as any).durableMessagesForTest.push({
      id: "later-user",
      role: "user",
      content: "new work after the rebuild",
      createdAt: "2026-07-28T00:00:03Z",
      status: "complete",
    });
    expect(await runtime.rebuildContext()).toBe(true);

    const third = usageOf(appendedCheckpoints(host)[2]!);
    // The boundary grows by the whole new message, so the saving stays the same
    // absolute context win rather than collapsing to a comparison against the
    // rebuild already installed.
    expect(third.beforeTokens).toBeGreaterThan(first!.beforeTokens);
    expect(savingOf(third)).toBe(savingOf(first!));
    await runtime.dispose();
  });

  it("prices a rebuilt view from its own content, not the usage of history it drops", async () => {
    for (const reported of [150_000, 100]) {
      const host = { call: vi.fn().mockResolvedValue(undefined) };
      const runtime = createRuntime({
        host,
        history: staleAnchorHistory(reported),
      });
      resumeLongSession(runtime);

      expect(await runtime.rebuildContext()).toBe(true);

      const checkpoint = appendedCheckpoints(host)[0]!;
      const usage = contextUsageOf(checkpoint);
      // The panel reads this mark, so the displayed pair is the measured one.
      expect(contextCompactionMark(checkpoint).contextUsage).toEqual(usage);

      const live = (runtime as any).liveSessionContext()
        .messages as AgentMessage[];
      expect(noticeIndexes(live)).toHaveLength(1);
      // The next request is priced from this same content: the budget the
      // automatic boundary reads is the candidate number, never the old anchor.
      const liveBudget = (runtime as any).contextBudget(live) as {
        tokens: number;
      };
      expect(liveBudget.tokens).toBe(usage.afterTokens);
      // The projection drops a ~90k-character tool payload; that payload is
      // the real saving, and it is what both readings must describe.
      expect(usage.beforeTokens).toBeGreaterThan(20_000);
      expect(usage.afterTokens).toBeLessThan(6_000);
      expect(usage.beforeTokens - usage.afterTokens).toBeGreaterThan(18_000);
      expect(usage.beforeTokens).toBeGreaterThan(usage.afterTokens);
      if (reported === 150_000) {
        // An inflated historical report may not carry the boundary up...
        expect(usage.beforeTokens).toBeLessThan(reported);
        expect(usage.afterTokens).toBeLessThan(reported);
      } else {
        // ...and a deflated one may not hide what the boundary really costs.
        expect(usage.beforeTokens).toBeGreaterThan(reported * 100);
        expect(usage.afterTokens).toBeGreaterThan(reported * 10);
      }

      // The rewritten copy has no anchor at all; the persisted projection keeps
      // the historical usage untouched.
      expect(estimateContextTokens(live).lastUsageIndex).toBeNull();
      const persisted = (checkpoint.retainedTail as AgentMessage[]).find(
        (message) =>
          message.role === "assistant" &&
          (message as { usage?: { totalTokens?: number } }).usage
            ?.totalTokens === reported,
      );
      expect(persisted).toBeDefined();
      await runtime.dispose();
    }
  });

  it("keeps one total saving per rebuild and re-anchors on usage reported after the boundary", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({
      host,
      history: staleAnchorHistory(150_000),
    });
    resumeLongSession(runtime);

    expect(await runtime.rebuildContext()).toBe(true);
    const first = contextUsageOf(appendedCheckpoints(host)[0]!);
    expect(await runtime.rebuildContext()).toBe(true);
    // Rebuilding the same conversation is the same total win, never the delta
    // of the projection already installed.
    expect(contextUsageOf(appendedCheckpoints(host)[1]!)).toEqual(first);

    // A real assistant reported after the boundary is a real anchor again: the
    // rewrite's own history is still content-priced, and this request's provider
    // number is what the next budget is built from.
    (runtime as any).transcript.appendMessage("after-provider", {
      role: "assistant",
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      content: [{ type: "text", text: "fresh provider answer" }],
      usage: {
        input: 30_000,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 30_200,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      // Later than the boundary notice, which is stamped when the rebuild runs.
      timestamp: Date.now() + 60_000,
    } as unknown as AgentMessage);

    const live = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    const freshIndex = live.findIndex((message) =>
      JSON.stringify(message).includes("fresh provider answer"),
    );
    expect(live[freshIndex]!.role).toBe("assistant");
    expect(
      (live[freshIndex] as { usage?: { totalTokens?: number } }).usage
        ?.totalTokens,
    ).toBe(30_200);
    const estimate = estimateContextTokens(live);
    expect(estimate.lastUsageIndex).toBe(freshIndex);
    expect(estimate.usageTokens).toBe(30_200);
    // The stale historical report is still not an anchor.
    const historical = live.find((message) =>
      JSON.stringify(message).includes("short answer about the log"),
    );
    expect((historical as { usage?: unknown } | undefined)?.usage).toBeUndefined();
    const budget = (runtime as any).contextBudget(live) as { tokens: number };
    expect(budget.tokens).toBeGreaterThan(30_000);
    expect(budget.tokens).toBeLessThan(33_000);
    await runtime.dispose();
  });

  it("replays a durable rebuild without its historical usage anchor", async () => {
    const retainedTail: AgentMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "older task context" }],
        timestamp: 1,
      },
      {
        role: "assistant",
        api: "openai-completions",
        provider: "local",
        model: "local-model",
        content: [{ type: "text", text: "short answer about the log" }],
        usage: {
          input: 150_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        role: "user",
        content: [{ type: "text", text: HYBRID_BOUNDARY_NOTICE }],
        timestamp: 3,
      } as AgentMessage,
    ];
    const compaction: ContextCompactionRecord = {
      id: "checkpoint-1",
      summary: HYBRID_FLOW_SUMMARY_MARKER,
      throughMessageId: "recent-user",
      source: {
        throughMessageId: "recent-user",
        prefixDigest: `sha256:${"c".repeat(64)}`,
        baseCheckpointId: null,
      },
      tokensBefore: 120,
      retainedTail,
      details: {
        strategy: "task_flow",
        retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
      providerId: "local",
      modelId: "local-model",
      createdAt: "2026-07-28T00:00:02Z",
    };
    const runtime = createRuntime({ compaction, compactions: [compaction] });

    const messages = buildSessionContext(
      (runtime as any).entriesWithCompaction(),
    ).messages;
    // The rebuilt history is replayed as content only; the usage it recorded
    // described the raw context, not this projection.
    const assistant = messages.find((message) => message.role === "assistant");
    expect((assistant as { usage?: unknown } | undefined)?.usage).toBeUndefined();
    expect(estimateContextTokens(messages).lastUsageIndex).toBeNull();
    expect(noticeIndexes(messages)).toHaveLength(1);
    await runtime.dispose();
  });
  it("drops historical image bytes, keeps the full tail, and restores images on undo", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const imageHistory: UiMessage[] = [
      {
        id: "image-user",
        role: "user",
        content: "look @/scratch/photo.png please",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "photo.png",
            ref: "attachments/photo",
            mimeType: "image/png",
            inlinePath: "@/scratch/photo.png",
            data: "OLDIMAGEDATA",
          },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ host, history: imageHistory });

    expect(await runtime.rebuildContext()).toBe(true);

    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(JSON.stringify(messages)).not.toContain("OLDIMAGEDATA");
    // The text runs and the recorded `@path` are the ones the original
    // message carried: the image block is replaced in place by its reference.
    const projected = messages.find((message) =>
      JSON.stringify(message).includes("please"),
    );
    expect((projected as { content?: unknown[] }).content).toEqual([
      { type: "text", text: "look " },
      { type: "text", text: "@/scratch/photo.png" },
      { type: "text", text: " please" },
    ]);
    const referenceOccurrences = (list: AgentMessage[]) =>
      JSON.stringify(list).split("@/scratch/photo.png").length - 1;

    expect(referenceOccurrences(messages)).toBe(1);

    // Rebuilding again changes nothing: the same transcript yields the same
    // prefix, one reference per recorded image, never a second copy.
    expect(await runtime.rebuildContext()).toBe(true);
    const rebuiltTwice = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(referenceOccurrences(rebuiltTwice)).toBe(1);
    expect(
      (rebuiltTwice.find((message) =>
        JSON.stringify(message).includes("please"),
      ) as { content?: unknown[] }).content,
    ).toEqual([
      { type: "text", text: "look " },
      { type: "text", text: "@/scratch/photo.png" },
      { type: "text", text: " please" },
    ]);

    // Everything after the boundary is the normal, full conversation.
    (runtime as any).transcript.appendMessage("later-user", {
      role: "user",
      content: [
        { type: "text", text: "see the new screenshot" },
        { type: "image", data: "NEWIMAGEDATA", mimeType: "image/png" },
      ],
      timestamp: 9_000,
    } as AgentMessage);
    (runtime as any).durableMessagesForTest.push({
      id: "later-user",
      role: "user",
      content: "see the new screenshot",
      createdAt: "2026-07-28T00:00:02Z",
      status: "complete",
      attachments: [
        {
          kind: "image",
          name: "screenshot.png",
          ref: "attachments/screenshot",
          mimeType: "image/png",
          data: "NEWIMAGEDATA",
        },
      ],
    });
    const live = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const tail = live.slice(noticeIndexes(live)[0]! + 1);
    expect(tail).toHaveLength(1);
    expect((tail[0] as { content?: unknown[] }).content).toEqual([
      { type: "text", text: "see the new screenshot" },
      { type: "image", data: "NEWIMAGEDATA", mimeType: "image/png" },
    ]);

    // Undo is not a rebuild: it replays the raw transcript, images included.
    expect(await runtime.undoContextRebuild()).toBe(true);
    // Two rebuilds appended their checkpoints before this undo, so the
    // restore is the last append, not the second one.
    expect(appendedCheckpoints(host)).toHaveLength(3);
    const restore = appendedCheckpoints(host).at(-1)!;
    expect(JSON.stringify(restore.retainedTail)).toContain("OLDIMAGEDATA");
    expect(JSON.stringify(restore.retainedTail)).toContain("NEWIMAGEDATA");
    await runtime.dispose();
  });

  it("restores a live prompt's inline image reference in the prefix, not just outside the model view", async () => {
    // A prompt typed in this session never reaches the runtime as a persisted
    // row, so its attachment metadata is captured where the message is built.
    const host = {
      call: vi.fn().mockResolvedValue(undefined),
      onNotification: vi.fn(() => () => {}),
    };
    const runtime = createRuntime({ host });
    const requests: AgentMessage[][] = [];
    const assistant = (content: unknown[], stopReason: string) =>
      ({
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
      streamSimple: (_model: unknown, context: { messages: AgentMessage[] }) => {
        requests.push([...context.messages]);
        const message = assistant([{ type: "text", text: "ok" }], "stop");
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: message.stopReason as never, message });
          stream.end(message);
        });
        return stream;
      },
    };
    Object.defineProperty(runtime as any, "models", {
      configurable: true,
      get: () => fakeModels,
      set: () => undefined,
    });

    try {
      await runtime.prompt(
        {
          text: "swap @/scratch/live.png for red",
          attachments: [
            {
              path: "attachments/live",
              name: "live.png",
              kind: "image",
              mimeType: "image/png",
              inlinePath: "@/scratch/live.png",
              data: "LIVEIMAGEBYTES",
            },
          ],
        },
        "live-user",
        "turn-live",
      );
      // Main persists the prompt row it sent; the durable line carries it
      // (with its attachment metadata) for the rebuild capture below.
      (runtime as any).durableMessagesForTest.push({
        id: "live-user",
        role: "user",
        content: "swap @/scratch/live.png for red",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "live.png",
            ref: "attachments/live",
            mimeType: "image/png",
            inlinePath: "@/scratch/live.png",
            data: "LIVEIMAGEBYTES",
          },
        ],
      });
      // The live request placed the image block where the user wrote the chip.
      expect((requests[0]!.at(-1) as { content?: unknown[] }).content).toEqual([
        { type: "text", text: "swap " },
        { type: "image", data: "LIVEIMAGEBYTES", mimeType: "image/png" },
        { type: "text", text: " for red" },
      ]);

      (runtime as any).durableMessagesForTest.push({
        id: "live-answer",
        role: "assistant",
        content: "ok",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      });
      expect(await runtime.rebuildContext()).toBe(true);
      const messages = (runtime as any).liveSessionContext()
        .messages as AgentMessage[];
      expect(JSON.stringify(messages)).not.toContain("LIVEIMAGEBYTES");
      expect(
        (
          messages.find((message) =>
            JSON.stringify(message).includes("for red"),
          ) as { content?: unknown[] }
        ).content,
      ).toEqual([
        { type: "text", text: "swap " },
        { type: "text", text: "@/scratch/live.png" },
        { type: "text", text: " for red" },
      ]);
      expect(
        JSON.stringify(messages).split("@/scratch/live.png").length - 1,
      ).toBe(1);

      // Undo replays the raw row, so the picture is back for the model.
      expect(await runtime.undoContextRebuild()).toBe(true);
      expect(
        JSON.stringify(appendedCheckpoints(host).at(-1)!.retainedTail),
      ).toContain("LIVEIMAGEBYTES");
    } finally {
      await runtime.dispose();
    }
  });

  it("does not absorb a checkpoint's projected tail users as new raw rows at the next request", async () => {
    // Regression (message-flow E2E): after a task_flow rebuild, the live
    // context is the checkpoint's retained tail (fresh objects) plus the new
    // prompt. The request-boundary absorb must recognize tail users as
    // already-recorded history, not append them as new raw rows — otherwise
    // the next rebuild projects the tail itself (users + notice) as raw
    // source and the notices/users duplicate.
    const rows: UiMessage[] = [
      {
        id: "early-user",
        role: "user",
        content: "EARLY-USER: start the fixture.",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "final-answer",
        role: "assistant",
        content: "FINAL-ANSWER: done.",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "second-user",
        role: "user",
        content: "SECOND-USER: continue.",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
    ];
    const compactions: ContextCompactionRecord[] = [];
    const host = {
      call: vi.fn(
        compactionSourceResponder({ messages: rows, compactions }),
      ),
    };
    const runtime = createRuntime({ host, history: rows, compactions });

    expect(await runtime.rebuildContext()).toBe(true);
    const live = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    // The next request's context: projected tail + the fresh prompt.
    const prompt: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "Continue the fixture task." }],
      timestamp: 1_700_200_000_000,
    } as AgentMessage;
    (runtime as any).absorbUnpersistedUserInput([...live, prompt]);
    (runtime as any).absorbUnpersistedUserInput([...live, prompt]);

    const window = (runtime as any).transcript.windowAfter(undefined);
    const texts = window.messages.map((message: AgentMessage) =>
      JSON.stringify((message as { content?: unknown }).content ?? message),
    );
    expect(texts.filter((text: string) => text.includes("EARLY-USER"))).toHaveLength(1);
    expect(texts.filter((text: string) => text.includes("SECOND-USER"))).toHaveLength(1);
    expect(texts.filter((text: string) => text.includes(TASK_FLOW_BOUNDARY_NOTICE))).toHaveLength(0);
    expect(texts.filter((text: string) => text.includes("Continue the fixture task."))).toHaveLength(1);

    // And the second rebuild therefore projects each notice exactly once.
    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
    const tail = JSON.stringify(appendedCheckpoints(host).at(-1)!.retainedTail);
    expect(tail.split("[runtime context notice]").length - 1).toBe(1);
    expect(tail.split("EARLY-USER").length - 1).toBe(1);
    // A fresh prompt repeating a tail text is real input, not replay: its own
    // timestamp distinguishes it, so it is absorbed exactly once.
    (runtime as any).absorbUnpersistedUserInput([
      {
        role: "user",
        content: [{ type: "text", text: "EARLY-USER: start the fixture." }],
        timestamp: 1_700_300_000_000,
      } as AgentMessage,
    ]);
    const afterRepeat = (runtime as any).transcript.windowAfter(undefined);
    const repeatTexts = afterRepeat.messages.map((message: AgentMessage) =>
      JSON.stringify((message as { content?: unknown }).content ?? message),
    );
    expect(repeatTexts.filter((text: string) => text.includes("EARLY-USER"))).toHaveLength(2);
    await runtime.dispose();
  });

  it("strips hydrated auto-pasted text from an idle rebuild in both flows, keeping only its @path trace", async () => {
    const pastedRef = "@/data/scratch/session-1/pasted/text/pasted-abc.txt";
    const body = "PASTE-BODY-9f3a should not survive a manual rebuild";
    const durableRows: UiMessage[] = [
      {
        id: "auto-user",
        role: "user",
        content: `summarize ${pastedRef} please`,
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "auto-answer",
        role: "assistant",
        content: "summary done",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
    ];
    const hostCompactions: ContextCompactionRecord[] = [];
    const host = {
      call: vi.fn(
        compactionSourceResponder({ messages: durableRows, compactions: hostCompactions }),
      ),
    };
    const runtime = createRuntime({ host, history: [] });
    // The live record holds the model copy: the paste already hydrated into
    // the surrounding words, with no `@path` left to find. The durable row
    // for the same id still holds the compact reference form.
    (runtime as any).transcript.appendMessage("auto-user", {
      role: "user",
      content: `summarize ${body} please`,
      timestamp: 1_700_100_000_000,
    } as AgentMessage);

    expect(await runtime.rebuildContext()).toBe(true);
    const taskTail = JSON.stringify(appendedCheckpoints(host).at(-1)!.retainedTail);
    expect(taskTail).not.toContain(body);
    expect(taskTail).toContain(pastedRef);
    expect(taskTail).toContain("summarize");
    expect(taskTail).toContain("please");
    expect(taskTail.split(pastedRef).length - 1).toBe(1);

    // The first rebuild's checkpoint now stands on the host line (the fake
    // accepted it), so the second capture validates against it.
    expect(hostCompactions).toHaveLength(1);
    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
    const messageTail = JSON.stringify(
      appendedCheckpoints(host).at(-1)!.retainedTail,
    );
    expect(messageTail).not.toContain(body);
    expect(messageTail.split(pastedRef).length - 1).toBe(1);

    // Undo is not a rebuild: it replays the live view, hydrated body included.
    // The undo capture reads the durable line, so the host row for this
    // boundary carries the hydrated form the live model saw.
    durableRows[0] = {
      ...durableRows[0]!,
      content: `summarize ${body} please`,
    };
    expect(await runtime.undoContextRebuild()).toBe(true);
    expect(JSON.stringify(appendedCheckpoints(host).at(-1)!.retainedTail)).toContain(
      body,
    );
    await runtime.dispose();
  });

  it("keeps the same @path-only trace for an auto-pasted text queued while busy", async () => {
    const pastedRef = "@/data/scratch/session-1/pasted/text/pasted-busy.txt";
    const body = "PASTE-BODY-BUSY-77qw queued rebuild body";
    const durableRows: UiMessage[] = [
      {
        id: "auto-user",
        role: "user",
        content: `summarize ${pastedRef} please`,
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
    const host = {
      call: vi.fn(compactionSourceResponder({ messages: durableRows })),
    };
    const runtime = createRuntime({ host, history: [] });
    (runtime as any).transcript.appendMessage("auto-user", {
      role: "user",
      content: `summarize ${body} please`,
      timestamp: 1_700_100_000_000,
    } as AgentMessage);
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    expect(await runtime.rebuildContext()).toBe(true);
    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const tail = JSON.stringify(appendedCheckpoints(host).at(-1)!.retainedTail);
    expect(tail).not.toContain(body);
    expect(tail.split(pastedRef).length - 1).toBe(1);
    expect(tail).toContain("summarize");
    await runtime.dispose();
  });

  it("keeps placed and fallback file references exactly once in idle and busy rebuilds", async () => {
    const durableRows: UiMessage[] = [
      {
        id: "file-placed",
        role: "user",
        content: "read @/proj/notes.md now",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          { kind: "file", name: "notes.md", ref: "/proj/notes.md" },
        ],
      },
      {
        id: "file-fallback",
        role: "user",
        content: "compare the figures",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
        attachments: [
          { kind: "file", name: "data.csv", ref: "/proj/data.csv" },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
    ];
    const liveRows = (runtime: DesktopAgentRuntime) => {
      (runtime as any).transcript.appendMessage("file-placed", {
        role: "user",
        content: "read @/proj/notes.md now",
        timestamp: 1_700_100_000_000,
      } as AgentMessage);
      // Main appends the fallback path to the model copy; the durable row
      // above carries it only as attachment metadata, so the rebuild must
      // surface that one reference itself, exactly once.
      (runtime as any).transcript.appendMessage("file-fallback", {
        role: "user",
        content: "compare the figures\n@/proj/data.csv",
        timestamp: 1_700_100_001_000,
      } as AgentMessage);
    };
    const expectTracesOnce = (tail: string) => {
      expect(tail.split("@/proj/notes.md").length - 1).toBe(1);
      expect(tail.split("@/proj/data.csv").length - 1).toBe(1);
    };

    const idleHost = {
      call: vi.fn(compactionSourceResponder({ messages: durableRows })),
    };
    const idle = createRuntime({ host: idleHost, history: [] });
    liveRows(idle);
    expect(await idle.rebuildContext()).toBe(true);
    expectTracesOnce(JSON.stringify(appendedCheckpoints(idleHost).at(-1)!.retainedTail));
    await idle.dispose();

    const busyHost = {
      call: vi.fn(compactionSourceResponder({ messages: durableRows })),
    };
    const busy = createRuntime({ host: busyHost, history: [] });
    liveRows(busy);
    const agent = (busy as any).agent;
    agent.state.isStreaming = true;
    expect(await busy.rebuildContext()).toBe(true);
    agent.state.isStreaming = false;
    await (busy as any).prepareNextTurn(nextTurn);
    expectTracesOnce(JSON.stringify(appendedCheckpoints(busyHost).at(-1)!.retainedTail));
    await busy.dispose();
  });

  it("keeps an image-only durable row's trace in a busy rebuild instead of dropping the turn", async () => {
    const durableRows: UiMessage[] = [
      {
        id: "img-only",
        role: "user",
        content: "",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "only.png",
            ref: "attachments/abc123",
            mimeType: "image/png",
          },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const host = {
      call: vi.fn(compactionSourceResponder({ messages: durableRows })),
    };
    // The live transcript mirrors the durable line, as it does for a loaded
    // session: a busy click freezes against this window, so the durable-only
    // rows must be the history the runtime was loaded with.
    const runtime = createRuntime({ host, history: durableRows });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    expect(await runtime.rebuildContext()).toBe(true);
    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const tail = JSON.stringify(appendedCheckpoints(host).at(-1)!.retainedTail);
    expect(tail).toContain("@attachments/abc123");
    expect(tail).not.toContain(TASK_FLOW_IMAGE_OMISSION_MARKER);
    await runtime.dispose();
  });

  it("never installs an empty user message from an image-only durable row on resume or busy undo", async () => {
    const durableRows: UiMessage[] = [
      {
        id: "img-only",
        role: "user",
        content: "",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "only.png",
            ref: "attachments/abc123",
            mimeType: "image/png",
          },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const host = {
      call: vi.fn(compactionSourceResponder({ messages: durableRows })),
    };
    const runtime = createRuntime({ host, history: durableRows });
    const isBlankUser = (message: AgentMessage) => {
      const content = (message as { content?: unknown }).content;
      if (typeof content === "string") return !content.trim();
      if (Array.isArray(content)) {
        return !content.some((block) => {
          const value = block as { type?: string; text?: string };
          return value.type === "image" || Boolean(value.text?.trim());
        });
      }
      return true;
    };
    const blankUsers = (messages: readonly AgentMessage[]) =>
      messages.filter(
        (message) => message.role === "user" && isBlankUser(message),
      );

    // The restore choke point: the resumed view carries the trace as text,
    // never an empty user message a provider would receive verbatim.
    const resumed = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(blankUsers(resumed)).toEqual([]);
    expect(JSON.stringify(resumed)).toContain("@attachments/abc123");

    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    expect(await runtime.rebuildContext()).toBe(true);
    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    // Busy undo replays the durable raw rows into its retained tail; the
    // image-only row must arrive there as its trace, not as empty content.
    agent.state.isStreaming = true;
    expect(await runtime.undoContextRebuild()).toBe(true);
    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const tail = appendedCheckpoints(host).at(-1)!
      .retainedTail as AgentMessage[];
    expect(blankUsers(tail)).toEqual([]);
    expect(JSON.stringify(tail)).toContain("@attachments/abc123");
    await runtime.dispose();
  });

  it("does not append a second file reference to a hydrated resume row", async () => {
    const ref = "attachments/abc123hash";
    const suffix = createHash("sha256").update(ref).digest("hex").slice(0, 12);
    const canonical = `@/data/scratch/replayed/data.csv-${suffix}`;
    const durableRows: UiMessage[] = [
      {
        id: "file-resume",
        role: "user",
        // The shape history hydration leaves behind: the canonical replayed
        // path already appended after the user's words.
        content: `compare the figures\n${canonical} `,
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [{ kind: "file", name: "data.csv", ref }],
      },
      {
        id: "file-relative",
        role: "user",
        content: "read the notes\n@/proj/notes/data.csv ",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
        attachments: [
          { kind: "file", name: "data.csv", ref: "notes/data.csv" },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ history: durableRows });
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    const serialized = JSON.stringify(messages);
    expect(serialized.split(canonical).length - 1).toBe(1);
    expect(serialized).not.toContain(`@${ref}`);
    expect(serialized.split("@/proj/notes/data.csv").length - 1).toBe(1);
    expect(serialized).not.toContain("\n@notes/data.csv");
    await runtime.dispose();
  });

  it("keeps a bare image block behind the omission marker when no reference was recorded", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    (runtime as any).transcript.appendMessage("bare-image", {
      role: "user",
      content: [{ type: "image", data: "BAREIMAGE", mimeType: "image/png" }],
      timestamp: 5_000,
    } as AgentMessage);
    (runtime as any).durableMessagesForTest.push({
      id: "bare-image",
      role: "user",
      content: "",
      createdAt: "1970-01-01T00:00:05Z",
      status: "complete",
      attachments: [
        {
          kind: "image",
          name: "bare.png",
          mimeType: "image/png",
          data: "BAREIMAGE",
        } as NonNullable<UiMessage["attachments"]>[number],
      ],
    });

    expect(await runtime.rebuildContext()).toBe(true);
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(JSON.stringify(messages)).not.toContain("BAREIMAGE");
    const projected = messages.find((message) =>
      JSON.stringify(message).includes(TASK_FLOW_IMAGE_OMISSION_MARKER),
    );
    // No path is invented for an image whose row recorded none.
    expect((projected as { content?: unknown[] }).content).toEqual([
      { type: "text", text: TASK_FLOW_IMAGE_OMISSION_MARKER },
    ]);
    await runtime.dispose();
  });

  it("keeps a whitespace-only recorded image reference behind the omission marker", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    (runtime as any).transcript.appendMessage("ws-image", {
      role: "user",
      content: [{ type: "image", data: "WSIMAGE", mimeType: "image/png" }],
      timestamp: 5_000,
    } as AgentMessage);
    (runtime as any).durableMessagesForTest.push({
      id: "ws-image",
      role: "user",
      content: "",
      createdAt: "1970-01-01T00:00:05Z",
      status: "complete",
      attachments: [
        {
          kind: "image",
          name: "bare.png",
          mimeType: "image/png",
          data: "WSIMAGE",
          ref: "   ",
          inlinePath: "  ",
        },
      ],
    });
    expect(await runtime.rebuildContext()).toBe(true);
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain("WSIMAGE");
    // A whitespace path computes to a lone "@"; that invented marker must
    // never be named as the image's reference.
    expect(serialized).not.toContain('"@"');
    expect(serialized).not.toContain("@\" \"");
    const projected = messages.find((message) =>
      JSON.stringify(message).includes(TASK_FLOW_IMAGE_OMISSION_MARKER),
    );
    expect((projected as { content?: unknown[] }).content).toEqual([
      { type: "text", text: TASK_FLOW_IMAGE_OMISSION_MARKER },
    ]);
    await runtime.dispose();
  });

  it("keeps the reference a repeated row only learned after it was admitted", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, history: [] });
    const prompt: AgentMessage = {
      role: "user",
      content: [
        { type: "text", text: "swap " },
        { type: "image", data: "LATEIMAGEBYTES", mimeType: "image/png" },
        { type: "text", text: " for red" },
      ],
      timestamp: 5_000,
    } as AgentMessage;
    // The row is admitted first (the request hook's absorb path, which knows an
    // id but no attachments), then the same row arrives again with the `@path`
    // its image block replaced (the steering retain path). One row id, one
    // message: the later append may only fill in what the record lacked.
    (runtime as any).transcript.appendMessage("late-image", prompt);
    (runtime as any).transcript.appendMessage("late-image", prompt, [
      "@/scratch/late.png",
    ]);
    (runtime as any).durableMessagesForTest.push({
      id: "late-image",
      role: "user",
      content: "swap @/scratch/late.png for red",
      createdAt: "1970-01-01T00:00:05Z",
      status: "complete",
      attachments: [
        {
          kind: "image",
          name: "late.png",
          ref: "attachments/late",
          mimeType: "image/png",
          inlinePath: "@/scratch/late.png",
          data: "LATEIMAGEBYTES",
        },
      ],
    });

    try {
      expect(transcriptEntries(runtime)).toHaveLength(1);
      // The recorded message is the one first admitted, not a replacement.
      expect(transcriptEntries(runtime)[0]!.message).toBe(prompt);

      expect(await runtime.rebuildContext()).toBe(true);
      const messages = (runtime as any).liveSessionContext()
        .messages as AgentMessage[];
      expect(JSON.stringify(messages)).not.toContain("LATEIMAGEBYTES");
      expect(
        (
          messages.find((message) =>
            JSON.stringify(message).includes("for red"),
          ) as { content?: unknown[] }
        ).content,
      ).toEqual([
        { type: "text", text: "swap " },
        { type: "text", text: "@/scratch/late.png" },
        { type: "text", text: " for red" },
      ]);
      expect(
        JSON.stringify(messages).split("@/scratch/late.png").length - 1,
      ).toBe(1);

      // The same row read back from its persisted form — the reference a
      // reload derives from the attachment — projects to the same content.
      const reloadedHost = { call: vi.fn().mockResolvedValue(undefined) };
      const reloaded = createRuntime({
        host: reloadedHost,
        history: [
          {
            id: "late-image",
            role: "user",
            content: "swap  for red",
            createdAt: "1970-01-01T00:00:05Z",
            status: "complete",
            attachments: [
              {
                kind: "image",
                name: "late.png",
                ref: "attachments/late",
                mimeType: "image/png",
                inlinePath: "@/scratch/late.png",
                data: "LATEIMAGEBYTES",
              },
            ],
          },
        ],
      });
      try {
        expect(await reloaded.rebuildContext()).toBe(true);
        const reloadedMessages = (reloaded as any).liveSessionContext()
          .messages as AgentMessage[];
        expect(
          (
            reloadedMessages.find((message) =>
              JSON.stringify(message).includes("for red"),
            ) as { content?: unknown[] }
          ).content,
        ).toEqual([
          { type: "text", text: "swap  for red" },
          { type: "text", text: "@/scratch/late.png" },
        ]);

        // The message-flow rebuild reads the same window and therefore the same
        // recorded reference, so neither mode can lose the path.
        expect(await reloaded.requestTaskFlowRebuild("message_flow")).toBe(true);
        const messageFlowTail = JSON.stringify(
          appendedCheckpoints(reloadedHost)[0]!.retainedTail,
        );
        expect(messageFlowTail).not.toContain("LATEIMAGEBYTES");
        expect(messageFlowTail.split("@/scratch/late.png").length - 1).toBe(1);
      } finally {
        await reloaded.dispose();
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("does not repeat a path the message's own text already retains", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const dedupeHistory: UiMessage[] = [
      {
        id: "dedupe-user",
        role: "user",
        content: "@/scratch/twice.png and again @/scratch/twice.png",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "twice.png",
            ref: "attachments/twice",
            mimeType: "image/png",
            inlinePath: "@/scratch/twice.png",
            data: "TWICEIMAGE",
          },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ host, history: dedupeHistory });

    expect(await runtime.rebuildContext()).toBe(true);
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(JSON.stringify(messages)).not.toContain("TWICEIMAGE");
    expect(
      JSON.stringify(messages).split("@/scratch/twice.png").length - 1,
    ).toBe(1);
    await runtime.dispose();
  });

  it("pairs an inline placement and a trailing image with their own references", async () => {
    // The block order comes from the prompt build: inline placements first, in
    // attachment order, then trailing images. The recorded references must
    // follow that order, or two images would trade paths on rebuild.
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const mixedHistory: UiMessage[] = [
      {
        id: "mixed-user",
        role: "user",
        content: "before @/scratch/inline.png after",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "shot.png",
            ref: "attachments/shot",
            mimeType: "image/png",
            data: "TRAILINGIMAGE",
          },
          {
            kind: "image",
            name: "inline.png",
            ref: "attachments/inline",
            mimeType: "image/png",
            inlinePath: "@/scratch/inline.png",
            data: "INLINEIMAGE",
          },
        ],
      },
      {
        id: "recent-user",
        role: "user",
        content: "continue the task",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ host, history: mixedHistory });

    const prefixContent = (list: AgentMessage[]) =>
      (
        list.find(
          (message) =>
            (message as { role?: string }).role === "user" &&
            JSON.stringify(message).includes("before "),
        ) as { content?: unknown[] }
      ).content;
    const expected = [
      { type: "text", text: "before " },
      { type: "text", text: "@/scratch/inline.png" },
      { type: "text", text: " after" },
      { type: "text", text: "@attachments/shot" },
    ];

    expect(await runtime.rebuildContext()).toBe(true);
    const messages = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(JSON.stringify(messages)).not.toContain("TRAILINGIMAGE");
    expect(JSON.stringify(messages)).not.toContain("INLINEIMAGE");
    expect(prefixContent(messages)).toEqual(expected);

    // A second rebuild keeps the pairing instead of drifting.
    expect(await runtime.rebuildContext()).toBe(true);
    const rebuiltTwice = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(prefixContent(rebuiltTwice)).toEqual(expected);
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
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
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
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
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

    // The idle durable read precedes the publish; neither installs it yet.
    expect(order).toEqual([
      "session.getCompactionSource:activeCompaction=false",
      "session.appendCompaction:activeCompaction=false",
    ]);
    expect((runtime as any).activeCompaction).toBeDefined();
    await runtime.dispose();
  });

  it("reports an explicit failure instead of claiming a rebuild that cannot fit", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue(overBudget());

    expect(await runtime.rebuildContext()).toBe(false);

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      reason: "manual",
      ok: false,
      strategy: "task_flow",
    });
    expect(ends[0].error.message).toContain("safe model budget");
    // The idle durable read may run, but nothing is ever appended.
    expect(
      host.call.mock.calls.filter(([method]) => method === "session.appendCompaction"),
    ).toEqual([]);
    // The rebuild never falls back to a model-generated summary (retired).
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
      source: {
        throughMessageId: "recent-user",
        prefixDigest: `sha256:${"c".repeat(64)}`,
        baseCheckpointId: null,
      },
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
      expect(checkpoint.summary).toBe(HYBRID_FLOW_SUMMARY_MARKER);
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
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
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
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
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
    // The durable line Main holds for this session by the time the queued
    // rebuild runs: the restored history first, then every row the admitted
    // turn commits. The host's durable read must report the whole line, so the
    // array stays mutable and the test appends to it below.
    const durableRows: UiMessage[] = [...history];
    // System rows are written by the runtime itself through
    // `session.appendMessage`; Main stores them, so the durable line carries
    // them too.
    const durable = compactionSourceResponder({ messages: durableRows });
    const host = {
      call: vi.fn(async (method: string, payload?: Record<string, unknown>) =>
        method === "tools.execute"
          ? {
              ok: true,
              content: { content: [{ type: "text", text: "probe output" }], details: {} },
            }
          : durable(method, payload ?? {}),
      ),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({
      host,
      onEvent,
      pluginTools: [{ name: "plugin_demo_probe", description: "probe", parameters: {} }],
    });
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
      // The kept-open continuation is a live prompt run: mint its
      // run control + fresh steer lifecycle as promptTurn would.
      (runtime as any).mintMainRunControl();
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
      const entriesBeforeRequest = transcriptEntries(runtime).map(
        (entry: { id: string }) => entry.id,
      );
      const systemEntry = transcriptEntries(runtime).find(
        (entry) => entry.message.role === "system",
      );
      // Main persists the admitted turn under the transcript's own entry
      // ids, so the durable rows below carry those ids — a busy click froze
      // its boundary against them at request time.
      const assistantEntries = transcriptEntries(runtime).filter(
        (entry) => entry.message.role === "assistant",
      );
      // The rows Main persists for the admitted turn before the queued rebuild
      // runs: the boundary system row, the turn's tool pair, the continuation
      // reply that ended it, and the steer row it anchors on.
      durableRows.push(
        {
          id: systemEntry!.id,
          role: "system",
          content: "",
          modelSystem: {
            version: 1,
            messageJson: JSON.stringify(systemEntry!.message),
            beforeMessageId: "initial-user",
            afterMessageId: "recent-user",
          },
          createdAt: "2026-07-28T00:00:09Z",
          status: "complete",
        },
        {
          id: "initial-user",
          role: "user",
          content: "Start the task.",
          createdAt: "2026-07-28T00:00:10Z",
          status: "complete",
        },
        {
          id: assistantEntries[0]!.id,
          role: "assistant",
          content: "reading the task",
          createdAt: "2026-07-28T00:00:11Z",
          status: "complete",
        },
        {
          id: "call-turn-1",
          role: "tool",
          content: "probe output",
          toolCallId: "call-turn-1",
          toolName: "plugin_demo_probe",
          toolArgs: { RAW_CALL_ARG: "hidden" },
          createdAt: "2026-07-28T00:00:12Z",
          status: "complete",
        },
        {
          id: assistantEntries[1]!.id,
          role: "assistant",
          content: "reply-2",
          createdAt: "2026-07-28T00:00:12Z",
          status: "complete",
        },
        {
          id: "steer-1",
          role: "user",
          content: steerText,
          createdAt: "2026-07-28T00:00:13Z",
          status: "complete",
          steering: true,
        },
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
      expect((runtime as any).activeSteerLifecycle.size).toBe(0);
      expect((runtime as any).pendingSteerBinding).toBeUndefined();

      // Raw truth is unchanged at the logical boundary: the busy click froze
      // its projection cutoff at the last completed entry then in the
      // transcript — the turn's reply — before the retained steer entered
      // the transcript, so the projection read exactly that frozen raw
      // set. Physically the checkpoint files at the drain capture's
      // boundary (the steer row, the last durable row it closed on) with
      // the steer folded raw into its retained tail behind the notice;
      // the continuation's own reply stays raw behind the checkpoint.
      const compactionCall = host.call.mock.calls.find(
        ([method]) => method === "session.appendCompaction",
      );
      const checkpoint = (
        compactionCall?.[1] as { compaction: ContextCompactionRecord } | undefined
      )?.compaction;
      const taskFlowStats = (
        checkpoint?.details as { taskFlow?: { sourceMessages?: number } } | undefined
      )?.taskFlow;
      expect(checkpoint?.throughMessageId).toBe("steer-1");
      expect(checkpoint?.logicalThroughMessageId).toBe(assistantEntries[1]!.id);
      expect(taskFlowStats?.sourceMessages).toBe(entriesBeforeRequest.length);
      // The projection was normalized with the binding the request is sent to,
      // not the model the steer switched away from.
      expect(checkpoint?.providerId).toBe("other");
      expect(checkpoint?.modelId).toBe("other-model");
      expect((runtime as any).activeSteerLifecycle.size).toBe(0);
      expect((runtime as any).pendingSteerBinding).toBeUndefined();

      // The rebuild is deterministic: one checkpoint, no summary model call.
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
  it("projects from the start through the anchor inclusive and keeps only what follows raw", async () => {
    const host = { call: vi.fn(compactionSourceResponder({ messages: anchoredHistory() })) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent, history: anchoredHistory() });

    // The anchor is the tool-result row of the Read turn: that whole turn is
    // the last thing projected, and only the messages after it stay raw.
    expect(await runtime.rebuildContext(undefined, "anchor-t2")).toBe(true);

    const checkpoints = appendedCheckpoints(host);
    expect(checkpoints).toHaveLength(1);
    const checkpoint = checkpoints[0]!;
    expect(checkpoint.throughMessageId).toBe("anchor-t2");
    // The anchored filing carries the anchorSource proof from the same
    // snapshot: it names the anchor boundary itself, never the tail.
    expect(checkpoint.source?.throughMessageId).toBe("anchor-t2");
    expect(checkpoint.source?.prefixDigest).toMatch(/^sha256/);
    // An explicit anchor is its own logical boundary: no separate stamp.
    expect(checkpoint).not.toHaveProperty("logicalThroughMessageId");
    expect(contextUsageOf(checkpoint).afterTokens).toBeGreaterThan(0);
    expect(contextUsageOf(checkpoint).beforeTokens).toBeGreaterThan(0);

    const tail = checkpoint.retainedTail as AgentMessage[];
    const tailJson = JSON.stringify(tail);
    expect(tailJson).toContain("older task context");
    expect(tailJson).toContain("older answer");
    expect(tailJson).toContain("now inspect the log");
    expect(tailJson).toContain("Checking the log now.");
    // The anchor turn's own tool pair is folded by the projection, not kept raw.
    expect(tailJson).toContain("[historical tool record]");
    expect(tailJson).not.toContain("raw log body line");
    expect(tail.some((message) => message.role === "toolResult")).toBe(false);
    expect(tailJson).not.toContain("\"toolCall\"");
    // Strictly-after messages are not in the persisted tail at all.
    expect(tailJson).not.toContain("Log inspected: all clear.");
    expect(tailJson).not.toContain("thanks, summarize");
    expect(noticeIndexes(tail)).toEqual([tail.length - 1]);

    // Installed view: baseline + projected head..anchor + notice + raw suffix.
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const noticeIndex = noticeIndexes(messages)[0]!;
    const suffix = messages.slice(noticeIndex + 1);
    const suffixJson = JSON.stringify(suffix);
    expect(suffixJson).toContain("Log inspected: all clear.");
    expect(suffixJson).toContain("thanks, summarize");
    expect(suffixJson).not.toContain("[historical tool record]");
    expect(suffixJson).not.toContain("raw log body line");
    expect(suffix.some((message) => message.role === "toolResult")).toBe(false);
    const prefixJson = JSON.stringify(messages.slice(0, noticeIndex));
    expect(prefixJson).toContain("[historical tool record]");

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true, strategy: "task_flow" });
    await runtime.dispose();
  });

  it("splices an anchored tool-result checkpoint at the anchor when the live transcript names it by call id", async () => {
    const host = { call: vi.fn(compactionSourceResponder({ messages: anchoredHistory() })) };
    const runtime = createRuntime({ host, history: anchoredHistory() });

    // Model the live-settled namespace: the live transcript recorded the
    // tool result under its provider call id, while the durable row (and
    // therefore the anchor) names it anchor-t2. The install splice cannot
    // find the anchor by id and must fall back to the capture's anchor
    // ordinal — the tail ordinal would hide every row after the anchor
    // behind the checkpoint until a restart re-derives the splice.
    const transcript = (runtime as any).transcript;
    const position = transcript.positions.get("anchor-t2");
    expect(position).toBeDefined();
    transcript.records[position] = { ...transcript.records[position], id: "call-raw" };
    transcript.positions.delete("anchor-t2");
    transcript.positions.set("call-raw", position);
    transcript.cachedEntries = undefined;

    expect(await runtime.rebuildContext(undefined, "anchor-t2")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("anchor-t2");
    expect(checkpoint.source?.throughMessageId).toBe("anchor-t2");
    // Replayable rows through the anchor: u1, a1, u2, a2, tool result.
    expect((runtime as any).durableBoundary).toEqual({
      throughMessageId: "anchor-t2",
      ordinal: 5,
    });

    // The rows after the anchor remain part of the installed context.
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const installedJson = JSON.stringify(messages);
    expect(installedJson).toContain("Log inspected: all clear.");
    expect(installedJson).toContain("thanks, summarize");
    await runtime.dispose();
  });

  it("refuses an anchored rebuild whose anchor is not in the source window", async () => {
    const host = { call: vi.fn(compactionSourceResponder({ messages: anchoredHistory() })) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent, history: anchoredHistory() });

    expect(await runtime.rebuildContext(undefined, "missing-anchor")).toBe(false);

    expect(appendedCheckpoints(host)).toEqual([]);
    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: false, strategy: "task_flow" });
    expect(ends[0].error.message).toContain("anchor");
    await runtime.dispose();
  });

  it("treats an anchor at the last source message as a tail rebuild", async () => {
    const host = { call: vi.fn(compactionSourceResponder({ messages: anchoredHistory() })) };
    const runtime = createRuntime({ host, history: anchoredHistory() });

    expect(await runtime.rebuildContext(undefined, "anchor-u3")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("anchor-u3");
    const tailJson = JSON.stringify(checkpoint.retainedTail);
    // Hybrid: the tool work precedes the finalized "Log inspected" response,
    // so it stays conversation (message-flow) rather than a task receipt.
    expect(tailJson).not.toContain("[historical tool record]");
    expect(tailJson).toContain("Log inspected: all clear.");
    expect(tailJson).toContain("thanks, summarize");
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    expect(messages.slice(noticeIndexes(messages)[0]! + 1)).toEqual([]);
    await runtime.dispose();
  });

  it("does not let an anchor-truncated progress reply become the hybrid cut", async () => {
    // Anchor at anchor-a2 ("Checking the log now."), progress text whose turn
    // continues past the anchor with tool work and a real final. The slice
    // ends inside that turn, so the progress text must not legacy-qualify as
    // the cut: the cut stays at the earlier closed final (anchor-a1), the
    // progress rides the task slice as text, and everything after the anchor
    // stays raw behind the notice. The pure cut-index rule is covered in
    // message-flow-projection.test.ts; this is the runtime user path.
    const host = { call: vi.fn(compactionSourceResponder({ messages: anchoredHistory() })) };
    const runtime = createRuntime({ host, history: anchoredHistory() });

    expect(await runtime.rebuildContext(undefined, "anchor-a2")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("anchor-a2");
    // truncatedTail is a partition decision only: preparation reads the
    // rows after the anchor to decide the cut, but the anchorSource proof
    // and the retained tail cover the anchor prefix alone (asserted
    // below: no after-anchor content rides in the tail).
    expect(checkpoint.source?.throughMessageId).toBe("anchor-a2");
    expect(checkpoint.source?.prefixDigest).toMatch(/^sha256/);
    const tail = checkpoint.retainedTail as AgentMessage[];
    const tailJson = JSON.stringify(tail);
    expect(tailJson).toContain("older answer");
    expect(tailJson).toContain("Checking the log now.");
    // Later rows are not in the persisted tail at all.
    expect(tailJson).not.toContain("raw log body line");
    expect(tailJson).not.toContain("Log inspected: all clear.");
    expect(tailJson).not.toContain("thanks, summarize");
    expect(tail.some((message) => message.role === "toolResult")).toBe(false);
    expect(noticeIndexes(tail)).toEqual([tail.length - 1]);

    // Installed view: projected prefix + notice + the raw suffix, verbatim.
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const noticeIndex = noticeIndexes(messages)[0]!;
    const suffix = messages.slice(noticeIndex + 1);
    const suffixJson = JSON.stringify(suffix);
    expect(suffix.some((message) => message.role === "toolResult")).toBe(true);
    expect(suffixJson).toContain("raw log body line");
    expect(suffixJson).toContain("Log inspected: all clear.");
    expect(suffixJson).toContain("thanks, summarize");
    expect(suffixJson).not.toContain("[historical tool record]");
    await runtime.dispose();
  });

  // Closed legacy final anchored, with a tool turn before it: if the final
  // qualifies as the hybrid cut, the tool pair is message-flow history and
  // disappears; if the truncated-tail flag wrongly fires, the whole prefix
  // rebuilds as task flow and the tool work folds into a receipt.
  const closedFinalHistory = (next: "user" | "system"): UiMessage[] => {
    const rows: UiMessage[] = [
      {
        id: "closed-u1",
        role: "user",
        content: "inspect the log",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "closed-t1",
        role: "tool",
        content: "raw log body line",
        toolResult: { content: [{ type: "text", text: "raw log body line" }] },
        toolCallId: "call-closed",
        toolName: "Read",
        toolArgs: { path: "app.log" },
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "closed-a1",
        role: "assistant",
        content: "short answer about the log",
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
    ];
    if (next === "system") {
      rows.push({
        id: "closed-sys",
        role: "system",
        content: "",
        createdAt: "2026-07-28T00:00:03Z",
        status: "complete",
        modelSystem: {
          version: 1,
          messageJson: JSON.stringify({
            role: "system",
            content: "system rules",
            timestamp: 3,
          }),
          beforeMessageId: "closed-a1",
        },
      });
    }
    rows.push({
      id: "closed-u2",
      role: "user",
      content: "continue the task",
      createdAt: "2026-07-28T00:00:04Z",
      status: "complete",
    });
    return rows;
  };

  it("lets an anchored closed legacy final qualify when the next row opens a new turn", async () => {
    // Anchor at closed-a1 (legacy, no finality stamp); the next row is a user
    // message, so its turn is closed and the final qualifies as the cut.
    const history = closedFinalHistory("user");
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
    const runtime = createRuntime({ host, history });

    expect(await runtime.rebuildContext(undefined, "closed-a1")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("closed-a1");
    const tailJson = JSON.stringify(checkpoint.retainedTail);
    expect(tailJson).toContain("inspect the log");
    expect(tailJson).toContain("short answer about the log");
    expect(tailJson).not.toContain("[historical tool record]");
    expect(tailJson).not.toContain("raw log body line");
    expect(tailJson).not.toContain("continue the task");
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const suffixJson = JSON.stringify(messages.slice(noticeIndexes(messages)[0]! + 1));
    expect(suffixJson).toContain("continue the task");
    await runtime.dispose();
  });

  it("lets an anchored closed legacy final qualify when the next row is a system row", async () => {
    // Same anchor, but a system row follows: segmentation closes the turn
    // there, so the legacy final still qualifies as the cut.
    const history = closedFinalHistory("system");
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
    const runtime = createRuntime({ host, history });

    expect(await runtime.rebuildContext(undefined, "closed-a1")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("closed-a1");
    const tailJson = JSON.stringify(checkpoint.retainedTail);
    expect(tailJson).toContain("inspect the log");
    expect(tailJson).toContain("short answer about the log");
    expect(tailJson).not.toContain("[historical tool record]");
    expect(tailJson).not.toContain("raw log body line");
    expect(tailJson).not.toContain("continue the task");
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const suffixJson = JSON.stringify(messages.slice(noticeIndexes(messages)[0]! + 1));
    expect(suffixJson).toContain("continue the task");
    await runtime.dispose();
  });

  it("files a busy queued anchored rebuild the real host accepts (source names its own boundary)", async () => {
    // The fixture host now enforces the real host's source checks: a
    // source-bearing checkpoint is refused unless the source names the
    // checkpoint's own boundary, its prefix digest, and the base in force.
    // A queued anchored rebuild (anchor before the capture's last row) must
    // therefore file either source-less at the anchor or not at all — never
    // with the capture's tail source stamped on an anchor boundary.
    const durableCompactions: ContextCompactionRecord[] = [];
    const responder = compactionSourceResponder({
      messages: anchoredHistory(),
      compactions: durableCompactions,
    });
    const host = { call: vi.fn(responder) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent, history: anchoredHistory() });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    expect(await runtime.rebuildContext(undefined, "anchor-t2")).toBe(true);
    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const checkpoints = appendedCheckpoints(host);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.throughMessageId).toBe("anchor-t2");
    // The host accepted the write (it is in the durable chain), and no
    // source on the record names a boundary other than its own.
    expect(durableCompactions).toHaveLength(1);
    const source = checkpoints[0]!.source;
    if (source) {
      expect(source.throughMessageId).toBe(checkpoints[0]!.throughMessageId);
    }
    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true, strategy: "task_flow" });
    await runtime.dispose();
  });

  it("commits no checkpoint when capture is in flight through dispose", async () => {
    let releaseCapture!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    let captureEntered = false;
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.getCompactionSource") {
          captureEntered = true;
          await gate;
        }
        return compactionSourceResponder({ messages: history, compactions: [] })(
          method,
          params,
        );
      }),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    expect(await runtime.rebuildContext()).toBe(true);
    agent.state.isStreaming = false;

    const drained = (runtime as any).prepareNextTurn(nextTurn);
    // Wait until the transaction is parked inside the capture read.
    for (let spins = 0; spins < 200 && !captureEntered; spins += 1) {
      await Promise.resolve();
    }
    expect(captureEntered).toBe(true);
    await runtime.dispose();
    releaseCapture();
    await drained.catch(() => undefined);

    expect(appendedCheckpoints(host)).toEqual([]);
    const ends = eventsOf(onEvent).filter(
      (event) => event.type === "compaction_end" && event.reason === "manual",
    );
    // Exactly one terminal failure for the manual operation, and no success.
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: false, strategy: "task_flow" });
  });

  it("commits no checkpoint when capture is in flight through abort", async () => {
    let releaseCapture!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    let captureEntered = false;
    const responder = compactionSourceResponder({ messages: history, compactions: [] });
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.getCompactionSource") {
          captureEntered = true;
          await gate;
        }
        return responder(method, params);
      }),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    expect(await runtime.rebuildContext()).toBe(true);
    agent.state.isStreaming = false;

    const drained = (runtime as any).prepareNextTurn(nextTurn);
    for (let spins = 0; spins < 200 && !captureEntered; spins += 1) {
      await Promise.resolve();
    }
    expect(captureEntered).toBe(true);
    await runtime.abort();
    releaseCapture();
    await drained.catch(() => undefined);

    expect(appendedCheckpoints(host)).toEqual([]);
    await runtime.dispose();
  });

  it("keeps concurrent idle rebuilds independent (no shared async overlay)", async () => {
    // Two idle rebuilds race their durable pre-reads. Each transaction must
    // read the line its own capture took, never a runtime-held overlay the
    // other request overwrote across an await.
    const host = { call: vi.fn(compactionSourceResponder({ messages: history, compactions: [] })) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });

    const results = await Promise.all([
      runtime.rebuildContext(),
      runtime.rebuildContext(),
    ]);

    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(1);
    const ends = eventsOf(onEvent).filter(
      (event) => event.type === "compaction_end" && event.reason === "manual",
    );
    expect(ends.every((event) => event.ok === true || event.error?.code === "TURN_ABORTED")).toBe(true);
    await runtime.dispose();
  });

  it("projects just the first message when the anchor is the first source message", async () => {
    const host = { call: vi.fn(compactionSourceResponder({ messages: anchoredHistory() })) };
    const runtime = createRuntime({ host, history: anchoredHistory() });

    expect(await runtime.rebuildContext(undefined, "anchor-u1")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.throughMessageId).toBe("anchor-u1");
    const messages = (runtime as any).liveSessionContext().messages as AgentMessage[];
    const suffixJson = JSON.stringify(messages.slice(noticeIndexes(messages)[0]! + 1));
    expect(suffixJson).toContain("older answer");
    expect(suffixJson).toContain("raw log body line");
    await runtime.dispose();
  });
});

describe("rebuild settlement at the durable boundary", () => {
  it("a fault after the durable append reports the committed checkpoint once, with a sanitized diagnostic", async () => {
    const responder = compactionSourceResponder({ messages: history });
    const appended: ContextCompactionRecord[] = [];
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.appendCompaction") {
          appended.push((params as { compaction: ContextCompactionRecord }).compaction);
        }
        return responder(method, params);
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const seen: unknown[] = [];
    const onEvent = vi.fn((envelope: unknown) => {
      const event = (envelope as { event: { type?: unknown; ok?: unknown } }).event;
      seen.push(event);
      if (event.type === "compaction_end" && event.ok === true) {
        throw new Error("post-append sink fault with SECRET-DETAIL");
      }
    });
    const diagnostics: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const runtime = createRuntime({
      host,
      onEvent,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic as never),
    });

    await expect(runtime.rebuildContext()).resolves.toBe(true);

    // The checkpoint committed durably exactly once; the success end is the
    // only end — no failure follows it, and the reply reports installed.
    expect(appended).toHaveLength(1);
    const ends = seen.filter(
      (event) => (event as { type?: unknown }).type === "compaction_end",
    ) as Array<{ ok?: unknown; error?: { message?: unknown } }>;
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true });
    expect(JSON.stringify(seen)).not.toContain("SECRET-DETAIL");
    // The fault stays observable through the sanitized diagnostic channel:
    // stage and safe code only, never the thrown text.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      kind: "compaction_failure",
      data: { stage: "install", code: "CONTEXT_CHECKPOINT_INSTALL_FAILED" },
    });
    expect(JSON.stringify(diagnostics)).not.toContain("SECRET-DETAIL");
    expect((runtime as any).activeCompaction?.id).toBe(appended[0]!.id);
    await runtime.dispose();
  });

  it("a host append refusal is a genuine failure: one failure end, nothing installed, no success claimed", async () => {
    const responder = compactionSourceResponder({ messages: history });
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.appendCompaction") {
          throw new Error("append refused by host");
        }
        return responder(method, params);
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const diagnostics: unknown[] = [];
    const runtime = createRuntime({
      host,
      onEvent,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    await expect(runtime.rebuildContext()).resolves.toBe(false);

    const events = eventsOf(onEvent);
    const ends = events.filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      ok: false,
      strategy: "task_flow",
      error: { code: "CONTEXT_COMPACTION_FAILED", message: "append refused by host" },
    });
    expect(events.filter((event) => event.type === "compaction_start")).toHaveLength(1);
    expect((runtime as any).activeCompaction).toBeUndefined();
    expect(diagnostics).toEqual([]);
    await runtime.dispose();
  });

  it("an idle capture fault refuses instead of downgrading to the live line", async () => {
    const host = {
      call: vi.fn(async (method: string) => {
        if (method === "session.getCompactionSource") {
          throw new Error("capture fault with SECRET-DETAIL");
        }
        return undefined;
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });

    await expect(runtime.rebuildContext()).resolves.toBe(false);

    expect(appendedCheckpoints(host)).toEqual([]);
    const events = eventsOf(onEvent);
    const ends = events.filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: false, strategy: "task_flow" });
    expect(JSON.stringify(events)).not.toContain("SECRET-DETAIL");
    // The raw transcript text is untouched by the refusal.
    expect(JSON.stringify((runtime as any).liveSessionContext().messages)).toContain("older task context");
    await runtime.dispose();
  });

  it("a capture fault settles with the safe stage wording and never the thrown text", async () => {
    const host = {
      call: vi.fn(async (method: string) => {
        if (method === "session.getCompactionSource") {
          throw new Error("capture fault with SECRET-DETAIL");
        }
        return undefined;
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    // Queue while busy so the drain requires the durable capture: an idle
    // request would legitimately fall back to the live snapshot instead.
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    await expect(runtime.rebuildContext()).resolves.toBe(true);
    agent.state.isStreaming = false;
    await (runtime as any).prepareNextTurn(nextTurn);

    const events = eventsOf(onEvent);
    const ends = events.filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      ok: false,
      strategy: "task_flow",
      error: {
        code: "CONTEXT_COMPACTION_FAILED",
        message: "Context rebuild has no durable transcript boundary for the latest compaction",
      },
    });
    expect(JSON.stringify(events)).not.toContain("SECRET-DETAIL");
    await runtime.dispose();
  });
  it("a live-context fault after the durable append still settles one success end with the checkpoint", async () => {
    const responder = compactionSourceResponder({ messages: history });
    const appended: ContextCompactionRecord[] = [];
    let appends = 0;
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.appendCompaction") {
          appended.push((params as { compaction: ContextCompactionRecord }).compaction);
          appends += 1;
        }
        return responder(method, params);
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const diagnostics: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const runtime = createRuntime({
      host,
      onEvent,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic as never),
    });
    // The installed context is derived once before the append for the budget
    // (and preparation derives it earlier still), so a fault on a LATER
    // derivation must not strand the committed checkpoint without its end.
    const live = (runtime as any).liveSessionContext.bind(runtime);
    let liveCalls = 0;
    (runtime as any).liveSessionContext = (...args: unknown[]) => {
      liveCalls += 1;
      if (appends > 0) throw new Error("post-append live fault with SECRET-DETAIL");
      return live(...args);
    };
    // Ancillary journaling is isolated the same way: its failure must not
    // suppress the single success end.
    const journal = (runtime as any).systemJournal;
    journal.remember = () => {
      throw new Error("journal fault with SECRET-DETAIL");
    };

    await expect(runtime.rebuildContext()).resolves.toBe(true);

    expect(liveCalls).toBeGreaterThan(0);
    expect(appended).toHaveLength(1);
    const events = eventsOf(onEvent);
    const ends = events.filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      ok: true,
      strategy: "task_flow",
      mark: { id: appended[0]!.id },
    });
    expect(ends.every((event) => event.ok === true)).toBe(true);
    expect(JSON.stringify(events)).not.toContain("SECRET-DETAIL");
    // The checkpoint is minimally installed — the precomputed candidate —
    // even though the later re-derivation and the journal both faulted.
    expect((runtime as any).activeCompaction?.id).toBe(appended[0]!.id);
    expect(JSON.stringify((runtime as any).agent.state.messages)).toContain("continue the task");
    // Ancillary faults stay observable only through sanitized diagnostics:
    // never the thrown text, and never a failure end.
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(JSON.stringify(diagnostics)).not.toContain("SECRET-DETAIL");
    for (const diagnostic of diagnostics) {
      expect(diagnostic).toMatchObject({ kind: "compaction_failure" });
    }
    await runtime.dispose();
  });

  it("a throwing diagnostic sink never becomes a second failure after a committed checkpoint", async () => {
    const responder = compactionSourceResponder({ messages: history });
    const appended: ContextCompactionRecord[] = [];
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.appendCompaction") {
          appended.push((params as { compaction: ContextCompactionRecord }).compaction);
        }
        return responder(method, params);
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const seen: unknown[] = [];
    const onEvent = vi.fn((envelope: unknown) => {
      const event = (envelope as { event: { type?: unknown; ok?: unknown } }).event;
      seen.push(event);
      if (event.type === "compaction_end" && event.ok === true) {
        throw new Error("sink fault with SECRET-DETAIL");
      }
    });
    const runtime = createRuntime({
      host,
      onEvent,
      onDiagnostic: () => {
        throw new Error("diagnostic fault with SECRET-DETAIL");
      },
    });

    await expect(runtime.rebuildContext()).resolves.toBe(true);

    expect(appended).toHaveLength(1);
    const ends = seen.filter(
      (event) => (event as { type?: unknown }).type === "compaction_end",
    ) as Array<{ ok?: unknown }>;
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true });
    expect(ends.every((event) => event.ok !== false)).toBe(true);
    expect(JSON.stringify(seen)).not.toContain("SECRET-DETAIL");
    expect((runtime as any).activeCompaction?.id).toBe(appended[0]!.id);
    await runtime.dispose();
  });
  it("rows appended during the durable write appear in the installed context", async () => {
    const responder = compactionSourceResponder({ messages: history });
    let releaseAppend: (() => void) | undefined;
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const appended: ContextCompactionRecord[] = [];
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session.appendCompaction") {
          appended.push((params as { compaction: ContextCompactionRecord }).compaction);
          await appendGate;
          return responder(method, params);
        }
        return responder(method, params);
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const diagnostics: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const runtime = createRuntime({
      host,
      onEvent,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic as never),
    });
    const boundaryBefore = (runtime as any).durableBoundary;

    const rebuilding = runtime.rebuildContext();
    // Wait until the durable append is actually in flight, then record a row
    // that arrives while it is pending. The install must refresh from the
    // live transcript — a precomputed candidate would silently drop it.
    for (let spins = 0; appended.length === 0 && spins < 1000; spins += 1) {
      await Promise.resolve();
    }
    expect(appended).toHaveLength(1);
    expect((runtime as any).durableBoundary).toBe(boundaryBefore);
    (runtime as any).transcript.appendMessage("during-append", {
      role: "user",
      content: [{ type: "text", text: "arrived during append" }],
      timestamp: 9_500,
    } as AgentMessage);
    releaseAppend!();
    await expect(rebuilding).resolves.toBe(true);

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true, strategy: "task_flow" });
    // The rich mark keeps its full shape (strategy included), never a bare
    // synthetic fallback.
    expect(ends[0].mark).toMatchObject({ id: appended[0]!.id, strategy: "task_flow" });
    expect(JSON.stringify((runtime as any).agent.state.messages)).toContain("arrived during append");
    expect(diagnostics).toEqual([]);
    await runtime.dispose();
  });

  it("a derivation fault before the append leaks no boundary and installs nothing", async () => {
    const responder = compactionSourceResponder({ messages: history });
    const host = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) =>
        responder(method, params),
      ),
      onNotification: vi.fn(() => () => {}),
    };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const boundaryBefore = (runtime as any).durableBoundary;
    // Fault only the persist-time candidate derivation (the real checkpoint
    // argument) — preparation's measurement probe must pass through.
    const live = (runtime as any).liveSessionContext.bind(runtime);
    (runtime as any).liveSessionContext = (checkpoint?: { id?: string }) => {
      if (checkpoint?.id && checkpoint.id !== "context-tail-probe") {
        throw new Error("derivation fault with SECRET-DETAIL");
      }
      return live(checkpoint);
    };

    await expect(runtime.rebuildContext()).resolves.toBe(false);

    expect((runtime as any).durableBoundary).toBe(boundaryBefore);
    expect((runtime as any).activeCompaction).toBeUndefined();
    expect(appendedCheckpoints(host)).toEqual([]);
    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: false, strategy: "task_flow" });
    expect(JSON.stringify(eventsOf(onEvent))).not.toContain("SECRET-DETAIL");
    await runtime.dispose();
  });
});
