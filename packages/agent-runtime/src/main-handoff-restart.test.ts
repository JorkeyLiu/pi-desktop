import { describe, expect, it } from "vitest";
import {
  createHarness,
  handoffCheckpoints,
  handoffReply,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: restart (a fresh runtime over the same durable
 * line) at every uninstalled stage of the main handoff lifecycle.
 *
 * ADR 0356 fixes what survives: the raw transcript is durable and
 * append-only, so it survives verbatim; a parked ask and an accepted
 * but uninstalled submission are ephemeral runtime state, so they are
 * discarded with the process and must never authorize an unsolicited
 * call after restart; an installed checkpoint restores latest-plus-tail
 * exactly once, however many restarts follow.
 */

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function reqText(h: ReturnType<typeof createHarness>, index: number): string {
  return h.requests[index]!.texts.join("\n");
}

const TINY = { kind: "context-tokens", value: 1_000 } as const;

describe("main handoff across restart", () => {
  it("an unanswered ask does not survive restart: no injection, no authorized submission, raw unchanged", async () => {
    const h1 = createHarness({
      mainSelfHandoff: TINY,
      replies: [textReply("declined the ask")],
    });
    const before = structuredClone(h1.messages);
    await h1.runtime.prompt("continue please", "u-rs1", "turn-rs1");
    expect(reqText(h1, 0)).toContain("[Context handoff required]");
    expect(handoffCheckpoints(h1)).toHaveLength(0);
    await h1.runtime.dispose();

    // Restarted with the trigger off, so no fresh ask can be scheduled:
    // whatever authorization existed before the restart must be gone ---
    // this spontaneous submission is refused as unrequested.
    const h2 = createHarness({
      messages: h1.messages,
      compactions: h1.compactions,
      mainSelfHandoff: { kind: "off" },
      replies: [
        handoffReply("call-rs1", "SPONTANEOUS PROSE", "SPONTANEOUS PROSE"),
        textReply("plain finish"),
      ],
    });
    await h2.runtime.prompt("after restart", "u-rs2", "turn-rs2");

    expect(reqText(h2, 0)).not.toContain("[main-session handoff");
    expect(reqText(h2, 0)).not.toContain("[Context handoff required]");
    // Nothing to authorize a submission with survives either: the
    // handoff tool itself is undeclared in the restarted run.
    expect(h2.requests[0]!.tools).not.toContain("MainHandoff");
    expect(handoffCheckpoints(h2)).toHaveLength(0);
    for (const row of before) {
      expect(h2.messages.find((m) => m.id === row.id)).toEqual(row);
    }
    await h2.runtime.dispose();
  });

  it("an accepted submission whose checkpoint write kept failing is discarded at restart, never installed unsolicited", async () => {
    const h1 = createHarness({
      mainSelfHandoff: TINY,
      replies: [
        handoffReply("call-rs2", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    h1.failHandoffCheckpoint.current = true;
    const before = structuredClone(h1.messages);
    await h1.runtime.prompt("continue please", "u-rs3", "turn-rs3");

    // Soft-failed at both boundaries: parked, no checkpoint, and the raw
    // line still holds the submission only as ordinary assistant prose.
    expect(handoffCheckpoints(h1)).toHaveLength(0);
    expect(
      h1.messages.some((m) => m.role === "user" && m.content.includes("[main-session handoff")),
    ).toBe(false);
    await h1.runtime.dispose();

    const h2 = createHarness({
      messages: h1.messages,
      compactions: h1.compactions,
      mainSelfHandoff: TINY,
      replies: [
        textReply("fresh run declines the new ask"),
        handoffReply("call-rs3", "HANDOFF PROSE TWO", "HANDOFF PROSE TWO"),
        textReply("continued answer two"),
      ],
    });
    await h2.runtime.prompt("after restart", "u-rs4", "turn-rs4");

    // No unsolicited install of the discarded submission: the first
    // restarted request has no generation-1 injection, and generation 1
    // only appears once the restarted run asks and submits for itself.
    expect(reqText(h2, 0)).not.toContain("[main-session handoff 1]");
    expect(
      h2.messages.some((m) => m.role === "user" && m.content.includes("[main-session handoff")),
    ).toBe(false);
    const gen1 = handoffCheckpoints(h2).filter(
      (c) =>
        (c.details as { mainHandoff?: { generation?: number } }).mainHandoff?.generation === 1,
    );
    expect(gen1).toHaveLength(1);
    // The raw rows from before the restart survive verbatim.
    for (const row of before) {
      expect(h2.messages.find((m) => m.id === row.id)).toEqual(row);
    }
    await h2.runtime.dispose();
  });

  it("a capture failure at install soft-fails without losing the run; the parked submission installs once the host recovers", async () => {
    const h = createHarness({
      mainSelfHandoff: TINY,
      replies: [
        handoffReply("call-rs4", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
        textReply("next prompt answer"),
      ],
    });
    h.failCompactionSource.current = true;
    await h.runtime.prompt("continue please", "u-rs5", "turn-rs5");
    // The run continued on the old context: no checkpoint, no injection.
    expect(handoffCheckpoints(h)).toHaveLength(0);
    expect(reqText(h, h.requests.length - 1)).not.toContain("[main-session handoff");

    h.failCompactionSource.current = false;
    await h.runtime.prompt("host recovered", "u-rs6", "turn-rs6");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const last = reqText(h, h.requests.length - 1);
    expect(countOccurrences(last, "[main-session handoff 1]")).toBe(1);
    expect(countOccurrences(last, "HANDOFF PROSE ONE")).toBe(1);
    await h.runtime.dispose();
  });

  it("an installed handoff restores latest-plus-tail exactly once across repeated restarts", async () => {
    const h1 = createHarness({
      mainSelfHandoff: TINY,
      replies: [
        handoffReply("call-rs5", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
        textReply("post-handoff tail answer"),
      ],
    });
    await h1.runtime.prompt("continue please", "u-rs7", "turn-rs7");
    expect(handoffCheckpoints(h1)).toHaveLength(1);
    await h1.runtime.prompt("one more thing", "u-rs8", "turn-rs8");
    await h1.runtime.dispose();

    for (const [suffix, tailNeedle] of [
      ["rs9", "post-handoff tail answer"],
      ["rs11", "post-handoff tail answer"],
    ] as const) {
      const h = createHarness({
        messages: h1.messages,
        compactions: h1.compactions,
        mainSelfHandoff: TINY,
        replies: [textReply(`restarted answer ${suffix}`)],
      });
      await h.runtime.prompt(`again ${suffix}`, `u-${suffix}`, `turn-${suffix}`);
      const first = reqText(h, 0);
      // Latest injection and the post-boundary raw tail each appear once:
      // restoring must neither drop the tail nor apply it twice.
      expect(countOccurrences(first, "[main-session handoff 1]")).toBe(1);
      expect(countOccurrences(first, "HANDOFF PROSE ONE")).toBe(1);
      expect(countOccurrences(first, tailNeedle)).toBe(1);
      expect(countOccurrences(first, "continued answer")).toBe(1);
      expect(handoffCheckpoints(h)).toHaveLength(1);
      await h.runtime.dispose();
    }
  });
});
