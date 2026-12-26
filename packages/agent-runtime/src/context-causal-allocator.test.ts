import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createAnnouncementAllocator,
  sortMessagesByAnnouncementOrder,
  type AgentEventEnvelope,
  type UiMessage,
} from "@pi-desktop/shared";
import {
  ScriptedProvider,
  closeTrackedProviders,
  deferred,
  delegationIdOf,
  makeRuntime,
  providers,
  registeredTool,
  toolCatalog,
  userRow,
  worker,
} from "./context-causal-fixture.js";

/**
 * The runtime's causal anchors consumed by the real shared announcement
 * allocator: envelopes from a real DesktopAgentRuntime loop are attached by
 * `createAnnouncementAllocator` untouched, and the final projection is the
 * allocator-sorted row order. This fails on an implementation whose
 * envelopes carry no `contextInputId` (every row would take the legacy
 * arrival path and the steer reply would not sort behind its input row
 * relative to the generation that answered it).
 */

afterEach(async () => {
  await closeTrackedProviders();
});

function projectedAssistantOrder(
  envelopes: AgentEventEnvelope[],
  parentToolCallId?: string,
  // Durable rows the host stamps before any runtime envelope attaches
  // (the accepted prompt row, the parent Task row): their identities are
  // what the runtime's anchors resolve against.
  prestamped: UiMessage[] = [],
): Array<{ id: string; content: string }> {
  const allocator = createAnnouncementAllocator();
  allocator.seed("session-causal", 1);
  for (const row of prestamped) allocator.stampMessage("session-causal", row);
  const rows: UiMessage[] = [];
  const contextInputIdByRowId = new Map<string, string | undefined>();
  for (const envelope of envelopes) {
    const stamped = allocator.attach(envelope);
    if (
      stamped.event.type === "message_end" &&
      stamped.event.message.role === "assistant" &&
      (parentToolCallId === undefined
        ? !stamped.parentToolCallId
        : stamped.parentToolCallId === parentToolCallId)
    ) {
      const message = stamped.event.message;
      const existingIndex = rows.findIndex((row) => row.id === message.id);
      if (existingIndex < 0) {
        rows.push(message);
        contextInputIdByRowId.set(message.id, stamped.contextInputId);
        continue;
      }
      // A repeated id is only the response-finality promotion of the
      // birth row (see response-finality.test.ts): the same row,
      // re-announced at the real end with byte-identical content and
      // stamps, only `responseFinality` flipping non_final -> final.
      // The host consumes it by replacing that row in place
      // (projectMessageEnd/upsertLiveSessionMessage), so it must keep
      // the birth row's slot, id, context anchor, and announceOrder.
      // Any other repeat fails here instead of being deduped away.
      const birth = rows[existingIndex];
      if (!birth) throw new Error(`missing birth row for repeated id ${message.id}`);
      expect(birth.responseFinality).toBe("non_final");
      expect(message.responseFinality).toBe("final");
      expect(stamped.contextInputId).toBe(contextInputIdByRowId.get(message.id));
      expect(message).toEqual({ ...birth, responseFinality: "final" });
      expect(message.contextAnchor).toBe(birth.contextAnchor);
      expect(message.announceOrder).toBe(birth.announceOrder);
      rows[existingIndex] = message;
    }
  }
  return sortMessagesByAnnouncementOrder(rows).map((row) => ({
    id: row.id,
    content: row.content,
  }));
}

describe("causal anchors through the shared allocator (real loops)", () => {
  it(
    "projects a first-frame steer reply behind its own input row only",
    async () => {
      const gate = deferred();
      const provider = new ScriptedProvider([
        { kind: "text", text: "old answer", gate },
        { kind: "text", text: "new answer" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes);
      try {
        const promptPromise = runtime.prompt(
          { text: "first question" },
          "a-user-id",
          "turn-main",
        );
        await provider.whenRequest(1);
        runtime.steer({ text: "steer B" }, "turn-main", userRow("b-user-id", "steer B"));
        gate.resolve();
        await promptPromise;

        // Consumption proof from the wire, not from reply wording.
        expect(JSON.stringify(provider.requests[1].messages)).toContain("steer B");
        // Wire frames: the old generation's birth, the new generation's
        // birth, then the new row's finality promotion -- a second
        // message_end for the same id carrying the identical row except
        // responseFinality (response-finality.test.ts), anchored to the
        // same input. The old row carries no promotion frame: only the
        // trailing candidate at the real end is promoted. Counted
        // explicitly here, not deduped:
        // the projected order below must still collapse to the two
        // birth rows, in birth order, with the promotion in the new
        // row's original slot.
        const assistantFrames = envelopes.flatMap((e) =>
          !e.parentToolCallId &&
          e.event.type === "message_end" &&
          e.event.message?.role === "assistant"
            ? [
                {
                  id: e.event.message.id,
                  content: e.event.message.content,
                  responseFinality: e.event.message.responseFinality,
                  contextInputId: e.contextInputId,
                },
              ]
            : [],
        );
        expect(assistantFrames.map((f) => f.content)).toEqual([
          "old answer",
          "new answer",
          "new answer",
        ]);
        expect(assistantFrames.map((f) => f.contextInputId)).toEqual([
          "message:a-user-id",
          "message:b-user-id",
          "message:b-user-id",
        ]);
        expect(assistantFrames[0]?.responseFinality).toBe("non_final");
        expect(assistantFrames[1]?.responseFinality).toBe("non_final");
        expect(assistantFrames[2]?.id).toBe(assistantFrames[1]?.id);
        expect(assistantFrames[2]).toEqual({
          ...assistantFrames[1]!,
          responseFinality: "final",
        });
        const projected = projectedAssistantOrder(envelopes, undefined, [
          userRow("a-user-id", "first question"),
          userRow("b-user-id", "steer B"),
        ]);
        expect(projected.map((r) => r.content)).toEqual(["old answer", "new answer"]);
        // The first generation resolved its anchor to A's stamp; the second
        // generation's rows carry B's coordinate as their context anchor.
        const stampedRows = envelopes
          .filter(
            (e) =>
              !e.parentToolCallId &&
              e.event.type === "message_end" &&
              e.event.message?.role === "assistant",
          )
          .map((e) => e.contextInputId);
        // The third entry is the new row's promotion frame (asserted
        // above): same id, same B anchor, in the birth row's slot.
        expect(stampedRows).toEqual([
          "message:a-user-id",
          "message:b-user-id",
          "message:b-user-id",
        ]);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "projects both batched child steers behind the single generation that consumed them",
    async () => {
      const provider = new ScriptedProvider([
        { kind: "tool", name: "Read", args: { path: "target.txt" } },
        { kind: "text", text: "reply after steers" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes, { subagents: [worker] });
      try {
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        let enteredResolve!: () => void;
        const entered = new Promise<void>((r) => {
          enteredResolve = r;
        });
        const catalog = toolCatalog(runtime);
        const read = catalog.get("Read");
        if (!read) throw new Error("Read is not in the tool catalog");
        catalog.set("Read", {
          ...read,
          execute: (async () => {
            enteredResolve();
            await gate;
            return {
              content: [{ type: "text" as const, text: "contents" }],
              details: {},
            };
          }) as AgentTool["execute"],
        });

        const started = await registeredTool(runtime, "Task").execute("task-1", {
          agent: "worker",
          task: "Read target.txt and report.",
        });
        const delegationId = delegationIdOf(started);
        if (!delegationId) throw new Error("Task did not return a delegationId");
        await entered;
        await registeredTool(runtime, "TaskSteer").execute("steer-1", {
          delegationId,
          message: "first steer",
        });
        await registeredTool(runtime, "TaskSteer").execute("steer-2", {
          delegationId,
          message: "second steer",
        });
        release();
        await registeredTool(runtime, "TaskWait").execute("wait-1", {
          delegationIds: [delegationId],
        });

        // Both queued steers entered the single subsequent request.
        expect(provider.requests).toHaveLength(2);
        expect(JSON.stringify(provider.requests[1].messages)).toContain("first steer");
        expect(JSON.stringify(provider.requests[1].messages)).toContain("second steer");
        const steerEchoIds = envelopes
          .filter(
            (e) =>
              e.parentToolCallId === "task-1" &&
              e.event.type === "message_end" &&
              e.event.message?.role === "user",
          )
          .map((e) => (e.event.type === "message_end" ? e.event.message.id : ""));
        expect(steerEchoIds).toHaveLength(2);
        expect(new Set(steerEchoIds).size).toBe(2);

        const projected = projectedAssistantOrder(envelopes, "task-1", [
          userRow("a-user-id", "delegate the read"),
          {
            id: "task-1",
            role: "tool",
            content: "{}",
            createdAt: new Date().toISOString(),
            status: "complete",
            toolCallId: "task-1",
            toolName: "Task",
          },
        ]);
        // The first child generation is the tool-call-only row; the single
        // batched steer reply follows behind both inputs that produced it.
        expect(projected.map((r) => r.content)).toEqual([
          "",
          "reply after steers",
        ]);
        const childAnchors = envelopes
          .filter(
            (e) =>
              e.parentToolCallId === "task-1" &&
              e.event.type === "message_end" &&
              e.event.message?.role === "assistant",
          )
          .map((e) => e.contextInputId);
        // The batched generation anchors to the latest consumed steer (the
        // second echo), so it sorts behind both steer rows in acceptance
        // order while each echo keeps its own distinct identity.
        expect(childAnchors).toEqual([
          "tool:task-1",
          `message:${steerEchoIds[1]}`,
        ]);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );
});
