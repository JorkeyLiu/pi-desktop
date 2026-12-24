import { describe, expect, it } from "vitest";
import {
  createHarness,
  deferred,
  handoffCheckpoints,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * One frozen capture for the main handoff (compaction-source invariant):
 * the isolated summary is phrased against the durable line captured before
 * the send, and the install files its checkpoint at that same boundary --
 * never at a boundary re-read after the summary. A durable non-user row
 * appended while the summary is in flight stays outside the checkpoint,
 * remains in the live transcript, and re-enters the next boundary's view:
 * it is neither summarized unseen nor dropped by the installed view.
 */

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function reqText(h: ReturnType<typeof createHarness>, index: number): string {
  return h.requests[index]!.texts.join("\n");
}

const TINY = { kind: "context-tokens", value: 1_000 } as const;
const LATE_TOOL = "LATE-TOOL-ROW-7f3a: durable tool result after the capture";

describe("main handoff phrases summary and install against one capture", () => {
  it("a durable non-user row appended during the summary stays outside the checkpoint and re-enters at the next boundary", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => summarySeen.resolve(),
      replies: [textReply("answer one"), textReply("answer two")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.runtime.prompt("continue please", "u-cap-1", "turn-cap-1");
    await summarySeen.promise;
    // A settled tool result lands durably (and in the live transcript) while
    // the isolated summary is in flight: it was never in the summary input.
    h.messages.push({
      id: "late-tool-1",
      role: "tool",
      content: LATE_TOOL,
      createdAt: new Date().toISOString(),
      status: "complete",
      toolCallId: "call-late-1",
      toolName: "Bash",
    } as never);
    const transcript = (
      h.runtime as unknown as {
        transcript: { appendMessage: (id: string, m: unknown) => void };
      }
    ).transcript;
    transcript.appendMessage("late-tool-1", {
      role: "toolResult",
      toolCallId: "call-late-1",
      toolName: "Bash",
      content: [{ type: "text", text: LATE_TOOL }],
      timestamp: Date.now(),
    });
    gate.resolve();
    await running;

    expect(handoffCheckpoints(h)).toHaveLength(1);
    const checkpoint = handoffCheckpoints(h)[0]!;
    // Filed at the capture's boundary: the last row the summary saw, never
    // the late row, and the summary request never carried the late row.
    expect(checkpoint.throughMessageId).not.toBe("late-tool-1");
    expect(checkpoint.source?.throughMessageId).toBe(checkpoint.throughMessageId);
    expect(
      h.summaryRequests[0]!.texts.join("\n"),
    ).not.toContain(LATE_TOOL);
    // The installed view still carries the late row exactly once, after the
    // injection (it is raw history past the boundary, not summarized away).
    const continued = reqText(h, h.requests.length - 1);
    expect(continued).toContain("[main-session handoff 1]");
    expect(countOccurrences(continued, "LATE-TOOL-ROW-7f3a")).toBe(1);
    expect(continued.indexOf("[main-session handoff 1]")).toBeLessThan(
      continued.lastIndexOf("LATE-TOOL-ROW-7f3a"),
    );
    // And it survives into the next boundary's request (not dropped by the
    // apply step's live-view rebuild).
    const readsBefore = h.compactionSourceReads.current;
    await h.runtime.prompt("what next", "u-cap-2", "turn-cap-2");
    const next = reqText(h, h.requests.length - 1);
    expect(countOccurrences(next, "LATE-TOOL-ROW-7f3a")).toBe(1);
    // Below threshold at this boundary: no extra capture was taken for a
    // request the runner never decided to summarize (the installed
    // segment reset the trigger; no manual operation ran).
    expect(h.compactionSourceReads.current).toBe(readsBefore);
    await h.runtime.dispose();
  });

  it("a delayed capture still phrases every step against the one read it returns", async () => {
    const gate = deferred();
    const readSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdCompactionSourceIndex: 0,
      holdCompactionSourcePromise: gate.promise,
      onCompactionSourceRead: (count) => {
        if (count === 0) readSeen.resolve();
      },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.runtime.prompt("continue please", "u-cap-3", "turn-cap-3");
    await readSeen.promise;
    // The capture is in flight when a new user turn lands durably: the
    // read the host eventually answers already includes it, so the summary
    // and the install must both phrase against THAT boundary (one read),
    // and the prompt's own request boundary must not take a second read.
    h.messages.push({
      id: "u-cap-late",
      role: "user",
      content: "LANDED DURING CAPTURE",
      createdAt: new Date().toISOString(),
      status: "complete",
    } as never);
    gate.resolve();
    await running;

    expect(handoffCheckpoints(h)).toHaveLength(1);
    expect(h.summaryRequests).toHaveLength(1);
    expect(h.compactionSourceReads.current).toBe(1);
    const first = reqText(h, 0);
    expect(first).toContain("[main-session handoff 1]");
    expect(countOccurrences(first, "LANDED DURING CAPTURE")).toBe(1);
    await h.runtime.dispose();
  });

  it("a failed capture sends no summary and installs nothing from a later read", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("plain answer")],
    });
    h.failCompactionSource.current = true;
    await h.runtime.prompt("continue please", "u-cap-4", "turn-cap-4");
    // No summary was ever sent against an uncaptured line, and no
    // checkpoint was filed from a substitute boundary.
    expect(h.summaryRequests).toHaveLength(0);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    expect(reqText(h, h.requests.length - 1)).not.toContain("[main-session handoff");

    // Once the host recovers, a fresh boundary captures, summarizes, and
    // installs -- the failed attempt left no reusable summary behind.
    h.failCompactionSource.current = false;
    await h.runtime.prompt("again please", "u-cap-5", "turn-cap-5");
    expect(h.summaryRequests.length).toBeGreaterThanOrEqual(1);
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const last = reqText(h, h.requests.length - 1);
    expect(countOccurrences(last, "[main-session handoff 1]")).toBe(1);
    await h.runtime.dispose();
  });

  it("an abort during the summary installs nothing; the next prompt installs only its own fresh summary", async () => {
    const gate = deferred();
    const summarySeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => summarySeen.resolve(),
      replies: [textReply("plain next answer"), textReply("after abort answer")],
      // The held send answers "aborted" after the gate (the fixture checks
      // the signal before consuming a scripted reply), so the next prompt's
      // fresh send is the one that consumes this reply.
      summaryReplies: [textReply("HANDOFF PROSE FRESH")],
    });
    const running = h.runtime.prompt("continue please", "u-cap-6", "turn-cap-6");
    await summarySeen.promise;
    // abort() awaits the turn settlement, which itself waits on the held
    // send: fire it, then release the gate so the cancelled attempt can
    // settle -- and must install nothing.
    const aborting = h.runtime.abort();
    gate.resolve();
    await aborting;
    await running;
    expect(handoffCheckpoints(h)).toHaveLength(0);

    await h.runtime.prompt("again please", "u-cap-7", "turn-cap-7");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const tail = JSON.stringify(handoffCheckpoints(h)[0]!.retainedTail ?? []);
    expect(tail).toContain("HANDOFF PROSE FRESH");
    expect(tail).not.toContain("HANDOFF PROSE CANCELLED");
    await h.runtime.dispose();
  });

  it("steering or a queued manual operation arriving during the summary is a stale boundary, not a charged install failure: steer, queued, steer, then a fresh capture installs", async () => {
    // MAX_SUBAGENT_HANDOFF_FAILURES and MAX_SUBAGENT_HANDOFF_UNANSWERED
    // are both 3: if a steer/queue arrival during the summary were
    // charged as an install failure (the old install callback returning
    // false), or counted as an unanswered ask, three legitimate user
    // arrivals would spend the segment budget and decide() would wait
    // forever. External invalidation must settle as stale-identity --
    // neither budget spent -- exactly like a model-binding change
    // mid-send, so a later clean boundary still installs.
    let sends = 0;
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      onAsk: (runtime) => {
        sends += 1;
        const rt = runtime as unknown as { turnId: string };
        const steerRow = (id: string, text: string) => ({
          id,
          role: "user" as const,
          content: text,
          createdAt: new Date().toISOString(),
          status: "complete" as const,
        });
        // Fired synchronously inside each summary send, before its reply
        // is produced: an external arrival while that attempt is in
        // flight. Sends past 3 are left alone so a later boundary can
        // prove both budgets survived three arrivals.
        if (sends === 1) {
          runtime.steer({ text: "STEERED ONE" }, rt.turnId, steerRow("u-steer-cap-1", "STEERED ONE"));
        } else if (sends === 2) {
          void runtime.requestTaskFlowRebuild("task_flow");
        } else if (sends === 3) {
          runtime.steer({ text: "STEERED TWO" }, rt.turnId, steerRow("u-steer-cap-2", "STEERED TWO"));
        }
      },
      replies: [
        textReply("answer one"),
        textReply("answer two"),
        textReply("answer three"),
        textReply("answer four"),
        textReply("answer five"),
        textReply("answer six"),
      ],
      // Sends 1-3 are invalidated by the arrivals above and discarded;
      // the first post-drain clean send is the one that installs.
      summaryReplies: [
        textReply("HANDOFF STALE ONE"),
        textReply("HANDOFF STALE TWO"),
        textReply("HANDOFF STALE THREE"),
        textReply("HANDOFF FINAL"),
        textReply("HANDOFF FINAL"),
      ],
    });
    const state = () =>
      (h.runtime as unknown as {
        mainHandoffState: { failures: number; unanswered: number };
      }).mainHandoffState;

    await h.runtime.prompt("continue please", "u-cap-8", "turn-cap-8");
    // Arrival 1 (steering admitted inside send 1): that attempt settles
    // stale-identity -- neither budget is touched, however the rest of
    // this prompt's boundaries play out.
    expect(state().failures).toBe(0);
    expect(state().unanswered).toBeLessThan(3);
    await h.runtime.prompt("continue again", "u-cap-9", "turn-cap-9");
    // Arrival 2 (a manual rebuild queued inside the next send): same.
    expect(state().failures).toBe(0);
    expect(state().unanswered).toBeLessThan(3);
    await h.runtime.prompt("drain the queue", "u-cap-11", "turn-cap-11");
    // Arrival 3 (steering admitted inside the post-drain send): same.
    // Three legitimate arrivals must not exhaust either budget that
    // gates decide().
    expect(state().failures).toBe(0);
    expect(state().unanswered).toBeLessThan(3);

    // A clean prompt installs from a fresh capture -- proof the arrivals
    // spent none of the budgets that gate decide().
    await h.runtime.prompt("final stretch", "u-cap-12", "turn-cap-12");
    expect(handoffCheckpoints(h).length).toBeGreaterThanOrEqual(1);
    const installedTail = JSON.stringify(
      handoffCheckpoints(h).at(-1)!.retainedTail ?? [],
    );
    expect(installedTail).toContain("HANDOFF FINAL");
    expect(installedTail).not.toContain("HANDOFF STALE");
    expect(state().failures).toBe(0);
    expect(state().unanswered).toBeLessThan(3);
    const last = reqText(h, h.requests.length - 1);
    expect(last).toContain("HANDOFF FINAL");
    expect(last).not.toContain("HANDOFF STALE");
    expect(countOccurrences(last, "STEERED ONE")).toBe(1);
    await h.runtime.dispose();
  });
});
