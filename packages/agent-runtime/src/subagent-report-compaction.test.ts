/**
 * Regression: a report correction armed by `finishTurn` for the approved
 * continuation must still ride the first request after that same boundary
 * *compacts* the canonical context — the compaction rewrite drops the armed
 * turn/tail, so an identity-only tail check would silently spend nothing and
 * send no correction. A self-handoff install (new segment) and an overflow
 * boundary are the opposite: the correction must never cross or fire there.
 *
 * Only the protection pass is simulated (the seam the ordering tests use):
 * it returns the compacted stand-in a real compaction produces at this
 * boundary. Submissions, tools, and the loop are production code.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { SubagentDefinition } from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "./provider-binding.js";

const protection = vi.hoisted(() => ({
  override: undefined as
    | undefined
    | ((input: unknown) => unknown | Promise<unknown>),
  calls: 0,
}));

vi.mock("./subagent-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-context.js")>();
  return {
    ...actual,
    prepareDelegateTurnContext: async (
      input: Parameters<typeof actual.prepareDelegateTurnContext>[0],
    ) => {
      protection.calls += 1;
      // The run's opening preflight always takes the real pass.
      if (input.additionalMessages?.length) {
        return actual.prepareDelegateTurnContext(input);
      }
      const override = protection.override;
      if (override) return override(input);
      return actual.prepareDelegateTurnContext(input);
    },
  };
});

const { SubagentRun } = await import("./subagent.js");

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

const CORRECTION =
  "[Report not submitted]\nIf there's more to do, keep working. When you're done, call `SubmitReport` on its own to submit your final report.";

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

function terminatingReadTool(): AgentTool {
  return {
    name: "Read",
    label: "Read",
    description: "Read one file.",
    parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({
      content: [{ type: "text" as const, text: "contents of read-1" }],
      details: {},
      terminate: true,
    }),
  };
}

type ScriptedReply =
  | { kind: "tools"; calls: ToolCall[] }
  | { kind: "text"; text: string }
  | { kind: "report"; id: string; report: string };

function scriptedProvider(script: ScriptedReply[], requests: LlmMessage[][]) {
  let round = 0;
  return (_model: unknown, context: { messages: LlmMessage[] }) => {
    requests.push(context.messages.map((message) => ({ ...message })));
    const reply = script[round] ?? { kind: "text" as const, text: "still working" };
    round += 1;
    const message = assistantMessage(
      reply.kind === "tools"
        ? reply.calls
        : reply.kind === "report"
          ? [
              {
                type: "toolCall",
                id: reply.id,
                name: "SubmitReport",
                arguments: { report: reply.report },
              } as ToolCall,
            ]
          : [{ type: "text", text: reply.text }],
      reply.kind === "tools" || reply.kind === "report" ? "toolUse" : "stop",
    );
    const stream = createAssistantMessageEventStream();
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
  overrides: Record<string, unknown> = {},
) {
  const run = new SubagentRun({
    definition: definition(),
    sessionId: "session-compaction",
    turnId: "turn-compaction",
    parentToolCallId: "task-compaction",
    task: TASK,
    provider,
    thinkingLevel: "off",
    systemPrompt: "You are the explorer subagent.",
    tools,
    onEvent: () => {},
    ...overrides,
  } as never);
  const agent = (
    run as unknown as {
      agent: {
        state: { messages: AgentMessage[] };
        streamFunction: unknown;
        transformContext?: (
          messages: AgentMessage[],
          signal?: AbortSignal,
        ) => Promise<AgentMessage[]>;
        prepareNextTurnWithContext?: (
          turn: unknown,
          signal?: AbortSignal,
        ) => Promise<{ context?: { messages: AgentMessage[] } } | undefined>;
      };
    }
  ).agent;
  return { run, agent };
}

const compactedStandIn = () => ({
  kind: "compacted" as const,
  messages: [
    { role: "user" as const, content: "compacted summary", timestamp: 9 },
  ],
  tokensBefore: 123,
});

afterEach(() => {
  protection.override = undefined;
  protection.calls = 0;
  vi.restoreAllMocks();
});

describe("report correction across a compaction rewrite", () => {
  it("rides the first request after the armed plain-text turn is compacted away", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "Progress only, no report yet." },
        { kind: "report", id: "submit-1", report: "Final after compaction." },
      ],
      requests,
    );
    protection.override = () => compactedStandIn();

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(requestText(requests[1]!)).toContain("compacted summary");
    expect(countOf(requestText(requests[1]!), CORRECTION)).toBe(1);
    expect(requests[1]!.at(-1)?.role).toBe("user");
    expect(textOf(requests[1]!.at(-1)!)).toBe(CORRECTION);
    // Transient: never written into canonical history.
    expect(
      agent.state.messages.some((message) =>
        JSON.stringify(message).includes(CORRECTION),
      ),
    ).toBe(false);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Final after compaction.");
    const lines = write.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("report correction"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("attempt=1/3");
  });

  it("rides the first request after a terminating tool-result tail is compacted away", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([terminatingReadTool()]);
    agent.streamFunction = scriptedProvider(
      [
        {
          kind: "tools",
          calls: [
            { type: "toolCall", id: "read-1", name: "Read", arguments: { path: "a.ts" } },
          ],
        },
        { kind: "report", id: "submit-1", report: "Final after tool tail compaction." },
      ],
      requests,
    );
    protection.override = () => compactedStandIn();

    const result = await run.run();

    expect(requests).toHaveLength(2);
    expect(countOf(requestText(requests[1]!), CORRECTION)).toBe(1);
    expect(textOf(requests[1]!.at(-1)!)).toBe(CORRECTION);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Final after tool tail compaction.");
  });

  it("keeps queue priority: a steer queued during compaction defers the correction unspent", async () => {
    const requests: LlmMessage[][] = [];
    const { run, agent } = createRun([]);
    agent.streamFunction = scriptedProvider(
      [
        { kind: "text", text: "Progress only." },
        { kind: "text", text: "Still working after the steer." },
        { kind: "report", id: "submit-1", report: "After steer and correction." },
      ],
      requests,
    );
    let compactedOnce = false;
    protection.override = async (input) => {
      if (compactedOnce) {
        const actual = await import("./subagent-context.js");
        void actual;
        return {
          kind: "unchanged" as const,
        };
      }
      compactedOnce = true;
      // A user direction lands while the boundary is compacting.
      run.steer("Please also check the second file.");
      void input;
      return compactedStandIn();
    };

    const result = await run.run();

    expect(requests).toHaveLength(3);
    expect(requestText(requests[1]!)).toContain("compacted summary");
    expect(requestText(requests[1]!)).toContain("Please also check the second file.");
    expect(requestText(requests[1]!)).not.toContain(CORRECTION);
    expect(countOf(requestText(requests[2]!), CORRECTION)).toBe(1);
    expect(textOf(requests[2]!.at(-1)!)).toBe(CORRECTION);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("After steer and correction.");
  });

  it("never crosses a self-handoff segment install", async () => {
    const { run, agent } = createRun([], {
      selfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const armed = assistantMessage([{ type: "text", text: "Progress only." }], "stop");
    agent.state.messages = [
      { role: "user", content: TASK, timestamp: 1 },
      armed,
    ];
    const internals = run as unknown as {
      pendingReportCorrection?: unknown;
      pendingHandoff?: unknown;
      reportRecoveryAttempts: number;
    };
    internals.pendingReportCorrection = {
      turnMessage: armed,
      toolResultIds: new Set<string>(),
      tailRole: "assistant",
      stopReason: "stop",
    };
    internals.pendingHandoff = { text: "handoff summary body" };

    const update = await agent.prepareNextTurnWithContext!(
      { message: armed, toolResults: [] },
      new AbortController().signal,
    );
    const context = update?.context?.messages ?? agent.state.messages;
    const request = await agent.transformContext!(context);

    expect(request.map((m) => JSON.stringify(m)).join("\n")).not.toContain(CORRECTION);
    expect(internals.reportRecoveryAttempts).toBe(0);
    expect(internals.pendingReportCorrection).toBeUndefined();
  });

  it("never fires on an overflow boundary", async () => {
    const { run, agent } = createRun([]);
    const armed = assistantMessage([{ type: "text", text: "Progress only." }], "stop");
    const original: AgentMessage[] = [
      { role: "user", content: TASK, timestamp: 1 },
      armed,
    ];
    agent.state.messages = [...original];
    const internals = run as unknown as {
      pendingReportCorrection?: unknown;
      reportRecoveryAttempts: number;
    };
    internals.pendingReportCorrection = {
      turnMessage: armed,
      toolResultIds: new Set<string>(),
      tailRole: "assistant",
      stopReason: "stop",
    };
    protection.override = () => ({
      kind: "overflow" as const,
      tokens: 999_999,
      hardLimit: 1_000,
    });

    await expect(
      agent.prepareNextTurnWithContext!(
        { message: armed, toolResults: [] },
        new AbortController().signal,
      ),
    ).rejects.toThrow();

    const request = await agent.transformContext!([...original]);
    expect(request.map((m) => JSON.stringify(m)).join("\n")).not.toContain(CORRECTION);
    expect(internals.reportRecoveryAttempts).toBe(0);
    expect(internals.pendingReportCorrection).toBeUndefined();
  });
});
