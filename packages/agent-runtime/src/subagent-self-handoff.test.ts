import { describe, expect, it } from "vitest";
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AgentDefinition,
  SubagentSelfHandoffSettings,
} from "@pi-desktop/shared";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

/**
 * A delegate's runtime-owned self-handoff, driven through the real run
 * object.
 *
 * These tests call the same turn boundary the agent loop calls, with only
 * the summary transport scripted: the boundary itself decides, sends one
 * isolated no-tool summary request on the current model, validates the
 * reply, and installs it — no delegate tool, no parked request message.
 * The contract — install only a validated reply, keep the dispatch header,
 * drop the absorbed segment, never concatenate generations, never clear
 * on failure — is observable here.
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

type DelegateTool = {
  name: string;
  execute: (id: string, args: unknown) => Promise<{
    isError?: boolean;
    details?: unknown;
    content: Array<{ type: string; text?: string }>;
  }>;
};

type DelegateAgent = {
  state: {
    messages: AgentMessage[];
    systemPrompt?: string;
    tools: DelegateTool[];
  };
  prepareNextTurnWithContext?: (
    turn: unknown,
    signal: AbortSignal,
  ) => Promise<{ context?: { messages: AgentMessage[] } } | undefined>;
};

type HandoffStateView = {
  handoffs: number;
  failures: number;
  noProgress: number;
  toolCalls: number;
  turns: number;
  unanswered: number;
  requested: boolean;
};

function createRun(
  selfHandoff?: SubagentSelfHandoffSettings,
  overrides: Partial<SubagentRunOptions> = {},
) {
  const events: Array<{ event: { type: string } }> = [];
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-1",
    turnId: "turn-1",
    parentToolCallId: "task-1",
    task: TASK,
    provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools: [],
    onEvent: (envelope) => events.push(envelope as { event: { type: string } }),
    ...(selfHandoff ? { selfHandoff } : {}),
    // Storage-less harness: installs are in-memory only, declared explicitly.
    handoffPersistence: "ephemeral",
    ...overrides,
  });
  return {
    run,
    agent: (run as unknown as { agent: DelegateAgent }).agent,
    events,
    handoffState: (run as unknown as { handoffState: HandoffStateView })
      .handoffState,
  };
}

type Harness = ReturnType<typeof createRun>;

function seed(agent: DelegateAgent, extra: AgentMessage[] = []): void {
  agent.state.messages = [
    { role: "system", content: "You are the explorer subagent.", timestamp: 0 },
    { role: "user", content: TASK, timestamp: 1 },
    ...extra,
  ];
}

function boundary(agent: DelegateAgent) {
  return agent.prepareNextTurnWithContext!(
    { toolResults: [] },
    new AbortController().signal,
  );
}

function assistantReply(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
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
    stopReason,
    timestamp: Date.now(),
  } as AssistantMessage;
}

type SummaryCall = { modelId: string; tools: unknown; prompt: string };

/**
 * Script the summary transport: each reply is consumed in order (an Error
 * is thrown, as a transport failure would be). Installed through the run's
 * models factory seam, so the boundary builds its requests exactly as
 * production does — only the wire is fake.
 */
function scriptSummary(run: SubagentRun, replies: Array<AssistantMessage | Error>) {
  const calls: SummaryCall[] = [];
  const queue = [...replies];
  const models = {
    completeSimple: async (
      model: Model<Api>,
      context: Context,
    ): Promise<AssistantMessage> => {
      calls.push({
        modelId: model.id,
        tools: context.tools,
        prompt: JSON.stringify(context.messages ?? []),
      });
      const next = queue.shift();
      if (!next) throw new Error("no scripted summary reply");
      if (next instanceof Error) throw next;
      return next;
    },
  } as unknown as Models;
  (run as unknown as { handoffModelsFactory?: () => Models }).handoffModelsFactory =
    () => models;
  return calls;
}

/** Drive the run's own tool-call counter through the real event path. */
function recordToolCalls(harness: Harness, count: number): void {
  const handleEvent = (harness.run as unknown as {
    handleEvent: (event: unknown) => void;
  }).handleEvent.bind(harness.run);
  for (let index = 0; index < count; index += 1) {
    handleEvent({
      type: "tool_execution_start",
      toolCallId: `child-call-${index}`,
      toolName: "Read",
      args: {},
    });
  }
}

/**
 * A handoff summary as the summary model writes it: its own order, its own
 * formatting, and no field names the runtime ever asked for.
 */
const HANDOFF = [
  "Located the permission dialog in apps/desktop/src/components/PermissionDialog.tsx; it is mounted from the settings layout.",
  "Decision: the dialog's public props stay as they are.",
  "",
  "- pnpm lint — pass",
  "- Next: add apps/desktop/test/permission-dialog.test.mjs for the regression.",
].join("\n");

/** A second, deliberately different continuation for generation two. */
const SECOND_HANDOFF =
  "Second generation work: the regression test is written.\n\nNext: finish with the second generation.";

function messageText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

function text(messages: readonly AgentMessage[]): string {
  return messages.map(messageText).join("\n");
}

describe("SubagentRun runtime-owned self-handoff", () => {
  it("attaches no handoff tool, enabled or not", () => {
    const off = createRun();
    expect(off.agent.state.tools).toHaveLength(0);
    const enabled = createRun({ kind: "tool-calls", value: 5 });
    expect(enabled.agent.state.tools).toHaveLength(0);
  });

  it("installs a validated summary at the crossing boundary, keeping the dispatch header", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    const calls = scriptSummary(harness.run, [assistantReply(HANDOFF)]);
    seed(harness.agent);
    recordToolCalls(harness, 1);

    const update = await boundary(harness.agent);
    const messages = harness.agent.state.messages;

    // One isolated no-tool summary request on the current model, carrying
    // the segment being summarized.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.modelId).toBe("local-model");
    expect(calls[0]?.tools).toBeUndefined();
    expect(calls[0]?.prompt).toContain(TASK);

    expect(harness.handoffState.handoffs).toBe(1);
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "user",
    ]);
    // Dispatch header kept verbatim — not summarized, not regenerated.
    expect((messages[1] as { content: string }).content).toBe(TASK);
    const installed = messageText(messages[2]!);
    expect(installed).toContain("[Delegated-task handoff 1]");
    expect(installed).toContain(HANDOFF);
    expect(text(messages)).toContain(TASK);
    // The loop still gets its own array (D620).
    expect(update?.context?.messages).not.toBe(messages);
    expect((update?.context?.messages[1] as { content: string }).content).toBe(
      TASK,
    );
    // Boundary bookkeeping settled by the install; no request ever parked.
    expect(harness.handoffState.requested).toBe(false);
    expect(harness.handoffState.unanswered).toBe(0);
    // The context handed to the loop for the next request carries the
    // install verbatim and never a parked request marker.
    expect(update?.context?.messages).toBeDefined();
    expect(text(update!.context!.messages)).toContain(HANDOFF);
    expect(text(update!.context!.messages)).not.toContain(
      "[Context handoff required]",
    );
    expect(text(messages)).not.toContain("[Context handoff required]");
  });

  it("replaces the previous handoff instead of concatenating generations", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    scriptSummary(harness.run, [
      assistantReply(HANDOFF),
      assistantReply(SECOND_HANDOFF),
    ]);
    seed(harness.agent);
    recordToolCalls(harness, 1);
    await boundary(harness.agent);

    // Second segment: another tool call crosses the threshold again.
    recordToolCalls(harness, 1);
    await boundary(harness.agent);

    const messages = harness.agent.state.messages;
    expect(harness.handoffState.handoffs).toBe(2);
    // Header + exactly one summary: generation one is absorbed, not stacked.
    expect(messages).toHaveLength(3);
    expect((messages[1] as { content: string }).content).toBe(TASK);
    const summary = messageText(messages[2]!);
    expect(summary).toContain("[Delegated-task handoff 2]");
    expect(summary).toContain("Second generation work");
    expect(summary).not.toContain("Located the dialog");
  });

  it("rolls the context over more than eight times without an artificial cap", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    scriptSummary(
      harness.run,
      Array.from({ length: 12 }, (_, index) =>
        assistantReply(
          `Generation ${index + 1} state.\n\nNext: continue generation ${index + 1}.`,
        ),
      ),
    );
    seed(harness.agent);
    for (let generation = 1; generation <= 12; generation += 1) {
      recordToolCalls(harness, 1);
      await boundary(harness.agent);
      // Every generation replaced the previous one; nothing accumulated.
      expect(harness.agent.state.messages).toHaveLength(3);
      expect(messageText(harness.agent.state.messages[2]!)).toContain(
        `[Delegated-task handoff ${generation}]`,
      );
    }
    expect(harness.handoffState.handoffs).toBe(12);
    // A failed-streak counter never inherits a spent budget from a segment
    // that ended in a successful rollover.
    expect(harness.handoffState.failures).toBe(0);
    expect(harness.handoffState.unanswered).toBe(0);
  });

  it("retries an unusable reply within the boundary, then installs a valid one", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    const calls = scriptSummary(harness.run, [
      assistantReply("   "),
      assistantReply(HANDOFF),
    ]);
    seed(harness.agent);
    recordToolCalls(harness, 1);

    await boundary(harness.agent);

    expect(calls).toHaveLength(2);
    expect(harness.handoffState.handoffs).toBe(1);
    expect(harness.handoffState.failures).toBe(0);
    expect(messageText(harness.agent.state.messages[2]!)).toContain(HANDOFF);
  });

  it("keeps the history when every reply is unusable, and charges the failure budget once per attempt", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    const calls = scriptSummary(harness.run, [
      assistantReply("   "),
      assistantReply("cut off", "length"),
      assistantReply(""),
    ]);
    seed(harness.agent);
    recordToolCalls(harness, 1);
    const before = [...harness.agent.state.messages];

    await boundary(harness.agent);

    // The helper's bounded raw retries each charge the shared budget.
    expect(calls).toHaveLength(3);
    // The shared helper charges the failure budget once per logical
    // boundary, not per raw retry (raw retries stay inside the boundary).
    expect(harness.handoffState.failures).toBe(1);
    expect(harness.handoffState.handoffs).toBe(0);
    expect(harness.handoffState.requested).toBe(false);
    expect(harness.agent.state.messages).toEqual(before);

    // The budget is spent: later boundaries send nothing more.
    recordToolCalls(harness, 1);
    await boundary(harness.agent);
    expect(calls).toHaveLength(3);
    expect(harness.agent.state.messages).toEqual(before);
  });

  it("stays inert below the threshold and when the trigger is off", async () => {
    const unasked = createRun({ kind: "tool-calls", value: 5 });
    const unaskedCalls = scriptSummary(unasked.run, [assistantReply(HANDOFF)]);
    seed(unasked.agent);
    const update = await boundary(unasked.agent);
    expect(update).toBeUndefined();
    expect(unaskedCalls).toHaveLength(0);
    expect(unasked.handoffState.handoffs).toBe(0);
    expect(unasked.agent.state.messages).toHaveLength(2);

    const off = createRun();
    const offCalls = scriptSummary(off.run, [assistantReply(HANDOFF)]);
    seed(off.agent);
    const offUpdate = await boundary(off.agent);
    expect(offUpdate).toBeUndefined();
    expect(offCalls).toHaveLength(0);
    expect(off.agent.state.messages).toHaveLength(2);
    // No update means the loop's next request carries the unchanged
    // messages verbatim: nothing injected, nothing parked.
    expect(text(off.agent.state.messages)).toContain(TASK);
    expect(text(off.agent.state.messages)).not.toContain(
      "[Context handoff required]",
    );
  });

  it("does not settle the run or end the parent's turn on a handoff", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    scriptSummary(harness.run, [assistantReply(HANDOFF)]);
    seed(harness.agent);
    recordToolCalls(harness, 1);
    await boundary(harness.agent);

    expect(harness.run.isSettled()).toBe(false);
    expect(harness.events.some((envelope) => envelope.event.type === "agent_end")).toBe(
      false,
    );
    expect(harness.events.some((envelope) => envelope.event.type === "turn_start")).toBe(
      false,
    );
  });

  it("keeps the run's cumulative tool-call metric while resetting the segment", async () => {
    const harness = createRun({ kind: "tool-calls", value: 1 });
    scriptSummary(harness.run, [assistantReply(HANDOFF)]);
    seed(harness.agent);
    recordToolCalls(harness, 1);
    await boundary(harness.agent);

    expect(harness.handoffState.toolCalls).toBe(0);
    expect(harness.run.progress().toolCalls).toBe(1);
  });

  it("measures occupancy from the request, not from cumulative spend", async () => {
    const spent = createRun({ kind: "context-tokens", value: 20_000 });
    const spentCalls = scriptSummary(spent.run, [assistantReply(HANDOFF)]);
    seed(spent.agent);
    // Billed spend alone must never drive the trigger.
    (spent.run as unknown as {
      recordUsage: (usage: unknown) => void;
    }).recordUsage({
      inputTokens: 900_000,
      outputTokens: 5,
      totalTokens: 900_005,
    });
    expect(spent.run.progress().usage?.totalTokens).toBe(900_005);
    expect(await boundary(spent.agent)).toBeUndefined();
    expect(spentCalls).toHaveLength(0);
    expect(spent.handoffState.handoffs).toBe(0);

    // The provider-visible system prompt and tool schemas are part of the
    // request, so they count toward the trigger even when the transcript is tiny.
    const heavy = createRun({ kind: "context-tokens", value: 1_000 });
    const heavyCalls = scriptSummary(heavy.run, [assistantReply(HANDOFF)]);
    seed(heavy.agent, [{ role: "system", content: "rule ".repeat(1_200), timestamp: 0 }]);
    heavy.agent.state.tools = [
      {
        name: "Big",
        label: "Big",
        description: "t".repeat(4_000),
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [], details: {} }),
      },
    ] as never;
    await boundary(heavy.agent);
    expect(heavyCalls).toHaveLength(1);
    expect(heavy.handoffState.handoffs).toBe(1);
  });

  it("never re-asks immediately when the dispatch header alone exceeds the threshold", async () => {
    const harness = createRun({ kind: "context-tokens", value: 1_000 });
    const calls = scriptSummary(harness.run, [
      assistantReply(HANDOFF),
      assistantReply(SECOND_HANDOFF),
    ]);
    // A dispatch brief larger than the whole budget: keeping it verbatim is a
    // requirement, so the rollover can never clear the trigger.
    harness.agent.state.messages = [
      { role: "system", content: "You are the explorer subagent.", timestamp: 0 },
      { role: "user", content: "rule ".repeat(1_400), timestamp: 1 },
    ];

    await boundary(harness.agent);
    expect(calls).toHaveLength(1);
    expect(harness.handoffState.handoffs).toBe(1);
    // The header still exceeds the threshold, so the rollover made no progress.
    expect(harness.handoffState.noProgress).toBe(1);

    // No work happened: no second attempt, and no second rollover.
    expect(await boundary(harness.agent)).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(harness.handoffState.handoffs).toBe(1);

    // Real work rearms it once.
    recordToolCalls(harness, 2);
    await boundary(harness.agent);
    expect(calls).toHaveLength(2);
    expect(harness.handoffState.handoffs).toBe(2);
  });
});
