/**
 * Passive delegate termination through the real agent loop.
 *
 * There is no explicit termination tool and no continue-on-text mode: an
 * ordinary text-only assistant turn ends the run and the last non-empty
 * contiguous interval of assistant text is the delivered report. Everything
 * below the external provider boundary is production code: the same
 * `SubagentRun.run()` entry and the real pi agent loop. Only the provider
 * transport is deterministically scripted, so these tests observe the
 * requests the delegate would actually send.
 *
 * A stale continue-on-text option supplied by an older settings document
 * must be inert: it attaches no tool and never continues the loop after
 * ordinary text. The regressions that predated the retired mode stay here:
 * persisted tool results and installed handoff summaries break the report
 * interval, and a failed summary attempt keeps the segment intact.
 */
import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentDefinition } from "@pi-desktop/shared";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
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

const CONTINUATION_REMINDER_MARKER = "Do not end your turn with text alone";
const TERMINATE_TOOL_NAME = "SubagentTerminate";

function requestText(messages: readonly LlmMessage[]): string {
  return messages.map(textOf).join("\n---\n");
}

/** A handoff payload shaped the way a delegate writes one: free-form text. */
const SUMMARY_BODY = [
  "Located the dialog in the settings layout; it is mounted from apps/desktop/src/components/PermissionDialog.tsx.",
  "Constraint: the dialog's public props stay unchanged.",
  "",
  "- pnpm lint — pass",
  "- Next: add apps/desktop/test/permission-dialog.test.mjs",
].join("\n");

type SummaryCall = { modelId: string; tools: unknown };

/**
 * Script the summary transport the boundary uses, through the run's models
 * factory seam: each crossing consumes one reply (an Error is thrown, as a
 * transport failure would be).
 */
function scriptSummary(run: SubagentRun, replies: Array<AssistantMessage | Error>) {
  const calls: SummaryCall[] = [];
  const queue = [...replies];
  const models = {
    completeSimple: async (
      model: Model<Api>,
      context: Context,
    ): Promise<AssistantMessage> => {
      calls.push({ modelId: model.id, tools: context.tools });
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

function summaryReply(text: string): AssistantMessage {
  return assistantMessage([{ type: "text", text }], "stop");
}

function handoffStateOf(run: SubagentRun): { failures: number; handoffs: number } {
  return (run as unknown as { handoffState: { failures: number; handoffs: number } }).handoffState;
}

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
  | { kind: "tools"; calls: ToolCallBlock[]; textBefore?: string }
  | { kind: "text"; text: string }
  | { kind: "abort"; abort: () => void };

/**
 * A deterministic provider: it answers the Nth request with the Nth scripted
 * reply and records every request exactly as the loop built it. A script that
 * runs out keeps answering with text; an ordinary text reply ends the run, so
 * an unexpected extra request is visible as a wrong request count.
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
    const message =
      reply.kind === "tools"
        ? assistantMessage(
            [
              ...(reply.textBefore
                ? [{ type: "text" as const, text: reply.textBefore }]
                : []),
              ...reply.calls,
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
  obsoleteContinueOnText: boolean | undefined,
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
    sessionId: "session-passive",
    turnId: "turn-passive",
    parentToolCallId: "task-passive",
    task: TASK,
    provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools,
    ...(options.selfHandoff === undefined ? {} : { selfHandoff: options.selfHandoff }),
    // Storage-less harness: installs are in-memory only, declared explicitly.
    handoffPersistence: "ephemeral",
    handoffRetryDelayMs: () => 0,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    // A stale settings document may still carry the retired option; it is
    // spread exactly as an old persisted value would arrive and must be inert.
    ...(obsoleteContinueOnText === undefined
      ? {}
      : ({ continueOnText: obsoleteContinueOnText } as Record<string, unknown>)),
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

type ToolCallBlock = ToolCall;

function readCall(id: string): ToolCallBlock {
  return { type: "toolCall", id, name: "Read", arguments: { path: "a.ts" } };
}

function toolNames(tools: readonly AgentTool[]): string[] {
  return tools.map((tool) => tool.name);
}

describe("SubagentRun passive termination through the real loop", () => {
  it("ends on the first ordinary text reply with no self-continuation, even with a stale continue-on-text setting", async () => {
    for (const obsolete of [true, undefined] as const) {
      const requests: LlmMessage[][] = [];
      const { run, agent } = createRun(obsolete, []);
      agent.streamFunction = scriptedProvider(
        [
          { kind: "text", text: "first report" },
          { kind: "text", text: "second report" },
        ],
        requests,
      );

      const result = await run.run();

      // One request only: ordinary text ends the loop, the stale setting
      // attaches no tool and forces no continuation.
      expect(requests).toHaveLength(1);
      expect(result.status).toBe("completed");
      expect(result.report).toBe("first report");
      expect(toolNames(agent.state.tools)).not.toContain(TERMINATE_TOOL_NAME);
      expect(requestText(requests[0]!)).not.toContain(CONTINUATION_REMINDER_MARKER);
      expect(requestText(requests[0]!)).not.toContain(TERMINATE_TOOL_NAME);
    }
  });

  it("keeps tool work flowing to a following ordinary text report", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "report after reading" },
        { kind: "text", text: "never requested" },
      ],
      requests,
    );

    const result = await run.run();

    expect(readCalls).toEqual(["read-1"]);
    expect(requests).toHaveLength(2);
    expect(requestText(requests[1]!)).not.toContain(CONTINUATION_REMINDER_MARKER);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("report after reading");
  });

  it("reports an aborted turn as aborted", async () => {
    const controller = new AbortController();
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [], { signal: controller.signal });
    agent.streamFunction = scriptedProvider(
      [{ kind: "abort", abort: () => controller.abort() }],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(1);
    expect(result.status).toBe("aborted");
  });

  it("does not join text across a persisted tool result", async () => {
    const readCalls: string[] = [];
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(undefined, [readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")], textBefore: "stale before tool" },
        { kind: "text", text: "fresh after tool" },
      ],
      requests,
    );

    const result = await run.run();

    expect(readCalls).toEqual(["read-1"]);
    expect(result.status).toBe("completed");
    // The tool result is persisted history between the two groups, so only
    // the interval after it is delivered.
    expect(result.report).toBe("fresh after tool");
  });

  it("does not join a stale interval across a handoff install", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool([])], {
      selfHandoff: { kind: "tool-calls", value: 1 },
    });
    // The install at the boundary after read-1 absorbs the read turn and
    // closes the pre-install interval; only post-install text is delivered.
    const summaryCalls = scriptSummary(run, [summaryReply(SUMMARY_BODY)]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")], textBefore: "stale draft before handoff" },
        { kind: "text", text: "fresh report" },
      ],
      requests,
    );

    const result = await run.run();

    expect(summaryCalls).toHaveLength(1);
    expect(summaryCalls[0]?.tools).toBeUndefined();
    expect(result.handoffs).toBe(1);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("fresh report");
    for (const request of requests) {
      expect(requestText(request)).not.toContain(CONTINUATION_REMINDER_MARKER);
    }
  });

  it("keeps the segment when the summary attempt fails and still ends on ordinary text", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun(true, [readTool([])], {
      selfHandoff: { kind: "tool-calls", value: 1 },
    });
    // Transient transport failure: the crossing boundary makes its three
    // bounded tries and fails without installing; the harness backoff is zero.
    const summaryCalls = scriptSummary(run, [
      new Error("connection refused"),
      new Error("connection refused"),
      new Error("connection refused"),
    ]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "done after failed handoff" },
        { kind: "text", text: "never requested" },
      ],
      requests,
    );

    const result = await run.run();

    expect(summaryCalls).toHaveLength(3);
    expect(handoffStateOf(run).failures).toBe(1);
    expect(handoffStateOf(run).handoffs).toBe(0);
    expect(requests).toHaveLength(2);
    // The segment is intact for the delegate; no continuation reminder rides
    // the request after the tool result.
    expect(requestText(requests[1]!)).toContain("contents of read-1");
    expect(requestText(requests[1]!)).not.toContain(CONTINUATION_REMINDER_MARKER);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("done after failed handoff");
  });
});
