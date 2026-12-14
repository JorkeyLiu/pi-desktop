import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import type { CompactionEntry } from "./pi-runtime-types.js";
import {
  harvestRetainedReasoning,
  retainedReasoningFromDetails,
  retainedReasoningToMessages,
} from "./reasoning-replay.js";
import { buildSessionContext } from "./session-context.js";

const liveIdentity = {
  api: "openai-completions" as const,
  provider: "custom-relay",
  model: "deepseek-relay",
};

const detailsSignature = JSON.stringify([
  { type: "reasoning.text", text: "held", signature: "upstream-sig" },
]);

function assistant(
  thinking: string,
  text = "ok",
  thinkingSignature = "reasoning_content",
): AgentMessage {
  const content: unknown[] = [
    { type: "thinking", thinking, thinkingSignature },
  ];
  if (text) content.push({ type: "text", text });
  return {
    role: "assistant",
    api: liveIdentity.api,
    provider: liveIdentity.provider,
    model: liveIdentity.model,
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
    content,
  } as AgentMessage;
}

describe("harvestRetainedReasoning", () => {
  it("keeps the newest thinking turns and skips thinking-less assistants", () => {
    const turns = harvestRetainedReasoning(
      [
        { role: "user", content: "a", timestamp: 1 },
        assistant("plan one", "answer one"),
        { role: "user", content: "b", timestamp: 2 },
        {
          role: "assistant",
          api: liveIdentity.api,
          provider: liveIdentity.provider,
          model: liveIdentity.model,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 2,
          content: [{ type: "text", text: "no think" }],
        } as AgentMessage,
        { role: "user", content: "c", timestamp: 3 },
        assistant("plan two", "answer two"),
      ],
      3,
    );
    expect(turns).toEqual([
      {
        thinking: "plan one",
        text: "answer one",
        thinkingSignature: "reasoning_content",
        api: liveIdentity.api,
        provider: liveIdentity.provider,
        model: liveIdentity.model,
      },
      {
        thinking: "plan two",
        text: "answer two",
        thinkingSignature: "reasoning_content",
        api: liveIdentity.api,
        provider: liveIdentity.provider,
        model: liveIdentity.model,
      },
    ]);
  });

  it("preserves an upstream details signature verbatim", () => {
    const turns = harvestRetainedReasoning([
      assistant("flash plan", "flash answer", detailsSignature),
    ]);
    expect(turns[0]).toMatchObject({
      thinking: "flash plan",
      text: "flash answer",
      thinkingSignature: detailsSignature,
    });
  });
});

describe("retainedReasoning replay messages", () => {
  it("round-trips a signed turn under its own identity", () => {
    const details = {
      retainedReasoning: [
        {
          thinking: "kept plan",
          text: "kept answer",
          thinkingSignature: detailsSignature,
          api: liveIdentity.api,
          provider: liveIdentity.provider,
          model: liveIdentity.model,
        },
      ],
    };
    const messages = retainedReasoningToMessages(
      retainedReasoningFromDetails(details),
      10,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject(liveIdentity);
    expect(messages[0]?.content).toEqual([
      {
        type: "thinking",
        thinking: "kept plan",
        thinkingSignature: detailsSignature,
      },
      { type: "text", text: "kept answer" },
    ]);
  });

  it("never replays an unsigned turn or invents a signature", () => {
    const details = {
      retainedReasoning: [
        {
          thinking: "unsigned plan",
          text: "unsigned answer",
          api: liveIdentity.api,
          provider: liveIdentity.provider,
          model: liveIdentity.model,
        },
      ],
    };
    expect(retainedReasoningFromDetails(details)).toEqual([]);
    expect(
      retainedReasoningToMessages(
        [{ thinking: "unsigned plan", text: "", ...liveIdentity }],
        1,
      ),
    ).toEqual([]);
  });

  it("keeps a signed thinking-only turn without adding a standin", () => {
    const messages = retainedReasoningToMessages(
      [
        {
          thinking: "think only",
          text: "",
          thinkingSignature: "reasoning_content",
          ...liveIdentity,
        },
      ],
      1,
    );
    expect(messages[0]?.content).toEqual([
      {
        type: "thinking",
        thinking: "think only",
        thinkingSignature: "reasoning_content",
      },
    ]);
  });
});

describe("retained reasoning reaches convertMessages after compaction", () => {
  const strictCompat = {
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

  function model() {
    return {
      id: liveIdentity.model,
      name: "deepseek-relay",
      api: liveIdentity.api,
      provider: liveIdentity.provider,
      baseUrl: "https://relay.example/v1",
      reasoning: false,
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 8_192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {},
    } as never;
  }

  it("replays only signed turns from checkpoint details", () => {
    const compactionEntry: CompactionEntry = {
      type: "compaction",
      id: "c1",
      parentId: null,
      seq: 2,
      timestamp: 2,
      summary: "older work summarized",
      tokensBefore: 1000,
      retainedTail: [],
      fromHook: false,
      details: {
        retainedReasoning: [
          {
            thinking: "prior unsigned plan",
            text: "prior answer",
            api: liveIdentity.api,
            provider: liveIdentity.provider,
            model: liveIdentity.model,
          },
          {
            thinking: "prior signed plan",
            text: "prior answer two",
            thinkingSignature: "reasoning_content",
            api: liveIdentity.api,
            provider: liveIdentity.provider,
            model: liveIdentity.model,
          },
        ],
      },
    };

    const context = buildSessionContext([compactionEntry]);
    const wire = convertMessages(
      model(),
      { systemPrompt: "", messages: context.messages, tools: [] } as never,
      strictCompat as never,
    ).filter((message) => message.role === "assistant");

    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({
      content: "prior answer two",
      reasoning_content: "prior signed plan",
    });
  });
});
