import { describe, expect, it } from "vitest";
import type { ContextCompactionRecord, SessionThinkingLevel } from "@pi-desktop/shared";
import {
  assistantMessage,
  createHarness,
  deferred,
  handoffCheckpoints,
  handoffReply,
  textReply,
  type Harness,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: an accepted main handoff parked at its safe boundary
 * meets a user operation queued behind the same running turn — a manual
 * task-flow/message-flow rebuild, a queued undo, or ordinary steering.
 *
 * ADR 0356 fixes the priority: manual operations keep priority (a queued
 * rebuild drains first, a queued undo blocks advancing), and pending
 * steering defers an install until that input has landed. These suites
 * drive the real runtime lifecycle through the scripted provider and the
 * durable checkpoint line; "held" requests are explicit promise gates, so
 * the interleaving is synchronous and timer-free.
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

function requestTexts(h: Harness, index: number): string {
  return h.requests[index]!.texts.join("\n");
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

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("parked main handoff × queued manual operations", () => {
  it("queued task-flow rebuild drains before the parked handoff installs; neither injection nor notice is lost or duplicated", async () => {
    const gate = deferred();
    const askSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdAskRequest: gate.promise,
      onAsk: () => askSeen.resolve(),
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    const before = structuredClone(h.messages);
    const running = h.runtime.prompt("continue please", "u-q1", "turn-q1");
    await askSeen.promise;
    // The ask-carrying request is in flight (held): queue the rebuild.
    expect(await h.runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    gate.resolve();
    await running;

    // Manual rebuild first, handoff install second: exactly one each.
    expect(checkpointKinds(h)).toEqual(["rebuild:task_flow", "handoff"]);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = requestTexts(h, 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    // The manual task-flow projection is superseded by the handoff install,
    // whose tail is the message-flow projection: process prose stays out.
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

  it("queued undo blocks the handoff install at its boundary; the install then lands on the restored context", async () => {
    const gate = deferred();
    const askSeen = deferred();
    let asksSeen = 0;
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdRequestIndex: 4,
      holdRequestPromise: gate.promise,
      onAsk: () => {
        asksSeen += 1;
        if (asksSeen === 2) askSeen.resolve();
      },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
        assistantMessage({
          content: [
            { type: "text", text: "working" },
            { type: "toolCall", id: "call-w1", name: "Bash", arguments: { command: "true" } },
          ],
          stopReason: "toolUse",
        }),
        assistantMessage({
          content: [
            { type: "text", text: "working more" },
            { type: "toolCall", id: "call-w2", name: "Bash", arguments: { command: "true" } },
          ],
          stopReason: "toolUse",
        }),
        handoffReply("call-h2", "HANDOFF PROSE TWO", "HANDOFF PROSE TWO"),
        textReply("continued again"),
      ],
    });
    await h.runtime.prompt("continue please", "u-q2a", "turn-q2a");
    expect(checkpointKinds(h)).toEqual(["handoff"]);

    const running = h.runtime.prompt("again please", "u-q2b", "turn-q2b");
    await askSeen.promise;
    expect(await h.runtime.undoContextRebuild()).toBe(true);
    gate.resolve();
    await running;

    // Undo drained first (context_restore), then the parked submission
    // installed on top of the restored context: latest injection only.
    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    const last = requestTexts(h, h.requests.length - 1);
    expect(last).toContain("[main-session handoff 2]");
    expect(countOccurrences(last, "HANDOFF PROSE TWO")).toBe(1);
    expect(last).not.toContain("[main-session handoff 1]");
    await h.runtime.dispose();
  });

  it("ordinary steering arriving before the install boundary lands first: no request carries the injection without the steering, and nothing is lost or duplicated", async () => {
    const gate = deferred();
    const askSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdAskRequest: gate.promise,
      onAsk: () => askSeen.resolve(),
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("answer after steer"),
        textReply("final continuation"),
      ],
    });
    const running = h.runtime.prompt("continue please", "u-q3", "turn-q3");
    await askSeen.promise;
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
    expect(
      h.messages.filter((m) => m.id === "u-steer-1"),
    ).toHaveLength(1);
    expect(
      h.messages.some((m) => m.role === "user" && m.content.includes("[main-session handoff")),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("a rebuild queued after a soft-failed install drains before the terminal-boundary install retry", async () => {
    // First install attempt soft-fails (host down for handoff checkpoints);
    // the continuation request is held while the user queues a rebuild.
    // Priority must hold at the terminal boundary too: the queued manual
    // operation drains first, then the parked submission installs, so the
    // run continues on a context carrying both decisions.
    const gate = deferred();
    let continuationSeenResolve: () => void = () => {};
    const continuationSeen = new Promise<void>((resolve) => {
      continuationSeenResolve = resolve;
    });
    let requestCount = 0;
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdRequestIndex: 1,
      holdRequestPromise: gate.promise,
      onAsk: () => {
        requestCount += 1;
        if (requestCount >= 1) continuationSeenResolve();
      },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("plain next answer"),
        textReply("continued on rebuilt context"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    const running = h.runtime.prompt("continue please", "u-q4", "turn-q4");
    await continuationSeen;
    expect(await h.runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["rebuild:task_flow", "handoff"]);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    await h.runtime.dispose();
  });

  it("an undo queued after a soft-failed install blocks the terminal-boundary install retry until the undo drains", async () => {
    const gate = deferred();
    let asks = 0;
    const seen = deferred();
    const bashWork = (id: string) =>
      assistantMessage({
        content: [
          { type: "text", text: "working" },
          { type: "toolCall", id, name: "Bash", arguments: { command: "true" } },
        ],
        stopReason: "toolUse",
      });
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdRequestIndex: 4,
      holdRequestPromise: gate.promise,
      onAsk: () => {
        asks += 1;
        if (asks === 2) seen.resolve();
      },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
        bashWork("call-w1"),
        bashWork("call-w2"),
        handoffReply("call-h2", "HANDOFF PROSE TWO", "HANDOFF PROSE TWO"),
        textReply("plain next answer"),
        textReply("continued on restored context"),
      ],
    });
    await h.runtime.prompt("first please", "u-q5a", "turn-q5a");
    expect(checkpointKinds(h)).toEqual(["handoff"]);
    h.failHandoffCheckpoint.current = true;
    const running = h.runtime.prompt("again please", "u-q5b", "turn-q5b");
    await seen.promise;
    expect(await h.runtime.undoContextRebuild()).toBe(true);
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 2]");
    expect(countOccurrences(continued, "HANDOFF PROSE TWO")).toBe(1);
    expect(continued).not.toContain("Let me check the workspace first.");
    await h.runtime.dispose();
  });

});

describe("identical steering texts across an install boundary", () => {
  it("two identical steers, the second carrying an image, each reach the provider exactly once when both echoes are durable at capture", async () => {
    const gate = deferred();
    const askSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdAskRequest: gate.promise,
      onAsk: () => askSeen.resolve(),
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("answer one"),
        textReply("answer two"),
      ],
    });
    const running = h.runtime.prompt("continue please", "u-q6", "turn-q6");
    await askSeen.promise;
    h.runtime.steer(steerInput(false), turnIdOf(h), steerRow("u-steer-a", false));
    h.runtime.steer(steerInput(true), turnIdOf(h), steerRow("u-steer-b", true));
    gate.resolve();
    await running;

    // The install landed; its tail already carries both steers, so the
    // queued copies must not duplicate either input in the request.
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const continued = requestTexts(h, 1);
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
    const askSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdAskRequest: gate.promise,
      onAsk: () => askSeen.resolve(),
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("answer one"),
        textReply("answer two"),
      ],
    });
    const running = h.runtime.prompt("continue please", "u-q7", "turn-q7");
    await askSeen.promise;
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
    const continued = requestTexts(h, 1);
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


describe("manual operation queued at the terminal boundary (post soft-fail continuation)", () => {
  it("a rebuild queued during the post-soft-fail continuation drains before the terminal install retry", async () => {
    // The ask request (0) submits; its in-turn install soft-fails on the
    // failing host; the plain continuation (1) runs on the old context
    // while the user queues a rebuild. That continuation ends the run, so
    // the queued rebuild reaches the terminal boundary BEFORE any later
    // boundary could drain it: the manual operation must still win there.
    const gate = deferred();
    const seen = deferred();
    const queued = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdRequestIndex: 1,
      holdRequestPromise: gate.promise,
      onRequest: (index) => {
        if (index === 1) seen.resolve();
      },
      replies: [
        handoffReply("call-t1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("plain next answer"),
        textReply("continued on rebuilt context"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    const running = h.runtime.prompt("continue please", "u-t1", "turn-t1");
    await seen.promise;
    void h.runtime.requestTaskFlowRebuild("task_flow").then((ok) => {
      if (ok) queued.resolve();
    });
    await queued.promise;
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(checkpointKinds(h)).toEqual(["rebuild:task_flow", "handoff"]);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "HANDOFF PROSE ONE")).toBe(1);
    expect(countOccurrences(continued, "plain next answer")).toBe(1);
    await h.runtime.dispose();
  });

  it("an undo queued during the post-soft-fail continuation blocks the terminal install retry until it drains", async () => {
    const gate = deferred();
    const seen = deferred();
    const queued = deferred();
    let asks = 0;
    const bashWork = (id: string) =>
      assistantMessage({
        content: [
          { type: "text", text: "working" },
          { type: "toolCall", id, name: "Bash", arguments: { command: "true" } },
        ],
        stopReason: "toolUse",
      });
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdRequestIndex: 4,
      holdRequestPromise: gate.promise,
      onAsk: () => {
        asks += 1;
      },
      onRequest: (index) => {
        if (index === 4) seen.resolve();
      },
      replies: [
        handoffReply("call-t2a", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
        bashWork("call-tw1"),
        bashWork("call-tw2"),
        handoffReply("call-t2b", "HANDOFF PROSE TWO", "HANDOFF PROSE TWO"),
        textReply("plain next answer"),
        textReply("continued on restored context"),
      ],
    });
    await h.runtime.prompt("first please", "u-t2a", "turn-t2a");
    expect(checkpointKinds(h)).toEqual(["handoff"]);
    h.failHandoffCheckpoint.current = true;
    const running = h.runtime.prompt("again please", "u-t2b", "turn-t2b");
    await seen.promise;
    void h.runtime.undoContextRebuild().then((ok) => {
      if (ok) queued.resolve();
    });
    await queued.promise;
    h.failHandoffCheckpoint.current = false;
    gate.resolve();
    await running;

    expect(asks).toBe(2);
    expect(checkpointKinds(h)).toEqual(["handoff", "undo", "handoff"]);
    const continued = requestTexts(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 2]");
    expect(countOccurrences(continued, "HANDOFF PROSE TWO")).toBe(1);
    expect(continued).not.toContain("Let me check the workspace first.");
    await h.runtime.dispose();
  });
});
