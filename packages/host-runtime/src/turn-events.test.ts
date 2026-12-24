import { describe, expect, it } from "vitest";
import {
  createAnnouncementAllocator,
  sortMessagesByAnnouncementOrder,
  type AgentEventEnvelope,
  type UiMessage,
} from "@pi-desktop/shared";
import { TurnEventPipeline } from "./turn-events.js";

for (const delegate of [false, true]) {
  describe(`nested tool persistence (${delegate ? "delegate" : "root"})`, () => {
    it("retains tool nesting without changing Task ownership", async () => {
      const written: Array<{ message: UiMessage; turnId: string }> = [];
      const emitted: AgentEventEnvelope[] = [];
      const finished: string[] = [];
      const pipeline = new TurnEventPipeline({
        getHost: () => ({
          async call<T>(method: string, params: unknown): Promise<T> {
            if (method === "session.appendMessage") {
              written.push(params as { message: UiMessage; turnId: string });
            }
            return {} as T;
          },
        }),
        ownership: {
          activeTurnId: () => "turn-1",
          isStaleTerminalEvent: () => false,
          finishTurn: async (sessionId) => { finished.push(sessionId); },
        },
        emit: (event) => emitted.push(event),
        log: () => undefined,
      });
      const lineage = {
        nestedParentToolCallId: "code-1",
        ...(delegate ? { parentToolCallId: "task-1", agentName: "reader" } : {}),
      };
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_000, ...lineage,
        event: { type: "tool_start", toolCallId: "read-1", toolName: "Read", args: { path: "a.ts" } },
      });
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_100, ...lineage,
        event: { type: "tool_end", toolCallId: "read-1", result: "contents" },
      });
      await pipeline.dispose();
      expect(written).toHaveLength(1);
      expect(written[0]?.turnId).toBe("turn-1");
      expect(written[0]?.message).toMatchObject({ toolCallId: "read-1", ...lineage });
      expect(written[0]?.message.parentToolCallId).toBe(delegate ? "task-1" : undefined);
      expect(finished).toEqual([]);
      const completed = emitted.find((envelope) => envelope.event.type === "message_end");
      expect(completed?.nestedParentToolCallId).toBe("code-1");
      expect(completed?.parentToolCallId).toBe(delegate ? "task-1" : undefined);
    });
  });
}



describe("provider tool call id on persisted tool rows", () => {
  function pipelineWith(written: Array<{ message: UiMessage; turnId: string }>) {
    return new TurnEventPipeline({
      getHost: () => ({
        async call<T>(method: string, params: unknown): Promise<T> {
          if (method === "session.appendMessage") {
            written.push(params as { message: UiMessage; turnId: string });
          }
          return {} as T;
        },
      }),
      ownership: {
        activeTurnId: () => "turn-1",
        isStaleTerminalEvent: () => false,
        finishTurn: async () => undefined,
      },
      emit: () => undefined,
      log: () => undefined,
    });
  }

  it("carries the Runtime-stamped id to the Rust append request top-level only", async () => {
    const written: Array<{ message: UiMessage; turnId: string }> = [];
    const pipeline = pipelineWith(written);
    // Same execution toolCallId as a parent row would carry: identity stays
    // the execution id/lineage; the provider id is only a persistence aid.
    pipeline.handle({
      sessionId: "s", turnId: "turn-1", ts: 1_000,
      parentToolCallId: "task-1", agentName: "reader",
      event: { type: "tool_start", toolCallId: "read-1", toolName: "Read", args: { path: "a.ts" } },
    });
    pipeline.handle({
      sessionId: "s", turnId: "turn-1", ts: 1_100,
      parentToolCallId: "task-1", agentName: "reader",
      event: { type: "tool_end", toolCallId: "read-1", result: "contents", providerToolCallId: "call_provider_1" },
    });
    await pipeline.dispose();
    expect(written).toHaveLength(1);
    const message = written[0]?.message;
    expect(message).toMatchObject({
      id: "read-1",
      toolCallId: "read-1",
      parentToolCallId: "task-1",
      providerToolCallId: "call_provider_1",
    });
    // Serialization boundary to host-core: top-level verbatim, and the id
    // does not leak into the tool body/result.
    const wire = JSON.parse(JSON.stringify(message)) as UiMessage;
    expect(wire.providerToolCallId).toBe("call_provider_1");
    expect(wire.content).toBe("contents");
    expect(wire.toolResult).toBe("contents");
  });

  it("omits the field when the Runtime stamps none, and ignores ids smuggled in the tool result", async () => {
    const written: Array<{ message: UiMessage; turnId: string }> = [];
    const pipeline = pipelineWith(written);
    pipeline.handle({
      sessionId: "s", turnId: "turn-1", ts: 1_000,
      event: { type: "tool_start", toolCallId: "read-1", toolName: "Read", args: {} },
    });
    pipeline.handle({
      sessionId: "s", turnId: "turn-1", ts: 1_100,
      event: {
        type: "tool_end", toolCallId: "read-1",
        result: { providerToolCallId: "tool-minted", details: { providerToolCallId: "tool-minted-2" } },
      },
    });
    pipeline.handle({
      sessionId: "s", turnId: "turn-1", ts: 1_200,
      event: { type: "tool_start", toolCallId: "read-2", toolName: "Read", args: {} },
    });
    pipeline.handle({
      sessionId: "s", turnId: "turn-1", ts: 1_300,
      event: { type: "tool_end", toolCallId: "read-2", result: "plain" },
    });
    await pipeline.dispose();
    expect(written).toHaveLength(2);
    for (const row of written) {
      expect(row.message).not.toHaveProperty("providerToolCallId");
      expect(JSON.parse(JSON.stringify(row.message))).not.toHaveProperty("providerToolCallId");
    }
    // The tool-provided body is preserved as the tool's own result, but it
    // never becomes the row's trusted provider identity.
    expect(written[0]?.message.toolResult).toMatchObject({ providerToolCallId: "tool-minted" });
  });
});

describe("usage ledger ingress", () => {  it("unions child reports and parent aggregates, replays idempotently, and isolates late turns", async () => {
    const writes: Array<{ method: string; params: unknown }> = [];
    const pipeline = new TurnEventPipeline({
      getHost: () => ({ async call<T>(method: string, params: unknown): Promise<T> {
        writes.push({ method, params }); return {} as T;
      } }),
      ownership: { activeTurnId: () => "new-turn", isStaleTerminalEvent: () => false, finishTurn: async () => undefined },
      emit: () => undefined, log: () => undefined,
    });
    const child = { operationId: "request-child", usageOrigin: "pi" as const, inputTokens: 10, outputTokens: 2, totalTokens: 12 };
    const classifier = { ...child, operationId: "classifier" };
    const event = { sessionId: "s", turnId: "new-turn", parentToolCallId: "task-1", nestedParentToolCallId: "code-1", ts: 1,
      event: { type: "usage" as const, usage: child } };
    pipeline.handle(event);
    pipeline.handle(event);
    pipeline.handle({ ...event, event: { type: "message_end", message: { id: "child", role: "assistant", content: "done", createdAt: "2026-09-30", usage: child } } });
    pipeline.handle({ sessionId: "s", turnId: "new-turn", ts: 2, event: { type: "turn_end", subagentUsage: {
      inputTokens: 20, outputTokens: 4, totalTokens: 24, aggregation: "aggregate", operations: [child, classifier],
    } } });
    pipeline.handle({ ...event, turnId: "old-turn", event: { type: "usage", usage: { ...child, operationId: "late" } } });
    expect(pipeline.takeTurnUsage("s")?.totalTokens).toBe(24);
    await pipeline.dispose();
    expect(writes.filter((write) => write.method === "session.recordUsage")).toHaveLength(5);
    expect(writes.at(-1)?.params).toMatchObject({ turnId: "old-turn", usage: { operationId: "late" } });
  });
});

describe("child steer echo persistence", () => {
  it("persists an attributed child user row without parent-turn effects", async () => {
    const written: Array<{ message: UiMessage; turnId: string }> = [];
    const finished: string[] = [];
    const pipeline = new TurnEventPipeline({
      getHost: () => ({
        async call<T>(method: string, params: unknown): Promise<T> {
          if (method === "session.appendMessage") {
            written.push(params as { message: UiMessage; turnId: string });
          }
          return {} as T;
        },
      }),
      ownership: {
        activeTurnId: () => "turn-1",
        isStaleTerminalEvent: () => false,
        finishTurn: async (sessionId) => { finished.push(sessionId); },
      },
      emit: () => undefined,
      log: () => undefined,
    });
    pipeline.handle({
      sessionId: "s",
      turnId: "turn-1",
      ts: 1_000,
      parentToolCallId: "task-1",
      agentName: "explorer",
      event: {
        type: "message_end",
        message: {
          id: "steer-1",
          role: "user",
          content: "Focus on auth.",
          createdAt: "2026-09-30T00:00:00.000Z",
          status: "complete",
          steering: true,
          parentToolCallId: "task-1",
          agentName: "explorer",
        },
      },
    });
    await pipeline.dispose();
    // Durable for the transcript and chain replay, tagged so the parent's
    // model rebuild keeps skipping it; the parent turn itself is untouched.
    expect(written).toHaveLength(1);
    expect(written[0]?.turnId).toBe("turn-1");
    expect(written[0]?.message).toMatchObject({
      id: "steer-1",
      role: "user",
      parentToolCallId: "task-1",
      agentName: "explorer",
    });
    expect(finished).toEqual([]);
  });
});

describe("detached execution-turn persistence", () => {
  it("honors the explicit envelope turn on child rows instead of the active parent", async () => {
    const written: Array<{ message: UiMessage; turnId: string }> = [];
    const pipeline = new TurnEventPipeline({
      getHost: () => ({
        async call<T>(method: string, params: unknown): Promise<T> {
          if (method === "session.appendMessage") {
            written.push(params as { message: UiMessage; turnId: string });
          }
          return {} as T;
        },
      }),
      ownership: {
        activeTurnId: () => "parent-turn",
        isStaleTerminalEvent: () => false,
        finishTurn: async () => undefined,
      },
      emit: () => undefined,
      log: () => undefined,
    });
    const assistant = (id: string): UiMessage => ({
      id,
      role: "assistant",
      content: "working",
      createdAt: "2026-09-30T00:00:00.000Z",
      status: "complete",
    });
    pipeline.handle({
      sessionId: "s",
      turnId: "exec-turn",
      ts: 1_000,
      parentToolCallId: "task-9",
      agentName: "explorer",
      event: { type: "message_end", message: assistant("child-a") },
    });
    pipeline.handle({
      sessionId: "s",
      turnId: "parent-turn",
      ts: 1_001,
      event: { type: "message_end", message: assistant("parent-a") },
    });
    await pipeline.dispose();
    expect(written).toHaveLength(2);
    // The child's row lands under its own execution turn, never folded into
    // whatever parent turn happens to be active.
    expect(written.find((row) => row.message.id === "child-a")?.turnId).toBe("exec-turn");
    expect(written.find((row) => row.message.id === "parent-a")?.turnId).toBe("parent-turn");
  });
});

describe("context-causal anchoring in the headless pipeline", () => {
  it("anchors the post-steering generation to the steering row, not to append order", async () => {
    const written: Array<{ message: UiMessage; turnId: string }> = [];
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 100);
    const pipeline = new TurnEventPipeline({
      getHost: () => ({
        async call<T>(method: string, params: unknown): Promise<T> {
          if (method === "session.appendMessage") {
            written.push(params as { message: UiMessage; turnId: string });
          }
          return {} as T;
        },
      }),
      ownership: {
        activeTurnId: () => "turn-1",
        isStaleTerminalEvent: () => false,
        finishTurn: async () => undefined,
      },
      emit: () => undefined,
      log: () => undefined,
      allocator,
    });
    const assistant = (id: string): UiMessage => ({
      id,
      role: "assistant",
      content: id,
      createdAt: "2026-09-30T00:00:00.000Z",
      status: "complete",
    });
    const frame = (
      event: AgentEventEnvelope["event"],
      ts: number,
      contextInputId?: string,
    ) =>
      pipeline.handle({
        sessionId: "s",
        turnId: "turn-1",
        ts,
        ...(contextInputId ? { contextInputId } : {}),
        event,
      });

    // Real agent-loop frame order: the initial input, G1 starts (frozen on
    // the initial input), the steering echo arrives mid-generation carrying
    // the preceding streaming assistant, G1's tool completes, the turn
    // boundary drains the steering, and G2 starts frozen on the steering
    // input. Append order is u1, a1, steering, G1 tool, G2, its tool — but
    // the causal tuples must read u1, a1, G1 tool, steering, G2, G2 tool.
    const prompt: UiMessage = {
      id: "u1",
      role: "user",
      content: "Build it.",
      createdAt: "2026-09-30T00:00:00.000Z",
      status: "complete",
    };
    frame({ type: "message_end", message: prompt }, 900);
    frame({ type: "message_start", message: assistant("a1") }, 1_000, "message:u1");
    frame({ type: "message_update", message: assistant("a1") }, 1_100, "message:u1");
    const steer: UiMessage = {
      id: "steer-1",
      role: "user",
      content: "Focus on auth.",
      createdAt: "2026-09-30T00:00:00.000Z",
      status: "complete",
      steering: true,
    };
    frame({ type: "message_start", message: steer }, 1_200);
    frame(
      { type: "message_end", message: steer, precedingAssistant: assistant("a1") },
      1_200,
      "message:u1",
    );
    frame({ type: "tool_start", toolCallId: "tool-1", toolName: "Read", args: {} }, 1_300, "message:u1");
    frame({ type: "tool_end", toolCallId: "tool-1", result: "contents" }, 1_400, "message:u1");
    frame({ type: "message_start", message: assistant("a2") }, 1_500, "message:steer-1");
    frame({ type: "message_end", message: assistant("a2") }, 1_600, "message:steer-1");
    frame({ type: "tool_start", toolCallId: "tool-2", toolName: "Read", args: {} }, 1_700, "message:steer-1");
    frame({ type: "tool_end", toolCallId: "tool-2", result: "more" }, 1_800, "message:steer-1");
    await pipeline.dispose();

    const rowOf = (id: string) => written.find((row) => row.message.id === id)?.message;
    expect(written.map((row) => row.message.id)).toEqual([
      "u1",
      "a1",
      "steer-1",
      "tool-1",
      "a2",
      "tool-2",
    ]);
    // Dense global stamps in first-append order (tool rows pre-bound at
    // tool_start, so tool_end reuses the same stamp).
    expect(rowOf("u1")?.announceOrder).toBe(100);
    expect(rowOf("a1")?.announceOrder).toBe(101);
    expect(rowOf("steer-1")?.announceOrder).toBe(102);
    expect(rowOf("tool-1")?.announceOrder).toBe(103);
    expect(rowOf("a2")?.announceOrder).toBe(104);
    expect(rowOf("tool-2")?.announceOrder).toBe(105);
    // Anchors name the consumed input's own stamp; user rows carry none.
    expect(rowOf("u1")?.contextAnchor).toBeUndefined();
    expect(rowOf("a1")?.contextAnchor).toBe(100);
    expect(rowOf("steer-1")?.contextAnchor).toBeUndefined();
    expect(rowOf("tool-1")?.contextAnchor).toBe(100);
    expect(rowOf("a2")?.contextAnchor).toBe(102);
    expect(rowOf("tool-2")?.contextAnchor).toBe(102);
    // The shared tuple orders the whole window causally.
    const ordered = sortMessagesByAnnouncementOrder(written.map((row) => row.message));
    expect(ordered.map((row) => row.id)).toEqual(["u1", "a1", "tool-1", "steer-1", "a2", "tool-2"]);
  });

  it("hydrates a restarted consumed input by id before stamping, once", async () => {
    const written: Array<{ message: UiMessage; turnId: string }> = [];
    const lookups: Array<Record<string, unknown>> = [];
    const allocator = createAnnouncementAllocator();
    allocator.seed("s", 13);
    const pipeline = new TurnEventPipeline({
      getHost: () => ({
        async call<T>(method: string, params: unknown): Promise<T> {
          if (method === "session.appendMessage") {
            written.push(params as { message: UiMessage; turnId: string });
            return {} as T;
          }
          if (method === "session.get") {
            lookups.push(params as Record<string, unknown>);
            return {
              session: {
                messages: [
                  {
                    id: "u-old",
                    role: "user",
                    content: "old",
                    createdAt: "2026-09-30T00:00:00.000Z",
                    status: "complete",
                    announceOrder: 10,
                  },
                  {
                    id: "a-old",
                    role: "assistant",
                    content: "old answer",
                    createdAt: "2026-09-30T00:00:00.000Z",
                    status: "complete",
                    announceOrder: 11,
                    contextAnchor: 10,
                  },
                ],
              },
            } as T;
          }
          return {} as T;
        },
      }),
      ownership: {
        activeTurnId: () => "turn-1",
        isStaleTerminalEvent: () => false,
        finishTurn: async () => undefined,
      },
      emit: () => undefined,
      log: () => undefined,
      allocator,
    });
    const assistant = (id: string): UiMessage => ({
      id,
      role: "assistant",
      content: id,
      createdAt: "2026-09-30T00:00:00.000Z",
      status: "complete",
    });
    // Restarted process, resumed on the already-consumed historical input:
    // the envelope names `message:u-old`, never stamped by this process.
    pipeline.handle({
      sessionId: "s",
      turnId: "turn-1",
      ts: 1_000,
      contextInputId: "message:u-old",
      event: { type: "message_start", message: assistant("a2") },
    });
    pipeline.handle({
      sessionId: "s",
      turnId: "turn-1",
      ts: 1_100,
      contextInputId: "message:u-old",
      event: { type: "message_end", message: assistant("a2") },
    });
    await pipeline.dispose();

    // Exactly one by-id lookup; the second envelope found it registered.
    expect(lookups).toEqual([{ id: "s", messageAround: "u-old", messageLimit: 20 }]);
    const a2 = written.find((row) => row.message.id === "a2")?.message;
    expect(a2?.announceOrder).toBe(13);
    expect(a2?.contextAnchor).toBe(10);
    // Hydration never rewrites history rows.
    expect(written.map((row) => row.message.id)).toEqual(["a2"]);
  });
});

describe("announcement protocol failure closure", () => {
  it("settles the turn as an observable error, does not persist or emit the failed frame, and keeps later frames flowing", async () => {
    const written: UiMessage[] = [];
    const emitted: AgentEventEnvelope[] = [];
    const finished: Array<{ sessionId: string; status: string; errorCode?: string; turnId: string }> = [];
    const stopped: Array<{ sessionId: string; turnId: string }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const allocator = createAnnouncementAllocator();
      allocator.seed("s", 100);
      const pipeline = new TurnEventPipeline({
        getHost: () => ({
          async call<T>(method: string, params: unknown): Promise<T> {
            if (method === "session.appendMessage") {
              written.push((params as { message: UiMessage }).message);
            }
            if (method === "session.get") {
              // Around-window that does not contain the frozen identity.
              return { session: { messages: [] } } as T;
            }
            return {} as T;
          },
        }),
        ownership: {
          activeTurnId: () => "turn-1",
          isStaleTerminalEvent: () => false,
          finishTurn: async (sessionId, status, errorCode, options) => {
            finished.push({ sessionId, status, errorCode, turnId: options.turnId });
          },
          stopTurnExecution: (sessionId, turnId) => { stopped.push({ sessionId, turnId }); },
        },
        emit: (event) => emitted.push(event),
        log: () => undefined,
        allocator,
      });
      const assistant = (id: string): UiMessage => ({
        id, role: "assistant", content: id,
        createdAt: "2026-09-30T00:00:00.000Z", status: "complete",
      });
      const prompt: UiMessage = {
        id: "u1", role: "user", content: "hi",
        createdAt: "2026-09-30T00:00:00.000Z", status: "complete",
      };
      pipeline.handle({ sessionId: "s", turnId: "turn-1", ts: 900, event: { type: "message_end", message: prompt } });
      // Frozen identity that host lookup cannot cure: protocol failure.
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_000, contextInputId: "message:ghost",
        event: { type: "message_start", message: assistant("a-ghost") },
      });
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_100, contextInputId: "message:ghost",
        event: { type: "message_end", message: assistant("a-ghost") },
      });
      // A later valid frame on the same session still persists normally.
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_200, contextInputId: "message:u1",
        event: { type: "message_end", message: assistant("a-ok") },
      });
      await pipeline.dispose();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toEqual([]);
      // The failed frame was never claimed saved, nor emitted as a row.
      expect(written.map((row) => row.id)).toEqual(["u1", "a-ok"]);
      expect(emitted.some((e) => e.event.type === "message_start")).toBe(false);
      // Explicit observable failure: turn settled as error + error envelope.
      expect(finished.some((f) => f.status === "error" && f.errorCode === "ANNOUNCEMENT_PROTOCOL")).toBe(true);
      // The failed turn's sidecar execution is stopped by identity — the
      // release alone would let it keep running behind the settlement.
      expect(stopped).toEqual([{ sessionId: "s", turnId: "turn-1" }]);
      const errorEvent = emitted.find((e) => e.event.type === "error");
      expect(errorEvent).toBeDefined();
      if (errorEvent?.event.type === "error") {
        expect(errorEvent.event.error.code).toBe("ANNOUNCEMENT_PROTOCOL");
        expect(errorEvent.event.error.message).toMatch(/message:ghost/);
      }
      // The surviving valid row is anchored correctly.
      expect(written.find((row) => row.id === "a-ok")?.contextAnchor).toBe(100);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
