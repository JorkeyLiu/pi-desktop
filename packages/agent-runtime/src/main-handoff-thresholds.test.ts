import { describe, expect, it } from "vitest";
import {
  createHarness,
  handoffCheckpoints,
  installedTokens,
  providerWithWindow,
  textReply,
} from "./main-handoff-test-fixture.js";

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
