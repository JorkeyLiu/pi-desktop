/**
 * Continue-on-text through the real agent loop.
 *
 * Everything below the external provider boundary is production code: the
 * same `SubagentRun.run()` entry, the real pi agent loop, real tool execution,
 * and the runtime-owned `SubagentTerminate` tool. Only the provider transport
 * is deterministically scripted, so these tests observe the requests the
 * delegate would actually send and the tool batches it would actually run.
 *
 * The two modes are contrasted on purpose: off must keep the passive loop
 * exactly (one request, the settled text interval is the report), and on
 * must continue after a text-only turn with exactly one transient reminder
 * in the next request — never in the delegate's own history. The transient
 * reminder does not break the delivered interval; persisted tool results
 * and installed handoff summaries do.
 *
 * The self-handoff combinations are covered here too: a handoff ask answered
 * with plain text is re-carried (it is transient, so dropping it would erase
 * the instruction), and a mixed handoff+terminate turn keeps its
 * call-it-alone correction even though the install absorbs its tool results.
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
import { SUBAGENT_TERMINATE_TOOL_NAME } from "./subagent-terminate.js";
import { SUBAGENT_HANDOFF_TOOL_NAME } from "./subagent-handoff.js";
import { applySubagentContinueOnTextConfigure } from "./sidecar-subagent-continue-on-text.js";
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

type LlmMessage = { role: string; content: unknown; toolCallId?: string; toolName?: string };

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

const REMINDER_MARKER = "Do not end your turn with text alone";
const FEEDBACK_MARKER = "Call SubagentTerminate alone, in a turn of its own";
const ASK_MARKER = "[Context handoff required]";

function requestText(messages: readonly LlmMessage[]): string {
  return messages.map(textOf).join("\n---\n");
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** A handoff payload shaped the way a delegate writes one: free-form text. */
const SUBMITTABLE = {
  handoff: [
    "Located the dialog in the settings layout; it is mounted from apps/desktop/src/components/PermissionDialog.tsx.",
    "Constraint: the dialog's public props stay unchanged.",
    "",
    "- pnpm lint — pass",
    "- Next: add apps/desktop/test/permission-dialog.test.mjs",
  ].join("\n"),
};

function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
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

type ScriptedReply =
  | { kind: "tools"; calls: ToolCall[]; textBefore?: string; textAfter?: string }
  | { kind: "text"; text: string }
  | { kind: "abort"; abort: () => void };

/**
 * A deterministic provider: it answers the Nth request with the Nth scripted
 * reply and records every request exactly as the loop built it. A script that
 * runs out keeps answering with text, which the continue-on-text tests would
 * spin on forever, so every script ends with a terminate call.
 */
function scriptedProvider(
  script: ScriptedReply[],
  requests: LlmMessage[][],
) {
  let round = 0;
  return (_model: unknown, context: { messages: LlmMessage[] }) => {
    requests.push(context.messages.map((message) => ({ ...message })));
    const reply = script[round] ?? { kind: "text" as const, text: "unscripted" };
    round += 1;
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
    // A tool reply can carry text on either side of its calls, which is how a
    // model writes a report and then calls the terminate tool in one message.
    const message =
      reply.kind === "tools"
        ? assistantMessage(
            [
              ...(reply.textBefore
                ? [{ type: "text" as const, text: reply.textBefore }]
                : []),
              ...reply.calls,
              ...(reply.textAfter
                ? [{ type: "text" as const, text: reply.textAfter }]
                : []),
            ],
            "toolUse",
          )
        : assistantMessage([{ type: "text", text: reply.text }], "stop");
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({
        type: "done",
        reason: reply.kind === "tools" ? "toolUse" : "stop",
        message,
      });
      stream.end(message);
    });
    return stream;
  };
}

function createRun(
  continueOnText: boolean | undefined,
  tools: AgentTool[],
  options: {
    selfHandoff?: SubagentRunOptions["selfHandoff"];
    signal?: AbortSignal;
  } = {},
): {
  run: SubagentRun;
  agent: {
    state: { messages: AgentMessage[]; tools: AgentTool[] };
    streamFunction: unknown;
  };
} {
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-continue",
    turnId: "turn-continue",
    parentToolCallId: "task-continue",
    task: TASK,
    provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools,
    ...(options.selfHandoff === undefined ? {} : { selfHandoff: options.selfHandoff }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(continueOnText === undefined ? {} : { continueOnText }),
    onEvent: () => undefined,
  });
  const agent = (run as unknown as {
    agent: { state: { messages: AgentMessage[]; tools: AgentTool[] } };
  }).agent;
  return {
    run,
    agent: agent as unknown as {
      state: { messages: AgentMessage[]; tools: AgentTool[] };
      streamFunction: unknown;
    },
  };
}

function terminateCall(id: string): ToolCall {
  return { type: "toolCall", id, name: SUBAGENT_TERMINATE_TOOL_NAME, arguments: {} };
}

function readCall(id: string): ToolCall {
  return { type: "toolCall", id, name: "Read", arguments: { path: "a.ts" } };
}

function handoffCall(id: string): ToolCall {
  return { type: "toolCall", id, name: SUBAGENT_HANDOFF_TOOL_NAME, arguments: SUBMITTABLE };
}

function toolNames(tools: readonly AgentTool[]): string[] {
  return tools.map((tool) => tool.name);
}

describe("SubagentRun continue-on-text through the real loop", () => {
  it("keeps the passive loop when the mode is off or absent", async () => {
    for (const mode of [undefined, false] as const) {
      const requests: LlmMessage[][] = [];
      const { run, agent } = createRun(mode, []);
      agent.streamFunction = scriptedProvider(
        [
          { kind: "text", text: "first report" },
          { kind: "text", text: "second report" },
        ],
        requests,
      );

      const result = await run.run();

      // One request: the text turn ended the loop, as it always did.
      expect(requests).toHaveLength(1);
      expect(result.status).toBe("completed");
      expect(result.report).toBe("first report");
      // No terminate tool is attached outside the mode.
      expect(toolNames(agent.state.tools)).not.toContain(SUBAGENT_TERMINATE_TOOL_NAME);
    }
  });

  it("arms exactly one transient reminder per text-only turn, outside history", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, []);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "draft findings" },
        { kind: "text", text: "final report" },
        { kind: "tools", calls: [terminateCall("terminate-1")] },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(3);
    // Each continuation request is the previous one plus the delegate's own
    // assistant row and exactly one reminder user row at the end.
    expect(requests[1]!).toHaveLength(requests[0]!.length + 2);
    expect(requests[1]!.at(-2)?.role).toBe("assistant");
    expect(requests[1]!.at(-1)?.role).toBe("user");
    expect(countOf(requestText(requests[1]!), REMINDER_MARKER)).toBe(1);
    // The second text-only turn re-arms its own reminder — still exactly one
    // copy in the request, never an accumulation from history.
    expect(countOf(requestText(requests[2]!), REMINDER_MARKER)).toBe(1);
    // The reminder never enters the delegate's own message list.
    const history = requestText(agent.state.messages as unknown as LlmMessage[]);
    expect(history).not.toContain(REMINDER_MARKER);
    expect(history).not.toContain("[Tool call required]");
    // The report is the whole contiguous interval — the transient reminder
    // between the two text turns never entered history, so it did not break
    // the interval, and the tool's own answer is not part of it.
    expect(result.status).toBe("completed");
    expect(result.report).toBe("draft findings\n\nfinal report");
  });

  it("injects no reminder after a tool-call turn or a cancelled turn", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "draft findings" },
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "tools", calls: [terminateCall("terminate-1")] },
      ],
      requests,
    );

    const result = await run.run();

    // The reminder rides the request after the text turn only; the request
    // after the Read tool result is a plain tool continuation.
    expect(countOf(requestText(requests[1]!), REMINDER_MARKER)).toBe(1);
    expect(requestText(requests[2]!)).not.toContain(REMINDER_MARKER);
    expect(readCalls).toEqual(["read-1"]);
    expect(result.status).toBe("completed");

    // Cancellation: the aborted turn arms nothing and continues nowhere.
    const controller = new AbortController();
    const cancelledRequests: LlmMessage[][] = [];
    const cancelled = createRun(true, [], { signal: controller.signal });
    cancelled.agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "draft findings" },
        { kind: "abort", abort: () => controller.abort() },
      ],
      cancelledRequests,
    );
    const cancelledResult = await cancelled.run.run();
    expect(cancelledRequests).toHaveLength(2);
    expect(countOf(requestText(cancelledRequests[1]!), REMINDER_MARKER)).toBe(1);
    expect(cancelledResult.status).toBe("aborted");
  });

  it("continues after the first two consecutive text turns and guard-stops on the third", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, []);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "reply one" },
        { kind: "text", text: "reply two" },
        { kind: "text", text: "reply three" },
        // Never reached: the third passive end stops the run instead of
        // asking for a fourth request.
        { kind: "tools", calls: [terminateCall("terminate-1")] },
      ],
      requests,
    );

    const result = await run.run();

    // Three requests: the initial one plus the continuations after the
    // first (streak 1) and second (streak 2) passive ends, each carrying
    // its single reminder. The third passive end ends the run.
    expect(requests).toHaveLength(3);
    expect(countOf(requestText(requests[1]!), REMINDER_MARKER)).toBe(1);
    expect(countOf(requestText(requests[2]!), REMINDER_MARKER)).toBe(1);
    // A protective guard stop is a failure with its own code — never a
    // completed explicit termination — while the last reply still rides
    // as the report.
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_PASSIVE_END_GUARD_EXHAUSTED");
    expect(result.error?.message).toContain("not an explicit termination");
    expect(result.report).toContain("reply one\n\nreply two\n\nreply three");
  });

  it("resets the passive-end streak on tool work, so only consecutive text turns count", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "reply one" },
        { kind: "text", text: "reply two" },
        // A landed tool call breaks the streak: the next two text replies
        // are strikes one and two of a fresh streak, not four and five.
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "reply three" },
        { kind: "text", text: "reply four" },
        { kind: "tools", calls: [terminateCall("terminate-1")], textBefore: "final report." },
      ],
      requests,
    );

    const result = await run.run();

    expect(readCalls).toEqual(["read-1"]);
    expect(requests).toHaveLength(6);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.report).toBe("reply three\n\nreply four\n\nfinal report.");
  });

  it("does not count a handoff submission toward the streak", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool([])], {
      selfHandoff: { kind: "tool-calls", value: 1 },
    });
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "reply one" },
        { kind: "text", text: "reply two" },
        // The handoff submission is work, not a third passive end: it
        // resets the streak the next two replies start over from.
        { kind: "tools", calls: [handoffCall("handoff-1")] },
        { kind: "text", text: "reply three" },
        { kind: "text", text: "reply four" },
        {
          kind: "tools",
          calls: [terminateCall("terminate-1")],
          textBefore: "final report.",
        },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(7);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.handoffs).toBe(1);
    expect(result.report).toBe("reply three\n\nreply four\n\nfinal report.");
  });

  it("lets an explicit terminate call complete normally after two passive ends", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, []);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "reply one" },
        { kind: "text", text: "reply two" },
        {
          kind: "tools",
          calls: [terminateCall("terminate-1")],
          textBefore: "explicit final report.",
        },
      ],
      requests,
    );

    const result = await run.run();

    // Normal active-termination semantics are untouched: a sole terminate
    // call at streak two completes with no guard error.
    expect(requests).toHaveLength(3);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.report).toBe("reply one\n\nreply two\n\nexplicit final report.");
  });

  it("clears the streak on a terminate tool turn that does not end the run", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "reply one" },
        { kind: "text", text: "reply two" },
        // A terminate call sharing its turn does not end the run, but it is
        // still a tool-call turn: the streak it clears is observable because
        // the next two replies restart at one and two instead of tripping
        // the guard at three.
        {
          kind: "tools",
          calls: [terminateCall("terminate-1"), readCall("read-1")],
        },
        { kind: "text", text: "reply three" },
        { kind: "text", text: "reply four" },
        {
          kind: "tools",
          calls: [terminateCall("terminate-2")],
          textBefore: "explicit final report.",
        },
      ],
      requests,
    );

    const result = await run.run();

    expect(readCalls).toEqual(["read-1"]);
    expect(requests).toHaveLength(6);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.report).toBe("reply three\n\nreply four\n\nexplicit final report.");
  });

  it("ends on the terminate tool and delivers the text written before it", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, []);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "the report the parent should receive" },
        { kind: "tools", calls: [terminateCall("terminate-1")] },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("the report the parent should receive");
    // The terminate tool is declared to the model, and it is the only tool
    // whose execution mode forces a batch to run one call at a time.
    const tools = agent.state.tools;
    expect(toolNames(tools)).toContain(SUBAGENT_TERMINATE_TOOL_NAME);
    expect(
      tools.find((tool) => tool.name === SUBAGENT_TERMINATE_TOOL_NAME)?.executionMode,
    ).toBe("sequential");
  });

  it("does not end on a terminate call that shares its turn, and drops no sibling work", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "report so far" },
        { kind: "tools", calls: [readCall("read-1"), terminateCall("terminate-1")] },
        { kind: "tools", calls: [terminateCall("terminate-2")] },
      ],
      requests,
    );

    const result = await run.run();

    // The mixed batch ran its sibling and did not end the run: the model got
    // another request and terminated alone afterwards.
    expect(readCalls).toEqual(["read-1"]);
    expect(requests).toHaveLength(3);
    const mixedTurnResults = requests[2]!.filter(
      (message) =>
        message.role === "toolResult" && message.toolName === SUBAGENT_TERMINATE_TOOL_NAME,
    ) as LlmMessage[];
    expect(mixedTurnResults).toHaveLength(1);
    expect(textOf(mixedTurnResults[0]!)).toContain("did not end");
    expect(result.status).toBe("completed");
    expect(result.report).toBe("report so far");
  });

  it("keeps the run going when terminate is the first call of a mixed turn", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "report so far" },
        { kind: "tools", calls: [terminateCall("terminate-1"), readCall("read-1")] },
        { kind: "tools", calls: [terminateCall("terminate-2")] },
      ],
      requests,
    );

    const result = await run.run();

    // Order does not matter: the terminate call is not alone in its message,
    // so the batch still runs its sibling and the run continues.
    expect(readCalls).toEqual(["read-1"]);
    expect(requests).toHaveLength(3);
    const terminateResult = requests[2]!.find(
      (message) =>
        message.role === "toolResult" && message.toolName === SUBAGENT_TERMINATE_TOOL_NAME,
    )!;
    expect(textOf(terminateResult)).toContain("did not end");
    expect(textOf(terminateResult)).not.toContain("Run ended");
    expect(result.status).toBe("completed");
    expect(result.report).toBe("report so far");
  });

  it("delivers the last contiguous assistant-text interval, including text after the terminate call", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, []);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "earlier draft" },
        {
          kind: "tools",
          calls: [terminateCall("terminate-1")],
          textBefore: "report before.",
          textAfter: " report after.",
        },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(result.status).toBe("completed");
    // The delivered report is the flattened text of the terminating message in
    // content order: the text written after the call is part of it, so the
    // report is not just the text that preceded the call.
    expect(result.report).toBe("earlier draft\n\nreport before. report after.");
  });

  it("does not join text across a persisted tool result", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "stale before tool" },
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "fresh after tool one" },
        { kind: "text", text: "fresh after tool two" },
        { kind: "tools", calls: [terminateCall("terminate-1")] },
      ],
      requests,
    );

    const result = await run.run();

    expect(readCalls).toEqual(["read-1"]);
    expect(result.status).toBe("completed");
    // The tool result is persisted history between the two groups, so only
    // the interval after it is delivered.
    expect(result.report).toBe("fresh after tool one\n\nfresh after tool two");
  });

  it("does not join a stale interval across a handoff install", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool([])], {
      selfHandoff: { kind: "tool-calls", value: 1 },
    });
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "stale draft before handoff" },
        { kind: "tools", calls: [handoffCall("handoff-1")] },
        { kind: "text", text: "fresh one" },
        { kind: "text", text: "fresh two" },
        { kind: "tools", calls: [terminateCall("terminate-1")] },
      ],
      requests,
    );

    const result = await run.run();

    expect(result.handoffs).toBe(1);
    expect(result.status).toBe("completed");
    // The installed handoff summary replaced the history that held the
    // stale draft, so the delivered interval starts after the install.
    expect(result.report).toBe("fresh one\n\nfresh two");
  });

  it("keeps the call-alone correction when a handoff absorbs a mixed terminate turn", async () => {
    // Both batch orders: the install at the boundary absorbs that turn's
    // tool results either way, so the correction must be re-parked
    // transiently for the post-install request.
    for (const mixed of [
      [handoffCall("handoff-1"), terminateCall("terminate-1")],
      [terminateCall("terminate-1"), handoffCall("handoff-1")],
    ] as ToolCall[][]) {
      const requests: LlmMessage[][] = [];
      const { run, agent } = createRun(true, [readTool([])], {
        selfHandoff: { kind: "tool-calls", value: 1 },
      });
      agent.streamFunction = scriptedProvider(
        [
          { kind: "tools", calls: [readCall("read-1")] },
          { kind: "tools", calls: mixed },
          {
            kind: "tools",
            calls: [terminateCall("terminate-2")],
            textBefore: "final report after handoff.",
          },
        ],
        requests,
      );

      const result = await run.run();

      expect(requests).toHaveLength(3);
      // The handoff ask rode the mixed-turn request, and the install really
      // happened: the post-install request carries the submitted summary and
      // none of the absorbed turn's tool results.
      expect(requestText(requests[1]!)).toContain(ASK_MARKER);
      expect(requestText(requests[2]!)).toContain(
        "Located the dialog in the settings layout",
      );
      expect(
        requests[2]!.filter(
          (message) =>
            message.role === "toolResult" &&
            message.toolName === SUBAGENT_TERMINATE_TOOL_NAME,
        ),
      ).toHaveLength(0);
      // …yet the correction survived as transient feedback, exactly once,
      // and no passive-end reminder rode along a tool turn.
      expect(countOf(requestText(requests[2]!), FEEDBACK_MARKER)).toBe(1);
      expect(requestText(requests[2]!)).not.toContain(REMINDER_MARKER);
      expect(result.status).toBe("completed");
      expect(result.report).toBe("final report after handoff.");
    }
  });

  it("re-carries an unanswered handoff ask after a plain-text reply in continue-on-text mode", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool([])], {
      selfHandoff: { kind: "tool-calls", value: 1 },
    });
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "not a handoff, just text" },
        { kind: "tools", calls: [handoffCall("handoff-1")] },
        {
          kind: "tools",
          calls: [terminateCall("terminate-1")],
          textBefore: "done after handoff.",
        },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(4);
    // The ask rode the request after the Read boundary…
    expect(requestText(requests[1]!)).toContain(ASK_MARKER);
    // …and because the text reply did not end this run (and the ask is
    // transient, hence nowhere in history), the next request carries it
    // again — with the passive reminder suppressed in its favour.
    expect(requestText(requests[2]!)).toContain(ASK_MARKER);
    expect(requestText(requests[2]!)).not.toContain(REMINDER_MARKER);
    // The submission still installs afterwards, and the run ends only on
    // the explicit terminate call.
    expect(requestText(requests[3]!)).toContain(
      "Located the dialog in the settings layout",
    );
    expect(result.status).toBe("completed");
    expect(result.report).toBe("done after handoff.");
  });
});

describe("continue-on-text live configure", () => {
  it("updates live runtimes only when the save carried the field", () => {
    const values: Array<boolean | null | undefined> = [];
    const runtimes = new Map([
      ["session-1", { setSubagentContinueOnText: (value?: boolean | null) => values.push(value) }],
    ]);

    // An unrelated save must not churn a running session.
    expect(
      applySubagentContinueOnTextConfigure(runtimes, { hostBinary: "/bin/host" }),
    ).toBe(false);
    expect(values).toEqual([]);

    expect(
      applySubagentContinueOnTextConfigure(runtimes, { subagentContinueOnText: true }),
    ).toBe(true);
    expect(values).toEqual([true]);

    // A later save turns it back off for the same live runtime.
    expect(
      applySubagentContinueOnTextConfigure(runtimes, { subagentContinueOnText: false }),
    ).toBe(true);
    expect(values).toEqual([true, false]);
  });

  it("prunes a disposed runtime and keeps updating the rest", () => {
    const values: Array<boolean | null | undefined> = [];
    const runtimes = new Map([
      [
        "disposed",
        {
          setSubagentContinueOnText: () => {
            throw new Error("runtime disposed");
          },
        },
      ],
      ["live", { setSubagentContinueOnText: (value?: boolean | null) => values.push(value) }],
    ]);

    expect(
      applySubagentContinueOnTextConfigure(runtimes, { subagentContinueOnText: true }),
    ).toBe(true);
    expect(values).toEqual([true]);
    expect([...runtimes.keys()]).toEqual(["live"]);
  });
});
