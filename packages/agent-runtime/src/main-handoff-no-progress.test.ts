import { describe, expect, it } from "vitest";
import {
  assistantMessage,
  createHarness,
  handoffCheckpoints,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * Scenario coverage: the no-progress bound at the runtime boundary, not
 * just in the shared decision helper. With the trigger left crossed by
 * every install, repeated rollovers accumulate toward the bound; once it
 * is spent the runtime sends no further summary even though occupancy is
 * still over threshold, and only real work (tool calls in the segment)
 * rearms a send -- a fresh prompt alone does not.
 */

function bashReply(id: string, text: string) {
  return assistantMessage({
    content: [
      { type: "text", text },
      { type: "toolCall", id, name: "Bash", arguments: { command: "true" } },
    ],
    stopReason: "toolUse",
  });
}

function sendsIn(h: ReturnType<typeof createHarness>, from: number): number {
  return h.summaryRequests.slice(from).length;
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const TINY = { kind: "context-tokens", value: 1_000 } as const;

describe("main handoff no-progress bound and rearm", () => {
  it("repeated rollovers with the trigger still crossed stop sending at the bound", async () => {
    const h = createHarness({
      mainSelfHandoff: TINY,
      replies: [
        // Prompt 1: boundary summary installs. Occupancy stays over the
        // tiny threshold: first no-progress rollover.
        textReply("continued answer one"),
        // Prompt 2: two real tool turns rearm, the next boundary sends
        // again, second install still leaves the trigger crossed: bound
        // spent.
        bashReply("call-np-w1", "working one"),
        bashReply("call-np-w2", "working two"),
        textReply("continued answer two"),
        // Prompt 3: occupancy is still over threshold, but the bound is
        // spent -- no summary is sent at any boundary.
        textReply("plain finish"),
        // Prompt 4: real work alone does not rearm past a spent bound.
        bashReply("call-np-w3", "working three"),
        bashReply("call-np-w4", "working four"),
        textReply("still plain"),
      ],
      summaryReplies: [textReply("HANDOFF PROSE ONE"), textReply("HANDOFF PROSE TWO")],
    });

    await h.runtime.prompt("continue please", "u-np1", "turn-np1");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    expect(sendsIn(h, 0)).toBe(1);
    const afterFirst = h.summaryRequests.length;

    await h.runtime.prompt("keep working", "u-np2", "turn-np2");
    expect(handoffCheckpoints(h)).toHaveLength(2);
    expect(sendsIn(h, afterFirst)).toBe(1);
    const generations = handoffCheckpoints(h).map(
      (c) => (c.details as { mainHandoff?: { generation?: number } }).mainHandoff?.generation,
    );
    expect(generations).toEqual([1, 2]);
    const afterSecond = h.summaryRequests.length;

    await h.runtime.prompt("and again", "u-np3", "turn-np3");
    expect(handoffCheckpoints(h)).toHaveLength(2);
    expect(sendsIn(h, afterSecond)).toBe(0);
    const afterThird = h.summaryRequests.length;

    await h.runtime.prompt("real work prompt", "u-np4", "turn-np4");
    expect(handoffCheckpoints(h)).toHaveLength(2);
    expect(sendsIn(h, afterThird)).toBe(0);
    await h.runtime.dispose();
  });

  it("after a no-progress install, a send only rearms on real work: a bare prompt does not count", async () => {
    const h = createHarness({
      mainSelfHandoff: TINY,
      replies: [
        // Prompt 1: install leaves the trigger crossed (no-progress = 1).
        textReply("continued answer"),
        // Prompt 2: no tool work -- no send at any boundary.
        textReply("declined finish"),
        // Prompt 3: two real tool turns first -- the send rearms at the
        // next boundary and installs as generation 2.
        bashReply("call-rw-w1", "working one"),
        bashReply("call-rw-w2", "working two"),
        textReply("continued answer two"),
      ],
      summaryReplies: [textReply("HANDOFF PROSE ONE"), textReply("HANDOFF PROSE TWO")],
    });

    await h.runtime.prompt("continue please", "u-rw1", "turn-rw1");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const afterFirst = h.summaryRequests.length;

    await h.runtime.prompt("submit without working", "u-rw2", "turn-rw2");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    expect(sendsIn(h, afterFirst)).toBe(0);
    const afterSecond = h.summaryRequests.length;

    await h.runtime.prompt("work then submit", "u-rw3", "turn-rw3");
    expect(sendsIn(h, afterSecond)).toBe(1);
    expect(handoffCheckpoints(h)).toHaveLength(2);
    const continued = h.requests[h.requests.length - 1]!.texts.join("\n");
    expect(countOccurrences(continued, "[main-session handoff 2]")).toBe(1);
    expect(countOccurrences(continued, "[main-session handoff 1]")).toBe(0);
    await h.runtime.dispose();
  });
});
