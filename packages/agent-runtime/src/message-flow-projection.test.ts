import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { TASK_FLOW_RETAINED_TAIL_SHAPE } from "./compaction-tail.js";
import { projectMessageFlow } from "./message-flow-projection.js";
import { TASK_FLOW_IMAGE_OMISSION_MARKER } from "./task-flow-projection.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function text(value: string) {
  return { type: "text" as const, text: value };
}

function thinking(value: string) {
  return { type: "thinking" as const, thinking: value };
}

function call(id: string, name: string, args: unknown = {}) {
  return { type: "toolCall" as const, id, name, arguments: args };
}

function user(content: unknown, timestamp = 1): AgentMessage {
  return { role: "user", content, timestamp } as unknown as AgentMessage;
}

function assistant(
  content: unknown[],
  stopReason = "stop",
  timestamp = 2,
): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage,
    stopReason,
    timestamp,
  } as unknown as AgentMessage;
}

function toolResult(
  toolCallId: string,
  toolName: string,
  options: { text?: string; isError?: boolean; details?: unknown } = {},
  timestamp = 3,
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [text(options.text ?? "result text")],
    isError: options.isError === true,
    ...(options.details !== undefined ? { details: options.details } : {}),
    timestamp,
  } as unknown as AgentMessage;
}

const toolCallsOf = (message: AgentMessage): string[] => {
  const content: unknown = (message as { content?: unknown }).content;
  return Array.isArray(content)
    ? content.flatMap((block) => {
        const { type, id } = (block ?? {}) as { type?: unknown; id?: unknown };
        return type === "toolCall" && typeof id === "string" ? [id] : [];
      })
    : [];
};

const textsOf = (message: AgentMessage): string => {
  const content: unknown = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content
        .flatMap((block) => {
          const { type, text: value } = (block ?? {}) as {
            type?: unknown;
            text?: unknown;
          };
          return type === "text" && typeof value === "string" ? [value] : [];
        })
        .join("\n")
    : "";
};

describe("projectMessageFlow", () => {
  it("keeps every user message and only the turn's final answer", () => {
    const source = [
      user("first question"),
      assistant([text("progress note")]),
      assistant([call("call-1", "Read")], "toolUse"),
      toolResult("call-1", "Read"),
      assistant([text("the answer")]),
      user("second question"),
      assistant([text("final of turn 2")]),
    ];

    const { messages, stats } = projectMessageFlow(source);

    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(textsOf(messages[0]!)).toBe("first question");
    expect(textsOf(messages[1]!)).toBe("the answer");
    expect(textsOf(messages[2]!)).toBe("second question");
    expect(textsOf(messages[3]!)).toBe("final of turn 2");
    expect(JSON.stringify(messages)).not.toContain("progress note");
    expect(stats).toMatchObject({
      version: 1,
      sourceMessages: 7,
      preservedUsers: 2,
      preservedAssistants: 2,
      toolReceipts: 0,
      delegations: 0,
      skillCalls: 0,
      todoWrites: 0,
    });
  });

  it("treats a turn that ends in activity as having no final answer", () => {
    const source = [
      user("do the work"),
      assistant([text("starting now")]),
      assistant([call("call-1", "Bash")], "toolUse"),
      toolResult("call-1", "Bash"),
    ];

    const { messages, stats } = projectMessageFlow(source);

    expect(messages).toHaveLength(1);
    expect(textsOf(messages[0]!)).toBe("do the work");
    expect(stats.preservedAssistants).toBe(0);
    // The answer text, the tool call and its result contributed nothing here,
    // so all three count as dropped transcript messages.
    expect(stats.droppedMessages).toBe(3);
  });

  it("keeps an error record's visible text but omits a content-free failure frame", () => {
    const source = [
      user("ask"),
      assistant([text("the request failed before any answer")], "error"),
      assistant([], "error"),
      user("try again"),
      assistant([text("the real answer"), thinking("internal")]),
    ];

    const { messages } = projectMessageFlow(source);

    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(textsOf(messages[1]!)).toBe("the request failed before any answer");
    // The provider drops an error frame, so the kept text is a plain historical
    // assistant message rather than a frame the next request would refuse.
    expect((messages[1] as { stopReason?: string }).stopReason).toBe("stop");
    expect(JSON.stringify(messages)).not.toContain("internal");
  });

  it("keeps the successful asktool and Skill pairs and omits every other receipt", () => {
    const source = [
      user("which colour"),
      assistant([call("ask-1", "asktool", { question: "red or blue?" })], "toolUse"),
      toolResult("ask-1", "asktool", { text: "blue, please" }),
      assistant([call("read-1", "Read")], "toolUse"),
      toolResult("read-1", "Read"),
      assistant([call("todo-1", "TodoWrite")], "toolUse"),
      toolResult("todo-1", "TodoWrite", {
        details: { todos: [{ content: "finish", status: "pending", priority: "high" }] },
      }),
      assistant([call("skill-1", "Skill")], "toolUse"),
      toolResult("skill-1", "Skill", { text: "loaded skill body" }),
      assistant([call("task-1", "Task")], "toolUse"),
      toolResult("task-1", "Task", { details: { delegationId: "d-1" } }),
      assistant([text("blue it is")]),
    ];

    const { messages, stats } = projectMessageFlow(source);

    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(toolCallsOf(messages[1]!)).toEqual(["ask-1"]);
    expect((messages[1] as { stopReason?: string }).stopReason).toBe("toolUse");
    expect(textsOf(messages[2]!)).toBe("blue, please");
    // A successful Skill load is instruction, not execution noise: its real
    // call and its document stay a pair, exactly as in task flow.
    expect(toolCallsOf(messages[3]!)).toEqual(["skill-1"]);
    expect(textsOf(messages[4]!)).toBe("loaded skill body");
    expect(textsOf(messages[5]!)).toBe("blue it is");
    const serialized = JSON.stringify(messages);
    for (const omitted of ["read-1", "todo-1", "task-1"]) {
      expect(serialized).not.toContain(omitted);
    }
    expect(stats.askToolCalls).toBe(1);
    expect(stats.skillCalls).toBe(1);
    expect(stats.toolReceipts).toBe(0);
    expect(stats.delegations).toBe(0);
    expect(stats.todoWrites).toBe(0);
  });

  it("keeps a successful Skill result's text and drops its image bytes", () => {
    const source = [
      user("use the skill"),
      assistant([call("skill-1", "Skill", { id: "demo" })], "toolUse"),
      {
        role: "toolResult",
        toolCallId: "skill-1",
        toolName: "Skill",
        content: [
          text("skill document"),
          { type: "image", data: "REVG", mimeType: "image/png" },
        ],
        isError: false,
        timestamp: 3,
      } as unknown as AgentMessage,
    ];

    const { messages, stats } = projectMessageFlow(source);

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
    expect(stats.skillCalls).toBe(1);
  });

  it("never keeps a failed Skill load's body or call", () => {
    const source = [
      user("use the skill"),
      assistant([call("skill-1", "Skill", { id: "demo" })], "toolUse"),
      toolResult("skill-1", "Skill", {
        text: "the skill could not be loaded",
        isError: true,
      }),
      assistant([text("I could not load it")]),
    ];

    const { messages, stats } = projectMessageFlow(source);

    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain("skill-1");
    expect(serialized).not.toContain("the skill could not be loaded");
    expect(stats.skillCalls).toBe(0);
  });

  it("keeps one Skill pair per successful load across repeated rebuilds", () => {
    const source = [
      user("use the skill"),
      assistant([call("skill-1", "Skill", { id: "demo" })], "toolUse"),
      toolResult("skill-1", "Skill", { text: "skill document" }),
    ];

    const first = projectMessageFlow(source);
    const second = projectMessageFlow(source);

    for (const { messages } of [first, second]) {
      expect(JSON.stringify(messages).split("skill document").length - 1).toBe(1);
      expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
    }
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));
  });

  it("never emits a dangling call or an orphan tool result", () => {
    const source = [
      user("work"),
      assistant([call("read-1", "Read"), call("ask-1", "asktool")], "toolUse"),
      // Three results arrive; only the preserved pair's answer may be replayed.
      toolResult("ask-1", "asktool", { text: "answered" }),
      toolResult("read-1", "Read"),
      toolResult("gone-1", "Bash"),
    ];

    const { messages } = projectMessageFlow(source);

    const emittedCalls = messages.flatMap(toolCallsOf);
    const emittedResults = messages
      .filter((message) => message.role === "toolResult")
      .map((message) => (message as { toolCallId: string }).toolCallId);
    expect(emittedCalls).toEqual(["ask-1"]);
    expect(emittedResults).toEqual(["ask-1"]);
    for (const resultId of emittedResults) {
      expect(emittedCalls).toContain(resultId);
    }
  });

  it("restores the recorded @path where it drops an image and keeps no bytes", () => {
    const source = [
      user("first question"),
      assistant([text("first answer")]),
      user([
        text("look "),
        { type: "image", data: "QUJD", mimeType: "image/png" },
        text(" please"),
      ]),
    ];

    const { messages } = projectMessageFlow(source, {
      imageReferences: [undefined, undefined, ["@/scratch/a.png"]],
    });

    // The reference takes the block's position, so the user's own words read
    // exactly as written without a byte of the picture.
    expect((messages[2] as { content: unknown }).content).toEqual([
      { type: "text", text: "look " },
      { type: "text", text: "@/scratch/a.png" },
      { type: "text", text: " please" },
    ]);
    expect(JSON.stringify(messages)).not.toContain("QUJD");
    expect(JSON.stringify(messages)).not.toContain(
      TASK_FLOW_IMAGE_OMISSION_MARKER,
    );
  });

  it("keeps an image-only user message behind the documented omission marker", () => {
    const source = [
      user([{ type: "image", data: "QUJD", mimeType: "image/png" }]),
      assistant([text("described it")]),
    ];

    const { messages, stats } = projectMessageFlow(source);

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

  it("keeps the preserved asktool pair without promoting the text that introduced it", () => {
    const source = [
      user("decide"),
      assistant(
        [text("happy to help"), call("ask-1", "asktool")],
        "toolUse",
      ),
      toolResult("ask-1", "asktool", { text: "use staging" }),
    ];

    const { messages } = projectMessageFlow(source);

    // The answered question reads as a tool row, so the text before it was
    // progress. The real question and its real answer stay a pair; the chatter
    // that introduced the question never becomes history.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    expect(toolCallsOf(messages[1]!)).toEqual(["ask-1"]);
    expect((messages[1] as { stopReason?: string }).stopReason).toBe("toolUse");
    expect(textsOf(messages[1]!)).toBe("");
    expect(textsOf(messages[2]!)).toBe("use staging");
    expect(JSON.stringify(messages)).not.toContain("happy to help");
  });

  it("keeps the tail shape the projection is replayed under", () => {
    expect(TASK_FLOW_RETAINED_TAIL_SHAPE).toBe("task_flow_v1");
  });
});
