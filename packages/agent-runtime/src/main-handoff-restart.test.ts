import { describe, expect, it } from "vitest";
import {
  createHarness,
  handoffCheckpoints,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: restart (a fresh runtime over the same durable
 * line) at every uninstalled stage of the runtime-owned handoff.
 *
 * ADR 0357 fixes what survives: the raw transcript is durable and
 * append-only, so it survives verbatim; an uninstalled summary attempt
 * is ephemeral runner state, discarded with the process, and must never
 * install after restart; an installed checkpoint restores
 * latest-plus-tail exactly once, however many restarts follow.
 */

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function reqText(h: ReturnType<typeof createHarness>, index: number): string {
  return h.requests[index]!.texts.join("\n");
}

const TINY = { kind: "context-tokens", value: 1_000 } as const;
const SUMMARY_DOWN = () => new Error("summary down");

describe("main handoff across restart", () => {
  it("failed summary sends do not survive restart: no injection, no authorized install, raw unchanged", async () => {
    const h1 = createHarness({
      mainSelfHandoff: TINY,
      replies: [textReply("plain answer")],
      // Two boundaries (request + terminal), three raw sends each, one
      // failure charge per boundary -- all scripted down.
      summaryReplies: [
        SUMMARY_DOWN(), SUMMARY_DOWN(), SUMMARY_DOWN(),
        SUMMARY_DOWN(), SUMMARY_DOWN(), SUMMARY_DOWN(),
      ],
    });
    const before = structuredClone(h1.messages);
    await h1.runtime.prompt("continue please", "u-rs1", "turn-rs1");
    expect(h1.summaryRequests.length).toBeGreaterThanOrEqual(3);
    expect(handoffCheckpoints(h1)).toHaveLength(0);
    await h1.runtime.dispose();

    // Restarted with the trigger off, so no fresh attempt can be made:
    // whatever budget/fingerprint state existed before the restart is
    // gone -- and nothing from the failed run installs.
    const h2 = createHarness({
      messages: h1.messages,
      compactions: h1.compactions,
      mainSelfHandoff: { kind: "off" },
      replies: [textReply("plain finish")],
    });
    await h2.runtime.prompt("after restart", "u-rs2", "turn-rs2");

    expect(h2.summaryRequests).toHaveLength(0);
    expect(reqText(h2, 0)).not.toContain("[main-session handoff");
    expect(reqText(h2, 0)).not.toContain("[Context handoff required]");
    // The handoff tool itself is never declared, restarted or not.
    expect(h2.requests[0]!.tools).not.toContain("MainHandoff");
    expect(handoffCheckpoints(h2)).toHaveLength(0);
    for (const row of before) {
      expect(h2.messages.find((m) => m.id === row.id)).toEqual(row);
    }
    await h2.runtime.dispose();
  });

  it("a summary whose checkpoint write kept failing is discarded at restart; the restarted run installs only its own fresh summary", async () => {
    const h1 = createHarness({
      mainSelfHandoff: TINY,
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE"), textReply("HANDOFF PROSE ONE")],
    });
    h1.failHandoffCheckpoint.current = true;
    const before = structuredClone(h1.messages);
    await h1.runtime.prompt("continue please", "u-rs3", "turn-rs3");

    // Both boundary attempts soft-failed: no checkpoint, and no summary
    // body anywhere in the raw line.
    expect(handoffCheckpoints(h1)).toHaveLength(0);
    expect(
      h1.messages.some((m) => m.content.includes("HANDOFF PROSE ONE")),
    ).toBe(false);
    await h1.runtime.dispose();

    const h2 = createHarness({
      messages: h1.messages,
      compactions: h1.compactions,
      mainSelfHandoff: TINY,
      replies: [textReply("continued answer two")],
      summaryReplies: [textReply("HANDOFF PROSE TWO")],
    });
    await h2.runtime.prompt("after restart", "u-rs4", "turn-rs4");

    // No unsolicited install of the discarded attempt: the restarted
    // run's first conversational request carries generation 1 authored
    // by ITS OWN fresh summary (the attempt precedes the request), and
    // the discarded run's prose never appears.
    expect(reqText(h2, 0)).toContain("[main-session handoff 1]");
    expect(reqText(h2, 0)).toContain("HANDOFF PROSE TWO");
    expect(reqText(h2, 0)).not.toContain("HANDOFF PROSE ONE");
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

  it("a capture failure at install soft-fails without losing the run; a later prompt installs once the host recovers", async () => {
    const h = createHarness({
      mainSelfHandoff: TINY,
      replies: [textReply("continued answer"), textReply("next prompt answer")],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE ONE"),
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
      replies: [textReply("continued answer"), textReply("post-handoff tail answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h1.runtime.prompt("continue please", "u-rs7", "turn-rs7");
    expect(handoffCheckpoints(h1)).toHaveLength(1);
    await h1.runtime.prompt("one more thing", "u-rs8", "turn-rs8");
    await h1.runtime.dispose();

    // Each restarted runtime is still over the tiny threshold, so its
    // boundary makes a fresh attempt -- scripted to fail here (the
    // summary-declined equivalent): the restore property under test is
    // that the installed generation-1 context replays exactly once and
    // no duplicate install lands.
    for (const [suffix, tailNeedle] of [
      ["rs9", "post-handoff tail answer"],
      ["rs11", "post-handoff tail answer"],
    ] as const) {
      const h = createHarness({
        messages: h1.messages,
        compactions: h1.compactions,
        mainSelfHandoff: TINY,
        replies: [textReply(`restarted answer ${suffix}`)],
        // Two boundaries (request + terminal), three raw sends each, one
      // failure charge per boundary -- all scripted down.
      summaryReplies: [
        SUMMARY_DOWN(), SUMMARY_DOWN(), SUMMARY_DOWN(),
        SUMMARY_DOWN(), SUMMARY_DOWN(), SUMMARY_DOWN(),
      ],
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
