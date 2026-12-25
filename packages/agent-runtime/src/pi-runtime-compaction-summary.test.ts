import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { compact } from "./pi-runtime-compaction-summary.js";
import type { CompactionPreparation } from "./pi-runtime-types.js";

const model = {
  id: "test-model",
  name: "Test Model",
  api: "openai-completions",
  provider: "test-provider",
  baseUrl: "https://example.invalid/v1",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
} as Model<Api>;

function assistantReply(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "## Goal\nsummarize the paste and image" }],
    api: "openai-completions",
    provider: "test-provider",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

describe("compact summary request images", () => {
  it("carries image blocks and pasted text to the summary model request", async () => {
    let captured: Context | undefined;
    const models = {
      completeSimple: async (_model: Model<Api>, context: Context) => {
        captured = context;
        return assistantReply();
      },
    } as unknown as Models;

    const preparation: CompactionPreparation = {
      messagesToSummarize: [
        {
          role: "user",
          content: [
            { type: "text", text: "summarize PASTE-BODY-XYZ please" },
            {
              type: "image",
              data: Buffer.from("fake-png-bytes").toString("base64"),
              mimeType: "image/png",
            },
          ],
          timestamp: 1,
        },
      ] as CompactionPreparation["messagesToSummarize"],
      turnPrefixMessages: [],
      retainedTail: [],
      isSplitTurn: false,
      tokensBefore: 100,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
    };

    const result = await compact(
      preparation,
      models,
      model,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(result.ok).toBe(true);
    expect(captured).toBeDefined();
    const userMessage = captured!.messages.find((message) => message.role === "user");
    expect(userMessage).toBeDefined();
    const content = userMessage!.content;
    expect(Array.isArray(content)).toBe(true);
    const blocks = content as Array<{ type: string; text?: string; data?: string }>;
    expect(blocks.some((block) => block.type === "text" && block.text?.includes("PASTE-BODY-XYZ"))).toBe(true);
    const images = blocks.filter((block) => block.type === "image");
    expect(images).toHaveLength(1);
    expect(images[0]?.data).toBe(Buffer.from("fake-png-bytes").toString("base64"));
  });
});

describe("classic compact serialization unchanged", () => {
  it("still caps tool results at 2000 chars in the captured request", async () => {
    let captured: Context | undefined;
    const models = {
      completeSimple: async (_model: Model<Api>, context: Context) => {
        captured = context;
        return assistantReply();
      },
    } as unknown as Models;
    const preparation: CompactionPreparation = {
      messagesToSummarize: [
        { role: "user", content: "read it", timestamp: 1 },
        {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "Read",
          content: [{ type: "text", text: `HEAD${"x".repeat(6_000)}CLASSIC-TAIL-MARKER` }],
          isError: false,
          timestamp: 2,
        },
      ] as unknown as CompactionPreparation["messagesToSummarize"],
      turnPrefixMessages: [],
      retainedTail: [],
      isSplitTurn: false,
      tokensBefore: 100,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
    };
    const result = await compact(preparation, models, model, undefined, undefined, undefined, undefined, undefined);
    expect(result.ok).toBe(true);
    const prompt = JSON.stringify(captured!.messages);
    expect(prompt).toContain("HEAD");
    expect(prompt).toContain("more characters truncated");
    expect(prompt).not.toContain("CLASSIC-TAIL-MARKER");
  });
});
