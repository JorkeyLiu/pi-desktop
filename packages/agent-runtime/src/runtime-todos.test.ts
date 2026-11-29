import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import { DesktopAgentRuntime } from "./runtime.js";

describe("TodoWrite Agent user path", () => {
  it("declares TodoWrite on the first Agent request and calls it directly", async () => {
    const content = "😀".repeat(501);
    const requests: Context[] = [];
    const hostCall = vi.fn(async (method: string) => method === "tools.execute"
      ? { ok: true, content: { content: [{ type: "text", text: "Checklist updated: 0/1 completed [1 item(s) were truncated to 500 characters]" }], details: { revision: 1 } } }
      : undefined);
    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall as never },
      sessionId: "todo-session",
      mode: "agent",
      provider: { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", modelId: "local-model", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off",
      onEvent: () => undefined,
    });
    // TodoWrite is core: the model calls it on the first turn, with no
    // ToolSearch discovery round trip first.
    let round = 0;
    const streamSimple = (_model: unknown, context: Context) => {
      requests.push({ ...context, messages: [...context.messages] });
      round += 1;
      const toolCall: ToolCall | undefined = round === 1
        ? { type: "toolCall" as const, id: "write-todos", name: "TodoWrite", arguments: { todos: [{ content, status: "in_progress" }] } }
        : undefined;
      const message: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: toolCall ? [toolCall] : [{ type: "text", text: "Checklist updated." }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: toolCall ? "toolUse" : "stop", timestamp: round,
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
        stream.end(message);
      });
      return stream;
    };
    // Replace only the external provider transport; keep discovery, validation,
    // execution, host forwarding, and tool-result replay on the real runtime.
    (runtime as unknown as { models: { streamSimple: typeof streamSimple } }).models = { streamSimple };
    try {
      // The first provider request already declares TodoWrite: it is core,
      // not an on-demand catalog row.
      const firstTools = ((runtime as unknown as { agent: { state: { tools: Array<{ name: string }> } } }).agent.state.tools).map((tool) => tool.name);
      expect(firstTools).toContain("TodoWrite");
      expect((runtime as unknown as { deferredToolNames: Set<string> }).deferredToolNames.has("TodoWrite")).toBe(false);
      await runtime.prompt("Track the implementation steps.", "user-todo", "turn-todo");
      const result = requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === "write-todos");
      expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: expect.stringContaining("truncated to 500 characters") }] });
      expect(hostCall).toHaveBeenCalledWith("tools.execute", expect.objectContaining({
        sessionId: "todo-session", turnId: "turn-todo", toolName: "TodoWrite",
        args: { todos: [{ content, status: "in_progress" }] },
      }));
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps the committed checklist the host returned on the row that wrote it", async () => {
    // The card a reader sees is built from the `tool_end` result, so the list
    // the host committed — normalized, not the argument that was sent — has to
    // survive the runtime's own result mapping intact.
    const committed = [
      { content: "x".repeat(500), status: "in_progress", priority: "high" },
      { content: "Second active item", status: "pending", priority: "medium" },
    ];
    const content = {
      text: "Checklist updated: 0/2 completed; current: xxx",
      revision: 7,
      summary: { completed: 0, total: 2, inProgress: 1, cancelled: 0 },
      warnings: ["1 item(s) were truncated to 500 characters"],
      todos: committed,
    };
    const hostCall = vi.fn(async (method: string) => method === "tools.execute"
      ? { ok: true, content }
      : undefined);
    const events: Array<Record<string, unknown>> = [];
    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall as never },
      sessionId: "todo-session",
      mode: "agent",
      provider: { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", modelId: "local-model", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off",
      onEvent: ({ event }) => {
        if (event.type === "tool_end") events.push(event as unknown as Record<string, unknown>);
      },
    });
    let round = 0;
    const streamSimple = () => {
      round += 1;
      // TodoWrite is core, so the production path calls it directly: no
      // ToolSearch discovery round precedes the write.
      const toolCall: ToolCall | undefined = round === 1
        ? { type: "toolCall" as const, id: "write-todos", name: "TodoWrite", arguments: { todos: [{ content: "raw", status: "in_progress" }] } }
        : undefined;
      const message: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: toolCall ? [toolCall] : [{ type: "text", text: "Checklist updated." }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: toolCall ? "toolUse" : "stop", timestamp: round,
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
        stream.end(message);
      });
      return stream;
    };
    (runtime as unknown as { models: { streamSimple: typeof streamSimple } }).models = { streamSimple };
    try {
      expect((runtime as unknown as { deferredToolNames: Set<string> }).deferredToolNames.has("TodoWrite")).toBe(false);
      await runtime.prompt("Track the implementation steps.", "user-todo-2", "turn-todo-2");
      const write = events.find((event) => event.toolCallId === "write-todos");
      expect(write).toBeDefined();
      expect((write!.result as { details?: unknown }).details).toMatchObject({ todos: committed });
    } finally {
      await runtime.dispose();
    }
  });
  it("feeds an invalid TodoWrite literal back as one concise error and never runs the host tool", async () => {
    const requests: Context[] = [];
    const hostCall = vi.fn(async () => undefined);
    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall as never },
      sessionId: "todo-session",
      mode: "agent",
      provider: { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", modelId: "local-model", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off",
      onEvent: () => undefined,
    });
    let round = 0;
    const streamSimple = (_model: unknown, context: Context) => {
      requests.push({ ...context, messages: [...context.messages] });
      round += 1;
      const toolCall: ToolCall | undefined = round === 1
        ? { type: "toolCall" as const, id: "write-todos-bad", name: "TodoWrite", arguments: { todos: [{ content: "Write the migration", status: "in_progress" }, { content: "Verify the checklist", status: "pending", priority: "completed" }] } }
        : undefined;
      const message: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: toolCall ? [toolCall] : [{ type: "text", text: "Noted the correction." }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: toolCall ? "toolUse" : "stop", timestamp: round,
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
        stream.end(message);
      });
      return stream;
    };
    // Only the external provider transport is scripted; validation,
    // execution, host forwarding, and tool-result replay stay production.
    (runtime as unknown as { models: { streamSimple: typeof streamSimple } }).models = { streamSimple };
    try {
      await runtime.prompt("Track the implementation steps.", "user-todo-bad", "turn-todo-bad");
      expect(requests.length).toBeGreaterThanOrEqual(2);
      const replay = requests[1]!.messages.find((message) => message.role === "toolResult" && (message as { toolCallId?: string }).toolCallId === "write-todos-bad");
      expect(replay).toMatchObject({ isError: true });
      const blocks = (replay as { content: Array<{ text?: string }> }).content;
      const replayText = blocks.map((block) => block.text ?? "").join("\n");
      expect(replayText).toContain('todos.1.priority: expected one of "high", "medium", "low"; received "completed"');
      expect(replayText).not.toContain("must be equal to constant");
      expect(hostCall).not.toHaveBeenCalledWith("tools.execute", expect.anything());
    } finally {
      await runtime.dispose();
    }
  });
});
