import { describe, expect, it } from "vitest";
import type { SessionThinkingLevel } from "@pi-desktop/shared";
import {
  createHarness,
  errorReply,
  handoffCheckpoints,
  handoffReply,
  installedTokens,
  preStreamErrorReply,
  providerWithWindow,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: the main handoff lifecycle rides the real provider
 * retry machinery — pre-stream failures retried in place by the retry
 * adapter, mid-stream failures recovered by the runtime's pending-retry
 * rerun — instead of a simulated model change. The ask is a per-request
 * transform, so every attempt must carry it exactly once while it is
 * authorized, and a submission accepted on a retried attempt installs
 * exactly once. Retry delays are pinned through the captured-response
 * header seam (`retry-after-ms: 1`), never through real backoff sleeps.
 */

function pinRetryDelay(runtime: unknown): void {
  (runtime as { providerRetryHeaders?: Record<string, string> }).providerRetryHeaders = {
    "retry-after-ms": "1",
  };
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("main handoff × actual provider retry", () => {
  it("a rate-limited ask request retries in place and the retry still carries the ask exactly once", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      onAsk: pinRetryDelay,
      replies: [
        preStreamErrorReply("429: too many requests"),
        textReply("declined after retry"),
        textReply("final continuation"),
      ],
    });
    const before = structuredClone(h.messages);
    await h.runtime.prompt("continue please", "u-r1", "turn-r1");

    // Attempt 1 failed pre-stream; attempt 2 is the retry of the SAME
    // request: both carry the ask once, neither installs anything.
    expect(h.requests.length).toBeGreaterThanOrEqual(2);
    expect(countOccurrences(h.requests[0]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    expect(countOccurrences(h.requests[1]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    // Raw history is append-only and untouched by the failure/retry.
    for (const row of before) {
      expect(h.messages.find((m) => m.id === row.id)).toEqual(row);
    }
    await h.runtime.dispose();
  });

  it("a submission accepted on the retried attempt installs once, with no duplicated injection", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      onAsk: pinRetryDelay,
      replies: [
        preStreamErrorReply("429: too many requests"),
        handoffReply("call-hr1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await h.runtime.prompt("continue please", "u-r2", "turn-r2");

    expect(countOccurrences(h.requests[0]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    expect(countOccurrences(h.requests[1]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    expect(
      h.messages.some((m) => m.role === "user" && m.content.includes("HANDOFF PROSE ONE")),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("a mid-stream rate-limit failure recovers through the pending-retry rerun and the ask survives it", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      onAsk: pinRetryDelay,
      replies: [
        errorReply("429: too many requests"),
        handoffReply("call-hr2", "HANDOFF PROSE TWO", "HANDOFF PROSE TWO"),
        textReply("continued answer"),
      ],
    });
    await h.runtime.prompt("continue please", "u-r3", "turn-r3");

    expect(h.requests.length).toBeGreaterThanOrEqual(2);
    expect(countOccurrences(h.requests[0]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    // The recover rerun is a fresh request: the parked ask rides it again.
    expect(countOccurrences(h.requests[1]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(countOccurrences(continued, "[main-session handoff 1]")).toBe(1);
    await h.runtime.dispose();
  });

  it("after a real retry, a steered adoption rejects the ask as stale under the new window", async () => {
    // Percent setting over a fitted small window. The ask request fails
    // 429 pre-stream and retries in place (same model, ask re-carried);
    // a steer during the first attempt adopts a 1M-window binding. At the
    // next request boundary the resolved threshold jumps above occupancy,
    // so the parked ask is dropped and a spontaneous submission against
    // it is refused as unrequested — authorization never survives the
    // window it was scheduled under, retry or not.
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    let steered = false;
    const h = createHarness({
      provider: providerWithWindow(tokens * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      onAsk: (runtime) => {
        pinRetryDelay(runtime);
        if (steered) return;
        steered = true;
        const turnId = (runtime as unknown as { turnId: string }).turnId;
        runtime.steer(
          { text: "switch to the big-window model" },
          turnId,
          {
            id: "u-steer-retry-switch",
            role: "user",
            content: "switch to the big-window model",
            createdAt: new Date().toISOString(),
            status: "complete",
          },
          {
            provider: providerWithWindow(1_000_000),
            thinkingLevel: "medium" as SessionThinkingLevel,
          },
        );
      },
      replies: [
        preStreamErrorReply("429: too many requests"),
        textReply("decline the ask"),
        handoffReply("call-stale-retry", "STALE PROSE", "STALE PROSE"),
        textReply("plain after switch"),
      ],
    });
    await h.runtime.prompt("continue please", "u-r4", "turn-r4");

    expect(steered).toBe(true);
    expect(countOccurrences(h.requests[0]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    // The in-place retry ran under the original small window.
    expect(h.requests[1]!.contextWindow).toBe(tokens * 4);
    expect(countOccurrences(h.requests[1]!.texts.join("\n"), "[Context handoff required]")).toBe(1);
    const later = h.requests.slice(2).map((r) => r.texts.join("\n")).join("\n");
    expect(later).toContain("No handoff was requested");
    expect(h.requests.slice(2).some((r) => r.texts.join("\n").includes("[Context handoff required]"))).toBe(false);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    await h.runtime.dispose();
  });
});
