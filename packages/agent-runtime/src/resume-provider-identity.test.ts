import { expect, it } from "vitest";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import type { UiMessage } from "@pi-desktop/shared";
import {
  buildProviderModel,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { seedDelegateMessages } from "./delegation-history.js";
import { convertToLlm as projectForRequest } from "./pi-runtime-messages.js";
import { contextBudgetLimitsFor } from "./context-budget.js";

/**
 * Task(resume) replays the provider-neutral model identity recorded with the
 * row, and only a persisted signature may restore `reasoning_content`.
 * Tagging history with the account row id instead makes pi-ai treat it as
 * foreign-model and drops the whole thinking block.
 */
function replay(vendorKey?: string, rows?: UiMessage[]) {
  const provider: RuntimeProviderConfig = {
    id: "account-row-uuid",
    vendorKey,
    name: "DeepSeek account",
    baseUrl: "https://api.deepseek.com/v1",
    modelId: "deepseek-reasoner",
    apiKey: "unused-fixture",
    supportsReasoning: true,
    supportedThinkingLevels: ["off", "high"],
  };
  const model = buildProviderModel(provider);
  const originalThinking =
    "Inspect the authorization boundary before reading the file.";
  const transcriptRows: UiMessage[] = rows ?? [
    {
      id: "assistant-1",
      role: "assistant",
      content: "I will read permissions.ts.",
      thinking: originalThinking,
      thinkingSignature: "reasoning_content",
      createdAt: "2026-10-10T00:00:00.000Z",
    },
    {
      id: "result-1",
      role: "tool",
      content: "file contents",
      toolCallId: "call-1",
      toolName: "Read",
      toolArgs: { path: "permissions.ts" },
      createdAt: "2026-10-10T00:00:01.000Z",
    },
  ];
  const messages = seedDelegateMessages({
    originalTask: "Inspect permissions.",
    rows: transcriptRows,
    provider,
    model,
    budget: contextBudgetLimitsFor(model),
  });
  const compat = {
    ...model.compat,
    supportsDeveloperRole: false,
    supportsOpenAIGrammarTools: false,
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "deepseek",
    deferredToolsMode: "none",
  };
  const wire = convertMessages(
    model as never,
    { messages } as never,
    compat as never,
  );
  return {
    messages,
    model,
    originalThinking,
    assistant: wire.find((message) => message.role === "assistant") as
      | { content?: unknown; reasoning_content?: string }
      | undefined,
  };
}

it("resuming on the same vendor account preserves its original reasoning field", () => {
  const { assistant, originalThinking, messages, model } = replay("deepseek");
  expect(assistant?.reasoning_content).toBe(originalThinking);
  expect(
    messages.find((message) => message.role === "assistant")?.provider,
  ).toBe(model.provider);
});

it("control: the old no-vendor-key binding preserves reasoning", () => {
  const { assistant, originalThinking } = replay();
  expect(assistant?.reasoning_content).toBe(originalThinking);
});

it("tags synthetic tool-call carriers with the transport model identity", () => {
  const { messages, model } = replay("deepseek", [
    {
      id: "result-1",
      role: "tool",
      content: "file contents",
      toolCallId: "call-1",
      toolName: "Read",
      toolArgs: { path: "permissions.ts" },
      createdAt: "2026-10-10T00:00:01.000Z",
    },
  ]);
  const carrier = messages.find((message) => message.role === "assistant");

  expect(carrier).toMatchObject({
    provider: model.provider,
    model: model.id,
    stopReason: "toolUse",
  });
});

const detailsSignature = JSON.stringify([
  { type: "reasoning.text", text: "upstream trace", signature: "upstream-sig" },
]);

/**
 * A signed delegate row resumed under a given account, projected exactly as
 * the subagent request path projects it (desktop convertToLlm with the
 * resume identity, then pi-ai's completions conversion).
 */
function replayProjected(rowProviderId: string) {
  const provider: RuntimeProviderConfig = {
    id: "account-row-uuid",
    vendorKey: "deepseek",
    name: "DeepSeek account",
    baseUrl: "https://api.deepseek.com/v1",
    modelId: "deepseek-reasoner",
    apiKey: "unused-fixture",
    supportsReasoning: true,
    supportedThinkingLevels: ["off", "high"],
  };
  const model = buildProviderModel(provider);
  const rows: UiMessage[] = [
    {
      id: "assistant-1",
      role: "assistant",
      content: "I will read permissions.ts.",
      thinking: "Inspect the authorization boundary before reading the file.",
      thinkingSignature: detailsSignature,
      providerId: rowProviderId,
      modelId: "deepseek-reasoner",
      createdAt: "2026-10-10T00:00:00.000Z",
    },
    {
      id: "result-1",
      role: "tool",
      content: "file contents",
      toolCallId: "call-1",
      toolName: "Read",
      toolArgs: { path: "permissions.ts" },
      createdAt: "2026-10-10T00:00:01.000Z",
    },
  ];
  const messages = seedDelegateMessages({
    originalTask: "Inspect permissions.",
    rows,
    provider,
    model,
    budget: contextBudgetLimitsFor(model),
  });
  const projected = projectForRequest(messages as never, {
    api: model.api,
    provider: model.provider,
    model: model.id,
  });
  const compat = {
    ...model.compat,
    supportsDeveloperRole: false,
    supportsOpenAIGrammarTools: false,
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "deepseek",
    deferredToolsMode: "none",
  };
  const wire = convertMessages(
    model as never,
    { messages: projected } as never,
    compat as never,
  ) as unknown as Array<Record<string, unknown>>;
  return { messages, model, projected, wire };
}

it("keeps the row's own account identity on resume instead of restamping the resume model", () => {
  const foreign = replayProjected("another-account-uuid");
  const restored = foreign.messages.find((message) => message.role === "assistant");
  expect(restored?.provider).toBe("another-account-uuid");
  expect(restored?.model).toBe("deepseek-reasoner");

  const own = replayProjected("account-row-uuid");
  const ownRestored = own.messages.find((message) => message.role === "assistant");
  expect(ownRestored?.provider).toBe(own.model.provider);
  expect(ownRestored?.model).toBe("deepseek-reasoner");
});

it("drops a foreign account's signed reasoning whole on resume, keeping the tool pairing", () => {
  const { wire } = replayProjected("another-account-uuid");
  const assistant = wire.find((message) => message.role === "assistant");
  expect(assistant).toBeDefined();
  expect(assistant!.reasoning_details).toBeUndefined();
  // pi-ai emits an empty reasoning_content field for this compat mode; it must be empty, not the dropped thinking text.
  expect(assistant!.reasoning_content ?? "").toBe("");
  expect(String(assistant!.content)).toBe("I will read permissions.ts.");
  expect(wire.some((message) => message.role === "tool")).toBe(true);
});

it("replays the signed reasoning when the resume account is the row's own account", () => {
  const { wire } = replayProjected("account-row-uuid");
  const assistant = wire.find((message) => message.role === "assistant");
  expect(assistant!.reasoning_details).toEqual([
    { type: "reasoning.text", text: "upstream trace", signature: "upstream-sig" },
  ]);
  expect(String(assistant!.content)).toBe("I will read permissions.ts.");
});
