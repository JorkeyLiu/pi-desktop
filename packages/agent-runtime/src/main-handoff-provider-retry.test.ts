import { describe, expect, it } from "vitest";
import {
  createHarness,
  errorReply,
  handoffCheckpoints,
  installedTokens,
  preStreamErrorReply,
  providerWithWindow,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: the runtime-owned main handoff against the real
 * provider retry machinery. The isolated summary is sent ONCE at the
 * request boundary that decides it -- before the first conversational
 * attempt -- so conversational retries (pre-stream in-place, mid-stream
 * pending-retry rerun) re-send only the conversational request, on the
 * already-installed context, and never trigger a second summary. Retry
 * delays are pinned through the captured-response header seam
 * (`retry-after-ms: 1`), never through real backoff sleeps.
 */

function pinRetryDelay(runtime: unknown): void {
  (runtime as { providerRetryHeaders?: Record<string, string> }).providerRetryHeaders = {
    "retry-after-ms": "1",
  };
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("main handoff x actual provider retry", () => {
  it("a rate-limited first conversational attempt retries in place on the installed context; the summary was sent exactly once", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
      onRequest: (index, runtime) => {
        if (index === 0) pinRetryDelay(runtime);
      },
      replies: [
        preStreamErrorReply("429: too many requests"),
        textReply("answer after retry"),
      ],
    });
    const before = structuredClone(h.messages);
    await h.runtime.prompt("continue please", "u-r1", "turn-r1");

    // One isolated summary, sent before the first conversational attempt
    // and installed durable-first: every conversational attempt (the
    // failed pre-stream one and its in-place retry) already carries the
    // injection exactly once, and no ask text exists anywhere.
    expect(h.summaryRequests).toHaveLength(1);
    expect(h.requests.length).toBeGreaterThanOrEqual(2);
    expect(countOccurrences(h.requests[0]!.texts.join("\n"), "[main-session handoff 1]")).toBe(1);
    expect(countOccurrences(h.requests[1]!.texts.join("\n"), "[main-session handoff 1]")).toBe(1);
    for (const request of h.requests) {
      expect(request.texts.join("\n")).not.toContain("[Context handoff required]");
      expect(request.tools).not.toContain("MainHandoff");
    }
    expect(handoffCheckpoints(h)).toHaveLength(1);
    // Raw history is append-only and untouched by the failure/retry.
    for (const row of before) {
      expect(h.messages.find((m) => m.id === row.id)).toEqual(row);
    }
    await h.runtime.dispose();
  });

  it("a mid-stream rate-limit failure recovers through the pending-retry rerun on the installed context, with no second summary", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
      onRequest: (index, runtime) => {
        if (index === 0) pinRetryDelay(runtime);
      },
      replies: [
        errorReply("429: too many requests"),
        textReply("answer after recovery"),
      ],
    });
    await h.runtime.prompt("continue please", "u-r3", "turn-r3");

    expect(h.summaryRequests).toHaveLength(1);
    expect(h.requests.length).toBeGreaterThanOrEqual(2);
    expect(countOccurrences(h.requests[0]!.texts.join("\n"), "[main-session handoff 1]")).toBe(1);
    // The recover rerun is a fresh request on the same installed context.
    expect(countOccurrences(h.requests[1]!.texts.join("\n"), "[main-session handoff 1]")).toBe(1);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    await h.runtime.dispose();
  });

  it("a model-identity change during the summary send discards it; the enlarged window sends nothing further", async () => {
    // Percent setting over a fitted small window decides the summary
    // under threshold = 25% of that window. While the isolated send is
    // in flight the adopted model identity changes (new model id, 1M
    // window): the freshness probe fails after the await, the reply is
    // discarded, nothing installs -- and at later boundaries the percent
    // threshold over the new window is never crossed, so no further
    // summary is sent.
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    let switched = false;
    const h = createHarness({
      provider: providerWithWindow(tokens * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      onAsk: (runtime) => {
        if (switched) return;
        switched = true;
        const r = runtime as unknown as {
          model: { id: string; contextWindow: number };
          agent: { state: { model: { id: string; contextWindow: number } } };
        };
        r.model = { ...r.model, id: "big-model", contextWindow: 1_000_000 };
        r.agent.state.model = r.model;
      },
      replies: [textReply("plain answer")],
      summaryReplies: [textReply("STALE PROSE")],
    });
    await h.runtime.prompt("continue please", "u-r4", "turn-r4");

    expect(switched).toBe(true);
    expect(h.summaryRequests).toHaveLength(1);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    for (const request of h.requests) {
      const text = request.texts.join("\n");
      expect(text).not.toContain("[main-session handoff");
      expect(text).not.toContain("STALE PROSE");
      expect(text).not.toContain("[Context handoff required]");
    }
    await h.runtime.dispose();
  });
});
