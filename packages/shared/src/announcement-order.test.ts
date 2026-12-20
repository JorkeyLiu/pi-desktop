import { describe, expect, it } from "vitest";
import {
  createAnnouncementAllocator,
  ensureAnnouncementInputHydrated,
  insertMessageByAnnouncementOrder,
  positionOf,
  preserveAnnounceOrder,
  sortMessagesByAnnouncementOrder,
  tagMessageAnnounceOrder,
  type AnnouncementAllocator,
} from "./announcement-order.js";
import type { AgentEventEnvelope, UiMessage } from "./types.js";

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
  contextAnchor?: number;
  contextInputId?: string;
};

function messageStart(input: EnvelopeInput, msg: UiMessage): AgentEventEnvelope {
  return {
    sessionId: input.sessionId ?? "s",
    ts: 1000,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
    ...(input.announceOrder ? { announceOrder: input.announceOrder } : {}),
    ...(input.contextAnchor ? { contextAnchor: input.contextAnchor } : {}),
    ...(input.contextInputId ? { contextInputId: input.contextInputId } : {}),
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
    ...(input.contextAnchor ? { contextAnchor: input.contextAnchor } : {}),
    ...(input.contextInputId ? { contextInputId: input.contextInputId } : {}),
    event: { type: "tool_prepare", toolCallId: input.toolCallId, toolName: "Read" },
  };
}

const ao = (allocator: AnnouncementAllocator, envelope: AgentEventEnvelope): number => {
  const attached = allocator.attach(envelope);
  if (!attached.announceOrder) throw new Error("expected a minted coordinate");
  return attached.announceOrder;
};

/** Attach, then tag the event message the way the sidecar does at stamp time. */
function stampedRow(
  allocator: AnnouncementAllocator,
  envelope: AgentEventEnvelope,
): UiMessage {
  const attached = allocator.attach(envelope);
  const event = attached.event;
  if (event.type !== "message_start") throw new Error("expected message_start");
  return tagMessageAnnounceOrder(event.message, attached);
}

describe("context-causal announcement coordinates", () => {
  it("mints dense global stamps; turnId reserves no segment", () => {
    const allocator = createAnnouncementAllocator();
    const assistant = ao(
      allocator,
      messageStart({ turnId: "T" }, message("a1", "assistant")),
    );
    expect(assistant).toBe(1);
    const steering = ao(
      allocator,
      messageStart({ turnId: "T" }, message("steer-1", "user", { steering: true })),
    );
    expect(steering).toBe(2);
    const tool = ao(allocator, toolPrepare({ turnId: "T", toolCallId: "tool-1" }));
    expect(tool).toBe(3);
    // Every later frame of the same row reuses the stamp.
    const toolEnd = allocator.attach({
      sessionId: "s",
      turnId: "T",
      ts: 2000,
      event: { type: "tool_end", toolCallId: "tool-1", result: "done" },
    } as AgentEventEnvelope);
    expect(toolEnd.announceOrder).toBe(tool);
    const nextAssistant = ao(
      allocator,
      messageStart({ turnId: "T2" }, message("a2", "assistant")),
    );
    expect(nextAssistant).toBe(4);
  });

  it("anchors a >1024-row generation to its input and sorts before a later steering row", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const prompt = allocator.attach({
      sessionId: "s", ts: 1,
      event: { type: "message_start", message: message("u1", "user") },
    } as AgentEventEnvelope);
    expect(prompt.announceOrder).toBe(1);
    const toolFrame = (i: number): AgentEventEnvelope => ({
      sessionId: "s", ts: 2, contextInputId: "message:u1",
      event: { type: "tool_prepare", toolCallId: `t${i}`, toolName: "Read" },
    } as AgentEventEnvelope);
    // 1100 tool rows of the generation answering u1, all frozen to u1. The
    // steering row is accepted mid-generation (after 600 tool frames); the
    // remaining tool frames first appear after its echo but stay anchored.
    for (let i = 0; i < 600; i += 1) allocator.attach(toolFrame(i));
    const steer = allocator.attach({
      sessionId: "s", ts: 3,
      event: { type: "message_start", message: message("steer", "user", { steering: true }) },
    } as AgentEventEnvelope);
    let lastEnvelope: AgentEventEnvelope | undefined;
    for (let i = 600; i < 1100; i += 1) lastEnvelope = allocator.attach(toolFrame(i));
    expect(lastEnvelope?.contextAnchor).toBe(1);
    const lastTool = allocator.peek("s", "tool:t1099") ?? 0;
    expect(lastTool).toBeGreaterThan(steer.announceOrder ?? 0); // raw stamp is global
    // Tuple order: every gen row (anchor 1) sorts before steering (its stamp,0).
    const rows = [
      message("steer-row", "user", { announceOrder: steer.announceOrder, canonicalPosition: { anchor: steer.announceOrder ?? 0, local: 0 } }),
      message("last-tool", "tool", { announceOrder: lastTool, contextAnchor: 1, toolCallId: "t1099" }),
      message("u1-row", "user", { announceOrder: 1 }),
    ];
    expect(sortMessagesByAnnouncementOrder(rows).map((r) => r.id)).toEqual(["u1-row", "last-tool", "steer-row"]);
  });

  it("throws loudly when contextInputId cannot be resolved (no silent fake anchor)", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    expect(() =>
      allocator.attach({
        sessionId: "s", ts: 1, contextInputId: "message:never-echoed",
        event: { type: "message_start", message: message("a1", "assistant") },
      } as AgentEventEnvelope),
    ).toThrow(/contextInputId/);
  });

  it("orders a main-party double-steer chain by frozen anchors, live and shuffled", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const u1 = stampedRow(allocator, messageStart({}, message("u1", "user")));
    const a1 = stampedRow(
      allocator,
      messageStart({ contextInputId: "message:u1" }, message("a1", "assistant")),
    );
    // Steering 1 accepted mid-generation; its echo mints after a1's stamp.
    const s1 = stampedRow(
      allocator,
      messageStart({}, message("s1", "user", { steering: true })),
    );
    const a2 = stampedRow(
      allocator,
      messageStart({ contextInputId: "message:s1" }, message("a2", "assistant")),
    );
    const s2 = stampedRow(
      allocator,
      messageStart({}, message("s2", "user", { steering: true })),
    );
    const a3 = stampedRow(
      allocator,
      messageStart({ contextInputId: "message:s2" }, message("a3", "assistant")),
    );

    expect(u1).toMatchObject({ announceOrder: 1 });
    expect(u1.contextAnchor).toBeUndefined();
    expect(a1).toMatchObject({ announceOrder: 2, contextAnchor: 1 });
    expect(s1.contextAnchor).toBeUndefined();
    expect(a2.contextAnchor).toBe(s1.announceOrder);
    expect(a3.contextAnchor).toBe(s2.announceOrder);

    const expected = ["u1", "a1", "s1", "a2", "s2", "a3"];
    expect(sortMessagesByAnnouncementOrder([a3, s2, a2, s1, a1, u1]).map((r) => r.id)).toEqual(expected);
    // Insert path (live running state): each row lands at its tuple slot.
    let window: UiMessage[] = [u1, a1];
    for (const row of [s1, a2, s2, a3]) {
      window = insertMessageByAnnouncementOrder(window, row);
    }
    expect(window.map((r) => r.id)).toEqual(expected);
  });

  it("anchors a child's first generation to the parent Task row's own stamp", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const u1 = stampedRow(allocator, messageStart({}, message("u1", "user")));
    const parentAssistant = stampedRow(
      allocator,
      messageStart({ contextInputId: "message:u1" }, message("pa", "assistant")),
    );
    // The parent Task tool row is stamped at its prepare frame, before the
    // child exists; its raw stamp is the child's initial anchor.
    const taskEnvelope = allocator.attach(
      toolPrepare({ contextInputId: "message:u1", toolCallId: "task-1" }),
    );
    expect(taskEnvelope.contextAnchor).toBe(1);
    const taskStamp = taskEnvelope.announceOrder;

    const childPromptRow = message("child-user", "user", { parentToolCallId: "task-1" });
    const childA1 = stampedRow(
      allocator,
      messageStart(
        { contextInputId: "tool:task-1", parentToolCallId: "task-1" },
        message("ca1", "assistant", { parentToolCallId: "task-1" }),
      ),
    );
    expect(childA1.contextAnchor).toBe(taskStamp);
    expect(childA1.contextAnchor).not.toBe(u1.announceOrder);

    // Child double-steer: echoes are plain user rows; replies re-anchor.
    const childSteer = stampedRow(
      allocator,
      messageStart(
        { parentToolCallId: "task-1" },
        message("cs1", "user", { steering: true, parentToolCallId: "task-1" }),
      ),
    );
    const childA2 = stampedRow(
      allocator,
      messageStart(
        { contextInputId: "message:cs1", parentToolCallId: "task-1" },
        message("ca2", "assistant", { parentToolCallId: "task-1" }),
      ),
    );
    expect(childA2.contextAnchor).toBe(childSteer.announceOrder);

    const taskRow = message("task-row", "tool", {
      announceOrder: taskStamp,
      contextAnchor: 1,
      toolCallId: "task-1",
    });
    void childPromptRow;
    const sorted = sortMessagesByAnnouncementOrder([
      childA2, childSteer, childA1, taskRow, parentAssistant, u1,
    ]).map((r) => r.id);
    expect(sorted).toEqual(["u1", "pa", "task-row", "ca1", "cs1", "ca2"]);
  });

  it("keeps 70 interleaved parties exact: every generation anchors to its own input", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const rows: UiMessage[] = [];
    for (let party = 0; party < 70; party += 1) {
      const promptId = `p${party}`;
      const prompt = stampedRow(
        allocator,
        messageStart({ parentToolCallId: `task-${party}` }, message(promptId, "user", { parentToolCallId: `task-${party}` })),
      );
      rows.push(prompt);
      const reply = stampedRow(
        allocator,
        messageStart(
          { contextInputId: `message:${promptId}`, parentToolCallId: `task-${party}` },
          message(`r${party}`, "assistant", { parentToolCallId: `task-${party}` }),
        ),
      );
      expect(reply.contextAnchor).toBe(prompt.announceOrder);
      rows.push(reply);
    }
    const sorted = sortMessagesByAnnouncementOrder([...rows].reverse()).map((r) => r.id);
    const expected = rows.map((r) => r.id);
    expect(sorted).toEqual(expected);
  });

  it("seed raises the mint floor and keeps established stamps and anchors", () => {
    const allocator = createAnnouncementAllocator();
    const u1 = stampedRow(allocator, messageStart({}, message("u1", "user")));
    const a1 = stampedRow(
      allocator,
      messageStart({ contextInputId: "message:u1" }, message("a1", "assistant")),
    );
    allocator.seed("s", 5000);
    expect(allocator.peek("s", "message:u1")).toBe(u1.announceOrder);
    expect(allocator.peek("s", "message:a1")).toBe(a1.announceOrder);
    // A lagging (no-op) seed never rewinds or drops the anchor binding.
    allocator.seed("s", 10);
    const a1Again = allocator.attach(
      messageStart({ contextInputId: "message:u1" }, message("a1", "assistant")),
    );
    expect(a1Again.announceOrder).toBe(a1.announceOrder);
    expect(a1Again.contextAnchor).toBe(1);
    // New rows mint from the raised floor.
    const a2 = ao(allocator, messageStart({}, message("a2", "assistant")));
    expect(a2).toBe(5000);
  });

  it("preserves write-once reuse and durable inbound stamp+anchor pairs", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 10);
    const provisional = ao(
      allocator,
      toolPrepare({ toolCallId: "tool-1", contextInputId: undefined }),
    );
    expect(provisional).toBe(10);
    // attach the input the tool answers so its stamp exists for resolution.
    ao(allocator, messageStart({}, message("u9", "user"))); // stamp 11

    // A durable replay carrying stamp+anchor wins over the provisional.
    const replay = allocator.attach(
      toolPrepare({ toolCallId: "tool-1", announceOrder: 3, contextAnchor: 9 }),
    );
    expect(replay.announceOrder).toBe(3);
    expect(replay.contextAnchor).toBe(9);
    expect(allocator.peek("s", "tool:tool-1")).toBe(3);
    // ...and is write-once against later conflicting inbound coordinates.
    const conflicting = allocator.attach(
      toolPrepare({ toolCallId: "tool-1", announceOrder: 99, contextAnchor: 42 }),
    );
    expect(conflicting.announceOrder).toBe(3);
    expect(conflicting.contextAnchor).toBe(9);
    // The next new row mints the following slot; replay values never reissue.
    const next = ao(allocator, toolPrepare({ toolCallId: "tool-2" }));
    expect(next).toBe(12);
    expect(next).not.toBe(3);
    expect(allocator.peek("s", "tool:missing")).toBeUndefined();
    expect(allocator.peek("other", "tool:tool-1")).toBeUndefined();
  });

  it("backfills an anchor once onto an identity first stamped without one", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    ao(allocator, messageStart({}, message("u1", "user"))); // 1
    const first = allocator.attach(
      messageStart({}, message("a1", "assistant")),
    );
    expect(first.announceOrder).toBe(2);
    expect(first.contextAnchor).toBeUndefined();
    const second = allocator.attach(
      messageStart({ contextInputId: "message:u1" }, message("a1", "assistant")),
    );
    expect(second.announceOrder).toBe(2);
    expect(second.contextAnchor).toBe(1);
    // Stored anchor is never replaced by a later resolution.
    ao(allocator, messageStart({}, message("u2", "user"))); // 3
    const third = allocator.attach(
      messageStart({ contextInputId: "message:u2" }, message("a1", "assistant")),
    );
    expect(third.contextAnchor).toBe(1);
  });

  it("never anchors a user echo, resolves its contextInputId loudly, and keeps the stamp gate", () => {
    const allocator = createAnnouncementAllocator();
    // Unseeded gate: never mint from an unseeded counter.
    const unstamped = allocator.stampMessage("s", message("a1", "assistant"));
    expect(unstamped.announceOrder).toBeUndefined();
    // Unseeded + unresolvable contextInputId still throws (no silent path).
    expect(() =>
      allocator.stampMessage("s", message("a2", "assistant"), "message:ghost"),
    ).toThrow(/contextInputId/);

    allocator.seed("s", 100);
    const prompt = allocator.stampMessage("s", message("u1", "user"));
    expect(prompt.announceOrder).toBe(100);
    const assistant = allocator.stampMessage("s", message("a1", "assistant"), "message:u1");
    expect(assistant).toMatchObject({ announceOrder: 101, contextAnchor: 100 });
    const tool = allocator.stampMessage(
      "s",
      message("tool-1-row", "tool", { toolCallId: "tool-1" }),
      "message:u1",
    );
    expect(tool).toMatchObject({ announceOrder: 102, contextAnchor: 100 });
    // A user row stamped with a (resolvable) contextInputId still gets none.
    const steerEcho = allocator.stampMessage(
      "s",
      message("steer", "user", { steering: true }),
      "message:u1",
    );
    expect(steerEcho.announceOrder).toBe(103);
    expect(steerEcho.contextAnchor).toBeUndefined();
    expect(() =>
      allocator.stampMessage("s", message("a3", "assistant"), "message:ghost"),
    ).toThrow(/contextInputId/);
  });

  it("tag/preserve helpers carry the anchor pair write-once and never onto user rows", () => {
    const envelope = { announceOrder: 7, contextAnchor: 3 };
    expect(tagMessageAnnounceOrder(message("a", "assistant"), envelope)).toMatchObject({
      announceOrder: 7,
      contextAnchor: 3,
    });
    expect(tagMessageAnnounceOrder(message("u", "user"), envelope)).toMatchObject({
      announceOrder: 7,
    });
    expect(tagMessageAnnounceOrder(message("u", "user"), envelope).contextAnchor).toBeUndefined();
    const previous = message("a", "assistant", { announceOrder: 7, contextAnchor: 3 });
    expect(preserveAnnounceOrder(message("a", "assistant"), previous)).toMatchObject({
      announceOrder: 7,
      contextAnchor: 3,
    });
    expect(
      preserveAnnounceOrder(
        message("a", "assistant", { announceOrder: 9, contextAnchor: 5 }),
        previous,
      ),
    ).toMatchObject({ announceOrder: 7, contextAnchor: 3 });
  });

  it("keeps a registered input anchor resolvable after the row cache evicts it", () => {
    // Tiny row-cache cap proves the lifecycle: the consumed input is a
    // long-lived reference and must not depend on staying in the cache.
    const allocator = createAnnouncementAllocator(8);
    allocator.seed("s", 100);
    const prompt = allocator.stampMessage("s", message("u1", "user"));
    expect(prompt.announceOrder).toBe(100);
    const first = allocator.stampMessage("s", message("a1", "assistant"), "message:u1");
    expect(first).toMatchObject({ announceOrder: 101, contextAnchor: 100 });
    // Evict every early identity from the row cache with generated rows.
    for (let index = 0; index < 40; index += 1) {
      allocator.stampMessage(
        "s",
        message(`tool-row-${index}`, "tool", { toolCallId: `tool-${index}` }),
        "message:u1",
      );
    }
    expect(allocator.peek("s", "message:u1")).toBeUndefined();
    // The unchanged consumed input still resolves to the same anchor.
    const later = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(later.contextAnchor).toBe(100);
    // Re-announcing the input itself reuses its registered stamp, never a
    // fresh mint.
    const reannounced = allocator.stampMessage("s", message("u1", "user"));
    expect(reannounced.announceOrder).toBe(100);
  });

  it("hydrate: pure-legacy history anchors resumed output at the frontier, not the raw input stamp", () => {
    // Parent counterexample, verbatim: history U ao=10, old assistant/tool
    // ao=11/12 with no contextAnchor; restart, internal continue (no new
    // user), new output anchored at raw-u1 would sort (10,13) above old
    // rows (11,0)/(12,0). Frontier = 12 fixes it: (12,13) sorts last.
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 13);
    allocator.hydrate("s", [
      { id: "u1", role: "user", announceOrder: 10 },
      { id: "a1", role: "assistant", announceOrder: 11 },
      { id: "tool-1", role: "tool", toolCallId: "t1", announceOrder: 12 },
    ]);
    // Raw identity stamp is preserved for the row itself.
    expect(allocator.peek("s", "message:u1")).toBe(10);
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(out).toMatchObject({ announceOrder: 13, contextAnchor: 12 });
    const sorted = sortMessagesByAnnouncementOrder([
      out,
      message("tool-1", "tool", { toolCallId: "t1", canonicalCoord: 12 }),
      message("a1", "assistant", { canonicalCoord: 11 }),
      message("u1", "user", { canonicalCoord: 10 }),
    ]);
    expect(sorted.map((row) => row.id)).toEqual(["u1", "a1", "tool-1", "a2"]);
  });

  it("hydrate: structured history registers each input's raw stamp as its anchor", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 13);
    allocator.hydrate("s", [
      { id: "u1", role: "user", announceOrder: 10 },
      { id: "a1", role: "assistant", announceOrder: 11, contextAnchor: 10 },
      { id: "tool-1", role: "tool", toolCallId: "t1", announceOrder: 12, contextAnchor: 10 },
    ]);
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(out).toMatchObject({ announceOrder: 13, contextAnchor: 10 });
    const child = allocator.stampMessage("s", message("c1", "assistant"), "tool:t1");
    expect(child.contextAnchor).toBe(12);
  });

  it("hydrate: an unregistered ghost id throws even on a legacy session; registered legacy inputs resolve at the frontier", () => {
    const legacy = createAnnouncementAllocator();
    legacy.seed("s", 13);
    legacy.hydrate("s", [
      { id: "u1", role: "user", announceOrder: 10 },
      { id: "a1", role: "assistant", announceOrder: 11 },
      { id: "tool-1", role: "tool", toolCallId: "t1", announceOrder: 12 },
    ]);
    // Registered legacy input: resolves at the seed frontier, no throw.
    const resumed = legacy.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(resumed.contextAnchor).toBe(12);
    // Never-registered id: legacy history is not a blanket authorization.
    expect(() =>
      legacy.stampMessage("s", message("a3", "assistant"), "message:ghost-old"),
    ).toThrow(/unresolvable contextInputId/);

    const structured = createAnnouncementAllocator();
    structured.seed("s", 13);
    structured.hydrate("s", [
      { id: "u1", role: "user", announceOrder: 10 },
      { id: "a1", role: "assistant", announceOrder: 11, contextAnchor: 10 },
    ]);
    expect(() =>
      structured.stampMessage("s", message("a2", "assistant"), "message:ghost-old"),
    ).toThrow(/unresolvable contextInputId/);
  });

  it("hydrate: after row-cache eviction a legacy input replays at its raw source stamp while generations resolve the frontier", () => {
    const allocator = createAnnouncementAllocator(4);
    allocator.seed("s", 13);
    allocator.hydrate("s", [
      { id: "u1", role: "user", announceOrder: 10 },
      { id: "a1", role: "assistant", announceOrder: 11 },
      { id: "tool-1", role: "tool", toolCallId: "t1", announceOrder: 12 },
    ]);
    // Evict every hydrated coordinate from the short-lived row cache.
    for (let index = 0; index < 12; index += 1) {
      allocator.stampMessage(
        "s",
        message(`filler-${index}`, "assistant"),
        "message:u1",
      );
    }
    expect(allocator.peek("s", "message:u1")).toBeUndefined();
    // Re-announcing the input row itself reuses its SOURCE stamp (10),
    // never the resolved frontier anchor (12): two distinct facts.
    const replayed = allocator.stampMessage("s", message("u1", "user"));
    expect(replayed.announceOrder).toBe(10);
    expect(allocator.peek("s", "message:u1")).toBe(10);
    // A consuming generation still binds the frontier.
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(out.contextAnchor).toBe(12);
  });

  it("hydrate: per-input evidence — mixed history resolves legacy inputs at the frontier and structured inputs at raw", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 20);
    allocator.hydrate("s", [
      { id: "u1", role: "user", announceOrder: 10 },
      { id: "a1", role: "assistant", announceOrder: 11 },
      { id: "u2", role: "user", announceOrder: 15 },
      { id: "a2", role: "assistant", announceOrder: 16, contextAnchor: 15 },
    ]);
    const legacyOut = allocator.stampMessage("s", message("a3", "assistant"), "message:u1");
    expect(legacyOut.contextAnchor).toBe(19);
    const structuredOut = allocator.stampMessage("s", message("a4", "assistant"), "message:u2");
    expect(structuredOut.contextAnchor).toBe(15);
  });

  it("hydrate: a row with only an effective coordinate registers its identity and resolves at the seed frontier", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 13);
    allocator.hydrate("s", [
      { id: "u1", role: "user", canonicalCoord: 10 },
      { id: "a1", role: "assistant", canonicalCoord: 11 },
      { id: "tool-1", role: "tool", toolCallId: "t1", canonicalCoord: 12 },
    ]);
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(out.contextAnchor).toBe(12);
    const child = allocator.stampMessage("s", message("c1", "assistant"), "tool:t1");
    expect(child.contextAnchor).toBe(12);
  });

  it("hydrate: a partial page holding only the input row never binds the frontier (provisional) and upgrades to raw on the around-window", async () => {
    // F4/E2E regression shape: session open hydrates from a 1-row page
    // [steer ao=8] while the session is structured-era. The old rule
    // registered resolved=frontier(10); the steer generation then bound
    // anchor 10 and sorted after steerB(9). Provisional must block the
    // bind and force one around-window fetch, after which the anchored
    // reply proves structured attribution: resolved == raw 8.
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 11); // frontier 10, as in the E2E (seed at the time)
    allocator.hydrate("s", [{ id: "steerA", role: "user", announceOrder: 8 }]);
    expect(allocator.hasInput("s", "message:steerA")).toBe(false);
    expect(() =>
      allocator.stampMessage("s", message("aX", "assistant"), "message:steerA"),
    ).toThrow(/provisional/);
    const resolved = await ensureAnnouncementInputHydrated(
      allocator,
      "s",
      "message:steerA",
      async () => ({
        messages: [
          { id: "steerA", role: "user" as const, announceOrder: 8 },
          { id: "replyA", role: "assistant" as const, announceOrder: 15, contextAnchor: 8 },
          { id: "steerB", role: "user" as const, announceOrder: 9 },
        ],
      }),
    );
    expect(resolved).toBe(true);
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:steerA");
    expect(out.contextAnchor).toBe(8);
  });

  it("hydrate: a partial page followed by an anchorless-successor window confirms legacy at the frontier", async () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 13);
    allocator.hydrate("s", [{ id: "u1", role: "user", announceOrder: 10 }]);
    expect(allocator.hasInput("s", "message:u1")).toBe(false);
    const resolved = await ensureAnnouncementInputHydrated(
      allocator,
      "s",
      "message:u1",
      async () => ({
        messages: [
          { id: "u1", role: "user" as const, announceOrder: 10 },
          { id: "a1", role: "assistant" as const, announceOrder: 11 },
          { id: "tool-1", role: "tool" as const, toolCallId: "t1", announceOrder: 12 },
        ],
      }),
    );
    expect(resolved).toBe(true);
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(out.contextAnchor).toBe(12);
  });

  it("live steer echo minted before any frontier exists resolves to its own stamp (echo authority)", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const echo = allocator.stampMessage("s", message("steerA", "user", { steering: true }));
    expect(echo.announceOrder).toBe(1);
    // Many rows follow (cache pressure), no hydrate/frontier involved.
    for (let i = 0; i < 30; i += 1) {
      allocator.stampMessage("s", message(`filler-${i}`, "assistant"));
    }
    const out = allocator.stampMessage("s", message("replyA", "assistant"), "message:steerA");
    expect(out.contextAnchor).toBe(1);
  });

  it("hydrate: an effective-only restore never downgrades a live raw anchor", () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 1);
    const echo = allocator.stampMessage("s", message("u1", "user"));
    expect(echo.announceOrder).toBe(1);
    // A stale page later describes u1 with only an effective coordinate.
    allocator.hydrate("s", [{ id: "u1", role: "user", canonicalCoord: 99 }]);
    const out = allocator.stampMessage("s", message("a1", "assistant"), "message:u1");
    expect(out.contextAnchor).toBe(1);
    expect(allocator.peek("s", "message:u1")).toBe(1);
  });

  it("ensureAnnouncementInputHydrated looks up exactly the missed identity by row id, once", async () => {
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 13);
    const all = [
      { id: "u1", role: "user" as const, announceOrder: 10 },
      { id: "a1", role: "assistant" as const, announceOrder: 11 },
      { id: "tool-1", role: "tool" as const, toolCallId: "t1", announceOrder: 12 },
    ];
    const lookups: string[] = [];
    expect(
      await ensureAnnouncementInputHydrated(allocator, "s", "message:u1", async (rowId) => {
        lookups.push(rowId);
        return { messages: all };
      }),
    ).toBe(true);
    expect(lookups).toEqual(["u1"]);
    const out = allocator.stampMessage("s", message("a2", "assistant"), "message:u1");
    expect(out).toMatchObject({ announceOrder: 13, contextAnchor: 12 });
    // A second ensure for an already-resolved identity performs no lookup.
    expect(
      await ensureAnnouncementInputHydrated(allocator, "s", "message:u1", async (rowId) => {
        lookups.push(rowId);
        return { messages: [] };
      }),
    ).toBe(true);
    expect(lookups).toEqual(["u1"]);
  });
});

describe("host-served canonical coordinates", () => {
  it("sorts a mixed legacy/stamped window by canonicalCoord, not raw announceOrder", () => {
    // Host-served effective coords for a legacy prefix followed by a
    // rebuilt suffix stamped 1,2,2 (plus a later 1025-stamp row): raw
    // stamps would pull the suffix ahead of the legacy rows. Rows carrying
    // only the scalar map to (canonicalCoord, 0).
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

  it("served canonicalPosition wins over the scalar and the derived tuple", () => {
    const row = message("r", "assistant", {
      announceOrder: 50,
      contextAnchor: 4,
      canonicalCoord: 99,
      canonicalPosition: { anchor: 12, local: 34 },
    });
    expect(positionOf(row)).toEqual({ anchor: 12, local: 34 });
    // Scalar-only and stamp-only derivations.
    expect(positionOf(message("r", "assistant", { canonicalCoord: 6 }))).toEqual({ anchor: 6, local: 0 });
    expect(positionOf(message("r", "assistant", { announceOrder: 5 }))).toEqual({ anchor: 5, local: 0 });
    expect(positionOf(message("r", "assistant", { announceOrder: 5, contextAnchor: 2 }))).toEqual({ anchor: 2, local: 5 });
    expect(positionOf(message("r", "assistant"))).toBeUndefined();
  });
});
