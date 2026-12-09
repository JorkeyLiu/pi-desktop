/**
 * Final-report submission through the real agent loop.
 *
 * Everything below the provider boundary is production code: the real
 * `SubagentRun.run()` entry, the real pi loop, real tool execution, and the
 * runtime-owned `SubmitReport` tool. Only the provider transport is scripted,
 * so these tests observe exactly what the child would send and receive while
 * it is corrected inside the same delegation.
 */
import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { SubagentDefinition } from "@pi-desktop/shared";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import {
  MAX_SUBAGENT_REPORT_RECOVERY,
  SUBAGENT_REPORT_TOOL_NAME,
} from "./subagent-report.js";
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

function definition(): SubagentDefinition {
  return {
    name: "explorer",
    description: "Search the workspace and report findings.",
    tools: ["Read"],
    prompt: "Find the answer and report it.",
    source: "builtin",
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

function readCall(id: string): ToolCall {
  return { type: "toolCall", id, name: "Read", arguments: { path: "a.ts" } };
}

function reportCall(id: string, report: string): ToolCall {
  return {
    type: "toolCall",
    id,
    name: SUBAGENT_REPORT_TOOL_NAME,
    arguments: { report },
  };
}

type ScriptedReply =
  | { kind: "tools"; calls: ToolCall[] }
  | { kind: "text"; text: string }
  | { kind: "report"; id: string; text?: string; report: string }
  | { kind: "abort"; abort: () => void };

/**
 * A deterministic provider: the Nth request gets the Nth scripted reply, and
 * every request is recorded exactly as the child built it.
 */
function scriptedProvider(
  script: ScriptedReply[],
  requests: LlmMessage[][],
  onRequest?: (round: number) => void,
) {
  let round = 0;
  return (_model: unknown, context: { messages: LlmMessage[] }) => {
    requests.push(context.messages.map((message) => ({ ...message })));
    const requestIndex = round;
    const reply = script[round] ?? { kind: "text" as const, text: "still working" };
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
    const message = assistantMessage(
      reply.kind === "tools"
        ? reply.calls
        : reply.kind === "report"
          ? [
              ...(reply.text ? [{ type: "text" as const, text: reply.text }] : []),
              reportCall(reply.id, reply.report),
            ]
          : [{ type: "text", text: reply.text }],
      reply.kind === "tools" || reply.kind === "report" ? "toolUse" : "stop",
    );
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({
        type: "done",
        reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
        message,
      });
      stream.end(message);
    });
    return stream;
  };
}

function createRun(
  tools: AgentTool[],
  overrides: Partial<SubagentRunOptions> = {},
): {
  run: SubagentRun;
  agent: { state: { messages: AgentMessage[] }; streamFunction: unknown };
} {
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-report",
    turnId: "turn-report",
    parentToolCallId: "task-report",
    task: TASK,
    provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools,
    onEvent: () => {},
    ...overrides,
  } satisfies SubagentRunOptions);
  const agent = (run as unknown as { agent: { state: { messages: AgentMessage[] } } })
    .agent;
  return {
    run,
    agent: agent as unknown as {
      state: { messages: AgentMessage[] };
      streamFunction: unknown;
    },
  };
}

describe("SubagentRun final report submission", () => {
  it("corrects progress plus a tool then an empty end in the same child, then completes once", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([readTool([])]);
    let settledAtCorrection: boolean | undefined;
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "text", text: "Halfway: read the file." },
        { kind: "text", text: "" },
        {
          kind: "report",
          id: "submit-1",
          report: "Final: the dialog is in PermissionDialog.tsx.",
        },
      ],
      requests,
      (round) => {
        if (round === 3) settledAtCorrection = run.isSettled();
      },
    );

    const result = await run.run();

    expect(requests).toHaveLength(4);
    // The parent is still waiting while the child is corrected.
    expect(settledAtCorrection).toBe(false);
    expect(run.isSettled()).toBe(true);

    const corrected = requestText(requests[3]!);
    expect(corrected).toContain("[Final report required]");
    expect(corrected).toContain("corrective continuation 1 of 3");
    // Same delegation: the task and the earlier tool result are still there.
    expect(corrected).toContain(TASK);
    expect(corrected).toContain("contents of read-1");

    expect(result.status).toBe("completed");
    expect(result.report).toBe("Final: the dialog is in PermissionDialog.tsx.");
    expect(result.reportSubmitted).toBe(true);
  });

  it("corrects a progress-only end and accepts the report submitted after it", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "I checked the layout." },
        { kind: "report", id: "submit-1", report: "The dialog is in PermissionDialog.tsx." },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(requestText(requests[1]!)).toContain("corrective continuation 1 of 3");
    expect(result.status).toBe("completed");
    expect(result.reportSubmitted).toBe(true);
    expect(result.report).toBe("The dialog is in PermissionDialog.tsx.");
  });

  it("keeps a successful submission authoritative over its own turn text", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      [
        {
          kind: "report",
          id: "submit-1",
          text: "Progress prose that is not the report.",
          report: "Authoritative body with evidence.",
        },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(1);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Authoritative body with evidence.");
    expect(result.report).not.toContain("Progress prose");
    // Later transcript prose cannot replace the accepted submission either.
    (run as unknown as { handleEvent(event: unknown): void }).handleEvent({
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "Later prose." }], "stop"),
    });
    expect((run as unknown as { lastReportText: string }).lastReportText).toBe(
      "Authoritative body with evidence.",
    );
  });

  it("returns a whitespace-only submission as a recoverable tool error", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [reportCall("submit-bad", "   \n  ")] },
        { kind: "report", id: "submit-good", report: "Corrected body." },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(requestText(requests[1]!)).toContain("The report cannot be empty");
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Corrected body.");
    expect(result.reportSubmitted).toBe(true);
  });

  it("is bounded: no submission after the maximum corrections fails and never delivers prose", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      Array.from({ length: 8 }, () => ({
        kind: "text" as const,
        text: "Still working, no report yet.",
      })),
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(MAX_SUBAGENT_REPORT_RECOVERY + 1);
    expect(countOf(requestText(requests.at(-1)!), "[Final report required]")).toBe(
      MAX_SUBAGENT_REPORT_RECOVERY,
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_NO_REPORT");
    expect(result.reportSubmitted).toBe(false);
    expect(result.report).not.toContain("Still working, no report yet.");
  });

  it("does not correct a run that was cancelled", async () => {
    const controller = new AbortController();
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "tools", calls: [readCall("read-1")] },
        { kind: "abort", abort: () => controller.abort() },
      ],
      requests,
    );

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(requests.some((request) => requestText(request).includes("[Final report required]"))).toBe(
      false,
    );
    expect(result.status).toBe("aborted");
    expect(result.reportSubmitted).toBe(false);
  });
  it("refuses a mixed batch before accepting the report, then accepts it alone", async () => {
    const requests: LlmMessage[][] = [];
    const readCalls: string[] = [];
    const { run, agent } = createRun([readTool(readCalls)]);
    agent.streamFunction = scriptedProvider(
      [
        {
          kind: "tools",
          calls: [
            reportCall("submit-mixed", "Report from a mixed batch."),
            readCall("read-1"),
          ],
        },
        {
          kind: "report",
          id: "submit-solo",
          report: "Standalone report with evidence.",
        },
      ],
      requests,
    );

    const result = await run.run();

    expect(readCalls).toEqual(["read-1"]);
    expect(requests).toHaveLength(2);
    const feedback = requestText(requests[1]!);
    expect(feedback).toContain("SubmitReport must be the only tool call");
    expect(feedback).toContain("Finish or handle the other tools");
    expect(feedback).not.toContain("Report submitted to the main agent");
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Standalone report with evidence.");
    expect(result.report).not.toContain("mixed batch");
    expect(result.reportSubmitted).toBe(true);
  });

  it("keeps a terminal sibling failure from accepting a mixed report", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([readTool([])], {
      resolveToolOutcome: (context) =>
        context.toolCall.name === "Read"
          ? {
              isError: true,
              terminate: true,
              error: { code: "READ_TERMINAL", message: "Read failed terminally." },
            }
          : undefined,
    });
    agent.streamFunction = scriptedProvider(
      [
        {
          kind: "tools",
          calls: [
            reportCall("submit-mixed", "Report from a mixed batch."),
            readCall("read-fail"),
          ],
        },
        { kind: "text", text: "Stopped after the failed tool." },
      ],
      requests,
    );

    const result = await run.run();

    expect(requestText(requests[1]!)).toContain(
      "SubmitReport must be the only tool call",
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("READ_TERMINAL");
    expect(result.reportSubmitted).toBe(false);
    expect(result.report).not.toContain("Report from a mixed batch.");
  });
});
