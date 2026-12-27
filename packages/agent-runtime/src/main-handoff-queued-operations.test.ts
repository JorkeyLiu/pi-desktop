import { describe, expect, it } from "vitest";
import {
  assistantMessage,
  createHarness,
  deferred,
  handoffCheckpoints,
  textReply,
  type Harness,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: a runtime-owned main handoff attempt in flight at
 * a safe boundary meets a user operation queued behind the same running
 * turn -- a manual task-flow/message-flow rebuild, a queued undo, or
 * ordinary steering.
 *
 * ADR 0357 fixes the priority: manual operations keep priority (a queued
 * rebuild drains first, a queued undo blocks advancing), and pending
 * steering defers an install until that input has landed. The boundary
 * owner drains the manual queue BEFORE attempting; an operation queued
 * DURING the isolated summary makes the install callback refuse (soft
 * install failure), and the next boundary -- after the drain -- makes a
 * fresh attempt. These suites drive the real runtime lifecycle through
 * the scripted provider and the durable checkpoint line; "held" sends
 * are explicit promise gates, so the interleaving is synchronous and
 * timer-free.
 */

function turnIdOf(h: Harness): string {
  return (h.runtime as unknown as { turnId: string }).turnId;
}

function checkpointKinds(h: Harness): string[] {
  return h.compactions.map((c) => {
    const d = c.details as { strategy?: string; rebuildMode?: string; mainHandoff?: unknown };
    if (d?.mainHandoff) return "handoff";
    if (d?.strategy === "context_restore") return "undo";
    return `rebuild:${d?.rebuildMode ?? d?.strategy ?? "?"}`;
  });
}

/**
 * The prompt row main durable-appended before dispatch (the fixture's
 * prompt ingress): a busy rebuild freezes this row's live key at click
 * time, so it must already be on the durable line -- exactly once -- for
 * the drain's exact-prefix resolution to admit the freeze. Asserted at
 * the freeze moment, before the rebuild is queued.
 */
function expectDurablePrompt(h: Harness, id: string, text: string): void {
  const rows = h.messages.filter((m) => m.id === id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!).toMatchObject({ role: "user", content: text, status: "complete" });
}

function requestTexts(h: Harness, index: number): string {
  return h.requests[index]!.texts.join("\n");
}

/**
 * Terminal-boundary installs replace the live context in place with no
 * following request in the same run (there is no forced continuation in
 * the runtime-owned lifecycle): the NEXT prompt's first request is the
 * one that carries the installed context. Its boundary sends nothing
 * (the install reset the segment; no tool work rearms a resend).
 */
async function nextRequestAfterBoundary(h: Harness, suffix: string): Promise<string> {
  const before = h.requests.length;
  await h.prompt("what next", `u-follow-${suffix}`, `turn-follow-${suffix}`);
  return requestTexts(h, before);
}

const STEER_TEXT = "STEERED DIRECTION: prefer the smaller scope";
const STEER_IMAGE_PATH = "/private/tmp/shot.png";

/** A steer input carrying the same words, optionally with one image. */
function steerInput(withImage: boolean) {
  return {
    text: STEER_TEXT,
    ...(withImage
      ? {
          attachments: [
            {
              path: STEER_IMAGE_PATH,
              name: "shot.png",
              kind: "image" as const,
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
              inlinePath: "@shot.png",
            },
          ],
        }
      : {}),
  };
}

/** The durable row Electron persists for a steer before the runtime sees it. */
function steerRow(id: string, withImage: boolean) {
  return {
    id,
    role: "user" as const,
    content: STEER_TEXT,
    ...(withImage
      ? {
          attachments: [
            {
              name: "shot.png",
              ref: STEER_IMAGE_PATH,
              kind: "image" as const,
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
              inlinePath: "@shot.png",
            },
          ],
        }
      : {}),
    createdAt: new Date().toISOString(),
    status: "complete" as const,
  };
}

function bashWork(id: string, text = "working") {
  return assistantMessage({
    content: [
      { type: "text", text },
      { type: "toolCall", id, name: "Bash", arguments: { command: "true" } },
    ],
    stopReason: "toolUse",
  });
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const TINY = { kind: "context-tokens", value: 1_000 } as const;

describe("runtime-owned handoff x queued manual operations", () => {
  it("a rebuild queued during the held summary drains before the next attempt installs; neither injection nor notice is lost or duplicated", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => summarySeen.resolve(),
      replies: [bashWork("call-q1-w", "working"), textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE"), textReply("HANDOFF PROSE ONE")],
    });
    const before = structuredClone(h.messages);
    const running = h.prompt("continue please", "u-q1", "turn-q1");
    await summarySeen.promise;
    expectDurablePrompt(h, "u-q1", "continue please");
    // The isolated summary is in flight (held): queue the rebuild.
    expect(await h.runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    gate.resolve();
    await running;

    // The queued rebuild drained before any install (the held attempt's
    // install refused over the queued operation), then a fresh attempt
    // installed on top: exactly one each, in that order.
    expect(checkpointKinds(h)).toEqual(["rebuild:hybrid", "handoff"]);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    // The handoff install's tail is the message-flow projection: process
    // prose stays out.
    expect(continued).not.toContain("Let me check the workspace first.");
    // No handoff injection or its prose ever became a raw user row.
    expect(
      h.messages.some((m) => m.role === "user" && m.content.includes("HANDOFF PROSE ONE")),
    ).toBe(false);
    expect(
      h.messages.some((m) => m.role === "user" && m.content.includes("[main-session handoff")),
    ).toBe(false);
    // Raw history is append-only: every pre-turn row survives verbatim.
    for (const row of before) {
      expect(h.messages.find((m) => m.id === row.id)).toEqual(row);
    }
    await h.runtime.dispose();
  });

  it("a rebuild drained at the same boundary is what the handoff decision and summary input phrase against (no stale pre-drain messages)", async () => {
    // Threshold sits above the prompt-boundary occupancy but below the
    // occupancy after one large progress reply, so the first attempt
    // happens at the prepareNextTurn boundary after the tool turn --
    // the same boundary that drains the queued rebuild.
    const probe = createHarness({ mainSelfHandoff: TINY });
    const { installedTokens } = await import("./main-handoff-test-fixture.js");
    const installed = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    const gate = deferred();
    const requestSeen = deferred();
    const bigBash = assistantMessage({
      content: [
        { type: "text", text: `progress ${"p".repeat(24_000)}` },
        { type: "toolCall", id: "call-f2-w", name: "Bash", arguments: { command: "true" } },
      ],
      stopReason: "toolUse",
    });
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: installed + 1_500 },
      holdRequestIndex: 0,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 0) requestSeen.resolve();
      },
      replies: [bigBash, textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.prompt("continue please", "u-f2r", "turn-f2r");
    await requestSeen.promise;
    // No summary yet: the prompt boundary was below threshold.
    expect(h.summaryRequests).toHaveLength(0);
    expectDurablePrompt(h, "u-f2r", "continue please");
    // Queue the rebuild while the bash turn streams: it drains at the
    // prepareNextTurn boundary after the tool settles -- the SAME
    // boundary that then makes the (now-crossed) handoff attempt.
    expect(await h.runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["rebuild:hybrid", "handoff"]);
    expect(h.summaryRequests).toHaveLength(1);
    const summaryText = h.summaryRequests[0]!.texts.join("\n");
    // The summary input is the REBUILT live projection: it carries the
    // boundary notice the drain just installed (a new manual rebuild
    // installs the hybrid projection). The caller's
    // pre-drain snapshot had no such notice -- a stale-phrased attempt
    // would have summarized that instead.
    expect(summaryText).toContain("rebuilt deterministically");
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    await h.runtime.dispose();
  });

  it("an undo drained at the same boundary restores the summary input: the attempt phrases against the restored context, not the pre-undo handoff projection", async () => {
    const gate = deferred();
    const requestSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdRequestIndex: 2,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 2) requestSeen.resolve();
      },
      replies: [
        textReply("continued answer"),
        bashWork("call-f2-w1", "working one"),
        bashWork("call-f2-w2", "working two"),
        textReply("continued again"),
      ],
      summaryReplies: [textReply("HANDOFF PROSE ONE"), textReply("HANDOFF PROSE TWO")],
    });
    // Prompt 1 installs generation 1 (its projection is live afterwards).
    await h.prompt("continue please", "u-f2u1", "turn-f2u1");
    expect(checkpointKinds(h)).toEqual(["handoff"]);

    // Prompt 2: two real tool turns rearm the no-progress gate. The undo
    // is queued during the SECOND bash request, so it drains at the very
    // boundary that makes the next handoff attempt (toolCalls=2).
    const running = h.prompt("again please", "u-f2u2", "turn-f2u2");
    await requestSeen.promise;
    expect(await h.runtime.undoContextRebuild()).toBe(true);
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    expect(h.summaryRequests).toHaveLength(2);
    const summaryText = h.summaryRequests[1]!.texts.join("\n");
    // Post-undo the live context is the restored raw window: the raw
    // history is back and the generation-1 injection is gone. A stale
    // pre-drain snapshot would have carried "[main-session handoff 1]"
    // and HANDOFF PROSE ONE into the summary instead.
    expect(summaryText).toContain("Let me check the workspace first.");
    expect(summaryText).not.toContain("[main-session handoff 1]");
    expect(summaryText).not.toContain("HANDOFF PROSE ONE");
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 2]");
    expect(countOccurrences(continued, "HANDOFF PROSE TWO")).toBe(1);
    await h.runtime.dispose();
  });

  it("an undo queued during the held summary blocks that install; the fresh attempt then lands on the restored context", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    let sendsSeen = 0;
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdSummaryIndex: 1,
      holdSummaryPromise: gate.promise,
      onAsk: () => {
        sendsSeen += 1;
        if (sendsSeen === 2) summarySeen.resolve();
      },
      replies: [textReply("continued answer"), bashWork("call-q2-w1"), bashWork("call-q2-w2"), textReply("continued again"), textReply("after boundary answer")],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE TWO"),
        textReply("HANDOFF PROSE TWO"),
      ],
    });
    await h.prompt("continue please", "u-q2a", "turn-q2a");
    expect(checkpointKinds(h)).toEqual(["handoff"]);

    const running = h.prompt("again please", "u-q2b", "turn-q2b");
    await summarySeen.promise;
    expect(await h.runtime.undoContextRebuild()).toBe(true);
    gate.resolve();
    await running;

    // Undo drained first (context_restore), then a fresh attempt
    // installed on top of the restored context: latest injection only.
    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    const last = await nextRequestAfterBoundary(h, "q2");
    expect(last).toContain("[main-session handoff 2]");
    expect(countOccurrences(last, "HANDOFF PROSE TWO")).toBe(1);
    expect(last).not.toContain("[main-session handoff 1]");
    await h.runtime.dispose();
  });

  it("ordinary steering arriving during the held summary lands before any injection is carried: no request carries the injection without the steering, and nothing is lost or duplicated", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => summarySeen.resolve(),
      replies: [textReply("answer after steer"), textReply("final continuation")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.prompt("continue please", "u-q3", "turn-q3");
    await summarySeen.promise;
    const accepted = h.runtime.steer(
      { text: "STEERED DIRECTION: prefer the smaller scope" },
      turnIdOf(h),
      {
        id: "u-steer-1",
        role: "user",
        content: "STEERED DIRECTION: prefer the smaller scope",
        createdAt: new Date().toISOString(),
        status: "complete",
      },
    );
    expect(accepted.accepted).toBe(true);
    gate.resolve();
    await running;

    expect(handoffCheckpoints(h)).toHaveLength(1);
    // Priority: any request carrying the injection also carries the
    // steering exactly once, and the steering is in the raw history once.
    for (const request of h.requests) {
      const text = request.texts.join("\n");
      if (text.includes("[main-session handoff")) {
        expect(countOccurrences(text, "STEERED DIRECTION")).toBe(1);
      }
    }
    const finalText = requestTexts(h, h.requests.length - 1);
    expect(finalText).toContain("[main-session handoff 1]");
    expect(countOccurrences(finalText, "STEERED DIRECTION")).toBe(1);
    expect(h.messages.filter((m) => m.id === "u-steer-1")).toHaveLength(1);
    expect(
      h.messages.some((m) => m.role === "user" && m.content.includes("[main-session handoff")),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("a rebuild queued after a soft-failed install drains before the next attempt installs", async () => {
    // First install attempt soft-fails (host down for handoff
    // checkpoints); the conversational request is held while the user
    // queues a rebuild. Priority must hold at the next boundary: the
    // queued manual operation drains first, then a fresh attempt
    // installs, so the run continues on a context carrying both
    // decisions.
    const gate = deferred();
    const requestSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdRequestIndex: 0,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 0) requestSeen.resolve();
      },
      replies: [bashWork("call-q4-w", "working"), textReply("continued on rebuilt context")],
      // Attempt 1 (request boundary) and the terminal-boundary retry
      // while the host is down both soft-fail; the post-drain attempt
      // is the third summary.
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE ONE"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    const running = h.prompt("continue please", "u-q4", "turn-q4");
    await requestSeen.promise;
    expectDurablePrompt(h, "u-q4", "continue please");
    expect(await h.runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["rebuild:hybrid", "handoff"]);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    await h.runtime.dispose();
  });

  it("an undo queued after a soft-failed install drains before the next attempt installs on the restored context", async () => {
    const gate = deferred();
    const requestSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdRequestIndex: 3,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 3) requestSeen.resolve();
      },
      replies: [
        textReply("continued answer"),
        bashWork("call-q5-w1"),
        bashWork("call-q5-w2"),
        textReply("continued on restored context"),
        textReply("after boundary answer"),
      ],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        // Prompt 2's attempts while the host is down.
        textReply("HANDOFF PROSE TWO"),
        textReply("HANDOFF PROSE TWO"),
        // The post-drain attempt.
        textReply("HANDOFF PROSE TWO"),
      ],
    });
    await h.prompt("first please", "u-q5a", "turn-q5a");
    expect(checkpointKinds(h)).toEqual(["handoff"]);
    h.failHandoffCheckpoint.current = true;
    const running = h.prompt("again please", "u-q5b", "turn-q5b");
    await requestSeen.promise;
    expect(await h.runtime.undoContextRebuild()).toBe(true);
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    const continued = await nextRequestAfterBoundary(h, "q5");
    expect(continued).toContain("[main-session handoff 2]");
    expect(countOccurrences(continued, "HANDOFF PROSE TWO")).toBe(1);
    expect(continued).not.toContain("Let me check the workspace first.");
    await h.runtime.dispose();
  });
});

describe("identical steering texts across an install boundary", () => {
  it("two identical steers, the second carrying an image, each reach the provider exactly once when both echoes are durable at capture", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => summarySeen.resolve(),
      replies: [textReply("answer one"), textReply("answer two")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.prompt("continue please", "u-q6", "turn-q6");
    await summarySeen.promise;
    h.runtime.steer(steerInput(false), turnIdOf(h), steerRow("u-steer-a", false));
    h.runtime.steer(steerInput(true), turnIdOf(h), steerRow("u-steer-b", true));
    gate.resolve();
    await running;

    // The install landed; its tail already carries both steers, so the
    // queued copies must not duplicate either input in the request.
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, STEER_TEXT)).toBe(2);
    // The image steer reaches the request in its tail form: words plus
    // the recorded `@shot.png` reference exactly once (the projection's
    // established rendering), never dropped and never doubled.
    expect(countOccurrences(continued, "@shot.png")).toBe(1);
    // Both steers are durable rows under their own registration ids.
    expect(h.messages.map((m) => m.id)).toEqual(
      expect.arrayContaining(["u-steer-a", "u-steer-b"]),
    );
    await h.runtime.dispose();
  });

  it("a fresh image steer whose echo has not reached the durable line at capture is not suppressed against the older identical steer", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => summarySeen.resolve(),
      replies: [textReply("answer one"), textReply("answer two")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.prompt("continue please", "u-q7", "turn-q7");
    await summarySeen.promise;
    h.runtime.steer(steerInput(false), turnIdOf(h), steerRow("u-steer-a", false));
    h.runtime.steer(steerInput(true), turnIdOf(h), steerRow("u-steer-b", true));
    // The host has not persisted the second echo yet: the install
    // capture cannot have rendered that row, so nothing may treat the
    // fresh steer as a duplicate of the older identical text.
    h.messages.splice(
      h.messages.findIndex((m) => m.id === "u-steer-b"),
      1,
    );
    gate.resolve();
    await running;

    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    // Both distinct inputs reach the provider exactly once: the older
    // steer from the installed tail, the fresh image steer from its
    // queued copy in the loop's own context (the fake provider renders
    // image blocks as nothing, so the transcript entry is the seam).
    expect(countOccurrences(continued, STEER_TEXT)).toBe(2);
    const freshEntry = (
      h.runtime as unknown as {
        transcript: {
          entries: () => Array<{
            id: string;
            message: { content: unknown };
          }>;
        };
      }
    ).transcript
      .entries()
      .find((entry) => entry.id === "u-steer-b");
    expect(freshEntry).toBeDefined();
    expect(JSON.stringify(freshEntry!.message.content)).toContain('"type":"image"');
    // Order preserved: the older steer precedes the fresh one.
    expect(continued.indexOf(STEER_TEXT)).toBeLessThan(
      continued.lastIndexOf(STEER_TEXT),
    );
    await h.runtime.dispose();
  });
});

describe("manual operation queued at the terminal boundary (post soft-fail)", () => {
  it("a rebuild queued during the post-soft-fail continuation drains before the terminal attempt installs", async () => {
    // The request-boundary attempt soft-fails on the failing host; the
    // conversational request (held) runs on the old context while the
    // user queues a rebuild. That request ends the run, so the queued
    // rebuild reaches the terminal boundary BEFORE any later boundary
    // could drain it: the manual operation must still win there, and
    // the terminal attempt then installs on the rebuilt context.
    const gate = deferred();
    const seen = deferred();
    const queued = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdRequestIndex: 0,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 0) seen.resolve();
      },
      replies: [textReply("plain next answer"), textReply("after boundary answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE"), textReply("HANDOFF PROSE ONE")],
    });
    h.failHandoffCheckpoint.current = true;
    const running = h.prompt("continue please", "u-t1", "turn-t1");
    await seen.promise;
    // The click freezes the live transcript now; its last key is this
    // prompt, so the durable line must already hold that row.
    expectDurablePrompt(h, "u-t1", "continue please");
    void h.runtime.requestTaskFlowRebuild("task_flow").then((ok) => {
      if (ok) queued.resolve();
    });
    await queued.promise;
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["rebuild:hybrid", "handoff"]);
    // The frozen cut held at the click: the rebuild's retained tail
    // projects the durably persisted prompt ahead of its boundary
    // notice and carries the reply that settled after the click only
    // as raw suffix behind the notice -- the drain resolved the frozen
    // prefix exactly and did not widen to the finished turn.
    const rebuildTail = JSON.stringify(h.compactions[0]!.retainedTail ?? []);
    const noticeAt = rebuildTail.indexOf("rebuilt deterministically");
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(rebuildTail.indexOf("continue please")).toBeGreaterThanOrEqual(0);
    expect(rebuildTail.indexOf("continue please")).toBeLessThan(noticeAt);
    expect(rebuildTail.indexOf("plain next answer")).toBeGreaterThan(noticeAt);
    const continued = await nextRequestAfterBoundary(h, "t1");
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    expect(countOccurrences(continued, "plain next answer")).toBe(1);
    await h.runtime.dispose();
  });

  it("an undo queued during the post-soft-fail continuation drains before the terminal attempt installs on the restored context", async () => {
    const gate = deferred();
    const seen = deferred();
    const queued = deferred();
    const h = createHarness({
      mainSelfHandoff: TINY,
      holdRequestIndex: 3,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 3) seen.resolve();
      },
      replies: [
        textReply("continued answer"),
        bashWork("call-tw1"),
        bashWork("call-tw2"),
        textReply("plain next answer"),
        textReply("after boundary answer"),
      ],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE TWO"),
        textReply("HANDOFF PROSE TWO"),
        textReply("HANDOFF PROSE TWO"),
      ],
    });
    await h.prompt("first please", "u-t2a", "turn-t2a");
    expect(checkpointKinds(h)).toEqual(["handoff"]);
    h.failHandoffCheckpoint.current = true;
    const running = h.prompt("again please", "u-t2b", "turn-t2b");
    await seen.promise;
    void h.runtime.undoContextRebuild().then((ok) => {
      if (ok) queued.resolve();
    });
    await queued.promise;
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    const continued = await nextRequestAfterBoundary(h, "t2");
    expect(continued).toContain("[main-session handoff 2]");
    expect(countOccurrences(continued, "HANDOFF PROSE TWO")).toBe(1);
    expect(continued).not.toContain("Let me check the workspace first.");
    await h.runtime.dispose();
  });
});
