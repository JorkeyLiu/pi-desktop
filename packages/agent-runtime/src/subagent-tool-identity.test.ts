/**
 * Per-call runtime-owned execution identity inside a delegate.
 *
 * A provider (Responses) may re-issue the same raw tool-call id in two runs,
 * or in successive turns of one run, with different names/arguments. Every
 * execution-side surface (events, rows, owner/permission/worktree/context
 * maps, receipts, `afterToolCall`, nested `Task` parentage) therefore speaks
 * one fresh opaque execution id per call, minted by the run that owns the
 * call. The provider id survives only as the top-level, trusted
 * `providerToolCallId` on the delegate's `tool_end` and on its persisted
 * tool row, and provider history rebuild reads it back only from a
 * subagent row bound to itself (`id === toolCallId`) — never from
 * `details`, never decoded, never for a root row. The provider-facing
 * conversation itself is never rewritten: live messages keep the raw ids,
 * signatures, and objects byte-for-byte.
 */
import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope, AgentDefinition, UiMessage } from "@pi-desktop/shared";
import { SubagentRun } from "./subagent.js";
import {
  createSubagentToolIdentity,
  type SubagentToolIdentity,
} from "./subagent-tool-identity.js";
import { scopeDelegateTools } from "./subagent-scope.js";
import {
  progressSnapshotEvent,
  settlementSnapshotEvent,
  toolRowFromEnvelope,
} from "./subagent-progress.js";
import { captureDelegatingActivity } from "./delegation-ownership.js";
import type { DelegationRecord } from "./runtime.js";
import {
  settledDelegationMessage,
  taskMessageSnapshot,
} from "./delegation-message.js";
import {
  carryToolCall,
  providerToolCallIdForRow,
  toolResultFromUi,
} from "./transcript-row-messages.js";
import { chainRowsToMessages } from "./delegation-history.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import type { Model } from "@earendil-works/pi-ai";

const RAW = "fc_0123|item_abc";
const RAW2 = "fc_0123|item_xyz";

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

function definition(): AgentDefinition {
  return {
    id: "explorer",
    name: "explorer",
    description: "Search.",
    tools: ["Bash", "Task"],
    prompt: "Find it.",
    scope: "builtin",
  };
}

type RunHandle = {
  handleEvent: (event: Record<string, unknown>) => void;
  toolIdentity: SubagentToolIdentity;
};

function createRun(tools: AgentTool[] = []) {
  const events: AgentEventEnvelope[] = [];
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-1",
    turnId: "turn-1",
    parentToolCallId: "root-task-1",
    task: "Do it.",
    provider,
    thinkingLevel: "off",
    systemPrompt: "system",
    tools,
    onEvent: (envelope) => events.push(envelope),
  });
  return { run: run as unknown as RunHandle, events };
}

function delegateRow(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: "exec-1",
    role: "tool",
    content: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    toolCallId: "exec-1",
    toolName: "Bash",
    toolArgs: { command: "ls" },
    toolResult: { content: [{ type: "text", text: "ok" }] },
    toolStatus: "success",
    parentToolCallId: "root-task-1",
    agentName: "explorer",
    providerToolCallId: RAW,
    ...overrides,
  };
}

describe("per-run tool identity registry", () => {
  it("mints one execution id per call and never reuses it for a repeated raw id", () => {
    const identity = createSubagentToolIdentity();
    const first = identity.executionIdFor(RAW);
    expect(first).not.toBe(RAW);
    expect(identity.executionIdFor(RAW)).toBe(first);
    expect(identity.providerIdFor(first)).toBe(RAW);
    // The next turn forgets the raw->execution binding: reusing the raw
    // id mints a new execution id, while reverse lookup stays retained.
    identity.resetActiveTurn();
    const second = identity.executionIdFor(RAW);
    expect(second).not.toBe(first);
    expect(identity.providerIdFor(second)).toBe(RAW);
    expect(identity.providerIdFor(first)).toBe(RAW);
  });

  it("keeps interleaved calls with the same raw id apart until each finishes", () => {
    const identity = createSubagentToolIdentity();
    const a = identity.executionIdFor(RAW);
    identity.resetActiveTurn();
    const b = identity.executionIdFor(RAW);
    identity.resetActiveTurn();
    const c = identity.executionIdFor(RAW2);
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("a mid-stream raw-id correction keeps the position's execution id", () => {
    const identity = createSubagentToolIdentity();
    const first = identity.executionIdForContentIndex(2, "partial-id");
    expect(identity.executionIdForContentIndex(2, "partial-id")).toBe(first);
    expect(identity.executionIdForContentIndex(2, RAW)).toBe(first);
    expect(identity.providerIdFor(first)).toBe(RAW);
    expect(identity.activeExecutionIdFor(RAW)).toBe(first);
    expect(identity.activeExecutionIdFor("partial-id")).toBeUndefined();
  });

  it("reverse lookup finds the provider id but execution lookup after finish mints anew", () => {
    const identity = createSubagentToolIdentity();
    const exec = identity.executionIdFor("call-9");
    expect(identity.executionIdFor("call-9")).toBe(exec);
    identity.resetActiveTurn();
    expect(identity.executionIdFor("call-9")).not.toBe(exec);
    expect(identity.providerIdFor(exec)).toBe("call-9");
  });
});

describe("scopeDelegateTools execution identity", () => {
  it("registers every owner map under the execution id and passes it to the tool", async () => {
    const identity = createSubagentToolIdentity();
    const seen: string[] = [];
    const inner: AgentTool = {
      name: "Bash",
      label: "Bash",
      description: "Bash",
      parameters: Type.Object({}),
      execute: async (toolCallId: string) => {
        seen.push(toolCallId);
        return { content: [{ type: "text" as const, text: "ok" }], details: {} };
      },
    } as AgentTool;
    const owners = {
      mutationOwners: new Map<string, string>(),
      permissionScopes: new Map<string, unknown>(),
      worktrees: new Map<string, string>(),
      callContexts: new Map<string, () => readonly never[]>(),
      contextMessages: () => [] as const,
      permissionScope: "workspace-write",
    };
    const [scoped] = scopeDelegateTools([inner], "delegation-1", "wt-1", {
      ...owners,
      toolIdentity: identity,
    });
    const exec = identity.executionIdFor(RAW);
    await scoped.execute(RAW, {}, undefined, undefined);
    expect(seen).toEqual([exec]);
    expect(seen[0]).not.toBe(RAW);
    // finally cleanup: nothing outlives the call, under either identity.
    expect(owners.mutationOwners.size).toBe(0);
    expect(owners.permissionScopes.size).toBe(0);
    expect(owners.worktrees.size).toBe(0);
    expect(owners.callContexts.size).toBe(0);
    expect(identity.providerIdFor(exec)).toBe(RAW);
  });

  it("maps owner during the call and cleans up when the tool throws", async () => {
    const identity = createSubagentToolIdentity();
    const owners = {
      mutationOwners: new Map<string, string>(),
      permissionScopes: new Map<string, unknown>(),
      worktrees: new Map<string, string>(),
    };
    const failing: AgentTool = {
      name: "Bash",
      label: "Bash",
      description: "Bash",
      parameters: Type.Object({}),
      execute: async () => {
        throw new Error("boom");
      },
    } as AgentTool;
    const [scoped] = scopeDelegateTools([failing], "delegation-1", undefined, {
      ...owners,
      toolIdentity: identity,
    });
    await expect(scoped.execute(RAW, {}, undefined, undefined)).rejects.toThrow("boom");
    expect(owners.mutationOwners.size).toBe(0);
  });
});

describe("SubagentRun event projection", () => {
  it("projects prepare/start/update/end onto the execution id and stamps tool_end with the raw provider id", () => {
    const { run, events } = createRun();
    run.handleEvent({
      type: "tool_execution_start",
      toolCallId: RAW,
      toolName: "Bash",
      args: { command: "ls" },
    });
    run.handleEvent({
      type: "tool_execution_update",
      toolCallId: RAW,
      partialResult: { content: [{ type: "text", text: "partial" }] },
    });
    const result = { content: [{ type: "text", text: "done" }], details: { n: 1 } };
    run.handleEvent({
      type: "tool_execution_end",
      toolCallId: RAW,
      result,
      isError: false,
    });
    const projected = events.map((envelope) => envelope.event);
    expect(projected.map((event) => event.type)).toEqual([
      "tool_start",
      "tool_update",
      "tool_end",
    ]);
    const ids = projected.map(
      (event) => (event as { toolCallId: string }).toolCallId,
    );
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).not.toBe(RAW);
    const end = projected[2] as Extract<
      AgentEventEnvelope["event"],
      { type: "tool_end" }
    >;
    expect(end.providerToolCallId).toBe(RAW);
    // The tool's own return object is carried verbatim, never mutated.
    expect(end.result).toBe(result);
  });

  it("a second call reusing the raw id in a later turn gets a fresh execution id", () => {
    const { run, events } = createRun();
    const drive = () => {
      run.handleEvent({
        type: "tool_execution_start",
        toolCallId: RAW,
        toolName: "Bash",
        args: {},
      });
      run.handleEvent({
        type: "tool_execution_end",
        toolCallId: RAW,
        result: { content: [] },
        isError: false,
      });
    };
    drive();
    // The next assistant turn is what forgets the finished turn's
    // bindings; only then does the reused raw id mint a fresh execution id.
    run.handleEvent({
      type: "message_start",
      message: { role: "assistant", content: [] },
    });
    drive();
    const ends = events
      .map((envelope) => envelope.event)
      .filter((event) => event.type === "tool_end") as Extract<
      AgentEventEnvelope["event"],
      { type: "tool_end" }
    >[];
    expect(ends).toHaveLength(2);
    expect(ends[0]!.toolCallId).not.toBe(ends[1]!.toolCallId);
    expect(ends[0]!.providerToolCallId).toBe(RAW);
    expect(ends[1]!.providerToolCallId).toBe(RAW);
  });

  it("toolRowFromEnvelope binds the row to the execution id and copies the top-level provider id", () => {
    const envelope: AgentEventEnvelope = {
      sessionId: "session-1",
      ts: 1_700_000_000_000,
      parentToolCallId: "root-task-1",
      agentName: "explorer",
      event: {
        type: "tool_end",
        toolCallId: "exec-42",
        providerToolCallId: RAW,
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
      },
    };
    const row = toolRowFromEnvelope(
      {
        delegateToolCalls: new Map([
          ["exec-42", { name: "Bash", args: { command: "ls" } }],
        ]),
      },
      envelope,
    );
    expect(row.id).toBe("exec-42");
    expect(row.toolCallId).toBe("exec-42");
    expect(row.providerToolCallId).toBe(RAW);
    expect(row.toolName).toBe("Bash");
    expect(row.parentToolCallId).toBe("root-task-1");
  });
});

describe("nested Task snapshot preservation", () => {
  const nestedBase = {
    toolCallId: "exec-task-1",
    toolName: "Task",
    args: { agent: "leaf", task: "Search." },
    startedAt: 1_000,
    endedAt: 2_500,
    result: {
      content: [{ type: "text", text: "started" }],
      details: { delegationId: "d-1", status: "running" },
    },
    providerToolCallId: RAW,
    owner: {
      parentToolCallId: "root-task-1",
      agentName: "nexus",
      nestedParentToolCallId: "outer-call",
    },
  };

  it("the immediate nested Task snapshot carries the provider id top-level", () => {
    const row = taskMessageSnapshot(nestedBase);
    expect(row.id).toBe("exec-task-1");
    expect(row.toolCallId).toBe("exec-task-1");
    expect(row.providerToolCallId).toBe(RAW);
    expect(row.parentToolCallId).toBe("root-task-1");
  });

  it("settled/progress rewrites keep the provider id (spread survival)", () => {
    const row = taskMessageSnapshot(nestedBase);
    const settled = settledDelegationMessage(row, {
      delegationId: "d-1",
      status: "completed",
    });
    expect(settled.id).toBe("exec-task-1");
    expect(settled.providerToolCallId).toBe(RAW);
    expect(settled.parentToolCallId).toBe("root-task-1");
  });

  it("a root Task snapshot carries no provider id", () => {
    const row = taskMessageSnapshot({
      toolCallId: "root-task-9",
      toolName: "Task",
      args: { agent: "leaf", task: "Search." },
      startedAt: 1_000,
      endedAt: 2_500,
      result: nestedBase.result,
    });
    expect(row.providerToolCallId).toBeUndefined();
    expect(row.parentToolCallId).toBeUndefined();
  });
});

describe("Runtime Task snapshot events preserve the exec/provider pairing", () => {
  // The initial nested Task row is created by captureDelegatingActivity
  // from a real delegating run's tool_end envelope (execution id +
  // trusted provider id). Every later Runtime rewrite — live progress,
  // settlement (completed/failed/cancelled alike), and the emitted
  // message_end envelopes the Host persists — must keep that pairing.
  const EXEC = "exec-task-42";

  function nestedRecord(status: DelegationRecord["status"]): DelegationRecord {
    return {
      delegationId: "d-1",
      taskTurnId: "turn-1",
      parentToolCallId: EXEC,
      agentName: "leaf",
      modelId: "local-model",
      thinkingLevel: "off",
      status,
      startedAt: 1_000,
      turns: 1,
      toolCalls: 0,
      stopRequested: false,
      completion: Promise.resolve(),
      resolveCompletion: () => {},
      abort: () => {},
    } as DelegationRecord;
  }

  function captureInitialRow() {
    const child = nestedRecord("running");
    const published: DelegationRecord[] = [];
    const envelope: AgentEventEnvelope = {
      sessionId: "session-1",
      ts: 2_500,
      parentToolCallId: "root-task-1",
      agentName: "nexus",
      event: {
        type: "tool_end",
        toolCallId: EXEC,
        providerToolCallId: RAW,
        result: {
          content: [{ type: "text", text: "started" }],
          details: { delegationId: "d-1", status: "running" },
        },
        isError: false,
      },
    };
    captureDelegatingActivity(
      // The delegating parent record; capture reads only its visibleHistory.
      {} as DelegationRecord,
      envelope,
      {
        delegateToolCalls: new Map([[EXEC, { name: "Task", args: { agent: "leaf", task: "Search." } }]]),
        delegations: new Map([["d-1", child]]),
        publishDelegationSettlement: (c) => published.push(c),
      },
    );
    return { child, published };
  }

  it("creation from the delegating tool_end pairs exec row id with the raw provider id", () => {
    const { child, published } = captureInitialRow();
    expect(published).toEqual([child]);
    expect(child.taskMessage?.id).toBe(EXEC);
    expect(child.taskMessage?.toolCallId).toBe(EXEC);
    expect(child.taskMessage?.providerToolCallId).toBe(RAW);
    expect(child.taskMessage?.parentToolCallId).toBe("root-task-1");
  });

  it("progress and settlement message_end emissions keep the pairing", () => {
    const { child } = captureInitialRow();
    const progress = progressSnapshotEvent(child);
    expect(progress?.event.type).toBe("message_end");
    const progressMessage = (progress!.event as Extract<AgentEventEnvelope["event"], { type: "message_end" }>).message!;
    expect(progressMessage.id).toBe(EXEC);
    expect(progressMessage.providerToolCallId).toBe(RAW);

    for (const status of ["completed", "failed", "cancelled"] as const) {
      const settledChild = { ...child, status };
      const settlement = settlementSnapshotEvent(settledChild as DelegationRecord);
      expect(settlement?.event.type).toBe("message_end");
      const message = (settlement!.event as Extract<AgentEventEnvelope["event"], { type: "message_end" }>).message!;
      expect(message.id).toBe(EXEC);
      expect(message.toolCallId).toBe(EXEC);
      expect(message.providerToolCallId).toBe(RAW);
      expect(message.parentToolCallId).toBe("root-task-1");
    }
  });

  it("settlement after a progress rewrite still carries the pairing (rewrite of a rewrite)", () => {
    const { child } = captureInitialRow();
    const progressMessage = (progressSnapshotEvent(child)!.event as Extract<AgentEventEnvelope["event"], { type: "message_end" }>).message!;
    const rewritten = { ...child, taskMessage: progressMessage, status: "completed" as const };
    const settlement = settlementSnapshotEvent(rewritten as DelegationRecord);
    const message = (settlement!.event as Extract<AgentEventEnvelope["event"], { type: "message_end" }>).message!;
    expect(message.id).toBe(EXEC);
    expect(message.providerToolCallId).toBe(RAW);
  });
});

describe("provider history rebuild trust boundary", () => {
  it("reads the provider id only from a bound subagent row", () => {
    expect(providerToolCallIdForRow(delegateRow())).toBe(RAW);
    // Root row: never.
    expect(
      providerToolCallIdForRow(
        delegateRow({ parentToolCallId: undefined, agentName: undefined }),
      ),
    ).toBeUndefined();
    // Misbound row (row id is not the execution id): never.
    expect(
      providerToolCallIdForRow(delegateRow({ id: "someone-else" })),
    ).toBeUndefined();
    // Empty provider id: never.
    expect(
      providerToolCallIdForRow(delegateRow({ providerToolCallId: "" })),
    ).toBeUndefined();
  });

  it("never reads the provider id from details or the result body", () => {
    const row = delegateRow({
      providerToolCallId: undefined,
      toolResult: {
        content: [{ type: "text", text: "ok" }],
        details: { providerToolCallId: "forged|id" },
        providerToolCallId: "forged|id",
      },
    });
    expect(providerToolCallIdForRow(row)).toBeUndefined();
    expect(toolResultFromUi(row, 1_700_000_000_000).toolCallId).toBe("exec-1");
  });

  it("call and result rebuild with the full composite provider id; dedupe snapshot rows stay one pair", () => {
    const carrier = {
      role: "assistant",
      content: [] as never[],
      api: "openai-responses",
      provider: "local",
      model: "local-model",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 1_700_000_000_000,
    } as never;
    carryToolCall(carrier, delegateRow());
    const content = (carrier as { content: Array<{ id?: string }> }).content;
    expect(content).toHaveLength(1);
    expect(content[0]!.id).toBe(RAW);
    const result = toolResultFromUi(delegateRow(), 1_700_000_000_000);
    expect(result.toolCallId).toBe(RAW);

    // The same persisted row replayed twice (snapshot dedupe upstream)
    // rebuilds exactly one call/result pair per row occurrence the caller
    // admits — the helper itself never multiplies it.
    const model = {
      api: "openai-responses",
      provider: "local",
      id: "local-model",
    } as unknown as Model<"openai-responses">;
    const messages = chainRowsToMessages(
      [delegateRow()],
      provider,
      model,
    );
    const calls = messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.filter((block) => block.type === "toolCall")
        : [],
    );
    const results = messages.filter((message) => message.role === "toolResult");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: RAW, name: "Bash" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ toolCallId: RAW });
  });

  it("rebuild remaps the host review messageId echo to the provider id, structurally", () => {
    const exec = "exec-write-1";
    const body = JSON.stringify(
      {
        tag: "CBBB",
        path: "f18-a.txt",
        review: { messageId: exec, snapshotId: "snap-1", path: "f18-a.txt" },
      },
      null,
      2,
    );
    const writeRow = delegateRow({
      id: exec,
      toolCallId: exec,
      toolName: "Write",
      toolArgs: { path: "f18-a.txt", content: "x\n" },
      toolResult: {
        content: [{ type: "text", text: body }],
        details: { tag: "CBBB", review: { messageId: exec, snapshotId: "snap-1" } },
      },
    });
    const result = toolResultFromUi(writeRow, 1_700_000_000_000);
    expect(result.toolCallId).toBe(RAW);
    const text = result.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    expect(text).not.toContain(exec);
    expect(JSON.parse(text).review.messageId).toBe(RAW);
    expect(JSON.parse(text).review.snapshotId).toBe("snap-1");
    expect(
      (result.details as { review: { messageId: string } }).review.messageId,
    ).toBe(RAW);

    // A review echo naming a different row is not this call's identity and
    // replays verbatim, as does every field of an unqualified root row.
    const foreignBody = body.replace(exec, "someone-else");
    const foreign = delegateRow({
      id: exec,
      toolCallId: exec,
      toolResult: { content: [{ type: "text", text: foreignBody }] },
    });
    expect(toolResultFromUi(foreign, 1_700_000_000_000).content[0]).toMatchObject({
      text: foreignBody,
    });
    const rootRow = delegateRow({
      id: exec,
      toolCallId: exec,
      parentToolCallId: undefined,
      agentName: undefined,
      toolResult: { content: [{ type: "text", text: body }] },
    });
    expect(toolResultFromUi(rootRow, 1_700_000_000_000).content[0]).toMatchObject({
      text: body,
    });
  });

  it("two delegate rows sharing one raw provider id rebuild as two distinct execution rows", () => {
    const model = {
      api: "openai-responses",
      provider: "local",
      id: "local-model",
    } as unknown as Model<"openai-responses">;
    const second = delegateRow({
      id: "exec-2",
      toolCallId: "exec-2",
      toolArgs: { command: "pwd" },
    });
    const messages = chainRowsToMessages(
      [delegateRow(), second],
      provider,
      model,
    );
    const results = messages.filter(
      (message) => message.role === "toolResult",
    ) as Array<{ toolCallId: string }>;
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.toolCallId === RAW)).toBe(true);
  });
});

describe("execution-side translations inside the run", () => {
  it("translates the accepted TaskWait result from the raw provider id to the execution id", () => {
    const accepted: Array<{ toolCallId?: string }> = [];
    const events: AgentEventEnvelope[] = [];
    const run = new SubagentRun({
      definition: definition(),
      sessionId: "session-1",
      turnId: "turn-1",
      parentToolCallId: "root-task-1",
      task: "Do it.",
      provider,
      thinkingLevel: "off",
      systemPrompt: "system",
      tools: [],
      onEvent: (envelope) => events.push(envelope),
      onAcceptedMessage: (message) => accepted.push(message),
    }) as unknown as RunHandle & {
      handleEvent: (event: Record<string, unknown>) => void;
    };
    run.handleEvent({
      type: "tool_execution_start",
      toolCallId: RAW,
      toolName: "TaskWait",
      args: {},
    });
    run.handleEvent({
      type: "tool_execution_end",
      toolCallId: RAW,
      result: { content: [{ type: "text", text: "report" }] },
      isError: false,
    });
    // pi accepts the result into history after the batch's tool ends,
    // still naming it by the raw provider id.
    run.handleEvent({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: RAW,
        toolName: "TaskWait",
        content: [{ type: "text", text: "report" }],
        isError: false,
        timestamp: 1_700_000_000_000,
      },
    });
    const end = events
      .map((envelope) => envelope.event)
      .find((event) => event.type === "tool_end") as Extract<
      AgentEventEnvelope["event"],
      { type: "tool_end" }
    >;
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.toolCallId).toBe(end.toolCallId);
    expect(accepted[0]!.toolCallId).not.toBe(RAW);
  });

  it("resolves afterToolCall outcomes under the execution id", async () => {
    const seen: string[] = [];
    const run = new SubagentRun({
      definition: definition(),
      sessionId: "session-1",
      turnId: "turn-1",
      parentToolCallId: "root-task-1",
      task: "Do it.",
      provider,
      thinkingLevel: "off",
      systemPrompt: "system",
      tools: [],
      onEvent: () => {},
      resolveToolOutcome: (context) => {
        seen.push(context.toolCall.id);
        return undefined;
      },
    }) as unknown as {
      toolIdentity: SubagentToolIdentity;
      afterToolCall: (context: unknown) => Promise<unknown>;
    };
    await run.afterToolCall({ toolCall: { id: RAW, name: "Bash" }, args: {} });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(RAW);
    expect(run.toolIdentity.executionIdFor(RAW)).toBe(seen[0]);
    expect(run.toolIdentity.providerIdFor(seen[0]!)).toBe(RAW);
  });

  it("projects streamed preparation onto one execution id per content position", () => {
    const { run, events } = createRun();
    const handle = run as unknown as {
      prepareToolCalls: (event: unknown) => void;
    };
    const frame = (id: string, type = "toolcall_start") => ({
      type,
      contentIndex: 1,
      partial: {
        content: [
          { type: "text", text: "hi" },
          { type: "toolCall", id, name: "Bash", arguments: { command: "ls" } },
        ],
      },
    });
    handle.prepareToolCalls(frame("streamed-partial"));
    handle.prepareToolCalls(frame(RAW, "toolcall_end"));
    const prepares = events
      .map((envelope) => envelope.event)
      .filter((event) => event.type === "tool_prepare") as Array<{
      toolCallId: string;
    }>;
    expect(prepares).toHaveLength(2);
    expect(prepares[0]!.toolCallId).toBe(prepares[1]!.toolCallId);
    expect(prepares[0]!.toolCallId).not.toBe(RAW);
  });
});

describe("run construction always installs an identity", () => {
  it("every SubagentRun carries its own registry instance", () => {
    const a = createRun();
    const b = createRun();
    expect(a.run.toolIdentity).toBeDefined();
    expect(b.run.toolIdentity).toBeDefined();
    expect(a.run.toolIdentity).not.toBe(b.run.toolIdentity);
  });
});
