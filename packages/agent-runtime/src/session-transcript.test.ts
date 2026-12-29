import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  type CommandShellOption,
  type ContextCompactionRecord,
  type SessionThinkingLevel,
  type UiMessage,
} from "@pi-desktop/shared";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { modelConfigFromPi } from "./model-capabilities.js";
import {
  DesktopAgentRuntime,
  TOOL_SEARCH_NAME as runtimeToolSearchName,
  toolResultFromUi as runtimeToolResultFromUi,
} from "./runtime.js";
import {
  TOOL_SEARCH_NAME,
  toolResultFromUi,
} from "./transcript-row-messages.js";
import type { RuntimeProviderConfig } from "./runtime.js";
import { HYBRID_BOUNDARY_NOTICE } from "./task-flow-rebuild.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import { durableTranscriptSnapshot } from "./compaction-source-test-fixture.js";

const provider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
  modelConfig: {
    source: "generic",
    name: "Local Catalog Model",
    baseUrl: "https://catalog.invalid/v1",
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 256_000,
    maxTokens: 32_000,
  },
};

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

/**
 * A DeepSeek Completions binding: the one frame whose assistant replay carries
 * a `thinkingSignature`, so a restored reasoning block survives the adapter.
 */
function deepSeekProvider(): RuntimeProviderConfig {
  const flash = Object.values(DEEPSEEK_MODELS).find(
    (model) => model.id === "deepseek-flash",
  );
  if (!flash) throw new Error("Missing published Flash model");
  return {
    id: "flash-fixture",
    name: "Flash fixture",
    modelId: flash.id,
    baseUrl: flash.baseUrl,
    apiKey: "fixture",
    authKind: "api_key",
    supportsReasoning: true,
    supportedThinkingLevels: ["high"],
    // Main sends this projection across the sidecar boundary.
    modelConfig: JSON.parse(JSON.stringify(modelConfigFromPi(flash))),
  };
}

function createRuntime(
  history: UiMessage[],
  host: { call: ReturnType<typeof vi.fn> } = { call: vi.fn().mockResolvedValue(undefined) },
  providerConfig: RuntimeProviderConfig = provider,
): DesktopAgentRuntime {
  // The durable line the runtime captures from: the seeded history plus every
  // row main would have persisted (appendMessage calls and settled
  // message_end rows) in order. Serving it through the host mock keeps the
  // mock's call log, which appendedCheckpoints reads.
  const durableMessages: UiMessage[] = [...history];
  const durableCompactions: ContextCompactionRecord[] = [];
  const upsertDurable = (row: UiMessage) => {
    const at = durableMessages.findIndex((m) => m.id === row.id);
    if (at >= 0) durableMessages[at] = row;
    else durableMessages.push(row);
  };
  const previous = host.call.getMockImplementation() as
    | ((method: string, params: Record<string, unknown>) => Promise<unknown>)
    | undefined;
  host.call.mockImplementation(
    async (method: string, params: Record<string, unknown>) => {
      if (method === COMPACTION_SOURCE_METHOD) {
        return durableTranscriptSnapshot(
          { messages: durableMessages, compactions: durableCompactions },
          typeof params?.throughMessageId === "string"
            ? params.throughMessageId
            : undefined,
        );
      }
      if (method === "session.appendMessage") {
        const message = params?.message as UiMessage | undefined;
        if (message?.id) upsertDurable(message);
        return { ok: true };
      }
      if (method === "session.appendCompaction") {
        durableCompactions.push(
          (params as { compaction: ContextCompactionRecord }).compaction,
        );
        return { ok: true, compaction: (params as { compaction: ContextCompactionRecord }).compaction };
      }
      return previous ? previous(method, params) : undefined;
    },
  );
  return new DesktopAgentRuntime({
    host: host as never,
    sessionId: "session-1",
    provider: providerConfig,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history,
    projectPath: undefined,
    workspaceRoot: undefined,
    scratchDir: undefined,
    onEvent: (envelope: unknown) => {
      const event = (envelope as { event?: Record<string, unknown> }).event;
      if (!event) return;
      if (event.type === "message_end") {
        const message = event.message as UiMessage | undefined;
        if (message?.id && message.role !== "system") upsertDurable(message);
      }
    },
  });
}

/** The provider-safe view of the session's one transcript, as replay reads it. */
function providerMessages(runtime: DesktopAgentRuntime): AgentMessage[] {
  const transcript = (
    runtime as unknown as {
      transcript: { entries(): Array<{ message: AgentMessage }> };
    }
  ).transcript;
  return transcript.entries().map((entry) => entry.message);
}

/** Point the runtime at one fake provider reply for the next request. */
function installReply(
  runtime: DesktopAgentRuntime,
  reply: AssistantMessage,
): void {
  const fakeModels = {
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: reply });
        stream.push({ type: "done", reason: reply.stopReason as never, message: reply });
        stream.end(reply);
      });
      return stream;
    },
  };
  Object.defineProperty(runtime as any, "models", {
    configurable: true,
    get: () => fakeModels,
    set: () => undefined,
  });
}

/** A provider reply the fake model stream settles with. */
function streamedReply(text: string, stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "openai-completions",
    provider: provider.id,
    model: provider.modelId,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 1_785_196_800_000,
  } as unknown as AssistantMessage;
}

function appendedCheckpoints(host: { call: ReturnType<typeof vi.fn> }): ContextCompactionRecord[] {
  return host.call.mock.calls
    .filter(([method]) => method === "session.appendCompaction")
    .map(([, payload]) => (payload as { compaction: ContextCompactionRecord }).compaction);
}
/**
 * The projected rows of one rebuild tail, with the boundary notice out and the
 * wall-clock timestamp normalized away: a live row stamps `Date.now()` and the
 * same row reloaded stamps its `createdAt`, which is not a difference in what
 * the projection said.
 */
function projectedRows(tail: readonly AgentMessage[], notice: string): AgentMessage[] {
  const rows = tail.filter((message) => !JSON.stringify(message).includes(notice));
  return JSON.parse(
    JSON.stringify(rows, (key, value) => (key === "timestamp" ? undefined : value)),
  ) as AgentMessage[];
}

/** The persisted transcript rows of one turn whose response never completed. */
function unfinishedTurn(status: "error" | "aborted"): UiMessage[] {
  return [
    { id: "u1", role: "user", content: "explain", createdAt: "2026-07-28T00:00:00Z", status: "complete" },
    {
      id: "a1",
      role: "assistant",
      content: "half an answer",
      createdAt: "2026-07-28T00:00:01Z",
      status,
      ...(status === "error" ? { isError: true } : {}),
    },
  ];
}

describe("live and restored history are one transcript", () => {
  it("keeps an interrupted answer's visible text as plain history on both sides", async () => {
    const liveHost = { call: vi.fn().mockResolvedValue(undefined) };
    const live = createRuntime([], liveHost);
    let liveTail: AgentMessage[];
    try {
      installReply(live, streamedReply("half an answer", "aborted"));
      // Main durable-appends the prompt row before dispatching the turn;
      // the runtime never re-emits it, so the capture's durable line must
      // already hold it under the same id.
      await liveHost.call("session.appendMessage", {
        sessionId: "session-1",
        message: {
          id: "live-u1",
          role: "user",
          content: "explain",
          createdAt: new Date().toISOString(),
          status: "complete",
        },
      });
      await live.prompt({ text: "explain" }, "live-u1", "turn-1");
      expect(await live.requestTaskFlowRebuild()).toBe(true);
      liveTail = appendedCheckpoints(liveHost)[0]!.retainedTail as AgentMessage[];
    } finally {
      await live.dispose();
    }

    const reloadedHost = { call: vi.fn().mockResolvedValue(undefined) };
    const reloaded = createRuntime(unfinishedTurn("aborted"), reloadedHost);
    let reloadedTail: AgentMessage[];
    try {
      expect(await reloaded.requestTaskFlowRebuild()).toBe(true);
      reloadedTail = appendedCheckpoints(reloadedHost)[0]!.retainedTail as AgentMessage[];
    } finally {
      await reloaded.dispose();
    }

    // The manual rebuild is the one hybrid: an aborted attempt never becomes
    // the cut, and its visible text stays in the task suffix as plain history
    // (failure fields stripped, stop reason normalized) on the live side and
    // the reloaded side alike — error observability does not depend on which
    // side of the cut, or which mode the caller asked for, rebuilt it.
    expect(JSON.stringify(liveTail)).toContain("half an answer");
    expect(JSON.stringify(reloadedTail)).toContain("half an answer");
    for (const tail of [liveTail, reloadedTail]) {
      expect(
        (tail as Array<{ stopReason?: string }>).some(
          (message) => message.stopReason === "aborted",
        ),
      ).toBe(false);
    }
    // One projection of one history: both tails hold the same visible rows.
    const visible = (tail: AgentMessage[]) =>
      projectedRows(tail, HYBRID_BOUNDARY_NOTICE).map((row) => ({
        role: row.role,
        content: JSON.stringify((row as { content?: unknown }).content),
      }));
    expect(visible(reloadedTail)).toEqual(visible(liveTail));
    expect(visible(liveTail).map((row) => row.role)).toEqual(["user", "assistant"]);
  });

  it("keeps a reloaded interrupted attempt's visible text as plain history", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    // The persisted row carries what the reader saw: the thinking it showed
    // before it streamed its text, and the interruption itself.
    const runtime = createRuntime(
      [
        {
          id: "u1",
          role: "user",
          content: "explain",
          createdAt: "2026-07-28T00:00:00Z",
          status: "complete",
        },
        {
          id: "a1",
          role: "assistant",
          content: "half an answer",
          thinking: "considering the question",
          createdAt: "2026-07-28T00:00:01Z",
          status: "aborted",
        },
        {
          id: "u2",
          role: "user",
          content: "continue",
          createdAt: "2026-07-28T00:00:02Z",
          status: "complete",
        },
      ],
      host,
    );
    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      const rows = projectedRows(
        appendedCheckpoints(host)[0]!.retainedTail as AgentMessage[],
        HYBRID_BOUNDARY_NOTICE,
      );
      const answer = rows.find((row) => row.role === "assistant");
      expect(JSON.stringify(answer)).toContain("half an answer");
      // The hybrid task suffix keeps what a reader saw, not how the attempt
      // ended: thinking is dropped, and the failure never travels.
      expect(JSON.stringify(answer)).not.toContain("considering the question");
      expect((answer as { content: unknown[] }).content).toEqual([
        { type: "text", text: "half an answer" },
      ]);
      expect((answer as { stopReason?: string }).stopReason).toBe("stop");
      // The row keeps the place it held between the two user turns, exactly
      // where the provider-safe view leaves it.
      expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "user"]);
      expect(JSON.stringify(rows.at(-1))).toContain("continue");
    } finally {
      await runtime.dispose();
    }
  });

  it("records nothing for a failed attempt that showed nothing", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime(
      [
        {
          id: "u1",
          role: "user",
          content: "explain",
          createdAt: "2026-07-28T00:00:00Z",
          status: "complete",
        },
        {
          id: "a1",
          role: "assistant",
          content: "   ",
          createdAt: "2026-07-28T00:00:01Z",
          status: "error",
          isError: true,
        },
      ],
      host,
    );
    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      const rows = projectedRows(
        appendedCheckpoints(host)[0]!.retainedTail as AgentMessage[],
        HYBRID_BOUNDARY_NOTICE,
      );
      // An empty attempt is not history a reader could see, so neither the
      // hybrid rebuild nor the provider view has anything to carry.
      expect(rows.map((row) => row.role)).toEqual(["user"]);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("restored rows reach the provider view", () => {
  it("restores reasoning and text as the blocks the row recorded", async () => {
    const history: UiMessage[] = [
      {
        id: "u1",
        role: "user",
        content: "explain",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "a1",
        role: "assistant",
        content: "the answer",
        thinking: "weighing the question",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime(history);
    try {
      const messages = providerMessages(runtime);
      expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      const answer = messages[1] as { content: unknown[]; stopReason?: string };
      // A restored row reads what it read live: reasoning first, then the text.
      expect(answer.content).toEqual([
        { type: "thinking", thinking: "weighing the question" },
        { type: "text", text: "the answer" },
      ]);
      expect(answer.stopReason).toBe("stop");
    } finally {
      await runtime.dispose();
    }
  });

  it("restores a stored signature without synthesizing one", async () => {
    const signature = JSON.stringify([
      { type: "reasoning.text", text: "weighing", signature: "upstream-sig" },
    ]);
    const history: UiMessage[] = [
      {
        id: "a1",
        role: "assistant",
        content: "the answer",
        thinking: "weighing the question",
        thinkingSignature: signature,
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime(history, undefined, deepSeekProvider());
    try {
      const answer = providerMessages(runtime)[0] as { content: unknown[] };
      expect(answer.content).toEqual([
        {
          type: "thinking",
          thinking: "weighing the question",
          thinkingSignature: signature,
        },
        { type: "text", text: "the answer" },
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it("gives a tool row whose assistant row is lost a carrier", async () => {
    const history: UiMessage[] = [
      {
        id: "u1",
        role: "user",
        content: "read the file",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "t1",
        role: "tool",
        content: "",
        toolCallId: "call-1",
        toolName: "Read",
        toolArgs: { path: "src/app.ts" },
        toolResult: { content: [{ type: "text", text: "body" }] },
        toolStatus: "success",
        createdAt: "2026-07-28T00:00:01Z",
      },
    ];
    const runtime = createRuntime(history);
    try {
      const messages = providerMessages(runtime);
      // Providers reject an unpaired toolUse, so the lost assistant row is
      // replaced by a carrier holding the call.
      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
      ]);
      expect((messages[1] as { content: unknown[] }).content).toEqual([
        {
          type: "toolCall",
          id: "call-1",
          name: "Read",
          arguments: { path: "src/app.ts" },
        },
      ]);
      expect((messages[1] as { stopReason?: string }).stopReason).toBe("toolUse");
      expect(messages[2]).toMatchObject({
        toolCallId: "call-1",
        content: [{ type: "text", text: "body" }],
        isError: false,
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("restores each tool result in the shape the tool produced", async () => {
    const history: UiMessage[] = [
      {
        id: "a1",
        role: "assistant",
        content: "reading",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "t1",
        role: "tool",
        content: "",
        toolCallId: "call-1",
        toolName: "Read",
        toolResult: {
          path: "shot.png",
          text: "Image file shot.png (17 bytes, image/png).",
          images: [{ data: "cG5nLWJ5dGVz", mimeType: "image/png" }],
        },
        toolStatus: "success",
        createdAt: "2026-07-28T00:00:02Z",
      },
      {
        id: "t2",
        role: "tool",
        content: "",
        toolCallId: "call-2",
        toolName: "plugin_shot",
        // A plugin may return a bare content-block array (#1360).
        toolResult: [
          { type: "text", text: "plugin screenshot" },
          { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
        ],
        toolStatus: "success",
        createdAt: "2026-07-28T00:00:03Z",
      },
      {
        id: "t3",
        role: "tool",
        content: "",
        toolCallId: "call-3",
        toolName: "ToolSearch",
        toolResult: {
          content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview." }],
          details: { query: "BrowserPreview", activated: ["BrowserPreview"] },
        },
        toolStatus: "success",
        createdAt: "2026-07-28T00:00:04Z",
      },
    ];
    const runtime = createRuntime(history);
    try {
      const results = providerMessages(runtime).filter(
        (message) => message.role === "toolResult",
      );
      expect(results).toHaveLength(3);
      // The picture stays image content, not base64 in the text channel (#1073).
      expect(results[0].content).toEqual([
        { type: "text", text: expect.stringContaining("shot.png") },
        { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
      ]);
      expect(results[1].content).toEqual([
        { type: "text", text: "plugin screenshot" },
        { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
      ]);
      // An activation recorded under the older marker is still replayable.
      expect(results[2]).toMatchObject({
        toolName: "ToolSearch",
        details: { addedToolNames: ["BrowserPreview"] },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps the provider identity a row recorded", async () => {
    const history: UiMessage[] = [
      {
        id: "a1",
        role: "assistant",
        content: "the answer",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
        providerId: "other-account",
        modelId: "other-model",
      },
    ];
    const runtime = createRuntime(history);
    try {
      // Pi compares its vendor identity to decide whether native thinking can
      // be replayed, so a row written by another account keeps that source
      // instead of inheriting this session's current model identity.
      expect(providerMessages(runtime)[0]).toMatchObject({
        role: "assistant",
        provider: "other-account",
        model: "other-model",
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("replays hosted-search parts between reasoning and text", async () => {
    const history: UiMessage[] = [
      {
        id: "a1",
        role: "assistant",
        content: "the answer",
        thinking: "weighing the question",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
        hostedSearch: {
          status: "completed",
          rounds: [],
          replay: [
            {
              type: "hostedSearch",
              phase: "web_search_call",
              blockId: "ws_fixture",
              wire: {
                type: "web_search_call",
                id: "ws_fixture",
                status: "completed",
                action: { type: "search", query: "fixture" },
              },
            },
          ],
        },
      },
    ];
    const runtime = createRuntime(history);
    try {
      // Grounding survives a restart only by replaying the search parts where
      // the provider saw them: after reasoning, before the answer text.
      const blocks = (providerMessages(runtime)[0] as { content: Array<{ type: string }> })
        .content;
      expect(blocks.map((block) => block.type)).toEqual([
        "thinking",
        "hostedSearch",
        "text",
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it("re-exports the shared tool-result restore as the same function", () => {
    // The package API keeps `toolResultFromUi` on the runtime module; it must
    // be the shared implementation, not a second copy that can drift.
    expect(runtimeToolResultFromUi).toBe(toolResultFromUi);
    expect(runtimeToolSearchName).toBe(TOOL_SEARCH_NAME);
  });
});
