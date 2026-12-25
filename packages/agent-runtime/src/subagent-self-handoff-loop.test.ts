/**
 * Runtime-owned self-handoff through the real agent loop.
 *
 * Everything below the external provider boundary is production code: the same
 * `SubagentRun.run()` entry, the real pi agent loop, real tool execution, and
 * the real `prepareNextTurnWithContext` boundary, at which the runtime itself
 * sends one isolated no-tool summary request on the delegate's current model
 * and installs the validated reply. Only the two provider transports (the
 * loop's stream and the summary request's `Models` collection) are
 * deterministically scripted, so what these tests observe is the request the
 * delegate would actually send — including the continuation after a rollover
 * — and the summary requests the boundary sent to replace it. There is no
 * handoff tool and no parked ask to observe: the delegate never sees a
 * `[Context handoff required]` instruction.
 */
import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentDefinition } from "@pi-desktop/shared";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { Api, Context, Model, Models } from "@earendil-works/pi-ai";
import type { RuntimeProviderConfig } from "./provider-binding.js";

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

const TASK = "Find where the permission dialog is rendered and report the path.";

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

type LlmMessage = { role: string; content: unknown; toolCallId?: string };

function textOf(message: LlmMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const entry = block as { type?: string; text?: string; name?: string };
      if (typeof entry.text === "string") return entry.text;
      return entry.name ?? "";
    })
    .join("\n");
}

function requestText(messages: readonly LlmMessage[]): string {
  return messages.map(textOf).join("\n---\n");
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Image block payloads a request actually carries, in order. */
function imageData(messages: readonly LlmMessage[]): string[] {
  const found: string[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const entry = block as { type?: string; data?: string };
      if (entry.type === "image" && typeof entry.data === "string") {
        found.push(entry.data);
      }
    }
  }
  return found;
}

function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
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
    ...extra,
  };
}

function readTool(calls: string[]): AgentTool {
  return {
    name: "Read",
    label: "Read",
    description: "Read one file.",
    parameters: Type.Object({ path: Type.String() }),
    execute: async (toolCallId: string) => {
      calls.push(toolCallId);
      return {
        content: [{ type: "text" as const, text: `contents of ${toolCallId}` }],
        details: {},
      };
    },
  };
}

/**
 * A handoff written the way a delegate writes one: its own ordering and
 * formatting in a single free-form text, not a set of runtime-named fields.
 */
const SUBMITTABLE = {
  handoff: [
    "Located the dialog in the settings layout; it is mounted from apps/desktop/src/components/PermissionDialog.tsx.",
    "Constraint: the dialog's public props stay unchanged.",
    "",
    "- pnpm lint — pass",
    "- Next: add apps/desktop/test/permission-dialog.test.mjs",
  ].join("\n"),
};

const HANDOFF_BODY = SUBMITTABLE.handoff;
const SECOND_HANDOFF_BODY =
  "Second generation: the regression test is written.\n\nNext: finish with the second generation.";

type SummaryCall = { modelId: string; tools: unknown; prompt: string };

/**
 * Script the summary transport the boundary uses: each reply is consumed in
 * order (an Error is thrown, as a transport failure would be). Installed
 * through the run's models factory seam, so the boundary builds its requests
 * exactly as production does — only the wire is fake.
 */
function scriptSummary(
  run: SubagentRun,
  replies: Array<AssistantMessage | Error>,
) {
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

type ScriptedReply =
  | { kind: "tools"; calls: ToolCall[] }
  | { kind: "truncated"; calls: ToolCall[] }
  | { kind: "text"; text: string }
  | { kind: "failure"; errorMessage: string }
  | { kind: "abort"; abort: () => void };

/**
 * A deterministic provider: it answers the Nth request with the Nth scripted
 * reply and records every request exactly as the loop built it.
 */
function scriptedProvider(
  script: ScriptedReply[],
  requests: LlmMessage[][],
  /**
   * Called with the index of each request as it is built, before its scripted
   * reply. This is where a live user steer lands: text the user sends while
   * that turn runs is queued on the child loop and handed to the delegate at
   * the next boundary.
   */
  onRequest?: (round: number) => void,
) {
  let round = 0;
  return (_model: unknown, context: { messages: LlmMessage[] }) => {
    requests.push(context.messages.map((message) => ({ ...message })));
    const requestIndex = round;
    const reply = script[round] ?? { kind: "text" as const, text: "done" };
    round += 1;
    onRequest?.(requestIndex);
    const stream = createAssistantMessageEventStream();
    if (reply.kind === "abort") {
      reply.abort();
      const message = assistantMessage([], "aborted");
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "aborted", error: message });
        stream.end(message);
      });
      return stream;
    }
    if (reply.kind === "failure") {
      const message = assistantMessage([], "error", {
        errorMessage: reply.errorMessage,
      });
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "error", error: message });
        stream.end(message);
      });
      return stream;
    }
    const message =
      reply.kind === "tools"
        ? assistantMessage(reply.calls, "toolUse")
        : reply.kind === "truncated"
          ? assistantMessage(reply.calls, "length")
          : assistantMessage([{ type: "text", text: reply.text }], "stop");
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({
        type: "done",
        reason:
          reply.kind === "tools" ? "toolUse" : reply.kind === "truncated" ? "length" : "stop",
        message,
      });
      stream.end(message);
    });
    return stream;
  };
}

function createRun(
  selfHandoff: SubagentRunOptions["selfHandoff"],
  tools: AgentTool[],
  signal?: AbortSignal,
  /** Overrides the dispatch text, as a continuation's own input does. */
  task?: string,
): {
  run: SubagentRun;
  agent: { state: { messages: AgentMessage[] }; streamFunction: unknown };
  events: Array<{ event: { type: string } }>;
} {
  const events: Array<{ event: { type: string } }> = [];
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-loop",
    turnId: "turn-loop",
    parentToolCallId: "task-loop",
    task: task ?? TASK,
    provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools,
    selfHandoff,
    // Storage-less harness: installs are in-memory only, declared explicitly.
    handoffPersistence: "ephemeral",
    ...(signal ? { signal } : {}),
    onEvent: (envelope) => events.push(envelope as { event: { type: string } }),
  });
  const agent = (run as unknown as { agent: { state: { messages: AgentMessage[] } } })
    .agent;
  return {
    run,
    agent: agent as unknown as {
      state: { messages: AgentMessage[] };
      streamFunction: unknown;
    },
    events,
  };
}

function readCall(id: string): ToolCall {
  return { type: "toolCall", id, name: "Read", arguments: { path: "a.ts" } };
}

describe("SubagentRun self-handoff through the real loop", () => {
  it("rolls over twice and finishes the same delegation after the second handoff", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "tools", calls: [readCall("read-2")] },
      { kind: "text", text: "Final report: the dialog is in PermissionDialog.tsx." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool(readCalls),
    ]);
    const summaryCalls = scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
      assistantMessage([{ type: "text", text: SECOND_HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests);

    const result = await run.run();

    // Three loop provider requests: open, post-rollover #1, final. The two
    // rollovers happened at boundaries between them, through isolated
    // no-tool summary requests on the current model — never as delegate
    // requests carrying a handoff instruction.
    expect(requests).toHaveLength(3);
    expect(readCalls).toEqual(["read-1", "read-2"]);
    expect(summaryCalls).toHaveLength(2);
    for (const call of summaryCalls) {
      expect(call.modelId).toBe("local-model");
      expect(call.tools).toBeUndefined();
    }
    // Each summary request carried the segment it replaced.
    expect(summaryCalls[0]?.prompt).toContain("contents of read-1");
    // The second summary request carries the installed first generation,
    // not the absorbed segment again.
    expect(summaryCalls[1]?.prompt).toContain("[Delegated-task handoff 1]");
    expect(summaryCalls[1]?.prompt).toContain("contents of read-2");
    for (const request of requests) {
      expect(requestText(request)).not.toContain("[Context handoff required]");
    }

    // After the first rollover the next request carries the dispatch header and
    // exactly one summary: the absorbed segment (its tool call and result) is
    // gone.
    const afterFirst = requestText(requests[1]!);
    expect(afterFirst).toContain(TASK);
    expect(afterFirst).toContain("[Delegated-task handoff 1]");
    expect(afterFirst).toContain("PermissionDialog.tsx");
    expect(afterFirst).not.toContain("read-1");

    // The final request carries the second generation only.
    const finalRequest = requestText(requests[2]!);
    expect(finalRequest).toContain(TASK);
    expect(finalRequest).toContain("[Delegated-task handoff 2]");
    expect(finalRequest).toContain("Second generation");
    expect(finalRequest).not.toContain("[Delegated-task handoff 1]");
    expect(finalRequest).not.toContain("read-2");

    // The same run finished the same delegation, reporting once.
    expect(result.status).toBe("completed");
    expect(result.report).toContain("Final report");
    expect(result.handoffs).toBe(2);
    expect(result.turns).toBe(3);
    expect(result.toolCalls).toBe(2);
    // The runtime's prompts never became transcript rows.
    expect(requestText(agent.state.messages as unknown as LlmMessage[])).not.toContain(
      "[Context handoff required]",
    );
  });

  it("retries a transient provider failure without losing or duplicating the boundary attempt", async () => {
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      // The post-boundary turn fails at the transport before producing anything.
      { kind: "failure", errorMessage: "502 Bad Gateway" },
      { kind: "text", text: "Final report: done after the retry." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool([]),
    ]);
    const summaryCalls = scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests);

    const result = await run.run();

    // The boundary before the failed turn already installed the rollover:
    // the retry re-issues the post-rollover request (carrying generation 1)
    // rather than losing the handoff or sending a second summary request.
    expect(requests).toHaveLength(3);
    expect(summaryCalls).toHaveLength(1);
    expect(requestText(requests[1]!)).toContain("[Delegated-task handoff 1]");
    expect(requestText(requests[2]!)).toContain("[Delegated-task handoff 1]");
    // No duplicate rollover: exactly one installed summary rides the retry.
    expect(countOf(requestText(requests[2]!), "[Delegated-task handoff 1]")).toBe(1);
    expect(result.status).toBe("completed");
    expect(result.report).toContain("done after the retry");
    expect(result.handoffs).toBe(1);
  }, 15_000);

  it("ends the run as a protective guard failure when the summary transport stays down", async () => {
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "text", text: "Final report: never handed off." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool([]),
    ]);
    const summaryCalls = scriptSummary(run, [
      new Error("connection refused"),
      new Error("connection refused"),
      new Error("connection refused"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests);

    const result = await run.run();

    // Three failed summary attempts spent the failure budget; the delegate
    // kept its whole segment and finished normally — a failed handoff is
    // never a failed run, and the delegate is never shown an ask it must
    // answer. No second summary attempt is sent at later boundaries.
    expect(summaryCalls).toHaveLength(3);
    expect(result.status).toBe("completed");
    expect(result.handoffs).toBeUndefined();
    const history = requestText(agent.state.messages as unknown as LlmMessage[]);
    expect(history).toContain("contents of read-1");
    expect(history).not.toContain("[Delegated-task handoff");
    for (const request of requests) {
      expect(requestText(request)).not.toContain("[Context handoff required]");
    }
  });

  it("keeps an installed rollover when the run is cancelled on the following turn", async () => {
    const controller = new AbortController();
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      // The cancel lands on the first post-rollover request: the boundary
      // before it already ran the summary attempt and installed, and that
      // committed install stands even though the run then aborts. (An
      // abort *during* the summary request installs nothing; that case is
      // covered in `subagent-runtime-handoff.test.ts`.)
      { kind: "abort", abort: () => controller.abort() },
    ];
    const { run, agent } = createRun(
      { kind: "tool-calls", value: 1 },
      [readTool([])],
      controller.signal,
    );
    const summaryCalls = scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests);

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(result.status).toBe("aborted");
    expect(summaryCalls).toHaveLength(1);
    expect(result.handoffs).toBe(1);
    const history = requestText(agent.state.messages as unknown as LlmMessage[]);
    expect(history).toContain("[Delegated-task handoff 1]");
    expect(history).not.toContain("contents of read-1");
  });

  /**
   * The direction the user sent must outlive the rollover it arrived in.
   *
   * Steering is ordinary user input to the child loop, so a rollover that
   * rebuilds the context from the dispatch header alone silently deletes the
   * only place the user's later instruction lived. This walks the real loop
   * through two rollovers with one extra direction before each, and asserts
   * what the delegate's provider request actually carries afterwards.
   */
  it("keeps delivered steering directions across every rollover, once and in order", async () => {
    const DIRECTION_A =
      "Additional direction A: also verify the dialog's focus trap before reporting.";
    const DIRECTION_B =
      "Additional direction B: report the exact line number of the focus-trap check.";
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "tools", calls: [readCall("read-2")] },
      { kind: "text", text: "Final report: the dialog is in PermissionDialog.tsx." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool(readCalls),
    ]);
    scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
      assistantMessage([{ type: "text", text: SECOND_HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests, (round) => {
      // Both directions are sent while a turn is already running, so each one
      // is delivered inside the segment the following handoff absorbs.
      if (round === 0) run.steer(DIRECTION_A);
      if (round === 1) run.steer(DIRECTION_B);
    });

    const result = await run.run();

    expect(requests).toHaveLength(3);
    // The delegate was actually given the direction...
    expect(requestText(requests[1]!)).toContain(DIRECTION_A);
    // ...and it survives the first rollover, ahead of the new summary.
    const afterFirst = requestText(requests[1]!);
    expect(afterFirst).toContain(TASK);
    expect(countOf(afterFirst, DIRECTION_A)).toBe(1);
    expect(afterFirst).toContain("[Delegated-task handoff 1]");
    expect(afterFirst).not.toContain("contents of read-1");

    // Both directions survive the second rollover: chronological, exactly
    // once each, and still ahead of the one surviving summary.
    const afterSecond = requestText(requests[2]!);
    expect(countOf(afterSecond, DIRECTION_A)).toBe(1);
    expect(countOf(afterSecond, DIRECTION_B)).toBe(1);
    expect(afterSecond.indexOf(DIRECTION_A)).toBeLessThan(
      afterSecond.indexOf(DIRECTION_B),
    );
    // DIRECTION_B was queued during the read-2 turn and delivered by the
    // loop after the boundary installed, so it lands after the summary —
    // exactly once either way, never duplicated into the rebuild.
    expect(afterSecond.indexOf(DIRECTION_B)).toBeGreaterThan(
      afterSecond.indexOf("[Delegated-task handoff 2]"),
    );
    expect(afterSecond).toContain("[Delegated-task handoff 2]");
    expect(afterSecond).not.toContain("[Delegated-task handoff 1]");
    expect(afterSecond).not.toContain("contents of read-2");
    expect(result.status).toBe("completed");
    expect(result.handoffs).toBe(2);
  });

  /**
   * The one direction the fix could duplicate: pi drains the steering queue at
   * the end of a turn and only hands those messages to the model after the
   * boundary ran. Such a message is not in the delegate's context when the
   * rollover installs its replacement, so the rollover must leave it to the
   * loop's own delivery instead of copying it in as well.
   */
  it("delivers a direction queued before the rollover install exactly once", async () => {
    const QUEUED =
      "Direction sent while the handoff turn ran: check the escape key handler too.";
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "tools", calls: [readCall("read-2")] },
      { kind: "text", text: "Final report: done." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool([]),
    ]);
    scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests, (round) => {
      // Sent on the turn whose boundary installs the handoff: queued, drained,
      // and only then delivered — after the boundary installed the new context.
      if (round === 0) run.steer(QUEUED);
    });

    const result = await run.run();

    expect(requests).toHaveLength(3);
    const afterRollover = requestText(requests[1]!);
    expect(afterRollover).toContain("[Delegated-task handoff 1]");
    expect(countOf(afterRollover, QUEUED)).toBe(1);
    expect(countOf(requestText(requests[2]!), QUEUED)).toBe(1);
    expect(result.status).toBe("completed");
    expect(result.handoffs).toBe(1);
  });

  it("keeps a steering image through a rollover", async () => {
    const image = {
      type: "image" as const,
      data: "iVBORw0KGgoAAAANSUhEUg==",
      mimeType: "image/png",
    };
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "text", text: "Final report: compared." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool([]),
    ]);
    scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests, (round) => {
      if (round === 0) {
        run.steer("Compare this screenshot with the rendered dialog.", [image]);
      }
    });

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(imageData(requests[1]!)).toEqual([image.data]);
    // The bytes travel with the direction, unchanged, across the rollover.
    const afterRollover = requestText(requests[1]!);
    expect(afterRollover).toContain("Compare this screenshot");
    expect(afterRollover).toContain("[Delegated-task handoff 1]");
    expect(imageData(requests[1]!)).toEqual([image.data]);
    expect(result.status).toBe("completed");
  });

  it("installs an over-long summary whole", async () => {
    const authored = [
      "HANDOFF-HEAD: the dialog lives in PermissionDialog.tsx.",
      "checked line and its outcome. ".repeat(900),
      "HANDOFF-MIDDLE: the dialog's public props stay unchanged.",
      "astral marker \u{1F642} and CJK marker \u{4EA4}\u{63A5} ".repeat(900),
      "HANDOFF-TAIL: add the focus-trap test next.",
    ].join("\n");
    expect(authored.length).toBeGreaterThan(12_000);
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "text", text: "Final report: continued after one rollover." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool([]),
    ]);
    scriptSummary(run, [
      assistantMessage([{ type: "text", text: authored }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests);

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(result.status).toBe("completed");
    expect(result.handoffs).toBe(1);
    // The installed context carries the summary text character for character.
    const installed = requestText(requests[1]!);
    expect(installed).toContain("[Delegated-task handoff 1]");
    expect(installed).toContain(authored);
    expect(countOf(installed, "HANDOFF-HEAD")).toBe(1);
    expect(countOf(installed, "HANDOFF-MIDDLE")).toBe(1);
    expect(countOf(installed, "HANDOFF-TAIL")).toBe(1);
    expect(countOf(installed, "\u{1F642}")).toBe(900);
    expect(installed).not.toContain("contents of read-1");
    expect(
      countOf(
        requestText(agent.state.messages as unknown as LlmMessage[]),
        authored,
      ),
    ).toBe(1);
  });
});

/**
 * Steering text is freeform child input: the child's own context window is the
 * only real limit. This walks the real loop with a direction far past the
 * retired 20000-character transport bound and asserts the delegate's provider
 * request carries it whole — both in the turn that received it and after the
 * rollover that rebuilds the delegate's context.
 */
describe("SubagentRun live steering text", () => {
  it("carries a steer past the retired text bound through the loop whole", async () => {
    const STEER = [
      "STEER-HEAD: also verify the escape handler before reporting.",
      "steer detail line with a path and a line number. ".repeat(1_200),
      "STEER-MIDDLE: keep the dialog props unchanged.",
      "astral marker \u{1F642} and CJK marker \u{4EA4}\u{63A5} ".repeat(400),
      "STEER-TAIL: report the exact line in the final answer.",
    ].join("\n");
    expect(STEER.length).toBeGreaterThan(60_000);
    const requests: LlmMessage[][] = [];
    const script: ScriptedReply[] = [
      { kind: "tools", calls: [readCall("read-1")] },
      { kind: "text", text: "Final report: done." },
    ];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [
      readTool([]),
    ]);
    scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(script, requests, (round) => {
      // Sent while the first turn runs: queued on the child loop and delivered
      // at the next turn boundary, exactly like a live user steer.
      if (round === 0) run.steer(STEER);
    });

    const result = await run.run();

    expect(requests).toHaveLength(2);
    const delivered = requestText(requests[1]!);
    expect(countOf(delivered, "STEER-HEAD")).toBe(1);
    expect(delivered).toContain("STEER-MIDDLE: keep the dialog props unchanged.");
    expect(countOf(delivered, "STEER-TAIL")).toBe(1);
    expect(delivered).toContain(STEER);
    // The whole direction survives the rollover, once, not summarized.
    const afterRollover = requestText(requests[1]!);
    expect(countOf(afterRollover, "STEER-HEAD")).toBe(1);
    expect(afterRollover).toContain("STEER-MIDDLE: keep the dialog props unchanged.");
    expect(countOf(afterRollover, "STEER-TAIL")).toBe(1);
    expect(afterRollover).toContain(STEER);
    expect(afterRollover).toContain("[Delegated-task handoff 1]");
    expect(result.status).toBe("completed");
    expect(result.handoffs).toBe(1);
  });
});

/**
 * A continuation enters the child loop as its own dispatch text, after the
 * public entry validated it. Nothing downstream may clip it: the first request
 * the resumed run sends carries every character.
 */
describe("SubagentRun continued task text", () => {
  it("sends an over-long continued task whole in the first request", async () => {
    const authored = [
      "CONTINUE-HEAD: go deeper from the earlier segment.",
      "follow-up detail with a path and a line number. ".repeat(1_000),
      "CONTINUE-MIDDLE: the constraint that still binds.",
      "astral marker \u{1F642} and CJK marker \u{4EA4}\u{63A5} ".repeat(500),
      "CONTINUE-TAIL: report the exact line.",
    ].join("\n");
    expect(authored.length).toBeGreaterThan(20_000);
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun({ kind: "tool-calls", value: 1 }, [readTool([])], undefined, authored);
    scriptSummary(run, [
      assistantMessage([{ type: "text", text: HANDOFF_BODY }], "stop"),
    ]);
    agent.streamFunction = scriptedProvider(
      [{ kind: "text", text: "Final report: continued and done." }],
      requests,
    );

    const result = await run.run();

    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(1);
    const first = requestText(requests[0]!);
    expect(first).toContain(authored);
    expect(countOf(first, "CONTINUE-HEAD")).toBe(1);
    expect(countOf(first, "CONTINUE-MIDDLE")).toBe(1);
    expect(countOf(first, "CONTINUE-TAIL")).toBe(1);
  });
});
