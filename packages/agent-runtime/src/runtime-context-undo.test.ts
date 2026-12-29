import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  activeTaskFlowRebuild,
  canUndoContextRebuild,
  contextCompactionMark,
  type CommandShellOption,
  type ContextCompactionRecord,
  type MessageUsage,
  type AgentId,
  type SessionThinkingLevel,
  type TaskFlowStats,
  type UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./runtime.js";
import { admitContextUndo } from "./sidecar-rebuild-admission.js";
import { buildSessionContext } from "./session-context.js";
import { TASK_FLOW_SUMMARY_MARKER } from "./task-flow-projection.js";
import {
  HYBRID_BOUNDARY_NOTICE,
  TASK_FLOW_BOUNDARY_NOTICE,
} from "./task-flow-rebuild.js";
import { estimateContextTokens } from "./pi-runtime-estimates.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import {
  compactionSourceResponder,
  durableTranscriptSnapshot,
} from "./compaction-source-test-fixture.js";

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

/** A history whose compaction anchor sits in the middle, not at the end. */
const compactedHistory: UiMessage[] = [
  {
    id: "pre-a",
    role: "user",
    content: "pre compaction alpha",
    createdAt: "2026-07-28T00:00:00Z",
    status: "complete",
  },
  {
    id: "pre-b",
    role: "user",
    content: "pre compaction beta",
    createdAt: "2026-07-28T00:00:01Z",
    status: "complete",
  },
  {
    id: "post-a",
    role: "user",
    content: "raw after compaction",
    createdAt: "2026-07-28T00:00:02Z",
    status: "complete",
  },
];

const taskFlowStats: TaskFlowStats = {
  version: 1,
  sourceMessages: 2,
  projectedMessages: 2,
  preservedUsers: 2,
  preservedAssistants: 0,
  droppedThinking: 0,
  toolReceipts: 0,
  hostedSearchReceipts: 0,
  delegations: 0,
  skillCalls: 0,
  askToolCalls: 0,
  todoWrites: 0,
  droppedMessages: 0,
  truncatedReceipts: 0,
};

function budget(tokens: number) {
  return {
    tokens,
    hardLimit: 200_000,
    requestHeadroom: 10_000,
    keepRecentTokens: 1,
  };
}

function summaryCheckpoint(
  id: string,
  throughMessageId: string,
  summary: string,
  baseCheckpointId: string | null = null,
): ContextCompactionRecord {
  return {
    id,
    summary,
    throughMessageId,
    source: {
      throughMessageId,
      prefixDigest: `sha256:${"a".repeat(64)}`,
      baseCheckpointId,
    },
    tokensBefore: 100,
    retainedTail: [],
    details: { strategy: "summary", generation: 1 },
    providerId: "local",
    modelId: "local-model",
    createdAt: "2026-07-28T00:00:02Z",
  };
}

function taskFlowCheckpoint(
  id: string,
  throughMessageId: string,
  retainedTail: AgentMessage[],
  baseCheckpointId: string | null = null,
): ContextCompactionRecord {
  return {
    id,
    summary: TASK_FLOW_SUMMARY_MARKER,
    throughMessageId,
    source: {
      throughMessageId,
      prefixDigest: `sha256:${"b".repeat(64)}`,
      baseCheckpointId,
    },
    tokensBefore: 100,
    retainedTail,
    details: {
      strategy: "task_flow",
      taskFlow: taskFlowStats,
      retainedTailShape: "task_flow_v1",
      retainedTailMode: "completed_turn",
      generation: 1,
    },
    providerId: "local",
    modelId: "local-model",
    createdAt: "2026-07-28T00:00:02Z",
  };
}

function userMessage(id: string, text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 4,
    id,
  } as unknown as AgentMessage;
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

function createRuntime(
  overrides: {
    history?: UiMessage[];
    compaction?: ContextCompactionRecord;
    compactions?: ContextCompactionRecord[];
    host?: {
      call: ReturnType<typeof vi.fn>;
      onNotification?: ReturnType<typeof vi.fn>;
    };
    onEvent?: (envelope: unknown) => void;
  } = {},
) {
  // The durable line is the test's own copy: a message the scenario sends
  // after a rebuild is persisted (pushed here) exactly when the runtime
  // transcript takes it, modeling Main's own write.
  const durableMessages = [...(overrides.history ?? history)];
  const durable = compactionSourceResponder({
    messages: durableMessages,
    compactions:
      overrides.compactions ?? (overrides.compaction ? [overrides.compaction] : []),
  });
  const provided = overrides.host;
  const call = provided
    ? vi.fn(async (method: string, payload: Record<string, unknown>, ...rest: unknown[]) => {
        if (method === COMPACTION_SOURCE_METHOD) {
          return durable(method, payload);
        }
        const result = await (provided.call as unknown as (
          method: string,
          payload: Record<string, unknown>,
          ...rest: unknown[]
        ) => Promise<unknown>)(method, payload, ...rest);
        if (method === "session.appendCompaction") {
          // The durable line owns accepted appends: a checkpoint the fake
          // accepted joins the chain the next capture reads, exactly as
          // the host persists it. A fake-rejected append never lands.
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
    provider,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history: overrides.history ?? history,
    compaction: overrides.compaction,
    compactions: overrides.compactions,
    compactionProvenance: true,
    pluginTools: [],
    onEvent: overrides.onEvent ?? vi.fn(),
  });
  (runtime as any).durableMessagesForTest = durableMessages;
  return runtime;
}

function eventsOf(onEvent: ReturnType<typeof vi.fn>) {
  return onEvent.mock.calls.map(([envelope]) => (envelope as { event: any }).event);
}

function appendedCheckpoints(host: {
  call: ReturnType<typeof vi.fn>;
}): ContextCompactionRecord[] {
  return host.call.mock.calls
    .filter(([method]) => method === "session.appendCompaction")
    .map(([, payload]) => (payload as { compaction: ContextCompactionRecord }).compaction);
}

function tailJson(tail: unknown[] | undefined): string {
  return JSON.stringify(tail ?? []);
}

/** Indexes of request messages that carry the fixed rebuild boundary notice. */
function noticeIndexes(messages: readonly AgentMessage[]): number[] {
  return messages.flatMap((message, index) =>
    JSON.stringify(message).includes(HYBRID_BOUNDARY_NOTICE)
      ? [index]
      : [],
  );
}

describe("DesktopAgentRuntime context undo", () => {
  it("restores the raw history plus messages sent after the rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    (runtime as any).transcript.appendMessage(
      "after-rebuild",
      userMessage("after-rebuild", "message sent after the rebuild"),
    );
    (runtime as any).durableMessagesForTest.push({
      id: "after-rebuild",
      role: "user",
      content: "message sent after the rebuild",
      createdAt: "2026-07-28T00:00:02Z",
      status: "complete",
    });

    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);

    const checkpoints = appendedCheckpoints(host);
    expect(checkpoints).toHaveLength(2);
    const restore = checkpoints[1]!;
    expect(restore.details).toMatchObject({
      strategy: "context_restore",
      retainedTailShape: "context_restore_v1",
      undoOf: checkpoints[0]!.id,
    });
    const tail = tailJson(restore.retainedTail as unknown[]);
    expect(tail).toContain("older task context");
    expect(tail).toContain("continue the task");
    expect(tail).toContain("message sent after the rebuild");
    // The restore marker is never replayed as a context message.
    expect(
      buildSessionContext((runtime as any).entriesWithCompaction()).messages.map(
        (message) => message.role,
      ),
    ).not.toContain("compactionSummary");

    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(false);
    expect(await runtime.undoContextRebuild()).toBe(false);
    await runtime.dispose();
  });

  it("undoes an anchored rebuild back to the baseline plus all raw messages", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    // Anchor on the first user row projects just it; the second stays raw.
    expect(await runtime.rebuildContext(undefined, "old-user")).toBe(true);
    const rebuilt = appendedCheckpoints(host)[0]!;
    expect(rebuilt.throughMessageId).toBe("old-user");
    expect(JSON.stringify(rebuilt.retainedTail)).not.toContain("continue the task");

    expect(await runtime.undoContextRebuild()).toBe(true);
    const restore = appendedCheckpoints(host)[1]!;
    expect(restore.details).toMatchObject({ strategy: "context_restore" });
    const tail = tailJson(restore.retainedTail as unknown[]);
    expect(tail).toContain("older task context");
    expect(tail).toContain("continue the task");
    expect(tail).not.toContain(HYBRID_BOUNDARY_NOTICE);
    await runtime.dispose();
  });

  it("records the restored context estimate on the undo checkpoint and event", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    vi.spyOn(runtime as any, "contextBudget")
      // Rebuild: the boundary it replaces, then the candidate it installs.
      .mockReturnValueOnce(budget(90_000))
      .mockReturnValueOnce(budget(40_000))
      // Undo: current view, candidate check, candidate installed, current view.
      .mockReturnValueOnce(budget(40_000))
      .mockReturnValueOnce(budget(85_000))
      .mockReturnValueOnce(budget(85_000))
      .mockReturnValueOnce(budget(40_000));

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);

    const expected = {
      version: 1,
      beforeTokens: 40_000,
      afterTokens: 85_000,
      measurement: "estimate",
    };
    const restore = appendedCheckpoints(host)[1]!;
    expect(restore.details).toMatchObject({ contextUsage: expected });
    const end = eventsOf(onEvent).find(
      (event) =>
        event.type === "compaction_end" &&
        event.strategy === "context_restore" &&
        event.ok,
    );
    expect(end.mark.contextUsage).toEqual(expected);
    await runtime.dispose();
  });

  it("loads a legacy rebuild without a metric and measures only the new undo", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const baseline = summaryCheckpoint("s1", "pre-b", "earlier work summarized");
    const legacy = taskFlowCheckpoint(
      "r1",
      "post-a",
      [userMessage("post-a", "raw after compaction")],
      "s1",
    );
    expect(contextCompactionMark(legacy)).not.toHaveProperty("contextUsage");
    const runtime = createRuntime({
      host,
      history: compactedHistory,
      compaction: legacy,
      compactions: [baseline, legacy],
    });
    expect(activeTaskFlowRebuild((runtime as any).compactionChain)?.id).toBe("r1");
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce(budget(40_000))
      .mockReturnValueOnce(budget(85_000))
      .mockReturnValueOnce(budget(85_000))
      .mockReturnValueOnce(budget(40_000));

    expect(await runtime.undoContextRebuild()).toBe(true);
    const restore = appendedCheckpoints(host)[0]!;
    expect(restore.details).toMatchObject({
      contextUsage: {
        version: 1,
        beforeTokens: 40_000,
        afterTokens: 85_000,
        measurement: "estimate",
      },
    });
    await runtime.dispose();
  });

  it("returns to the latest compaction baseline plus every later raw message", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const baseline = summaryCheckpoint("s1", "pre-b", "earlier work summarized");
    const runtime = createRuntime({
      host,
      onEvent,
      history: compactedHistory,
      compaction: baseline,
      compactions: [baseline],
    });

    expect(await runtime.rebuildContext()).toBe(true);
    (runtime as any).transcript.appendMessage(
      "since-rebuild",
      userMessage("since-rebuild", "raw since the rebuild"),
    );
    (runtime as any).durableMessagesForTest.push({
      id: "since-rebuild",
      role: "user",
      content: "raw since the rebuild",
      createdAt: "2026-07-28T00:00:03Z",
      status: "complete",
    });
    expect(await runtime.undoContextRebuild()).toBe(true);

    const restore = appendedCheckpoints(host)[1]!;
    const tail = restore.retainedTail as unknown[];
    expect((tail[0] as { role: string }).role).toBe("compactionSummary");
    expect((tail[0] as { summary: string }).summary).toBe("earlier work summarized");
    const serialized = tailJson(tail);
    expect(serialized).toContain("raw after compaction");
    expect(serialized).toContain("raw since the rebuild");
    expect(serialized).not.toContain("pre compaction alpha");
    expect(serialized).not.toContain("pre compaction beta");

    const messages = buildSessionContext(
      (runtime as any).entriesWithCompaction(),
    ).messages;
    expect(messages.map((message) => message.role)).toContain("compactionSummary");
    expect(messages.map((message) => JSON.stringify(message))).toEqual(
      expect.arrayContaining([
        expect.stringContaining("earlier work summarized"),
        expect.stringContaining("raw after compaction"),
        expect.stringContaining("raw since the rebuild"),
      ]),
    );
    expect(JSON.stringify(messages)).not.toContain("pre compaction alpha");
    await runtime.dispose();
  });

  it("moves one rebuild line: a second rebuild is the undo target, never the first", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.rebuildContext()).toBe(true);
    expect((runtime as any).compactionChain.map((record: ContextCompactionRecord) => record.id))
      .toHaveLength(2);

    expect(await runtime.undoContextRebuild()).toBe(true);

    const restore = appendedCheckpoints(host)[2]!;
    const tail = restore.retainedTail as unknown[];
    expect(tail).toHaveLength(2);
    expect(tailJson(tail)).toContain("older task context");
    expect(tailJson(tail)).toContain("continue the task");
    // No earlier rebuild snapshot is stacked into the restore.
    expect((tail[0] as { role: string }).role).toBe("user");

    // One undo ends the line: there is no earlier level to restore.
    expect(await runtime.undoContextRebuild()).toBe(false);
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(false);
    expect(activeTaskFlowRebuild((runtime as any).compactionChain)).toBeUndefined();
    await runtime.dispose();
  });

  it("invalidates the undo once a real compaction lands", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    const compacted = summaryCheckpoint("s1", "recent-user", "the model summarized");
    // Filed directly, so its proof is the durable snapshot's own at this
    // boundary, based on the rebuild it replaces.
    compacted.source = {
      throughMessageId: "recent-user",
      prefixDigest: durableTranscriptSnapshot({
        messages: history,
        compactions: [appendedCheckpoints(host)[0]!],
      }).source!.prefixDigest,
      baseCheckpointId: appendedCheckpoints(host)[0]!.id,
    };
    expect(
      await (runtime as any).persistCheckpoint(compacted, "manual", false, false),
    ).toBe("persisted");
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(false);

    expect(await runtime.undoContextRebuild()).toBe(false);
    expect((runtime as any).activeCompaction.id).toBe("s1");
    await runtime.dispose();
  });

  it("keeps the rebuild undoable when the compaction attempt fails", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    host.call.mockRejectedValueOnce(new Error("append failed"));
    const failed = summaryCheckpoint("s2", "recent-user", "never landed");
    expect(
      await (runtime as any).persistCheckpoint(failed, "manual", false, false),
    ).toBe("failed");

    // A failed compaction never reaches the chain, so it cannot invalidate the
    // rebuild it tried to replace.
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);
    await runtime.dispose();
  });

  it("rebuilds from the compaction baseline without resurrecting pre-compaction raw", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const baseline = summaryCheckpoint("s1", "pre-b", "earlier work summarized");
    // A post-compaction assistant turn whose thinking the projection drops: the
    // boundary is priced with it, the candidate without it, so the recorded
    // figure is a real saving over the compaction baseline.
    const thinking = Array.from(
      { length: 200 },
      (_, index) => `reasoning step ${index}`,
    ).join(" ");
    const runtime = createRuntime({
      host,
      history: [
        ...compactedHistory,
        {
          id: "post-b",
          role: "assistant",
          content: "post compaction answer",
          thinking,
          createdAt: "2026-07-28T00:00:03Z",
          status: "complete",
        },
      ],
      compaction: baseline,
      compactions: [baseline],
    });
    const priced = vi.spyOn(runtime as any, "tailTokens");

    expect(await runtime.rebuildContext()).toBe(true);

    // What the rebuild prices as "before" is the compaction baseline plus the
    // replayable raw rows after it — never the pre-compaction raw rows that
    // compaction already replaced.
    expect(priced).toHaveBeenCalledTimes(1);
    const pricedJson = JSON.stringify(priced.mock.calls[0]![0]);
    expect(pricedJson).toContain("earlier work summarized");
    expect(pricedJson).toContain("raw after compaction");
    expect(pricedJson).not.toContain("pre compaction alpha");
    expect(pricedJson).not.toContain("pre compaction beta");

    const rebuild = appendedCheckpoints(host)[0]!;
    const usage = (
      rebuild.details as {
        contextUsage: { beforeTokens: number; afterTokens: number };
      }
    ).contextUsage;
    expect(usage.beforeTokens).toBeGreaterThan(usage.afterTokens);

    const tail = rebuild.retainedTail as unknown[];
    expect((tail[0] as { role: string }).role).toBe("compactionSummary");
    expect((tail[0] as { summary: string }).summary).toBe("earlier work summarized");
    expect(tailJson(tail)).toContain("raw after compaction");
    expect(tailJson(tail)).not.toContain("pre compaction alpha");
    expect(tailJson(tail)).not.toContain("pre compaction beta");
    expect(tailJson(tail)).not.toContain(thinking);
    await runtime.dispose();
  });

  it("restores undo from a hydrated checkpoint chain", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const baseline = summaryCheckpoint("s1", "pre-b", "earlier work summarized");
    const rebuild = taskFlowCheckpoint(
      "r1",
      "post-a",
      [userMessage("post-a", "raw after compaction")],
      "s1",
    );
    const runtime = createRuntime({
      host,
      history: compactedHistory,
      compaction: rebuild,
      compactions: [baseline, rebuild],
    });

    expect(activeTaskFlowRebuild((runtime as any).compactionChain)?.id).toBe("r1");
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);

    const restore = appendedCheckpoints(host)[0]!;
    expect(restore.details).toMatchObject({ strategy: "context_restore", undoOf: "r1" });
    const serialized = tailJson(restore.retainedTail as unknown[]);
    expect(serialized).toContain("earlier work summarized");
    expect(serialized).toContain("raw after compaction");
    expect(serialized).not.toContain("pre compaction alpha");
    expect(serialized).not.toContain("pre compaction beta");

    // Remote parity: the sidecar chain admits undo on the live runtime, and
    // admission never relaunches a session that has one.
    const hydrated = createRuntime({
      history: compactedHistory,
      compaction: rebuild,
      compactions: [baseline, rebuild],
    });
    const launch = vi.fn(async () => {
      throw new Error("undo admission must not relaunch the runtime");
    });
    const admitted = await admitContextUndo(
      new Map([["session-1", hydrated]]),
      "session-1",
      launch,
    );
    expect(admitted.accepted).toBe(true);
    expect(admitted.runtime).toBe(hydrated);
    expect(launch).not.toHaveBeenCalled();
    await runtime.dispose();
    await hydrated.dispose();
  });

  it("cancels a queued rebuild with the turn-abort code and leaves nothing installed", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    expect(await runtime.rebuildContext()).toBe(true);
    expect((runtime as any).contextCheckpoints.queued).toBe(true);
    (runtime as any).contextCheckpoints.cancel();

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      reason: "manual",
      ok: false,
      strategy: "task_flow",
      willRetry: false,
      error: { code: "TURN_ABORTED", message: "Context rebuild was cancelled" },
    });
    expect((runtime as any).contextCheckpoints.queued).toBe(false);
    expect(host.call).not.toHaveBeenCalled();
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(false);
    await runtime.dispose();
  });

  it("cancels a queued undo without touching the installed rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });

    expect(await runtime.rebuildContext()).toBe(true);
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;
    expect(await runtime.undoContextRebuild()).toBe(true);
    (runtime as any).contextCheckpoints.cancel();

    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends.at(-1)).toMatchObject({
      reason: "manual",
      ok: false,
      strategy: "context_restore",
      error: { code: "TURN_ABORTED", message: "Context undo was cancelled" },
    });
    // The rebuild is still the active line: the inverse never applied.
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(true);
    agent.state.isStreaming = false;
    expect(await runtime.undoContextRebuild()).toBe(true);
    await runtime.dispose();
  });

  it("refuses a different operation while one is queued", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;

    agent.state.isStreaming = true;
    expect(await runtime.undoContextRebuild()).toBe(true);
    expect((runtime as any).contextCheckpoints.queuedOperation).toBe("undo");
    expect(await runtime.rebuildContext()).toBe(false);
    expect((runtime as any).contextCheckpoints.queuedOperation).toBe("undo");

    agent.state.isStreaming = false;
    // The queued undo still needs an installed rebuild, so it fails cleanly.
    expect(await (runtime as any).applyPendingContextOperation()).toBe(false);
    const ends = eventsOf(vi.fn());
    expect(ends).toHaveLength(0);
    await runtime.dispose();
  });

  it("coalesces a duplicate undo into the queued operation", async () => {
    const host = { call: vi.fn(compactionSourceResponder({ messages: history })) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;

    expect(await runtime.rebuildContext()).toBe(true);
    agent.state.isStreaming = true;
    expect(await runtime.undoContextRebuild()).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);
    expect((runtime as any).contextCheckpoints.queued).toBe(true);

    agent.state.isStreaming = false;
    expect(await (runtime as any).applyPendingContextOperation()).toBe(true);
    const checkpoints = appendedCheckpoints(host);
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[1]!.details).toMatchObject({ strategy: "context_restore" });
    const starts = eventsOf(onEvent).filter((event) => event.type === "compaction_start");
    expect(starts.at(-1)).toMatchObject({ strategy: "context_restore" });
    await runtime.dispose();
  });

  it("allows an undo above the former 90% threshold but below the hard limit", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });

    expect(await runtime.rebuildContext()).toBe(true);
    const rebuild = appendedCheckpoints(host)[0]!;
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 210_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 1,
    });

    // 210k is past the retired 90% automatic-compaction threshold but below
    // the true hard limit, so the undo now proceeds instead of refusing.
    expect(await runtime.undoContextRebuild()).toBe(true);
    expect(appendedCheckpoints(host)).toHaveLength(2);
    expect((runtime as any).activeCompaction.id).not.toBe(rebuild.id);
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(false);
    await runtime.dispose();
  });

  it("refuses an undo whose restored context would exceed the hard limit", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });

    expect(await runtime.rebuildContext()).toBe(true);
    const rebuild = appendedCheckpoints(host)[0]!;
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 230_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 1,
    });

    expect(await runtime.undoContextRebuild()).toBe(false);

    // At/above the hard limit the preview refuses before anything is
    // appended, so the rebuild stays installed and visible.
    expect(appendedCheckpoints(host)).toHaveLength(1);
    expect((runtime as any).activeCompaction.id).toBe(rebuild.id);
    expect(canUndoContextRebuild((runtime as any).compactionChain)).toBe(true);
    const ends = eventsOf(onEvent).filter((event) => event.type === "compaction_end");
    expect(ends.at(-1)).toMatchObject({
      reason: "manual",
      ok: false,
      strategy: "context_restore",
      error: {
        code: "CONTEXT_COMPACTION_FAILED",
        message: expect.stringContaining("run a context rebuild first"),
      },
    });
    await runtime.dispose();
  });

  it("appends the inverse checkpoint before installing it", async () => {
    const observed: Array<string | undefined> = [];
    let runtime: DesktopAgentRuntime | undefined;
    const host = {
      call: vi.fn(async (method: string) => {
        if (method === "session.appendCompaction") {
          observed.push((runtime as any)?.activeCompaction?.id);
        }
        return undefined;
      }),
    };
    runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);

    const checkpoints = appendedCheckpoints(host);
    expect(observed).toEqual([undefined, checkpoints[0]!.id]);
    expect((runtime as any).activeCompaction.id).toBe(checkpoints[1]!.id);
    await runtime.dispose();
  });

  it("carries a pending unpersisted steer exactly once", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    const steer = userMessage("steer-1", "steer admitted after the rebuild");
    (runtime as any).absorbUnpersistedUserInput([steer]);
    (runtime as any).absorbUnpersistedUserInput([steer]);
    (runtime as any).durableMessagesForTest.push({
      id: "steer-1",
      role: "user",
      content: "steer admitted after the rebuild",
      createdAt: "2026-07-28T00:00:02Z",
      status: "complete",
    });
    expect(await runtime.undoContextRebuild()).toBe(true);

    const tail = appendedCheckpoints(host)[1]!.retainedTail as unknown[];
    expect(tail.filter((message) => JSON.stringify(message).includes("steer admitted after the rebuild")))
      .toHaveLength(1);
    await runtime.dispose();
  });

  it("prices the undo inverse from restored content and drops every stale anchor", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({
      host,
      history: staleAnchorHistory(150_000),
    });
    resumeLongSession(runtime);

    expect(await runtime.rebuildContext()).toBe(true);
    // Rebuild pricing has its own test; undo's side is the inverse below, where
    // the rebuilt view is in force and the raw payload comes back.

    // A real assistant reported after the boundary is a real anchor for the
    // view in force: undo's "before" is the current request, not its own guess.
    (runtime as any).transcript.appendMessage("after-provider", {
      role: "assistant",
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      content: [{ type: "text", text: "fresh provider answer" }],
      usage: {
        input: 5_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 5_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      // Later than the boundary notice, which is stamped when the rebuild runs.
      timestamp: Date.now() + 60_000,
    } as unknown as AgentMessage);
    (runtime as any).durableMessagesForTest.push({
      id: "after-provider",
      role: "assistant",
      content: "fresh provider answer",
      usage: reportedUsage(5_000),
      createdAt: "2026-07-28T00:00:04Z",
      status: "complete",
    });

    expect(await runtime.undoContextRebuild()).toBe(true);
    const restore = contextUsageOf(appendedCheckpoints(host)[1]!);
    // "Before" is the current (rebuilt) view priced at ~the fresh request's
    // recorded 5,000 tokens plus the view's own prompt estimate — never the
    // historical 150k payload being restored.
    expect(restore.beforeTokens).toBeGreaterThanOrEqual(5_000);
    expect(restore.beforeTokens).toBeLessThan(6_000);
    // The inverse restores the raw payload, and its cost is content-priced:
    // neither the historical 150k report nor the fresh request's number.
    expect(restore.afterTokens).toBeGreaterThan(20_000);
    expect(restore.afterTokens).toBeLessThan(40_000);

    const live = (runtime as any).liveSessionContext()
      .messages as AgentMessage[];
    expect(noticeIndexes(live)).toEqual([]);
    expect(JSON.stringify(live)).toContain("log line 0");
    expect(JSON.stringify(live)).toContain("fresh provider answer");
    // Every replayed assistant is content-priced, including the response that
    // was generated against the rebuilt view.
    expect(estimateContextTokens(live).lastUsageIndex).toBeNull();
    // Persisted raw copies keep their recorded usage untouched.
    const persistedUsages = (appendedCheckpoints(host)[1]!.retainedTail as AgentMessage[])
      .map((message) => (message as { usage?: { totalTokens?: number } }).usage?.totalTokens)
      .filter((total): total is number => typeof total === "number" && total > 0);
    expect(persistedUsages).toEqual(expect.arrayContaining([150_000, 5_000]));
    await runtime.dispose();
  });
  it("removes the rebuild boundary notice with the undo", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    expect(noticeIndexes((runtime as any).liveSessionContext().messages)).toHaveLength(1);
    expect(await runtime.undoContextRebuild()).toBe(true);

    expect(noticeIndexes((runtime as any).liveSessionContext().messages)).toEqual([]);
    const restore = appendedCheckpoints(host)[1]!;
    expect(tailJson(restore.retainedTail as unknown[])).not.toContain(
      HYBRID_BOUNDARY_NOTICE,
    );
    await runtime.dispose();
  });

  it("drops the notice when a real compaction replaces the rebuild", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.rebuildContext()).toBe(true);
    expect(noticeIndexes((runtime as any).liveSessionContext().messages)).toHaveLength(1);
    const compacted = summaryCheckpoint("s1", "recent-user", "the model summarized");
    // Filed directly, so its proof is the durable snapshot's own at this
    // boundary, based on the rebuild it replaces.
    compacted.source = {
      throughMessageId: "recent-user",
      prefixDigest: durableTranscriptSnapshot({
        messages: history,
        compactions: [appendedCheckpoints(host)[0]!],
      }).source!.prefixDigest,
      baseCheckpointId: appendedCheckpoints(host)[0]!.id,
    };
    expect(
      await (runtime as any).persistCheckpoint(compacted, "manual", false, false),
    ).toBe("persisted");

    expect(noticeIndexes((runtime as any).liveSessionContext().messages)).toEqual([]);
    await runtime.dispose();
  });
});

