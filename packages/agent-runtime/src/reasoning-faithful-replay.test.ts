import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import type { UiMessage } from "@pi-desktop/shared";
import { assistantContent } from "./agent-messages.js";
import { convertToLlm, textFromContent } from "./pi-runtime-messages.js";
import {
  retainedReasoningFromDetails,
  retainedReasoningToMessages,
} from "./reasoning-replay.js";
import { assistantRowMessage } from "./transcript-row-messages.js";

const details = [
  { type: "reasoning.text", text: "upstream trace", signature: "upstream-sig" },
];
const detailsSignature = JSON.stringify(details);
const fieldSignature = "reasoning_content";

function assistant(
  content: unknown[],
  identity: { api: string; provider: string; model: string },
): AgentMessage {
  return {
    role: "assistant",
    content,
    api: identity.api,
    provider: identity.provider,
    model: identity.model,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  } as AgentMessage;
}

const bound = {
  api: "openai-completions" as const,
  provider: "relay",
  model: "reasoning-model",
};
const foreign = {
  api: "openai-completions" as const,
  provider: "relay",
  model: "another-model",
};

function model() {
  return {
    id: bound.model,
    name: "reasoning model",
    api: bound.api,
    provider: bound.provider,
    baseUrl: "https://relay.invalid/v1",
    reasoning: true,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {},
  } as never;
}

const compat = {
  supportsDeveloperRole: false,
  supportsOpenAIGrammarTools: false,
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresThinkingAsText: false,
  requiresReasoningContentOnAssistantMessages: true,
  requiresNonEmptyReasoningReplay: true,
  thinkingFormat: "deepseek" as const,
  deferredToolsMode: "none" as const,
};

function wire(messages: AgentMessage[]): Record<string, unknown>[] {
  return convertMessages(model(), {
    systemPrompt: "",
    messages,
    tools: [],
  } as never, compat as never) as unknown as Record<string, unknown>[];
}

describe("faithful reasoning replay", () => {
  it("assistantContent retains a reasoning_details signature verbatim", () => {
    const projected = assistantContent([
      { type: "text", text: "answer" },
      {
        type: "thinking",
        thinking: "upstream trace",
        thinkingSignature: detailsSignature,
      },
    ]);

    expect(projected.thinking).toBe("upstream trace");
    expect(projected.thinkingSignature).toBe(detailsSignature);
  });

  it("assistantContent retains a provider field signature verbatim", () => {
    const projected = assistantContent([
      { type: "thinking", thinking: "trace", thinkingSignature: fieldSignature },
    ]);

    expect(projected.thinkingSignature).toBe(fieldSignature);
  });

  it("assistantContent skips an empty first signature for the next signed block", () => {
    const projected = assistantContent([
      { type: "thinking", thinking: "first", thinkingSignature: "" },
      { type: "thinking", thinking: "second", thinkingSignature: detailsSignature },
    ]);

    expect(projected.thinkingSignature).toBe(detailsSignature);
  });

  it("drops the whole thinking block for a different provider/api/model", () => {
    const converted = convertToLlm(
      [
        assistant(
          [
            {
              type: "thinking",
              thinking: "private reasoning",
              thinkingSignature: detailsSignature,
            },
            { type: "text", text: "visible answer" },
            { type: "toolCall", id: "call-1", name: "Read", arguments: {} },
          ],
          foreign,
        ),
      ],
      bound,
    );

    expect(converted).toHaveLength(1);
    expect(
      (converted[0]!.content as Array<{ type?: string }>).some(
        (block) => block.type === "thinking",
      ),
    ).toBe(false);
    expect(textFromContent(converted[0]!.content)).toBe("visible answer");
    expect(converted[0]!.content).toContainEqual(
      expect.objectContaining({ type: "toolCall", id: "call-1" }),
    );
  });

  it("keeps reasoning_details on a same-model thinking-only assistant", () => {
    const converted = convertToLlm(
      [
        assistant(
          [
            {
              type: "thinking",
              thinking: "",
              thinkingSignature: detailsSignature,
            },
          ],
          bound,
        ),
      ],
      bound,
    );
    const sent = wire(converted).filter((row) => row.role === "assistant");

    expect(sent).toHaveLength(1);
    expect(sent[0]!.reasoning_details).toEqual(details);
    expect(String(sent[0]!.content).length).toBeGreaterThan(0);
  });

  it("keeps a reasoning field signature on the same-model wire", () => {
    const converted = convertToLlm(
      [
        assistant(
          [
            {
              type: "thinking",
              thinking: "upstream trace",
              thinkingSignature: fieldSignature,
            },
            { type: "text", text: "answer" },
          ],
          bound,
        ),
      ],
      bound,
    );
    const sent = wire(converted).filter((row) => row.role === "assistant");

    expect(sent).toHaveLength(1);
    expect(sent[0]!.reasoning_content).toBe("upstream trace");
    expect(sent[0]!.content).toBe("answer");
  });

  it("restores a persisted signature without DeepSeek synthesis", () => {
    const row = {
      id: "a1",
      role: "assistant",
      content: "answer",
      createdAt: "2026-01-01T00:00:00.000Z",
      thinking: "upstream trace",
      thinkingSignature: detailsSignature,
    } as UiMessage;
    const restored = assistantRowMessage(row, {
      api: "openai-completions",
      provider: "deepseek",
      model: "deepseek-chat",
    }, 1, {});

    expect(restored.content[0]).toEqual({
      type: "thinking",
      thinking: "upstream trace",
      thinkingSignature: detailsSignature,
    });
  });

  it("Never synthesizes reasoning_content for a row without a signature", () => {
    const row = {
      id: "a2",
      role: "assistant",
      content: "answer",
      createdAt: "2026-01-01T00:00:00.000Z",
      thinking: "old reasoning",
    } as UiMessage;
    const restored = assistantRowMessage(row, {
      api: "openai-completions",
      provider: "deepseek",
      model: "deepseek-chat",
    }, 1, {});

    expect(restored.content).toEqual([
      { type: "thinking", thinking: "old reasoning" },
      { type: "text", text: "answer" },
    ]);
  });

  it("passes a Responses item JSON signature through the same restore path", () => {
    const responsesItem = JSON.stringify({
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "short" }],
      encrypted_content: "opaque-value",
    });
    const restored = assistantRowMessage(
      {
        id: "a3",
        role: "assistant",
        content: "answer",
        createdAt: "2026-01-01T00:00:00.000Z",
        thinking: "short",
        thinkingSignature: responsesItem,
      } as UiMessage,
      { api: "openai-responses", provider: "openai", model: "gpt-5" },
      1,
      {},
    );

    expect(restored.content[0]).toEqual({
      type: "thinking",
      thinking: "short",
      thinkingSignature: responsesItem,
    });
  });

  it("injects retained reasoning only with an original signature and identity", () => {
    const turns = retainedReasoningFromDetails({
      retainedReasoning: [
        {
          thinking: "kept plan",
          text: "kept answer",
          thinkingSignature: detailsSignature,
          api: "openai-completions",
          provider: "relay",
          model: "reasoning-model",
        },
        {
          thinking: "unsigned plan",
          text: "unsigned answer",
          api: "openai-completions",
          provider: "relay",
          model: "reasoning-model",
        },
      ],
    });
    const messages = retainedReasoningToMessages(turns, 10);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject(bound);
    expect(messages[0]!.content).toEqual([
      { type: "thinking", thinking: "kept plan", thinkingSignature: detailsSignature },
      { type: "text", text: "kept answer" },
    ]);
  });
});
