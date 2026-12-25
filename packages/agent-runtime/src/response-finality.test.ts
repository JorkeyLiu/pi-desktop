import { describe, expect, it } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { AgentEvent, UiMessage } from "@pi-desktop/shared";
import {
  isFinalEligibleAssistant,
  promotedFinalRow,
  withResponseFinality,
  type FinalityCandidate,
} from "./response-finality.js";
import { assistantRowMessage } from "./transcript-row-messages.js";
import { SessionTranscript } from "./session-transcript.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import { compactionSourceResponder } from "./compaction-source-test-fixture.js";

function row(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: "a-1",
    role: "assistant",
    content: "the answer",
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "complete",
    responseFinality: "non_final",
    ...overrides,
  } as UiMessage;
}

describe("finality eligibility (pure rule)", () => {
  const base: FinalityCandidate = { row: row(), stopReason: "stop", activityAfter: false };

  it("promotes a complete text row the provider stopped normally", () => {
    expect(isFinalEligibleAssistant(base)).toBe(true);
    const promoted = promotedFinalRow(base);
    expect(promoted).toEqual({ ...base.row, responseFinality: "final" });
    // The settled row object is never mutated: it may already be queued on
    // the host persistence path as non_final.
    expect(base.row.responseFinality).toBe("non_final");
  });

  it.each([
    ["length truncation", { ...base, stopReason: "length" }],
    ["toolUse stop", { ...base, stopReason: "toolUse" }],
    ["error stop", { ...base, stopReason: "error" }],
    ["aborted stop", { ...base, stopReason: "aborted" }],
    ["pending stop", { ...base, stopReason: "pending" }],
    ["missing stop reason", { ...base, stopReason: undefined }],
    ["streaming status", { ...base, row: row({ status: "streaming" }) }],
    ["error status", { ...base, row: row({ status: "error", error: { code: "X", message: "x" } as never }) }],
    ["aborted status", { ...base, row: row({ status: "aborted" }) }],
    ["isError", { ...base, row: row({ isError: true }) }],
    ["blank content", { ...base, row: row({ content: "  " }) }],
    ["tool activity after settle", { ...base, activityAfter: true }],
    ["already final", { ...base, row: row({ responseFinality: "final" }) }],
    ["legacy absent", { ...base, row: row({ responseFinality: undefined }) }],
    ["user row", { ...base, row: row({ role: "user" }) }],
  ])("rejects %s", (_label, candidate) => {
    expect(isFinalEligibleAssistant(candidate as FinalityCandidate)).toBe(false);
    expect(promotedFinalRow(candidate as FinalityCandidate)).toBeUndefined();
  });

  it("mirrors finality onto frames copy-on-write and leaves legacy frames untouched", () => {
    const frame = { role: "assistant", content: [] } as never;
    const stamped = withResponseFinality(frame, row({ responseFinality: "final" }));
    expect(stamped).not.toBe(frame);
    expect((stamped as { responseFinality?: string }).responseFinality).toBe("final");
    expect(withResponseFinality(frame, row({ responseFinality: undefined }))).toBe(frame);
  });
});

describe("live/restore equivalence", () => {
  const identity = { api: "openai-completions", provider: "fixture", model: "fixture" };

  it("restores explicit finality onto the frame and mints nothing for legacy rows", () => {
    const finalFrame = assistantRowMessage(
      row({ responseFinality: "final" }),
      identity,
      1_700_000_000_000,
    ) as AssistantMessage & { responseFinality?: string };
    expect(finalFrame.responseFinality).toBe("final");

    const legacyFrame = assistantRowMessage(
      row({ responseFinality: undefined }),
      identity,
      1_700_000_000_000,
    ) as AssistantMessage & { responseFinality?: string };
    expect(legacyFrame.responseFinality).toBeUndefined();
    expect("responseFinality" in legacyFrame).toBe(false);
  });

  it("promotes the recorded transcript frame in place, once, without resurrection", () => {
    const transcript = new SessionTranscript({
      systemRow: () => { throw new Error("unused"); },
      userRow: () => undefined,
      toolRow: () => { throw new Error("unused"); },
      assistantFrame: () => { throw new Error("unused"); },
    } as never);
    const settled = row();
    transcript.appendAssistant(
      settled.id,
      { role: "assistant", content: [{ type: "text", text: "the answer" }] } as never,
      settled,
    );
    const before = transcript.entries().find((e) => e.id === settled.id)!;
    expect((before.message as { responseFinality?: string }).responseFinality).toBe("non_final");

    expect(transcript.promoteAssistantFinality(settled.id)).toBe(true);
    const after = transcript.entries().find((e) => e.id === settled.id)!;
    expect((after.message as { responseFinality?: string }).responseFinality).toBe("final");
    // Position survives the metadata-only promotion, content untouched.
    expect(transcript.entries().map((e) => e.id)).toEqual([settled.id]);
    expect(JSON.stringify(after.message)).toContain("the answer");

    // Already final: never re-promoted, and unknown ids never resurrect.
    expect(transcript.promoteAssistantFinality(settled.id)).toBe(false);
    expect(transcript.promoteAssistantFinality("missing")).toBe(false);
  });
});

const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "", authKind: "none",
  baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"],
};

function answer(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
    timestamp: Date.now() + 10, stopReason,
    content: [{ type: "text", text }],
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

type Fixture = {
  runtime: DesktopAgentRuntime;
  events: AgentEvent[];
  rows: UiMessage[];
  captures: UiMessage[][];
  respond: (next: () => AssistantMessage) => void;
  prompt: (id: string) => Promise<void>;
};

function fixture(history: UiMessage[] = [], onRespond?: () => void): Fixture {
  const rows: UiMessage[] = [...history];
  const events: AgentEvent[] = [];
  const captures: UiMessage[][] = [];
  let respond = () => answer("Done.");
  const durable = compactionSourceResponder({ messages: rows, persistSystemRows: true });
  const hostCall = async (method: string, params?: unknown): Promise<unknown> => {
    if (method === COMPACTION_SOURCE_METHOD) captures.push(structuredClone(rows));
    return durable(method, (params ?? {}) as Record<string, unknown>);
  };
  const runtime = new DesktopAgentRuntime({
    sessionId: "fixture", provider, thinkingLevel: "off", history,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: hostCall, onNotification: () => () => {} } as never,
    onEvent: ({ event }: { event: AgentEvent }) => {
      events.push(event);
      if (event.type === "message_end") {
        const index = rows.findIndex((r) => r.id === event.message.id);
        if (index < 0) rows.push(event.message);
        else rows[index] = event.message;
      }
    },
  });
  const agent = (runtime as unknown as { agent: Agent }).agent;
  agent.streamFunction = async () => {
    onRespond?.();
    const message = respond();
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: message.stopReason as "stop", message });
    return stream;
  };
  return {
    runtime, events, rows, captures,
    respond: (next) => { respond = next; },
    prompt: async (id: string) => {
      rows.push({ id, role: "user", content: "Continue", createdAt: new Date().toISOString() });
      await runtime.prompt("Continue", id, `turn-${id}`);
    },
  };
}

function assistantEnds(events: AgentEvent[]): UiMessage[] {
  return events.flatMap((e) =>
    e.type === "message_end" && e.message.role === "assistant" ? [e.message] : [],
  );
}

describe("response finality through the runtime event path", () => {
  it("births non_final at the first message_end and promotes the identical row at the real end", async () => {
    const f = fixture();
    try {
      await f.prompt("user-1");
      const ends = assistantEnds(f.events);
      expect(ends).toHaveLength(2);
      const [birth, promotion] = ends as [UiMessage, UiMessage];
      expect(birth.responseFinality).toBe("non_final");
      expect(birth.status).toBe("complete");
      // Byte-identical except the finality field — no recalculated stamps.
      expect(promotion).toEqual({ ...birth, responseFinality: "final" });
      expect(f.rows.find((r) => r.id === birth.id)?.responseFinality).toBe("final");
    } finally {
      await f.runtime.dispose();
    }
  });

  it("keeps the promoted row final after a restart and does not re-promote it", async () => {
    const first = fixture();
    await first.prompt("user-1");
    await first.runtime.dispose();
    // The fake durable line carries responder-minted system rows a real
    // restart never replays as history; the conversation rows are the line.
    const restoredRows = structuredClone(first.rows).filter((r) => r.role !== "system");

    const second = fixture(restoredRows);
    try {
      await second.prompt("user-2");
      const restored = second.rows.find((r) => r.role === "assistant");
      expect(restored?.responseFinality).toBe("final");
      const ends = assistantEnds(second.events);
      // The only promotion in the second run belongs to its own new answer.
      expect(ends.filter((m) => m.responseFinality === "final")).toHaveLength(1);
      expect(ends.find((m) => m.id === restored!.id)).toBeUndefined();
    } finally {
      await second.runtime.dispose();
    }
  });

  it("never promotes a length-truncated settlement", async () => {
    const f = fixture();
    f.respond(() => answer("cut off", "length" as AssistantMessage["stopReason"]));
    try {
      await f.prompt("user-1");
      const ends = assistantEnds(f.events);
      expect(ends.length).toBeGreaterThan(0);
      expect(ends.every((m) => m.responseFinality !== "final")).toBe(true);
      expect(f.rows.find((r) => r.role === "assistant")?.responseFinality).toBe("non_final");
    } finally {
      await f.runtime.dispose();
    }
  });

  it.each(["aborted"] as const)(
    "never promotes a %s settlement (the run dies non-final)",
    async (stopReason) => {
      const f = fixture();
      f.respond(() => answer("partial", stopReason as AssistantMessage["stopReason"]));
      try {
        await f.prompt("user-1").catch(() => undefined);
        const ends = assistantEnds(f.events);
        expect(ends.some((m) => m.responseFinality === "final")).toBe(false);
        for (const r of f.rows.filter((r) => r.role === "assistant")) {
          expect(r.responseFinality).not.toBe("final");
        }
      } finally {
        await f.runtime.dispose();
      }
    },
  );

  it("emits the final promotion before a queued rebuild captures its source", async () => {
    let runtimeRef: DesktopAgentRuntime | undefined;
    const f = fixture([], () => {
      // Queue the rebuild while the turn is still streaming.
      void runtimeRef?.rebuildContext();
    });
    runtimeRef = f.runtime;
    try {
      await f.prompt("user-1");
      const types = f.events.map((e) => e.type);
      const promotionIndex = f.events.findIndex(
        (e) => e.type === "message_end" && e.message.role === "assistant" && e.message.responseFinality === "final",
      );
      const captureIndex = types.indexOf("compaction_start");
      expect(promotionIndex).toBeGreaterThanOrEqual(0);
      expect(captureIndex).toBeGreaterThan(promotionIndex);
      // The durable snapshot served at capture time already names the
      // promoted row — the capture cannot file against the non_final line.
      const atCapture = f.captures.at(-1) ?? [];
      expect(
        atCapture.some((r) => r.role === "assistant" && r.responseFinality === "final"),
      ).toBe(true);
    } finally {
      await f.runtime.dispose();
    }
  });
});
