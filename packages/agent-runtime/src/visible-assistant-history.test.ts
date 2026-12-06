import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UiMessage } from "@pi-desktop/shared";
import {
  insertVisibleAssistantRecords,
  lastSurvivingEntryId,
  visibleAssistantHistoryMessage,
  type VisibleAssistantRow,
} from "./visible-assistant-history.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function row(overrides: Partial<UiMessage>): UiMessage {
  return {
    id: "a1",
    role: "assistant",
    content: "half an answer",
    createdAt: "2026-07-28T00:00:00Z",
    status: "error",
    ...overrides,
  } as UiMessage;
}

const frame = {
  timestamp: 1_785_196_800_000,
  api: "openai-completions" as const,
  provider: "local",
  model: "local-model",
  usage,
  deepSeekCompletionsReplay: false,
};

function userMessage(id: string, text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  } as AgentMessage;
}

function entry(id: string, text: string): { id: string; message: AgentMessage } {
  return { id, message: userMessage(id, text) };
}

function rows(
  entries: readonly { id: string; message: AgentMessage }[],
): VisibleAssistantRow[] {
  return entries.map((item) => ({ entryId: item.id, message: item.message }));
}

describe("visibleAssistantHistoryMessage", () => {
  it("keeps the text a failed row showed and never its failure", () => {
    const message = visibleAssistantHistoryMessage({
      ...frame,
      row: row({
        content: "I could not finish",
        error: { code: "PROVIDER_UNAUTHORIZED", message: "invalid api key" },
        isError: true,
      }),
    });

    expect(message).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      api: frame.api,
      provider: frame.provider,
      model: frame.model,
      timestamp: frame.timestamp,
      content: [{ type: "text", text: "I could not finish" }],
    });
    // Nothing a provider would refuse on the next request travels with it.
    expect(JSON.stringify(message)).not.toContain("invalid api key");
  });

  it("keeps an aborted row's partial answer and its thinking as plain history", () => {
    const message = visibleAssistantHistoryMessage({
      ...frame,
      row: row({ status: "aborted", content: "partial", thinking: "considering" }),
    });

    expect((message as { content: unknown[] }).content).toEqual([
      { type: "thinking", thinking: "considering" },
      { type: "text", text: "partial" },
    ]);
    expect((message as { stopReason?: string }).stopReason).toBe("stop");
  });

  it("records nothing for a row that showed nothing", () => {
    expect(
      visibleAssistantHistoryMessage({
        ...frame,
        row: row({ content: "   ", status: "error" }),
      }),
    ).toBeUndefined();
  });
});

describe("insertVisibleAssistantRecords", () => {
  const records = [
    { id: "fail-2", afterEntryId: "tool-1", message: userMessage("fail-2", "second") },
    { id: "fail-1", afterEntryId: "tool-1", message: userMessage("fail-1", "first") },
    { id: "lead", message: userMessage("lead", "leading") },
  ];
  const window = rows([entry("u1", "ask"), entry("tool-1", "result"), entry("u2", "again")]);

  it("puts a recorded row back after the entry it followed", () => {
    const merged = insertVisibleAssistantRecords(window, records, "u1");

    expect(merged.map((item) => item.entryId)).toEqual([
      "lead",
      "u1",
      "tool-1",
      "fail-2",
      "fail-1",
      "u2",
    ]);
  });

  it("prepends a row anchored to the entry the window starts after", () => {
    const merged = insertVisibleAssistantRecords(window, records, undefined);

    expect(merged.slice(0, 2).map((item) => item.entryId)).toEqual(["lead", "u1"]);
  });

  it("never replays a row that became a real entry", () => {
    const merged = insertVisibleAssistantRecords(
      rows([entry("u1", "ask"), entry("fail-2", "second")]),
      records,
      undefined,
    );

    expect(merged.map((item) => item.entryId)).toEqual(["lead", "u1", "fail-2"]);
  });

  it("leaves out a row anchored beyond the window start", () => {
    const merged = insertVisibleAssistantRecords(
      rows([entry("u2", "again")]),
      [
        { id: "fail-1", afterEntryId: "u1", message: userMessage("fail-1", "first") },
        { id: "lead", message: userMessage("lead", "leading") },
      ],
      "tool-1",
    );

    expect(merged.map((item) => item.entryId)).toEqual(["lead", "u2"]);
  });
});

describe("lastSurvivingEntryId", () => {
  it("resolves the last entry the entry path keeps", () => {
    const assistant = {
      role: "assistant",
      content: [],
      timestamp: 2,
    } as unknown as AgentMessage;

    expect(lastSurvivingEntryId([])).toBeUndefined();
    expect(
      lastSurvivingEntryId([
        entry("u1", "ask"),
        { id: "empty", message: assistant },
      ]),
    ).toBe("u1");
    expect(lastSurvivingEntryId([entry("u1", "ask")])).toBe("u1");
  });
});
