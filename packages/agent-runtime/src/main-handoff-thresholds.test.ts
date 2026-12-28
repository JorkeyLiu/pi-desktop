import { describe, expect, it } from "vitest";
import {
  createHarness,
  handoffCheckpoints,
  installedTokens,
  providerWithWindow,
  textReply,
} from "./main-handoff-test-fixture.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, SystemMessage } from "@earendil-works/pi-ai";
import type { RuntimeProviderConfig } from "./runtime.js";
import { mainSelfHandoffThresholdTokens } from "@pi-desktop/shared";

/**
 * Scenario coverage: the percent trigger at the real next-request
 * boundary, and repeated identical user text across a handoff.
 *
 * Percent is measured against the model's FULL context window (never
 * the reservation-shrunk hard limit): fitted windows put the threshold
 * exactly at measured occupancy, so the firing request proves the
 * denominator, and its twin just above occupancy proves the negative.
 * The shared unit cases (60% of 1M, odd-window ceiling) live in
 * packages/shared's main-self-handoff suite.
 */

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("main handoff percent threshold at the boundary", () => {
  it("fires when occupancy reaches percent of the full window", async () => {
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const base = installedTokens(probe.runtime);
    await probe.runtime.dispose();

    const h = createHarness({
      // 25% of 4*base is exactly the pre-prompt occupancy; the incoming
      // prompt only adds to it, so the boundary request must fire.
      provider: providerWithWindow(base * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h.runtime.prompt("continue please", "u-pt1", "turn-pt1");

    expect(h.summaryRequests).toHaveLength(1);
    expect(h.summaryRequests[0]!.tools).toEqual([]);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    // Trigger evidence proves the RESOLVED threshold: 25% of the full
    // (base * 4) window is exactly `base` tokens — never the stored 25 —
    // frozen identically on every frame of the operation.
    const activities = h.events
      .map((e) => e as { event?: { type?: string; status?: Record<string, unknown> } })
      .filter((e) => e.event?.type === "handoff_activity")
      .map((e) => e.event!.status!);
    expect(activities.length).toBeGreaterThanOrEqual(2);
    for (const status of activities) {
      expect(status.thresholdTokens).toBe(Math.ceil(((base * 4) * 25) / 100));
      expect(status.thresholdTokens).not.toBe(25);
      expect(typeof status.estimatedContextTokens).toBe("number");
    }
    expect(new Set(activities.map((s) => s.thresholdTokens)).size).toBe(1);
    expect(new Set(activities.map((s) => s.estimatedContextTokens)).size).toBe(1);
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(countOccurrences(continued, "[main-session handoff 1]")).toBe(1);
    await h.runtime.dispose();
  });

  it("does not fire when occupancy stays below percent of the full window", async () => {
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const base = installedTokens(probe.runtime);
    await probe.runtime.dispose();

    const h = createHarness({
      // Threshold = base + 5000; the prompt adds only a few dozen
      // tokens, so occupancy never reaches it.
      provider: providerWithWindow((base + 5_000) * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      replies: [textReply("plain answer")],
    });
    await h.runtime.prompt("continue please", "u-pt2", "turn-pt2");

    expect(h.summaryRequests).toHaveLength(0);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    await h.runtime.dispose();
  });
});

describe("repeated identical user text across a handoff", () => {
  it("the same words sent again after install are a fresh row, never deduplicated against the tail copy", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        textReply("continued answer"),
        textReply("first repeat answer"),
        textReply("second repeat answer"),
      ],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    // Electron persists the prompt row before the runtime sees it; seed
    // each sending the same way so the durable line the install capture
    // reads carries every repeat under its own id.
    const send = async (id: string, turnId: string) => {
      h.messages.push({
        id,
        role: "user",
        content: "repeat me exactly",
        createdAt: new Date().toISOString(),
        status: "complete",
      });
      await h.runtime.prompt("repeat me exactly", id, turnId);
    };
    await send("u-rp1", "turn-rp1");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await send("u-rp2", "turn-rp2");
    await send("u-rp3", "turn-rp3");

    // Three distinct durable rows carry the repeated words (the first was
    // the pre-install prompt the tail projection carries).
    const rows = h.messages.filter(
      (m) => m.role === "user" && m.content === "repeat me exactly",
    );
    expect(rows.map((m) => m.id)).toEqual(["u-rp1", "u-rp2", "u-rp3"]);
    // And the latest request carries each sending exactly once: the
    // absorb boundary accounts the tail's copy and still admits every
    // fresh repeat on its own timestamp.
    const last = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(countOccurrences(last, "repeat me exactly")).toBe(3);
    // Exactly one summary send across all three sends: later boundaries
    // stay crossed but the no-progress rearm gate (no tool work in the
    // segment) sends nothing more.
    expect(h.summaryRequests).toHaveLength(1);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await h.runtime.dispose();
  });
});

/**
 * Scenario coverage: the main owner's REAL `contextBudget` (calibrated leg
 * vs output-cap request floor, `max()`) prices a retained system journal
 * the way the active model's preparation sends it. Folded: 19 rewrites
 * past a 23,953 anchor cost only the folded delta (6,854) and never cross
 * 180k. Mid-conversation (catalog-verified compat): every delta is sent,
 * the floor charges them all and crosses. Cross-switch: a foreign anchor
 * measured under an unknown protocol is floored at the current-protocol
 * prefix cost, never discarded. Estimator-level pins for the same shapes
 * live in `context-budget-system-journal.test.ts`.
 */

const JOURNAL_THRESHOLD = 180_000;
const JOURNAL_CHARS = 3.5;
const journalTokens = (chars: number) => Math.ceil(chars / JOURNAL_CHARS);
const UPDATE_SIZES = [
  ...Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? 33_426 : 30_722)),
  ...Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? 30_722 : 33_426)),
  30_988,
];
const EVERY_UPDATE = UPDATE_SIZES.reduce((s, c) => s + journalTokens(c), 0);
const FOLDED_DELTA = journalTokens(12 + 2 + 30_988) - journalTokens(12 + 2 + 7_000);

function baselineSystem(): SystemMessage {
  return {
    role: "system",
    content: "",
    sections: { runtime: "base-runtime", context: "x".repeat(7_000) },
    timestamp: 1_000,
  };
}
function contextDelta(timestamp: number, char: string, chars: number): SystemMessage {
  return { role: "system", content: "", sections: { context: char.repeat(chars) }, timestamp };
}
function usageRow(timestamp: number, totalTokens: number, extra: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    stopReason: "stop",
    timestamp,
    usage: {
      input: totalTokens - 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...extra,
  } as AssistantMessage;
}
function journal(usageTokens = 23_953): AgentMessage[] {
  return [
    baselineSystem() as AgentMessage,
    usageRow(2_000, usageTokens) as AgentMessage,
    ...UPDATE_SIZES.map((chars, i) =>
      contextDelta(3_000 + i * 100, i % 2 === 0 ? "a" : "b", chars) as AgentMessage,
    ),
  ];
}
function mainBudget(runtime: unknown, messages: AgentMessage[]) {
  const r = runtime as unknown as {
    contextBudget: (m: AgentMessage[]) => { tokens: number; hardLimit: number };
  };
  return r.contextBudget(messages);
}
function midConvoProvider(contextWindow: number): RuntimeProviderConfig {
  const base = providerWithWindow(contextWindow);
  return {
    ...base,
    modelConfig: {
      ...base.modelConfig!,
      source: "pi",
      compat: { supportsMidConvoSystemMessages: true },
      transcriptBinding: {
        modelId: base.modelId,
        api: "openai-completions",
        baseUrl: base.baseUrl!,
      },
    },
  };
}

describe("main owner contextBudget: system journal x preparation", () => {
  it("folded: 19 rewrites estimate at anchor + folded delta, below 180k and the hard limit", async () => {
    const h = createHarness({
      provider: providerWithWindow(262_144),
      mainSelfHandoff: { kind: "context-tokens", value: JOURNAL_THRESHOLD },
    });
    try {
      expect(
        mainSelfHandoffThresholdTokens(
          { kind: "context-tokens", value: JOURNAL_THRESHOLD },
          { contextWindow: 262_144 },
        ),
      ).toBe(JOURNAL_THRESHOLD);
      const budget = mainBudget(h.runtime, journal());
      expect(budget.tokens).toBeLessThan(JOURNAL_THRESHOLD);
      expect(budget.tokens).toBeLessThan(budget.hardLimit);
      expect(budget.tokens).toBeGreaterThanOrEqual(23_953 + FOLDED_DELTA);
      const crossed = mainBudget(h.runtime, journal(250_000));
      expect(crossed.tokens).toBeGreaterThanOrEqual(crossed.hardLimit);
    } finally {
      await h.runtime.dispose();
    }
  });

  it("mid-conversation: the request floor charges every delta and crosses 180k", async () => {
    const h = createHarness({
      provider: midConvoProvider(262_144),
      mainSelfHandoff: { kind: "context-tokens", value: JOURNAL_THRESHOLD },
    });
    try {
      const r = h.runtime as unknown as {
        model: { compat?: { supportsMidConvoSystemMessages?: boolean } };
      };
      expect(r.model.compat?.supportsMidConvoSystemMessages).toBe(true);
      const tokens = mainBudget(h.runtime, journal()).tokens;
      expect(tokens).toBeGreaterThanOrEqual(23_953 + EVERY_UPDATE);
      expect(tokens).toBeLessThan(23_953 + EVERY_UPDATE + 20_000);
      expect(tokens).toBeGreaterThanOrEqual(JOURNAL_THRESHOLD);
    } finally {
      await h.runtime.dispose();
    }
  });

  it("cross-switch: foreign folded-era anchor under a mid main model floors past 180k", async () => {
    const h = createHarness({
      provider: midConvoProvider(262_144),
      mainSelfHandoff: { kind: "context-tokens", value: JOURNAL_THRESHOLD },
    });
    try {
      const messages: AgentMessage[] = [
        baselineSystem() as AgentMessage,
        ...UPDATE_SIZES.map((chars, i) =>
          contextDelta(1_100 + i * 50, i % 2 === 0 ? "a" : "b", chars) as AgentMessage,
        ),
        usageRow(2_500, 23_953, {
          api: "openai-responses" as AssistantMessage["api"],
          provider: "other-provider",
          model: "other-model",
        }) as AgentMessage,
        { role: "user", content: "x".repeat(20_000), timestamp: 3_000 } as AgentMessage,
      ];
      const tokens = mainBudget(h.runtime, messages).tokens;
      expect(tokens).toBeGreaterThanOrEqual(journalTokens(14 + 7_000) + EVERY_UPDATE);
      expect(tokens).toBeGreaterThanOrEqual(JOURNAL_THRESHOLD);
    } finally {
      await h.runtime.dispose();
    }
  });
});
