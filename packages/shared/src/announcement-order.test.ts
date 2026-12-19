import { describe, expect, it } from "vitest";
import {
  ANNOUNCEMENT_TURN_SEGMENT_RANGE,
  createAnnouncementAllocator,
  insertMessageByAnnouncementOrder,
  sortMessagesByAnnouncementOrder,
  type AnnouncementAllocator,
} from "./announcement-order.js";
import type { AgentEventEnvelope, UiMessage } from "./types.js";

const RANGE = ANNOUNCEMENT_TURN_SEGMENT_RANGE;

function message(id: string, role: UiMessage["role"], extra: Partial<UiMessage> = {}): UiMessage {
  return {
    id,
    role,
    content: id,
    createdAt: "2026-10-11T00:00:00.000Z",
    status: "complete",
    ...extra,
  };
}

type EnvelopeInput = {
  sessionId?: string;
  turnId?: string;
  parentToolCallId?: string;
  announceOrder?: number;
};

function messageStart(input: EnvelopeInput, msg: UiMessage): AgentEventEnvelope {
  return {
    sessionId: input.sessionId ?? "s",
    ts: 1000,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
    ...(input.announceOrder ? { announceOrder: input.announceOrder } : {}),
    event: { type: "message_start", message: msg },
  };
}

function toolPrepare(
  input: EnvelopeInput & { toolCallId: string },
): AgentEventEnvelope {
  return {
    sessionId: input.sessionId ?? "s",
    ts: 1000,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
    ...(input.announceOrder ? { announceOrder: input.announceOrder } : {}),
    event: { type: "tool_prepare", toolCallId: input.toolCallId, toolName: "Read" },
  };
}

const ao = (allocator: AnnouncementAllocator, envelope: AgentEventEnvelope): number => {
  const attached = allocator.attach(envelope);
  if (!attached.announceOrder) throw new Error("expected a minted coordinate");
  return attached.announceOrder;
};

describe("turn-segment announcement coordinates", () => {
  it("mints a late first-frame tool row of the current turn before a steering row sent mid-turn", () => {
    const allocator = createAnnouncementAllocator();
    // Turn T opens: its first frame reserves the whole segment up front.
    const assistant = ao(
      allocator,
      messageStart({ turnId: "T" }, message("a1", "assistant")),
    );
    expect(assistant).toBe(1);
    // Steering is sent while T is generating; even carrying T's turnId it is
    // exempt from T's segment and mints from the global tail, past the
    // reservation.
    const steering = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer-1", "user", { steering: true })),
    );
    expect(steering).toBe(1 + RANGE);
    // A tool row of T is only announced now (late first frame). It still
    // mints inside T's segment, before the steering row.
    const tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(2);
    expect(tool).toBeLessThan(steering);
    // Every later frame of the same row reuses the segment coordinate.
    const toolEnd = allocator.attach({
      sessionId: "s",
      turnId: "T",
      ts: 2000,
      event: { type: "tool_end", toolCallId: "tool-1", result: "done" },
    } as AgentEventEnvelope);
    expect(toolEnd.announceOrder).toBe(tool);
    // The next turn reserves a fresh segment past the steering coordinate.
    const nextAssistant = ao(
      allocator,
      messageStart({ turnId: "T2" }, message("a2", "assistant")),
    );
    expect(nextAssistant).toBeGreaterThan(steering);
    expect(nextAssistant).toBe(steering + 1);
  });

  it("keeps two turns and the steering row between them in context order", () => {
    const allocator = createAnnouncementAllocator();
    const t1a = ao(allocator, messageStart({ turnId: "T1" }, message("t1-a", "assistant")));
    const t1Tool = ao(allocator, toolPrepare({ turnId: "T1", toolCallId: "t1-tool" }));
    const steering = ao(
      allocator,
      messageStart({ turnId: "T1" }, message("steer", "user", { steering: true })),
    );
    const t2a = ao(allocator, messageStart({ turnId: "T2" }, message("t2-a", "assistant")));
    const t2Tool = ao(allocator, toolPrepare({ turnId: "T2", toolCallId: "t2-tool" }));

    expect(t1Tool).toBe(t1a + 1);
    // Steering sorts after every T1 row and before every T2 row.
    expect(steering).toBeGreaterThan(t1Tool);
    expect(t2a).toBeGreaterThan(steering);
    expect(t2Tool).toBe(t2a + 1);
  });

  it("allocates interleaved main and child turn segments independently, with child steering exempt", () => {
    const allocator = createAnnouncementAllocator();
    const parent = ao(
      allocator,
      messageStart({ turnId: "main-1" }, message("p-a", "assistant")),
    );
    const child = ao(
      allocator,
      messageStart(
        { turnId: "child-1", parentToolCallId: "task-1" },
        message("c-a", "assistant", { parentToolCallId: "task-1" }),
      ),
    );
    // Segments are allocated in first-frame order and are disjoint.
    expect(child).toBe(parent + RANGE);

    const parentTool = ao(
      allocator,
      toolPrepare({ turnId: "main-1", toolCallId: "p-tool" }),
    );
    const childTool = ao(
      allocator,
      toolPrepare({ turnId: "child-1", parentToolCallId: "task-1", toolCallId: "c-tool" }),
    );
    expect(parentTool).toBe(parent + 1);
    expect(childTool).toBe(child + 1);

    // A child steering row (parentToolCallId present, steering user message)
    // is exempt from the child segment: it mints past the child reservation,
    // so the child's own late tool rows still sort before it.
    const childSteering = ao(
      allocator,
      messageStart(
        { turnId: "child-1", parentToolCallId: "task-1" },
        message("c-steer", "user", {
          steering: true,
          parentToolCallId: "task-1",
        }),
      ),
    );
    expect(childSteering).toBe(child + RANGE);
    const childLateTool = ao(
      allocator,
      toolPrepare({ turnId: "child-1", parentToolCallId: "task-1", toolCallId: "c-late" }),
    );
    expect(childLateTool).toBe(child + 2);
    expect(childLateTool).toBeLessThan(childSteering);

    // The parent's segment is unaffected by the child's steering mint.
    const parentLateTool = ao(
      allocator,
      toolPrepare({ turnId: "main-1", toolCallId: "p-late" }),
    );
    expect(parentLateTool).toBe(parent + 2);
    expect(parentLateTool).toBeLessThan(childSteering);
  });

  it("continues an over-range turn in a fresh segment at the global tail (documented degradation)", () => {
    const allocator = createAnnouncementAllocator();
    const base = ao(allocator, messageStart({ turnId: "T" }, message("a1", "assistant")));
    expect(base).toBe(1);
    const earlyTool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(earlyTool).toBe(base + 1);
    const steering = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer", "user", { steering: true })),
    );
    expect(steering).toBe(base + RANGE);

    // Fill the remainder of the reserved segment.
    let lastInSegment = earlyTool;
    for (let index = 2; index < RANGE; index += 1) {
      lastInSegment = ao(
        allocator,
        toolPrepare({ turnId: "T", toolCallId: `tool-${index}` }),
      );
    }
    expect(lastInSegment).toBe(base + RANGE - 1);
    expect(lastInSegment).toBeLessThan(steering);

    // Overflow: the next row reserves a continuation segment at the global
    // tail. Its base is past the steering coordinate minted in between —
    // the accepted degradation for turns with more rows than the range.
    const overflowHead = ao(
      allocator,
      toolPrepare({ turnId: "T", toolCallId: "tool-overflow" }),
    );
    expect(overflowHead).toBeGreaterThan(steering);
    expect(overflowHead).toBe(steering + 1);
    const overflowNext = ao(
      allocator,
      toolPrepare({ turnId: "T", toolCallId: "tool-overflow-2" }),
    );
    expect(overflowNext).toBe(overflowHead + 1);
  });

  it("seed raises the counter and drops reserved segments so a new segment starts at the seed", () => {
    const allocator = createAnnouncementAllocator();
    const first = ao(allocator, messageStart({ turnId: "T" }, message("a1", "assistant")));
    const tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(first + 1);

    allocator.seed("s", 5000);

    // An established row keeps its coordinate after the seed...
    expect(allocator.peek("s", "message:a1")).toBe(first);
    expect(allocator.peek("s", "tool:tool-1")).toBe(tool);
    // ...but a new row of the same turn no longer mints from the dropped
    // segment: it reserves a fresh segment at the seeded counter.
    const afterSeed = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-2" }));
    expect(afterSeed).toBe(5000);
    const afterSeedNext = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-3" }));
    expect(afterSeedNext).toBe(5001);
  });

  it("a no-op seed does not drop the active turn segment", () => {
    const allocator = createAnnouncementAllocator();
    // Active turn segment established and steering already minted past it.
    // In-process coordinates run ahead of the durable max, so callers that
    // seed on every host read (sessionGet) or prompt attempt (startTurn)
    // routinely pass a lagging value while generation is in flight.
    const assistant = ao(
      allocator,
      messageStart({ turnId: "T" }, message("a1", "assistant")),
    );
    expect(assistant).toBe(1);
    const steering = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer", "user", { steering: true })),
    );
    expect(steering).toBe(1 + RANGE);

    // Lagging seed: below the current global counter (1 + RANGE + 1).
    allocator.seed("s", 500);

    // The turn's late tool row still mints inside its original segment,
    // before the steering row — the turn-atomic invariant survives.
    const tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(2);
    expect(tool).toBeLessThan(steering);
  });

  it("a seed exactly equal to the current counter also keeps the active segment", () => {
    const allocator = createAnnouncementAllocator();
    const assistant = ao(
      allocator,
      messageStart({ turnId: "T" }, message("a1", "assistant")),
    );
    const steering = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer", "user", { steering: true })),
    );
    // Global counter is now steering + 1; seeding that exact value raises
    // nothing, so the segment must survive untouched for the next mint.
    allocator.seed("s", steering + 1);

    const tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(assistant + 1);
    expect(tool).toBeLessThan(steering);
  });

  it("a later frame of a known row refreshes its turn segment against eviction", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const base = ao(allocator, messageStart({ turnId: "T" }, message("a1", "assistant")));
    expect(base).toBe(1);
    // Fill the tracked-segment map (64) with other turns; T becomes oldest.
    for (let index = 0; index < 63; index += 1) {
      ao(
        allocator,
        messageStart({ turnId: `U${index}` }, message(`u${index}`, "assistant")),
      );
    }
    // A later frame of T's established row reuses its coordinate and counts
    // as turn activity for segment retention.
    const reuse = allocator.attach(
      messageStart({ turnId: "T" }, message("a1", "assistant")),
    );
    expect(reuse.announceOrder).toBe(base);
    // One more reservation must evict another turn, not T.
    ao(allocator, messageStart({ turnId: "U63" }, message("u63", "assistant")));
    // T's next new row still mints in its original segment.
    const tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(base + 1);
  });

  it("mints globally and densely when no turnId is present", () => {
    const allocator = createAnnouncementAllocator();
    expect(ao(allocator, toolPrepare({ toolCallId: "t1" }))).toBe(1);
    expect(ao(allocator, toolPrepare({ toolCallId: "t2" }))).toBe(2);
    const turnRow = ao(
      allocator,
      messageStart({ turnId: "T" }, message("a1", "assistant")),
    );
    expect(turnRow).toBe(3);
    // A no-turnId row after the reservation mints at the global tail, after
    // the whole reserved segment (the ordinary prompt position).
    expect(ao(allocator, toolPrepare({ toolCallId: "t3" }))).toBe(3 + RANGE);
  });

  it("preserves write-once reuse and durable inbound coordinates inside a turn", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 10);
    const provisional = ao(
      allocator,
      toolPrepare({ turnId: "T", toolCallId: "tool-1" }),
    );
    expect(provisional).toBe(10);

    // A durable replay carrying a positive coordinate wins over the
    // provisional segment number...
    const replay = allocator.attach(
      toolPrepare({ turnId: "T", toolCallId: "tool-1", announceOrder: 3 }),
    );
    expect(replay.announceOrder).toBe(3);
    expect(allocator.peek("s", "tool:tool-1")).toBe(3);
    // ...and is write-once against later conflicting inbound coordinates.
    const conflicting = allocator.attach(
      toolPrepare({ turnId: "T", toolCallId: "tool-1", announceOrder: 99 }),
    );
    expect(conflicting.announceOrder).toBe(3);
    // The next new row of the turn mints the following segment slot; the
    // durable replay value is never reissued to it.
    const next = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-2" }));
    expect(next).toBe(11);
    expect(next).not.toBe(3);
    // peek semantics are unchanged for unknown identities/sessions.
    expect(allocator.peek("s", "tool:missing")).toBeUndefined();
    expect(allocator.peek("other", "tool:tool-1")).toBeUndefined();
  });

  it("stampMessage honors an optional turnId, exempts steering user rows, and keeps the unseeded gate", () => {
    const allocator = createAnnouncementAllocator();

    // Unseeded gate: never mint from an unseeded counter, even with a turn.
    const unstamped = allocator.stampMessage("s", message("a1", "assistant"), "T");
    expect(unstamped.announceOrder).toBeUndefined();

    allocator.seed("s", 100);
    const assistant = allocator.stampMessage("s", message("a1", "assistant"), "T");
    expect(assistant.announceOrder).toBe(100);
    const steering = allocator.stampMessage(
      "s",
      message("steer", "user", { steering: true }),
      "T",
    );
    expect(steering.announceOrder).toBe(100 + RANGE);
    const tool = allocator.stampMessage(
      "s",
      message("tool-1-row", "tool", { toolCallId: "tool-1" }),
      "T",
    );
    expect(tool.announceOrder).toBe(101);
    expect(tool.announceOrder).toBeLessThan(steering.announceOrder ?? 0);

    // Without a turnId the prompt-path mint stays global: it lands after
    // the reserved segment, before any later turn segment.
    const prompt = allocator.stampMessage("s", message("prompt", "user"));
    expect(prompt.announceOrder).toBe(100 + RANGE + 1);
    const nextTurn = allocator.stampMessage("s", message("a2", "assistant"), "T2");
    expect(nextTurn.announceOrder).toBe(100 + RANGE + 2);
  });

  it("rolls the segment when a post-steering assistant generation starts under the same turn", () => {
    const allocator = createAnnouncementAllocator();
    // Multi-generation turn with no steering: the segment does not roll; the
    // second generation continues the first generation's segment.
    const g1 = ao(allocator, messageStart({ turnId: "T" }, message("a1", "assistant")));
    expect(g1).toBe(1);
    const g1Second = ao(
      allocator,
      messageStart({ turnId: "T" }, message("a1-second", "assistant")),
    );
    expect(g1Second).toBe(2);

    // Steering is stamped globally while the turn generates.
    const steering = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer-1", "user", { steering: true })),
    );
    expect(steering).toBe(1 + RANGE);

    // A tool row of the pre-delivery generation announces late (first frame
    // after the steering stamp): it stays inside the old segment.
    const g1Tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(g1Tool).toBe(3);
    expect(g1Tool).toBeLessThan(steering);

    // A later frame of a pre-steering assistant row reuses its coordinate.
    const g1Update = allocator.attach({
      sessionId: "s",
      turnId: "T",
      ts: 2000,
      event: { type: "message_update", message: message("a1", "assistant") },
    } as AgentEventEnvelope);
    expect(g1Update.announceOrder).toBe(g1);

    // Steering is delivered at the next turn boundary; the following
    // generation starts under the SAME durable turnId. Its message_start
    // retires the old segment and reserves a fresh one past the steering
    // coordinate, so the whole new generation sorts below the user row.
    const g2 = ao(allocator, messageStart({ turnId: "T" }, message("a2", "assistant")));
    expect(g2).toBeGreaterThan(steering);
    expect(g2).toBe(steering + 1);
    const g2Tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-2" }));
    expect(g2Tool).toBe(g2 + 1);
    expect(g2Tool).toBeGreaterThan(steering);

    // Write-once across the roll: pre-steering rows keep their coordinates
    // on later frames arriving after the roll.
    const g1End = allocator.attach({
      sessionId: "s",
      turnId: "T",
      ts: 3000,
      event: { type: "message_end", message: message("a1", "assistant") },
    } as AgentEventEnvelope);
    expect(g1End.announceOrder).toBe(g1);
    const g1SecondUpdate = allocator.attach({
      sessionId: "s",
      turnId: "T",
      ts: 3100,
      event: { type: "message_update", message: message("a1-second", "assistant") },
    } as AgentEventEnvelope);
    expect(g1SecondUpdate.announceOrder).toBe(g1Second);
    const g1ToolEnd = allocator.attach({
      sessionId: "s",
      turnId: "T",
      ts: 3200,
      event: { type: "tool_end", toolCallId: "tool-1", result: "done" },
    } as AgentEventEnvelope);
    expect(g1ToolEnd.announceOrder).toBe(g1Tool);
  });

  it("rolls past every steering row stamped before the next generation starts", () => {
    const allocator = createAnnouncementAllocator();
    const g1 = ao(allocator, messageStart({ turnId: "T" }, message("a1", "assistant")));
    expect(g1).toBe(1);
    const steer1 = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer-1", "user", { steering: true })),
    );
    const steer2 = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer-2", "user", { steering: true })),
    );
    expect(steer1).toBe(1 + RANGE);
    expect(steer2).toBe(steer1 + 1);

    const g1Tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(g1Tool).toBe(2);
    expect(g1Tool).toBeLessThan(steer1);

    const g2 = ao(allocator, messageStart({ turnId: "T" }, message("a2", "assistant")));
    expect(g2).toBeGreaterThan(steer2);
    expect(g2).toBe(steer2 + 1);
    const g2Tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-2" }));
    expect(g2Tool).toBeGreaterThan(steer2);
    expect(g2Tool).toBe(g2 + 1);
  });

  it("keeps the pending roll across a no-op seed and drops it with a raising seed's retired segment", () => {
    // No-op seed (lagging durable max): segments and the pending-roll flag
    // both survive, so the post-steering generation still rolls.
    const noOp = createAnnouncementAllocator();
    const a1 = ao(noOp, messageStart({ turnId: "T" }, message("a1", "assistant")));
    expect(a1).toBe(1);
    const steering = ao(
      noOp,
      messageStart({ turnId: "T" }, message("steer", "user", { steering: true })),
    );
    noOp.seed("s", 500);
    const tool = ao(noOp, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(2);
    expect(tool).toBeLessThan(steering);
    const g2 = ao(noOp, messageStart({ turnId: "T" }, message("a2", "assistant")));
    expect(g2).toBeGreaterThan(steering);
    expect(g2).toBe(steering + 1);

    // Raising seed (restart/reopen ahead of this process): the seed retires
    // the turn's segment together with its pending-roll flag. The fresh
    // segment the turn reserves at the seeded counter already sorts past
    // every steering coordinate minted before the seed (the seed exceeds
    // the old counter, hence every minted coordinate), so no second
    // reservation happens at the next generation start: post-seed rows of
    // the turn share the one fresh segment.
    const raising = createAnnouncementAllocator();
    const r1 = ao(raising, messageStart({ turnId: "T" }, message("a1", "assistant")));
    expect(r1).toBe(1);
    const rSteering = ao(
      raising,
      messageStart({ turnId: "T" }, message("steer", "user", { steering: true })),
    );
    raising.seed("s", 5000);
    const rTool = ao(raising, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(rTool).toBe(5000);
    expect(rTool).toBeGreaterThan(rSteering);
    const rG2 = ao(raising, messageStart({ turnId: "T" }, message("a2", "assistant")));
    expect(rG2).toBe(5001);
    const rG2Tool = ao(raising, toolPrepare({ turnId: "T", toolCallId: "tool-2" }));
    expect(rG2Tool).toBe(5002);
  });
});

describe("host-served canonical coordinates", () => {
  it("sorts a mixed legacy/stamped window by canonicalCoord, not raw announceOrder", () => {
    // Host-served effective coords for a legacy prefix followed by a
    // rebuilt suffix stamped 1,2,2 (plus a later 1025-stamp row): raw
    // stamps would pull the suffix ahead of the legacy rows.
    const rows = [
      message("later", "assistant", { announceOrder: 1025, canonicalCoord: 1025 }),
      message("reply", "assistant", { announceOrder: 2, canonicalCoord: 8 }),
      message("legacy-6", "user", { canonicalCoord: 6 }),
      message("prompt", "user", { announceOrder: 1, canonicalCoord: 7 }),
      message("legacy-1", "user", { canonicalCoord: 1 }),
      message("legacy-3", "assistant", { canonicalCoord: 3 }),
    ];
    expect(sortMessagesByAnnouncementOrder(rows).map((row) => row.id)).toEqual([
      "legacy-1",
      "legacy-3",
      "legacy-6",
      "prompt",
      "reply",
      "later",
    ]);
  });

  it("keeps tied canonicalCoords in incoming order", () => {
    const rows = [
      message("reply", "assistant", { announceOrder: 2, canonicalCoord: 8 }),
      message("prompt", "user", { announceOrder: 1, canonicalCoord: 7 }),
      message("system", "user", { announceOrder: 2, canonicalCoord: 8 }),
    ];
    expect(sortMessagesByAnnouncementOrder(rows).map((row) => row.id)).toEqual([
      "prompt",
      "reply",
      "system",
    ]);
  });

  it("inserts a seeded live row at the tail and a withheld row at its effective slot", () => {
    const window = [
      message("legacy-6", "user", { canonicalCoord: 6 }),
      message("prompt", "user", { announceOrder: 1, canonicalCoord: 7 }),
      message("reply", "assistant", { announceOrder: 2, canonicalCoord: 8 }),
    ];
    // Seeded next coordinate (effective currency): appends at the tail.
    const seeded = message("next", "user", { announceOrder: 9 });
    expect(insertMessageByAnnouncementOrder(window, seeded).map((row) => row.id)).toEqual([
      "legacy-6",
      "prompt",
      "reply",
      "next",
    ]);
    // A withheld completion carrying the prompt's effective coordinate
    // takes the slot after it, not the tail: the scan compares effective
    // coords (8 > 7 stops after prompt), ignoring the raw 1/2 stamps.
    const withheld = message("withheld", "assistant", {
      announceOrder: 7,
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    expect(insertMessageByAnnouncementOrder(window, withheld).map((row) => row.id)).toEqual([
      "legacy-6",
      "prompt",
      "withheld",
      "reply",
    ]);
  });
});
