import { describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentDefinition } from "@pi-desktop/shared";
import { buildDelegationHandoffSnapshot } from "./delegation-handoff-snapshot.js";
import type { SupersessionChain } from "./delegation-report-supersession.js";
import type { DelegationRecord } from "./runtime.js";
import { renderMainHandoffSummary } from "./subagent-handoff.js";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import type { RuntimeHandoffAttemptInput } from "./runtime-handoff.js";
import {
  assistantMessage,
  createHarness,
  historyRows,
  textReply,
} from "./main-handoff-test-fixture.js";

/** Real tool work between main prompts: rearms a no-progress handoff boundary. */
function bashReply(id: string, text: string) {
  return assistantMessage({
    content: [
      { type: "text", text },
      { type: "toolCall", id, name: "Bash", arguments: { command: "true" } },
    ],
    stopReason: "toolUse",
  });
}

/**
 * The isolated automatic-handoff summary request may carry a read-only
 * snapshot of the caller's direct-child delegations: running ones plus
 * settled ones whose report is still awaiting collection. Nothing else
 * may ride along — no full brief, no report body, no recovered-only or
 * historical wrong-owner/wrong-turn rows, and building the snapshot
 * must never mutate or consume a delegation record.
 */

let seq = 0;

function record(partial: Partial<DelegationRecord> = {}): DelegationRecord {
  seq += 1;
  const delegationId = partial.delegationId ?? `d-${seq}`;
  return {
    delegationId,
    parentToolCallId: `tc-${delegationId}`,
    agentName: "explore",
    agentId: "explore",
    modelId: "local-model",
    thinkingLevel: "off",
    status: "running",
    startedAt: seq,
    completion: Promise.resolve(),
    resolveCompletion: () => undefined,
    abort: () => undefined,
    stopRequested: false,
    turns: 0,
    toolCalls: 0,
    wake: { toolCallsWatermark: 0, contextTokensWatermark: 0, lastProgressAt: 0 },
    lastActivityAt: seq,
    startedEpoch: 3,
    parentTurnId: "turn-1",
    reportDelivered: false,
    delegateSessionId: `chain-${delegationId}`,
    ...partial,
  } as DelegationRecord;
}

function settled(partial: Partial<DelegationRecord> = {}): DelegationRecord {
  return record({
    status: "completed",
    result: {
      agentName: "explore",
      modelId: "local-model",
      thinkingLevel: "off",
      status: "completed",
      report: "the settled report body",
      turns: 1,
      toolCalls: 2,
    } as DelegationRecord["result"],
    ...partial,
  });
}

function lookupFor(chains: Array<{ delegateSessionId: string; delegationIds: string[] }>) {
  const byId = new Map<string, SupersessionChain>();
  for (const chain of chains) {
    for (const id of chain.delegationIds) byId.set(id, chain);
  }
  return (delegationId: string) => byId.get(delegationId);
}

const noChain = () => undefined;

function withDescription(rec: DelegationRecord, description: unknown): DelegationRecord {
  return {
    ...rec,
    taskMessage: {
      id: `row-${rec.delegationId}`,
      role: "tool",
      toolName: "Task",
      content: "",
      createdAt: "2026-01-01T00:00:00Z",
      status: "complete",
      toolCallId: rec.parentToolCallId,
      toolArgs: { description, task: "FULL BRIEF TEXT MUST NOT LEAK" },
    },
  } as DelegationRecord;
}

describe("root-scope delegation handoff snapshot", () => {
  it("includes running and eligible settled current-turn entries, mapped to agent/id/status", () => {
    const running = record({ delegationId: "run-1", agentName: "scout" });
    const done = settled({ delegationId: "done-1", agentName: "fixer" });
    const stopped = settled({
      delegationId: "stop-1",
      status: "stopped",
      result: {
        agentName: "explore",
        modelId: "local-model",
        thinkingLevel: "off",
        status: "stopped",
        report: "stopped because asked",
        turns: 1,
        toolCalls: 0,
      } as unknown as DelegationRecord["result"],
    });
    const snapshot = buildDelegationHandoffSnapshot({
      records: [running, done, stopped],
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain: noChain,
    });
    expect(snapshot).toEqual([
      { agent: "scout", id: "run-1", status: "running" },
      { agent: "fixer", id: "done-1", status: "completed" },
      { agent: "explore", id: "stop-1", status: "stopped" },
    ]);
  });

  it("excludes wrong-turn, wrong-epoch, nested-owned, delivered, claimed, superseded and blank-report rows", () => {
    const rows = [
      record({ delegationId: "keep" }),
      record({ delegationId: "wrong-turn", parentTurnId: "turn-0" }),
      record({ delegationId: "wrong-epoch", startedEpoch: 2 }),
      record({ delegationId: "nested", parentChainId: "chain-other", parentDelegationId: "d-x" }),
      settled({ delegationId: "delivered-parent", deliveredToParent: true }),
      settled({ delegationId: "claimed", childReportClaimed: true }),
      settled({ delegationId: "superseded", reportSupersededBy: "d-newer" }),
      settled({ delegationId: "program-delivered", reportDelivered: true }),
      settled({
        delegationId: "blank-report",
        result: {
          agentName: "explore",
          modelId: "local-model",
          thinkingLevel: "off",
          status: "failed",
          report: "   ",
          turns: 0,
          toolCalls: 0,
        } as DelegationRecord["result"],
      }),
      settled({
        delegationId: "absent-report",
        result: undefined,
      }),
    ];
    const snapshot = buildDelegationHandoffSnapshot({
      records: rows,
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain: noChain,
    });
    expect(snapshot.map((entry) => entry.id)).toEqual(["keep"]);
  });

  it("never leaks the full brief or the report body, and only an actual short description is carried", () => {
    const described = withDescription(
      record({ delegationId: "desc-1" }),
      "  check the dialog wiring  ",
    );
    const noDesc = withDescription(record({ delegationId: "desc-2" }), undefined);
    const longDesc = withDescription(
      record({ delegationId: "desc-3" }),
      "x".repeat(10_000),
    );
    const numericDesc = withDescription(record({ delegationId: "desc-4" }), 42);
    const settledWithReport = withDescription(
      settled({ delegationId: "desc-5" }),
      "short label",
    );
    const snapshot = buildDelegationHandoffSnapshot({
      records: [described, noDesc, longDesc, numericDesc, settledWithReport],
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain: noChain,
    });
    expect(snapshot).toEqual([
      { agent: "explore", id: "desc-1", status: "running", description: "check the dialog wiring" },
      { agent: "explore", id: "desc-2", status: "running" },
      { agent: "explore", id: "desc-3", status: "running" },
      { agent: "explore", id: "desc-4", status: "running" },
      { agent: "explore", id: "desc-5", status: "completed", description: "short label" },
    ]);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("FULL BRIEF TEXT MUST NOT LEAK");
    expect(serialized).not.toContain("the settled report body");
    expect(serialized).not.toContain("x".repeat(500));
  });

  it("keeps only the newest per resumed chain (stale ancestors never leak)", () => {
    const ancestor = settled({ delegationId: "chain-a-old", delegateSessionId: "chain-a" });
    const descendant = settled({
      delegationId: "chain-a-new",
      delegateSessionId: "chain-a",
      resumedFrom: "chain-a-old",
    });
    const lookupChain = lookupFor([
      { delegateSessionId: "chain-a", delegationIds: ["chain-a-old", "chain-a-new"] },
    ]);
    const both = buildDelegationHandoffSnapshot({
      records: [ancestor, descendant],
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain,
    });
    expect(both.map((entry) => entry.id)).toEqual(["chain-a-new"]);

    // A newer still-running run hides its settled ancestor too.
    const runningDescendant = record({
      delegationId: "chain-a-run",
      delegateSessionId: "chain-a",
      resumedFrom: "chain-a-old",
    });
    const lookupChain2 = lookupFor([
      { delegateSessionId: "chain-a", delegationIds: ["chain-a-old", "chain-a-run"] },
    ]);
    const withRunning = buildDelegationHandoffSnapshot({
      records: [ancestor, runningDescendant],
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain: lookupChain2,
    });
    expect(withRunning.map((entry) => entry.id)).toEqual(["chain-a-run"]);
  });

  it("does not mutate records and returns an empty snapshot when nothing is eligible", () => {
    const rows = [record({ delegationId: "keep" }), settled({ delegationId: "done" })];
    const before = JSON.stringify(rows, (_key, value) =>
      value instanceof Promise ? "[promise]" : value,
    );
    const snapshot = buildDelegationHandoffSnapshot({
      records: rows,
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain: noChain,
    });
    expect(snapshot).toHaveLength(2);
    const after = JSON.stringify(rows, (_key, value) =>
      value instanceof Promise ? "[promise]" : value,
    );
    expect(after).toBe(before);

    const empty = buildDelegationHandoffSnapshot({
      records: [record({ delegationId: "other-turn", parentTurnId: "turn-9" })],
      rootTurnId: "turn-1",
      rootTurnEpoch: 3,
      lookupChain: noChain,
    });
    expect(empty).toEqual([]);
  });
});

describe("nested (delegating subagent) scope uses the same direct-child rule", () => {
  it("includes only the caller's own direct children, running or awaiting collection", () => {
    const caller = record({ delegationId: "caller-1", delegateSessionId: "chain-caller" });
    const mineRunning = record({
      delegationId: "child-run",
      parentChainId: "chain-caller",
      parentDelegationId: "caller-1",
      parentTurnId: "turn-other",
      startedEpoch: 99,
    });
    const mineSettled = settled({
      delegationId: "child-done",
      parentChainId: "chain-caller",
      parentDelegationId: "caller-1",
    });
    const mineDelivered = settled({
      delegationId: "child-delivered",
      parentChainId: "chain-caller",
      deliveredToParent: true,
    });
    const rootOwned = record({ delegationId: "root-child" });
    const grandchild = record({
      delegationId: "grandchild",
      parentChainId: "chain-child-run",
      parentDelegationId: "child-run",
    });
    const siblingChild = record({
      delegationId: "sibling-child",
      parentChainId: "chain-sibling",
      parentDelegationId: "sibling-1",
    });
    const snapshot = buildDelegationHandoffSnapshot({
      records: [caller, mineRunning, mineSettled, mineDelivered, rootOwned, grandchild, siblingChild],
      caller,
      lookupChain: noChain,
    });
    expect(snapshot.map((entry) => entry.id)).toEqual(["child-run", "child-done"]);
  });
});

describe("main handoff framework wording", () => {
  it("never claims every started delegation is still running", () => {
    const rendered = renderMainHandoffSummary({
      payload: { text: "HANDOFF BODY" },
      generation: 2,
    });
    expect(rendered).not.toContain("are still running");
    expect(rendered).not.toContain("still running");
    expect(rendered).toContain("[main-session handoff 2]");
    expect(rendered).toContain("HANDOFF BODY");
  });
});

// --- SubagentRun wiring: fresh callback per boundary, prompt capture ---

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
    description: "Search the workspace and report findings.",
    tools: ["Read"],
    prompt: "Find the answer and report it.",
    scope: "builtin",
  };
}

function reply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

describe("SubagentRun handoff delegation snapshot wiring", () => {
  it("calls the callback fresh at each boundary, forwards non-empty snapshots to the isolated request, and omits empty ones", async () => {
    let snapshot: ReturnType<NonNullable<SubagentRunOptions["handoffDelegationSnapshot"]>> = [
      { agent: "scout", id: "task-live-1", status: "running", description: "scout the tests" },
    ];
    const callback = vi.fn(() => snapshot);
    const run = new SubagentRun({
      definition: definition(),
      sessionId: "session-snapshot",
      turnId: "turn-1",
      parentToolCallId: "task-parent",
      task: "Parent task body.",
      provider,
      thinkingLevel: "off",
      systemPrompt: "You are the explorer subagent.",
      tools: [],
      selfHandoff: { kind: "tool-calls", value: 1 },
      handoffPersistence: "ephemeral",
      handoffDelegationSnapshot: callback,
      onEvent: () => undefined,
    });
    const agent = (
      run as unknown as {
        agent: {
          state: { messages: AgentMessage[]; model: Model<Api> };
          prepareNextTurnWithContext?: (
            turn: unknown,
            signal: AbortSignal,
          ) => Promise<unknown>;
        };
        handleEvent: (e: unknown) => void;
      }
    ).agent;
    agent.state.messages = [
      { role: "system", content: "You are the explorer subagent.", timestamp: 0 },
      { role: "user", content: "Parent task body.", timestamp: 1 },
    ];

    const capturedInputs: RuntimeHandoffAttemptInput[] = [];
    const capturedPrompts: string[] = [];
    const runner = (
      run as unknown as {
        handoffRunner: { attemptHandoff: (i: RuntimeHandoffAttemptInput) => Promise<unknown> };
      }
    ).handoffRunner;
    const originalAttempt = runner.attemptHandoff.bind(runner);
    runner.attemptHandoff = async (input: RuntimeHandoffAttemptInput) => {
      capturedInputs.push(input);
      return originalAttempt(input);
    };
    const models = {
      completeSimple: async (_model: Model<Api>, context: Context) => {
        const parts: string[] = [];
        for (const m of context.messages ?? []) {
          const content = (m as { content?: unknown }).content;
          if (!Array.isArray(content)) continue;
          for (const b of content as Array<Record<string, unknown>>) {
            if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
          }
        }
        capturedPrompts.push(parts.join("\n"));
        return reply("handoff body one");
      },
    } as unknown as Models;
    (run as unknown as { handoffModelsFactory?: () => Models }).handoffModelsFactory = () => models;

    const boundary = () =>
      agent.prepareNextTurnWithContext!({ toolResults: [] }, new AbortController().signal);
    const recordToolCall = (id: string) =>
      (run as unknown as { handleEvent: (e: unknown) => void }).handleEvent({
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "Read",
        args: {},
      });

    recordToolCall("c-1");
    await boundary();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0]!.delegationSnapshot).toEqual([
      { agent: "scout", id: "task-live-1", status: "running", description: "scout the tests" },
    ]);
    expect(capturedPrompts.join("\n")).toContain("task-live-1");

    // A later boundary re-reads the callback: the facts have moved on.
    snapshot = [];
    recordToolCall("c-2");
    await boundary();
    expect(callback).toHaveBeenCalledTimes(2);
    expect(capturedInputs).toHaveLength(2);
    expect(capturedInputs[1]!.delegationSnapshot).toBeUndefined();
  });
});

describe("main-session handoff delegation snapshot wiring", () => {
  it("captures live direct-child facts from the real runtime into the isolated summary request and refreshes them at the next consecutive boundary", async () => {
    const h = createHarness({
      messages: historyRows(),
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        textReply("continued answer one"),
        // Prompt 2: real tool work rearms the boundary for a second send.
        bashReply("call-snap-w1", "working one"),
        bashReply("call-snap-w2", "working two"),
        textReply("continued answer two"),
      ],
      summaryReplies: [textReply("HANDOFF PROSE SNAPSHOT"), textReply("HANDOFF PROSE SNAPSHOT TWO")],
    });
    const internals = h.runtime as unknown as {
      delegations: Map<string, DelegationRecord>;
      turnEpoch: number;
      mainHandoffRunner: { attemptHandoff: (i: RuntimeHandoffAttemptInput) => Promise<unknown> };
    };
    const live = record({
      delegationId: "task-main-live",
      agentName: "scout",
      parentTurnId: "turn-snap",
      // prompt() increments the turn epoch as the new turn starts.
      startedEpoch: internals.turnEpoch + 1,
    });
    internals.delegations.set(live.delegationId, withDescription(live, "main scout") as DelegationRecord);
    const captured: RuntimeHandoffAttemptInput[] = [];
    const runner = internals.mainHandoffRunner;
    const originalAttempt = runner.attemptHandoff.bind(runner);
    runner.attemptHandoff = async (input: RuntimeHandoffAttemptInput) => {
      captured.push(input);
      // Remove the fake live records so post-handoff idle handling does
      // not try to deliver hand-built records.
      for (const id of [...internals.delegations.keys()]) internals.delegations.delete(id);
      return originalAttempt(input);
    };

    await h.runtime.prompt("continue please", "u-snap1", "turn-snap");

    expect(captured).toHaveLength(1);
    expect(captured[0]!.delegationSnapshot).toEqual([
      { agent: "scout", id: "task-main-live", status: "running", description: "main scout" },
    ]);
    const promptText = h.summaryRequests.map((r) => r.texts.join("\n")).join("\n");
    expect(promptText).toContain("task-main-live");

    // The installed framework must not carry snapshot facts: the
    // snapshot lives only in the isolated request, never in the
    // rebuilt context the future self reads.
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(continued).toContain("HANDOFF PROSE SNAPSHOT");
    expect(continued).not.toContain("task-main-live");
    expect(continued).not.toContain("are still running");

    // Consecutive boundary: delegation facts have moved on (a settled
    // fixer row for this turn, not the stale running scout). The second
    // attempt must re-read live records, not reuse the first snapshot.
    const refreshed = settled({
      delegationId: "task-main-done",
      agentName: "fixer",
      parentTurnId: "turn-snap2",
      startedEpoch: internals.turnEpoch + 1,
    });
    internals.delegations.set(
      refreshed.delegationId,
      withDescription(refreshed, "fix the tests") as DelegationRecord,
    );
    const summaryAfterFirst = h.summaryRequests.length;
    await h.runtime.prompt("keep working", "u-snap2", "turn-snap2");

    expect(captured).toHaveLength(2);
    expect(captured[1]!.delegationSnapshot).toEqual([
      { agent: "fixer", id: "task-main-done", status: "completed", description: "fix the tests" },
    ]);
    const secondPromptText = h.summaryRequests
      .slice(summaryAfterFirst)
      .map((r) => r.texts.join("\n"))
      .join("\n");
    expect(secondPromptText).toContain("task-main-done");
    expect(secondPromptText).not.toContain("task-main-live");
    const continuedTwo = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(continuedTwo).toContain("HANDOFF PROSE SNAPSHOT TWO");
    expect(continuedTwo).not.toContain("task-main-done");
    expect(continuedTwo).not.toContain("task-main-live");
    expect(continuedTwo).not.toContain("are still running");
    await h.runtime.dispose();
  });

  it("omits delegationSnapshot entirely when no live direct-child delegation exists", async () => {
    const h = createHarness({
      messages: historyRows(),
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE EMPTY")],
    });
    const internals = h.runtime as unknown as {
      mainHandoffRunner: { attemptHandoff: (i: RuntimeHandoffAttemptInput) => Promise<unknown> };
    };
    const captured: RuntimeHandoffAttemptInput[] = [];
    const runner = internals.mainHandoffRunner;
    const originalAttempt = runner.attemptHandoff.bind(runner);
    runner.attemptHandoff = async (input: RuntimeHandoffAttemptInput) => {
      captured.push(input);
      return originalAttempt(input);
    };

    await h.runtime.prompt("continue please", "u-snap-empty", "turn-snap-empty");

    expect(captured).toHaveLength(1);
    expect(captured[0]!.delegationSnapshot).toBeUndefined();
    expect(h.summaryRequests).toHaveLength(1);
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(continued).toContain("HANDOFF PROSE EMPTY");
    expect(continued).not.toContain("are still running");
    await h.runtime.dispose();
  });
});
