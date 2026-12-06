import { describe, expect, it } from "vitest";
import type { UiMessage } from "@pi-desktop/shared";
import {
  TOOL_SEARCH_NAME,
  assistantRowMessage,
  carryToolCall,
  isMissingToolResultPlaceholder,
  replaysDeepSeekReasoning,
  safeJson,
  syntheticToolCarrier,
  toolResultFromUi,
  type AssistantTransportIdentity,
} from "./transcript-row-messages.js";

const timestamp = 1_700_000_000_000;

/** A persisted row, with only the fields under test spelled out. */
function row(overrides: Partial<UiMessage> & Pick<UiMessage, "role">): UiMessage {
  return {
    id: "row-1",
    content: "",
    createdAt: new Date(timestamp).toISOString(),
    ...overrides,
  } as UiMessage;
}

const identity: AssistantTransportIdentity = {
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-4",
};

describe("assistantRowMessage", () => {
  it("restores reasoning, replayed parts, and text in provider block order", () => {
    const message = assistantRowMessage(
      { thinking: "weighing the options", content: "the answer" },
      identity,
      timestamp,
      {
        deepSeekCompletionsReplay: false,
        // What a session restores between reasoning and text.
        replay: [{ type: "text", text: "restored search part" }],
      },
    );

    expect(message.role).toBe("assistant");
    expect(message.content).toEqual([
      { type: "thinking", thinking: "weighing the options" },
      { type: "text", text: "restored search part" },
      { type: "text", text: "the answer" },
    ]);
    expect(message).toMatchObject({
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4",
      // A restored row is history: the stop reason is never the provider's.
      stopReason: "stop",
      timestamp,
    });
  });

  it("keeps the reasoning signature only for a Completions DeepSeek replay", () => {
    const thinking = { thinking: "reasoning held for replay", content: "" };
    const replayed = assistantRowMessage(thinking, identity, timestamp, {
      deepSeekCompletionsReplay: true,
    });
    const plain = assistantRowMessage(thinking, identity, timestamp, {
      deepSeekCompletionsReplay: false,
    });

    expect(replayed.content).toEqual([
      {
        type: "thinking",
        thinking: "reasoning held for replay",
        thinkingSignature: "reasoning_content",
      },
    ]);
    expect(plain.content).toEqual([
      { type: "thinking", thinking: "reasoning held for replay" },
    ]);
  });

  it("carries nothing for a row whose text and reasoning are both blank", () => {
    const message = assistantRowMessage(
      { thinking: "   ", content: "\n" },
      identity,
      timestamp,
      { deepSeekCompletionsReplay: false },
    );

    expect(message.content).toEqual([]);
    expect(message.stopReason).toBe("stop");
  });
});

describe("replaysDeepSeekReasoning", () => {
  it.each([
    [
      "openai-completions with the compat opt-in",
      "openai-completions" as const,
      { requiresReasoningContentOnAssistantMessages: true },
      true,
    ],
    ["openai-completions without the opt-in", "openai-completions" as const, {}, false],
    [
      "a non-completions api with the opt-in",
      "anthropic-messages" as const,
      { requiresReasoningContentOnAssistantMessages: true },
      false,
    ],
  ])("is %s -> %s", (_label, api, compat, expected) => {
    expect(replaysDeepSeekReasoning(api, { compat })).toBe(expected);
  });

  it("reads a model without compatibility settings as no replay", () => {
    expect(replaysDeepSeekReasoning("openai-completions", {})).toBe(false);
    expect(replaysDeepSeekReasoning("openai-completions", undefined)).toBe(false);
  });
});

describe("tool carrier", () => {
  it("synthesizes an anonymous carrier in the bound model's frame", () => {
    const carrier = syntheticToolCarrier(identity, timestamp);

    expect(carrier).toMatchObject({
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4",
      stopReason: "toolUse",
      timestamp,
    });
    expect(carrier.content).toEqual([]);
  });

  it("appends calls to a carrier and claims toolUse on it", () => {
    const carrier = syntheticToolCarrier(identity, timestamp);
    carryToolCall(carrier, {
      toolCallId: "call-1",
      toolName: "Read",
      toolArgs: { path: "src/app.ts" },
    });
    carryToolCall(carrier, {
      toolCallId: "call-2",
      toolName: "Grep",
      toolArgs: "needle",
    });

    expect(carrier.content).toEqual([
      {
        type: "toolCall",
        id: "call-1",
        name: "Read",
        arguments: { path: "src/app.ts" },
      },
      { type: "toolCall", id: "call-2", name: "Grep", arguments: {} },
    ]);
    expect(carrier.stopReason).toBe("toolUse");
  });

  it("carries nothing for a tool row without a call identity", () => {
    const carrier = syntheticToolCarrier(identity, timestamp);
    carryToolCall(carrier, { toolName: "Read", toolArgs: {} });
    carryToolCall(carrier, { toolCallId: "call-1", toolArgs: {} });

    expect(carrier.content).toEqual([]);
  });
});

describe("toolResultFromUi result shapes", () => {
  it("restores a persisted content block list", () => {
    const result = toolResultFromUi(
      row({
        role: "tool",
        toolCallId: "call-1",
        toolName: "plugin_shot",
        toolResult: {
          content: [
            { type: "text", text: "here is the screenshot" },
            { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
          ],
        },
        toolStatus: "success",
      }),
      timestamp,
    );

    expect(result).toMatchObject({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "plugin_shot",
      isError: false,
      timestamp,
    });
    expect(result.content).toEqual([
      { type: "text", text: "here is the screenshot" },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
    expect(result.details).toBeUndefined();
  });

  it("restores a plugin's bare content-block array instead of flattening it to JSON", () => {
    const result = toolResultFromUi(
      row({
        role: "tool",
        toolCallId: "call-1",
        toolName: "plugin_shot",
        toolResult: [
          { type: "text", text: "plugin screenshot" },
          { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
        ],
        toolStatus: "success",
      }),
      timestamp,
    );

    expect(result.content).toEqual([
      { type: "text", text: "plugin screenshot" },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
  });

  it("restores a host image result as image content rather than base64 text", () => {
    const result = toolResultFromUi(
      row({
        role: "tool",
        toolCallId: "call-1",
        toolName: "Read",
        toolResult: {
          path: "shot.png",
          text: "Image file shot.png (17 bytes, image/png).",
          images: [{ data: "cG5nLWJ5dGVz", mimeType: "image/png" }],
        },
        toolStatus: "success",
      }),
      timestamp,
    );

    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("shot.png"),
      },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
  });

  it("drops malformed image entries instead of failing the restore", () => {
    const result = toolResultFromUi(
      row({
        role: "tool",
        toolCallId: "call-1",
        toolName: "Read",
        toolResult: {
          path: "broken.png",
          images: [{ data: 42 }, "not-an-object", { data: "ok", mimeType: 7 }],
        },
        toolStatus: "success",
      }),
      timestamp,
    );

    expect(result.content).toEqual([
      { type: "text", text: expect.stringContaining("broken.png") },
    ]);
  });

  it("falls back to text and JSON for the remaining shapes", () => {
    expect(
      toolResultFromUi(
        row({ role: "tool", toolName: "Bash", toolResult: "stdout text" }),
        timestamp,
      ).content,
    ).toEqual([{ type: "text", text: "stdout text" }]);
    expect(
      toolResultFromUi(
        row({ role: "tool", toolName: "Bash", toolResult: { exitCode: 0 } }),
        timestamp,
      ).content,
    ).toEqual([{ type: "text", text: '{"exitCode":0}' }]);
  });

  it("keeps a blank string result as JSON text, not as a missing result", () => {
    // A tool that returned an empty (or whitespace-only) string did return a
    // result; restoration has always shown the JSON text of it, never the
    // placeholder that means "nothing was recorded".
    const empty = toolResultFromUi(
      row({ role: "tool", toolName: "Bash", toolResult: "" }),
      timestamp,
    );
    expect(empty.content).toEqual([{ type: "text", text: '""' }]);
    expect(isMissingToolResultPlaceholder(empty.content)).toBe(false);

    const blank = toolResultFromUi(
      row({ role: "tool", toolName: "Bash", toolResult: "   " }),
      timestamp,
    );
    expect(blank.content).toEqual([{ type: "text", text: '"   "' }]);
    expect(isMissingToolResultPlaceholder(blank.content)).toBe(false);
  });

  it("stands in for a row that recorded no result at all", () => {
    expect(
      toolResultFromUi(row({ role: "tool", toolName: "Bash" }), timestamp).content,
    ).toEqual([{ type: "text", text: "[no tool result recorded]" }]);
    expect(
      isMissingToolResultPlaceholder(
        toolResultFromUi(row({ role: "tool", toolName: "Bash" }), timestamp).content,
      ),
    ).toBe(true);
  });

  it("restores an unfinished call as an interrupted error result", () => {
    const result = toolResultFromUi(
      row({
        role: "tool",
        toolCallId: "call-1",
        toolName: "Bash",
        toolStatus: "running",
      }),
      timestamp,
    );

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[tool call was interrupted before a result was recorded]",
      },
    ]);
    expect(result.isError).toBe(true);
    expect(isMissingToolResultPlaceholder(result.content)).toBe(false);
  });
});

describe("toolResultFromUi activation markers", () => {
  it("keeps a ToolSearch activation recorded as details.activated", () => {
    const result = toolResultFromUi(
      row({
        role: "tool",
        toolCallId: "call-1",
        toolName: TOOL_SEARCH_NAME,
        toolResult: {
          content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview." }],
          details: { query: "BrowserPreview", activated: ["BrowserPreview"] },
        },
        toolStatus: "success",
      }),
      timestamp,
    );

    expect(result.details).toMatchObject({
      query: "BrowserPreview",
      activated: ["BrowserPreview"],
      addedToolNames: ["BrowserPreview"],
    });
  });

  it("prefers the canonical name list and falls back to the legacy one", () => {
    expect(
      toolResultFromUi(
        row({
          role: "tool",
          toolName: TOOL_SEARCH_NAME,
          toolResult: {
            content: [{ type: "text", text: "activated" }],
            addedToolNames: ["BrowserPreview"],
            details: { activated: ["BrowserPreview"], addedToolNames: ["Glob"] },
          },
          toolStatus: "success",
        }),
        timestamp,
      ).details,
    ).toMatchObject({ addedToolNames: ["Glob"] });

    expect(
      toolResultFromUi(
        row({
          role: "tool",
          toolName: TOOL_SEARCH_NAME,
          toolResult: {
            content: [{ type: "text", text: "activated" }],
            addedToolNames: ["PluginCheck", "PluginCheck"],
          },
          toolStatus: "success",
        }),
        timestamp,
      ).details,
    ).toMatchObject({ addedToolNames: ["PluginCheck"] });
  });
});

describe("safeJson", () => {
  it("never throws and never returns nothing", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    expect(safeJson({ ok: true })).toBe('{"ok":true}');
    // JSON.stringify yields `undefined` for these, so the fallback carries them.
    expect(safeJson(undefined)).toBe("undefined");
    expect(safeJson(() => "x")).toBe('() => "x"');
    expect(safeJson(Symbol("x"))).toBe("Symbol(x)");
    expect(typeof safeJson(cyclic)).toBe("string");
  });
});
