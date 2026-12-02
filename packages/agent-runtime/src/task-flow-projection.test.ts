import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  DELEGATION_TOOL_NAMES,
  normalizeTaskFlowReasoningReplay,
  PRESERVED_PAIR_TOOL_NAMES,
  projectTaskFlow,
  TASK_FLOW_IMAGE_OMISSION_MARKER,
  TASK_FLOW_REASONING_STANDIN,
} from "./task-flow-projection.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  } as unknown as AgentMessage;
}

function assistant(
  content: unknown[],
  stopReason = "stop",
): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage,
    stopReason,
    timestamp: 2,
  } as unknown as AgentMessage;
}

function toolResult(
  toolCallId: string,
  toolName: string,
  options: { details?: unknown; text?: string; isError?: boolean } = {},
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: options.text ?? "result text" }],
    isError: options.isError === true,
    ...(options.details !== undefined ? { details: options.details } : {}),
    timestamp: 3,
  } as unknown as AgentMessage;
}

function call(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: "toolCall", id, name, arguments: args };
}

function text(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : [])
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const record = block as Record<string, unknown>;
      return typeof record.text === "string" ? record.text : "";
    })
    .join("\n");
}

function kinds(message: AgentMessage): string[] {
  const content = (message as { content?: unknown }).content;
  return (Array.isArray(content) ? content : [])
    .map((block) =>
      block && typeof block === "object"
        ? String((block as { type?: unknown }).type ?? "")
        : "",
    )
    .filter(Boolean);
}

describe("projectTaskFlow", () => {
  it("preserves user and assistant text in original order and roles", () => {
    const source = [
      user("first request"),
      assistant([{ type: "text", text: "first answer" }]),
      user("second request"),
      assistant([{ type: "text", text: "second answer" }]),
    ];

    const { messages, stats } = projectTaskFlow(source);

    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(messages.map((message) => text(message))).toEqual([
      "first request",
      "first answer",
      "second request",
      "second answer",
    ]);
    expect(stats.preservedUsers).toBe(2);
    expect(stats.preservedAssistants).toBe(2);
    expect(stats.projectedMessages).toBe(4);
  });

  it("drops earlier thinking and counts it without keeping a lone thinking turn", () => {
    const source = [
      user("question"),
      assistant([
        { type: "thinking", thinking: "private deliberation", thinkingSignature: "reasoning_content" },
        { type: "text", text: "visible answer" },
      ]),
      assistant([
        { type: "thinking", thinking: "thinking only", thinkingSignature: "reasoning_content" },
      ]),
    ];

    const { messages, stats } = projectTaskFlow(source);

    expect(stats.droppedThinking).toBe(2);
    expect(stats.droppedMessages).toBe(1);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(kinds(messages[1]!)).toEqual(["text"]);
    expect(text(messages[1]!)).not.toContain("private deliberation");
  });

  it("folds an ordinary tool call into one receipt and keeps no orphan result", () => {
    const source = [
      user("read the file"),
      assistant([call("call-1", "Read", { path: "/tmp/a.ts" })], "toolUse"),
      toolResult("call-1", "Read"),
    ];

    const { messages, stats } = projectTaskFlow(source);

    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(kinds(messages[1]!)).toEqual(["text"]);
    expect(text(messages[1]!)).toContain("[historical tool record] callId=call-1 tool=Read status=ok");
    expect(text(messages[1]!)).not.toContain("/tmp/a.ts");
    expect((messages[1]! as { stopReason?: string }).stopReason).toBe("stop");
    expect(stats.toolReceipts).toBe(1);
    expect(stats.droppedMessages).toBe(1);
  });

  it("receipts a delegation without its brief or report", () => {
    const brief = "LONG BRIEF: " + "detail ".repeat(200);
    const report = "LONG REPORT: " + "finding ".repeat(200);
    const source = [
      user("investigate"),
      assistant(
        [call("call-task", "Task", { description: "Map the parser", agent: "explorer", prompt: brief })],
        "toolUse",
      ),
      toolResult("call-task", "Task", {
        details: { delegationId: "delegation-1", agent: "explorer", status: "running" },
        text: report,
      }),
    ];

    const { messages, stats } = projectTaskFlow(source);
    const receipt = text(messages[1]!);

    expect(stats.delegations).toBe(1);
    expect(receipt).toContain("[historical delegation record]");
    expect(receipt).toContain("delegationId=delegation-1");
    expect(receipt).toContain("agent=explorer");
    expect(receipt).toContain('objective="Map the parser"');
    expect(receipt).not.toContain("LONG BRIEF");
    expect(receipt).not.toContain("LONG REPORT");
    expect(kinds(messages[1]!)).toEqual(["text"]);
  });

  it("receipts delegation control calls through their argument ids", () => {
    const source = [
      user("wait for it"),
      assistant(
        [call("call-wait", "TaskWait", { delegationIds: ["delegation-1", "delegation-2"] })],
        "toolUse",
      ),
      toolResult("call-wait", "TaskWait", { text: "LONG REPORT " + "x".repeat(500) }),
    ];

    const { messages } = projectTaskFlow(source);
    const receipt = text(messages[1]!);

    expect(receipt).toContain("tool=TaskWait");
    expect(receipt).toContain("delegationIds=delegation-1,delegation-2");
    expect(receipt).not.toContain("x".repeat(50));
  });

  it("keeps the delegation an argument named when the result recorded none", () => {
    const prompt = "FOLLOW-UP PROMPT: " + "context ".repeat(200);
    const source = [
      user("continue"),
      assistant(
        [call("call-continue", "Task", { delegationId: "delegation-9", prompt })],
        "toolUse",
      ),
      toolResult("call-continue", "Task", { text: "LONG REPORT " + "y".repeat(400) }),
    ];

    const { messages } = projectTaskFlow(source);
    const receipt = text(messages[1]!);

    expect(receipt).toContain("delegationId=delegation-9");
    expect(receipt).not.toContain("FOLLOW-UP PROMPT");
    expect(receipt).not.toContain("y".repeat(50));
  });

  it("keeps only the latest successful committed checklist verbatim", () => {
    const source = [
      user("plan"),
      assistant(
        [call("todo-1", "TodoWrite", { todos: [{ content: "first step", status: "pending" }] })],
        "toolUse",
      ),
      toolResult("todo-1", "TodoWrite", {
        details: { todos: [{ content: "first step", status: "in_progress", priority: "high" }] },
      }),
      assistant(
        [call("todo-2", "TodoWrite", { todos: [{ content: "wrong step", status: "pending" }] })],
        "toolUse",
      ),
      toolResult("todo-2", "TodoWrite", {
        details: { todos: [{ content: "wrong step" }] },
        isError: true,
        text: "write rejected",
      }),
      assistant(
        [call("todo-3", "TodoWrite", { todos: [{ content: "final step" }] })],
        "toolUse",
      ),
      toolResult("todo-3", "TodoWrite", {
        details: { todos: [{ content: "final step", status: "completed", priority: "medium" }] },
      }),
    ];

    const { messages, stats } = projectTaskFlow(source);
    const todo = messages
      .map((message) => text(message))
      .filter((value) => value.includes("[historical todo list]"))
      .join("\n");

    expect(stats.todoWrites).toBe(1);
    expect(todo).toContain("[historical todo list] callId=todo-3 status=ok");
    expect(todo).toContain("- [completed] final step (priority: medium)");
    expect(todo).not.toContain("first step");
    expect(todo).not.toContain("wrong step");
  });

  it("never shortens the committed checklist itself", () => {
    const long =
      "step " + "abcdefghij".repeat(80);
    const source = [
      user("plan"),
      assistant([call("todo-1", "TodoWrite", { todos: [] })], "toolUse"),
      toolResult("todo-1", "TodoWrite", {
        details: { todos: [{ content: long, status: "pending" }] },
      }),
    ];

    const { messages, stats } = projectTaskFlow(source);

    expect(text(messages[1]!)).toContain(long);
    expect(stats.truncatedReceipts).toBe(0);
  });

  it("keeps a successful Skill pair as a real call and result", () => {
    const source = [
      user("use the skill"),
      assistant([call("call-skill", "Skill", { name: "demo" })], "toolUse"),
      toolResult("call-skill", "Skill", { text: "skill document" }),
      assistant([{ type: "text", text: "done" }]),
    ];

    const { messages, stats } = projectTaskFlow(source);

    expect(stats.skillCalls).toBe(1);
    expect(kinds(messages[1]!)).toEqual(["toolCall"]);
    expect((messages[1]! as { stopReason?: string }).stopReason).toBe("toolUse");
    expect(messages[2]!.role).toBe("toolResult");
    expect(text(messages[2]!)).toBe("skill document");
  });

  it("keeps the user's exact text and drops every original image block", () => {
    const source = [
      user("first request"),
      assistant([{ type: "text", text: "first answer" }]),
      {
        role: "user",
        content: [
          { type: "text", text: "look " },
          { type: "image", data: "QUJD", mimeType: "image/png" },
          { type: "text", text: " please" },
        ],
        timestamp: 2,
      } as unknown as AgentMessage,
    ];

    const { messages, stats } = projectTaskFlow(source);

    // The text runs stay verbatim and in their own order; only the picture goes.
    expect(kinds(messages[2]!)).toEqual(["text", "text"]);
    expect((messages[2] as { content: unknown }).content).toEqual([
      { type: "text", text: "look " },
      { type: "text", text: " please" },
    ]);
    expect(stats.preservedUsers).toBe(2);
    expect(JSON.stringify(messages)).not.toContain("QUJD");
    expect(JSON.stringify(messages)).not.toContain(TASK_FLOW_IMAGE_OMISSION_MARKER);
  });

  it("keeps an image-only user message in place behind one omission marker", () => {
    const source = [
      {
        role: "user",
        content: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
        timestamp: 1,
      } as unknown as AgentMessage,
      assistant([{ type: "text", text: "described it" }]),
    ];

    const { messages, stats } = projectTaskFlow(source);

    // The turn keeps its role, order, and position; the bytes do not survive.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect((messages[0] as { content: unknown }).content).toEqual([
      { type: "text", text: TASK_FLOW_IMAGE_OMISSION_MARKER },
    ]);
    expect(stats.preservedUsers).toBe(1);
    expect(JSON.stringify(messages)).not.toContain("QUJD");
  });

  it("puts the recorded reference back where it dropped an image block", () => {
    const source = [
      user("first request"),
      assistant([{ type: "text", text: "first answer" }]),
      {
        role: "user",
        content: [
          { type: "text", text: "look " },
          { type: "image", data: "QUJD", mimeType: "image/png" },
          { type: "text", text: " please" },
        ],
        timestamp: 2,
      } as unknown as AgentMessage,
    ];

    const { messages } = projectTaskFlow(source, {
      imageReferences: [undefined, undefined, ["@/scratch/a.png"]],
    });

    // The reference takes the block's position, so the message reads exactly as
    // the user wrote it, without a byte of the picture.
    expect((messages[2] as { content: unknown }).content).toEqual([
      { type: "text", text: "look " },
      { type: "text", text: "@/scratch/a.png" },
      { type: "text", text: " please" },
    ]);
    expect(JSON.stringify(messages)).not.toContain("QUJD");
  });

  it("keeps an image-only message as its recorded reference instead of a marker", () => {
    const source = [
      {
        role: "user",
        content: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
        timestamp: 1,
      } as unknown as AgentMessage,
      assistant([{ type: "text", text: "described it" }]),
    ];

    const { messages } = projectTaskFlow(source, {
      imageReferences: [["@/scratch/only.png"], undefined],
    });

    expect((messages[0] as { content: unknown }).content).toEqual([
      { type: "text", text: "@/scratch/only.png" },
    ]);
    expect(JSON.stringify(messages)).not.toContain("QUJD");
    expect(JSON.stringify(messages)).not.toContain(
      TASK_FLOW_IMAGE_OMISSION_MARKER,
    );
  });

  it("does not repeat a reference the message's own text already carries", () => {
    const source = [
      {
        role: "user",
        content: [
          { type: "image", data: "QUJD", mimeType: "image/png" },
          { type: "text", text: " and again @/scratch/a.png" },
        ],
        timestamp: 1,
      } as unknown as AgentMessage,
    ];

    const { messages } = projectTaskFlow(source, {
      imageReferences: [["@/scratch/a.png"]],
    });

    expect((messages[0] as { content: unknown }).content).toEqual([
      { type: "text", text: " and again @/scratch/a.png" },
    ]);
    expect(
      JSON.stringify(messages).split("@/scratch/a.png").length - 1,
    ).toBe(1);
  });

  it("keeps a retained Skill result's text and drops its image bytes", () => {
    const source = [
      user("use the skill"),
      assistant([call("call-skill", "Skill", { name: "demo" })], "toolUse"),
      {
        role: "toolResult",
        toolCallId: "call-skill",
        toolName: "Skill",
        content: [
          { type: "text", text: "skill document" },
          { type: "image", data: "REVG", mimeType: "image/png" },
        ],
        isError: false,
        timestamp: 3,
      } as unknown as AgentMessage,
    ];

    const { messages } = projectTaskFlow(source);

    // The kept pair stays a pair; only the picture leaves the result.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    expect((messages[2] as { content: unknown }).content).toEqual([
      { type: "text", text: "skill document" },
    ]);
    expect(JSON.stringify(messages)).not.toContain("REVG");
  });

  it("keeps one omission marker for a retained result that held only an image", () => {
    const source = [
      user("use the skill"),
      assistant([call("call-skill", "Skill", { name: "demo" })], "toolUse"),
      {
        role: "toolResult",
        toolCallId: "call-skill",
        toolName: "Skill",
        content: [{ type: "image", data: "REVG", mimeType: "image/png" }],
        isError: false,
        timestamp: 3,
      } as unknown as AgentMessage,
    ];

    const { messages } = projectTaskFlow(source);

    // The call it answers still has a non-empty result, so the provider accepts
    // the pair; the marker names no path and describes no picture.
    expect((messages[2] as { content: unknown }).content).toEqual([
      { type: "text", text: TASK_FLOW_IMAGE_OMISSION_MARKER },
    ]);
    expect(JSON.stringify(messages)).not.toContain("REVG");
  });

  it("keeps a successful asktool answer and never invents one for a skipped question", () => {
    const kept = [
      user("ask me"),
      assistant([call("call-ask", "asktool", { question: "Which file?" })], "toolUse"),
      toolResult("call-ask", "asktool", { text: "src/app.ts" }),
    ];
    const skipped = [
      user("ask me"),
      assistant([call("call-ask", "asktool", { question: "Which file?" })], "toolUse"),
      toolResult("call-ask", "asktool", { text: "The user skipped the question.", isError: true }),
    ];

    const answered = projectTaskFlow(kept);
    expect(answered.stats.askToolCalls).toBe(1);
    expect(answered.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);

    const dropped = projectTaskFlow(skipped);
    expect(dropped.stats.askToolCalls).toBe(0);
    expect(dropped.stats.toolReceipts).toBe(1);
    expect(dropped.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(text(dropped.messages[1]!)).toContain("status=error");
    expect(text(dropped.messages[1]!)).not.toContain("src/app.ts");
  });

  it("skips system declarations instead of relabelling them as user turns", () => {
    const source = [
      { role: "system", content: [{ type: "text", text: "system rules" }], timestamp: 0 } as unknown as AgentMessage,
      user("hello"),
    ];

    const { messages } = projectTaskFlow(source);

    expect(messages.map((message) => message.role)).toEqual(["user"]);
    expect(messages.some((message) => text(message).includes("system rules"))).toBe(false);
  });

  it("reduces a hosted search round to metadata without the wire payload", () => {
    const source = [
      user("search the web"),
      assistant([
        {
          type: "hostedSearch",
          phase: "search",
          blockId: "srch-1",
          input: { query: "latest release" },
          status: "completed",
          wire: { secretResults: ["page one", "page two"] },
        },
        { type: "text", text: "summary of findings" },
      ]),
    ];

    const { messages, stats } = projectTaskFlow(source);
    const receipt = text(messages[1]!);

    expect(stats.hostedSearchReceipts).toBe(1);
    // The real answer text stays its own block; the metadata receipt is appended.
    expect(kinds(messages[1]!)).toEqual(["text", "text"]);
    expect(receipt).toContain("[historical web search record] blockId=srch-1 phase=search status=completed");
    expect(receipt).toContain('query="latest release"');
    expect(receipt).not.toContain("page one");
    expect(receipt).toContain("summary of findings");
  });

  it("stamps every documented count and no removed one", () => {
    const { stats } = projectTaskFlow([user("hi"), assistant([{ type: "text", text: "hello" }])]);

    expect(Object.keys(stats).sort()).toEqual(
      [
        "askToolCalls",
        "delegations",
        "droppedMessages",
        "droppedThinking",
        "hostedSearchReceipts",
        "preservedAssistants",
        "preservedUsers",
        "projectedMessages",
        "skillCalls",
        "sourceMessages",
        "todoWrites",
        "toolReceipts",
        "truncatedReceipts",
        "version",
      ].sort(),
    );
    expect(stats).not.toHaveProperty("truncated");
    expect(DELEGATION_TOOL_NAMES).toEqual([
      "Task",
      "TaskWait",
      "TaskList",
      "TaskSteer",
      "TaskStop",
    ]);
    expect(PRESERVED_PAIR_TOOL_NAMES).toEqual(["Skill", "asktool"]);
  });
});

describe("normalizeTaskFlowReasoningReplay", () => {
  const projected = [
    user("hello"),
    assistant([{ type: "text", text: "hi there" }]),
    user("again"),
    assistant([{ type: "text", text: "still here" }]),
  ];

  it("adds one non-substantive thinking block per assistant for strict relays", () => {
    const identity = {
      api: "openai-completions" as const,
      provider: "deepseek",
      model: "deepseek-chat",
      requiresCompletionsReasoningReplay: true,
    };

    const messages = normalizeTaskFlowReasoningReplay(projected, identity);

    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const assistantMessage = message as {
        api?: string;
        provider?: string;
        model?: string;
        content: Array<Record<string, unknown>>;
      };
      expect(assistantMessage.api).toBe("openai-completions");
      expect(assistantMessage.provider).toBe("deepseek");
      expect(assistantMessage.model).toBe("deepseek-chat");
      expect(assistantMessage.content[0]).toEqual({
        type: "thinking",
        thinking: TASK_FLOW_REASONING_STANDIN,
        thinkingSignature: "reasoning_content",
      });
      const thinking = assistantMessage.content
        .filter((block) => block.type === "thinking")
        .map((block) => String(block.thinking));
      expect(thinking).toEqual([TASK_FLOW_REASONING_STANDIN]);
      expect(text(message)).toContain(
        message === messages[1] ? "hi there" : "still here",
      );
    }
    // Roles are untouched: no assistant text becomes a user turn.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(messages.some((message) => text(message) === TASK_FLOW_REASONING_STANDIN)).toBe(false);
  });

  it("leaves non-strict identities without thinking blocks", () => {
    const messages = normalizeTaskFlowReasoningReplay(projected, {
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude",
    });

    expect(messages.map((message) => kinds(message))).toEqual([
      ["text"],
      ["text"],
      ["text"],
      ["text"],
    ]);
  });
});
