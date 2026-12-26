import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import {
  ScriptedProvider,
  assistantAnchors,
  closeTrackedProviders,
  deferred,
  delegationIdOf,
  makeRuntime,
  providers,
  registeredTool,
  userRow,
  toolCatalog,
  worker,
} from "./context-causal-fixture.js";

afterEach(async () => {
  await closeTrackedProviders();
});

describe("steering causal ownership (real loops)", () => {
  it(
    "anchors an in-flight request to the input it was sent with, even when steering lands before the first frame",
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
        // Request 1 is sent (and held before any frame) with only A.
        await provider.whenRequest(1);
        expect(JSON.stringify(provider.requests[0].messages)).not.toContain("steer B");

        runtime.steer({ text: "steer B" }, "turn-main", userRow("b-user-id", "steer B"));
        gate.resolve();
        await promptPromise;

        // The second request proves B was consumed before it was sent.
        expect(provider.requests).toHaveLength(2);
        expect(JSON.stringify(provider.requests[1].messages)).toContain("steer B");
        expect(assistantAnchors(envelopes)).toEqual([
          "message:a-user-id",
          "message:b-user-id",
        ]);
        // The accepted-user echo itself carries no anchor and does not
        // advance the frozen generation.
        const echo = envelopes.find(
          (e) => e.event.type === "message_end" && e.event.message?.id === "b-user-id",
        );
        expect(echo?.contextInputId).toBeUndefined();
        // Every frame of the first generation (start/update/end) keeps A.
        const firstEnd = envelopes.find(
          (e) =>
            e.event.type === "message_end" &&
            e.event.message?.role === "assistant" &&
            e.event.message.content === "old answer",
        );
        expect(firstEnd?.contextInputId).toBe("message:a-user-id");
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "keeps a tool batch on the generation that requested it when steering lands mid-tool",
    async () => {
      const provider = new ScriptedProvider([
        { kind: "tool", name: "Read", args: { path: "target.txt" } },
        { kind: "text", text: "after read" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes);
      try {
        let enteredResolve!: () => void;
        const entered = new Promise<void>((r) => {
          enteredResolve = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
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
              content: [{ type: "text" as const, text: "gated file contents" }],
              details: {},
            };
          }) as AgentTool["execute"],
        });

        const promptPromise = runtime.prompt(
          { text: "read it" },
          "a-user-id",
          "turn-main",
        );
        await entered;
        runtime.steer({ text: "steer B" }, "turn-main", userRow("b-user-id", "steer B"));
        release();
        await promptPromise;

        expect(JSON.stringify(provider.requests[1].messages)).toContain("steer B");
        const toolStart = envelopes.find(
          (e) => e.event.type === "tool_start" && e.event.toolName === "Read",
        );
        const toolEnd = envelopes.find(
          (e) => e.event.type === "tool_end",
        );
        expect(toolStart?.contextInputId).toBe("message:a-user-id");
        expect(toolEnd?.event.type === "tool_end" ? toolEnd.contextInputId : undefined).toBe(
          "message:a-user-id",
        );
        expect(assistantAnchors(envelopes)).toEqual([
          "message:a-user-id",
          "message:b-user-id",
        ]);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "re-freezes on a silent-turn rerun from the consumed set only, then consumes the queued steer",
    async () => {
      const rerunGate = deferred();
      const provider = new ScriptedProvider([
        { kind: "text", text: "" },
        { kind: "text", text: "recovered", gate: rerunGate },
        { kind: "text", text: "after steer" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes);
      try {
        const promptPromise = runtime.prompt(
          { text: "say something" },
          "a-user-id",
          "turn-main",
        );
        // Silent rerun request is prepared and held; steer B is accepted
        // but not yet consumed by any request.
        await provider.whenRequest(2);
        runtime.steer({ text: "steer B" }, "turn-main", userRow("b-user-id", "steer B"));
        rerunGate.resolve();
        await promptPromise;

        expect(JSON.stringify(provider.requests[1].messages)).not.toContain("steer B");
        expect(JSON.stringify(provider.requests[2].messages)).toContain("steer B");
        const settled = envelopes.find(
          (e) =>
            e.event.type === "message_end" &&
            e.event.message?.role === "assistant" &&
            e.event.message.content === "recovered",
        );
        expect(settled?.contextInputId).toBe("message:a-user-id");
        expect(assistantAnchors(envelopes)).toEqual([
          "message:a-user-id",
          "message:b-user-id",
        ]);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "does not invent consumption when the turn is aborted with steering still queued",
    async () => {
      const gate = deferred();
      const provider = new ScriptedProvider([
        { kind: "text", text: "never seen", gate },
        { kind: "text", text: "second turn answer" },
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
        promptPromise.catch(() => {});
        await provider.whenRequest(1);
        runtime.steer({ text: "steer B" }, "turn-main", userRow("b-user-id", "steer B"));
        await runtime.abort();
        await expect(promptPromise).resolves.toEqual({ turnId: "turn-main" });

        expect(
          envelopes.some((e) => e.contextInputId === "message:b-user-id"),
        ).toBe(false);

        // The next prompt re-freezes from real consumption: its own input.
        envelopes.length = 0;
        await runtime.prompt({ text: "second question" }, "c-user-id", "turn-second");
        expect(assistantAnchors(envelopes)).toEqual(["message:c-user-id"]);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "consumes queued child steering as one batch: both steers enter the single next request and its reply anchors to the latest consumed steer",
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
        let enteredResolve!: () => void;
        const entered = new Promise<void>((r) => {
          enteredResolve = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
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
              content: [{ type: "text" as const, text: "gated file contents" }],
              details: {},
            };
          }) as AgentTool["execute"],
        });

        const started = await registeredTool(runtime, "Task").execute("task-1", {
          agent: "worker",
          task: "Read target.txt and report.",
        });
        const delegationId = delegationIdOf(started);
        expect(delegationId).toBeTruthy();
        await entered;

        await registeredTool(runtime, "TaskSteer").execute("steer-1", {
          delegationId,
          message: "first steer",
        });
        await registeredTool(runtime, "TaskSteer").execute("steer-2", {
          delegationId,
          message: "second steer",
        });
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
        // Echoes carry no anchor.
        for (const echo of envelopes.filter(
          (e) =>
            e.parentToolCallId === "task-1" &&
            (e.event as { message?: { role?: string } }).message?.role === "user",
        )) {
          expect(echo.contextInputId).toBeUndefined();
        }

        release();
        const waited = await registeredTool(runtime, "TaskWait").execute("wait-1", {
          delegationIds: [delegationId],
        });
        expect(JSON.stringify(waited.details)).toContain("reply after steers");

        // One subsequent request consumed the whole queue: no third request
        // exists for a second, one-at-a-time steer turn.
        expect(provider.requests).toHaveLength(2);
        // Both steers entered that single request as separate, ordered user
        // messages — each message keeps its own identity, neither is merged
        // into or duplicated by the other's entry.
        const steerEntries = provider.requests[1].messages.flatMap((message, index) => {
          const text = JSON.stringify(message.content);
          return message.role === "user" &&
            (text.includes("first steer") || text.includes("second steer"))
            ? [{ index, text }]
            : [];
        });
        expect(steerEntries).toHaveLength(2);
        expect(steerEntries[0].text).toContain("first steer");
        expect(steerEntries[1].text).toContain("second steer");
        expect(steerEntries[0].index).toBeLessThan(steerEntries[1].index);
        // The batched generation freezes to the latest consumed input: the
        // second steer, whose acceptance order is after the first's.
        expect(assistantAnchors(envelopes, "task-1")).toEqual([
          "tool:task-1",
          `message:${steerEchoIds[1]}`,
        ]);
        // The child's tool batch inherits the first generation's anchor.
        const toolEnd = envelopes.find(
          (e) => e.parentToolCallId === "task-1" && e.event.type === "tool_end",
        );
        expect(toolEnd?.contextInputId).toBe("tool:task-1");
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "keeps TaskWait interrupt and child ownership independent: parent steering does not move the child anchor",
    async () => {
      const parentGate = deferred();
      const provider = new ScriptedProvider([
        // 1: parent asks for Task.
        { kind: "tool", name: "Task", args: { agent: "worker", task: "Read target.txt and report." } },
        // 2: child calls gated Read.
        { kind: "tool", name: "Read", args: { path: "target.txt" } },
        // 3: parent calls TaskWait (defaults to all pending).
        { kind: "tool", name: "TaskWait", args: {} },
        // 4: parent answers the steering interrupt. Gated at the provider so
        // the B generation is provably frozen and sent, but has emitted no
        // frame yet, while the A-sourced Task snapshot is forced to arrive.
        { kind: "text", text: "parent handled steer", gate: parentGate },
        // 5: child finishes after its Read is released.
        { kind: "text", text: "child report" },
        // 6: parent integrates the auto-delivered report.
        { kind: "text", text: "integrated" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes, { subagents: [worker] });
      try {
        let enteredResolve!: () => void;
        const entered = new Promise<void>((r) => {
          enteredResolve = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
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
              content: [{ type: "text" as const, text: "gated file contents" }],
              details: {},
            };
          }) as AgentTool["execute"],
        });

        const promptPromise = runtime.prompt(
          { text: "delegate it" },
          "a-user-id",
          "turn-main",
        );
        promptPromise.catch(() => {});
        // Child is blocked in Read; parent is parked in TaskWait (request 3 sent).
        await entered;
        await provider.whenRequest(3);
        runtime.steer({ text: "parent steer" }, "turn-main", userRow("b-user-id", "parent steer"));
        // Parent consumes the steer on its next request; child untouched.
        await provider.whenRequest(4);
        expect(JSON.stringify(provider.requests[3].messages)).toContain("parent steer");
        release();
        // Deterministic source-lifetime skew: the B request above is sent
        // (prepareRequest has frozen B) but held at the provider with no
        // frame emitted. The child's next turn now publishes an A-sourced
        // Task progress snapshot. A currentFrozen impl stamps it B; the
        // source-map impl stamps A. Release the parent gate only after the
        // snapshot's envelope position is fixed.
        await provider.whenRequest(5);
        // The snapshot must sit in the skew window: after the TaskWait
        // tool_end (the parent's A-era TaskWait generation is over; request
        // 4 above already proved B was consumed into context and sent, so
        // prepareRequest has frozen B) and before any B-anchored parent
        // assistant frame (the B reply is still gated at the provider). An
        // A-era snapshot emitted during the TaskWait generation would not
        // discriminate. Wait for the window's own observable (the snapshot
        // envelope itself) — a condition wait, not a timing guess.
        const isToolSnapshot = (e: AgentEventEnvelope) =>
          !e.parentToolCallId &&
          e.event.type === "message_end" &&
          (e.event as { message?: { role?: string } }).message?.role === "tool";
        const isParentAssistantStart = (e: AgentEventEnvelope) =>
          !e.parentToolCallId &&
          e.event.type === "message_start" &&
          (e.event as { message?: { role?: string } }).message?.role ===
            "assistant";
        const tick = () =>
          new Promise<void>((r) => setImmediate(r));
        const parentAssistantStartIndices = () =>
          envelopes.flatMap((e, i) => (isParentAssistantStart(e) ? [i] : []));
        while (parentAssistantStartIndices().length < 2) {
          await tick();
        }
        const taskWaitStartIndex = parentAssistantStartIndices()[1];
        let taskWaitEndIndex = envelopes.findIndex(
          (e, i) =>
            i > taskWaitStartIndex &&
            !e.parentToolCallId &&
            e.event.type === "tool_end",
        );
        while (taskWaitEndIndex < 0) {
          await tick();
          taskWaitEndIndex = envelopes.findIndex(
            (e, i) =>
              i > taskWaitStartIndex &&
              !e.parentToolCallId &&
              e.event.type === "tool_end",
          );
        }
        let snapshot = envelopes.find(
          (e, i) => i > taskWaitEndIndex && isToolSnapshot(e),
        );
        while (!snapshot) {
          await tick();
          snapshot = envelopes.find(
            (e, i) => i > taskWaitEndIndex && isToolSnapshot(e),
          );
        }
        const snapshotIndex = envelopes.indexOf(snapshot);
        // Discriminating condition: B is frozen (request 4 sent and gated)
        // yet no B-anchored parent assistant frame has been emitted, so a
        // currentFrozen stamp would read B here while the source binding
        // for the Task call must still read A.
        expect(
          envelopes
            .slice(0, snapshotIndex)
            .some(
              (e) =>
                !e.parentToolCallId &&
                e.contextInputId === "message:b-user-id" &&
                e.event.type === "message_start" &&
                (e.event as { message?: { role?: string } }).message
                  ?.role === "assistant",
            ),
        ).toBe(false);
        expect(snapshot.contextInputId).toBe("message:a-user-id");
        parentGate.resolve();
        await promptPromise;

        const taskWaitEnd = envelopes.find(
          (e) => !e.parentToolCallId && e.event.type === "tool_end" && e.contextInputId !== undefined && envelopes.indexOf(e) > 0 && JSON.stringify(e.event).includes("TaskWait") === false,
        );
        void taskWaitEnd;
        // Parent generations: A (Task), A (TaskWait), B (steer reply), B (integration).
        expect(assistantAnchors(envelopes)).toEqual([
          "message:a-user-id",
          "message:a-user-id",
          "message:b-user-id",
          "message:b-user-id",
        ]);
        // The child's only generation stays anchored to its Task row.
        const childAnchors = assistantAnchors(envelopes, "call_1");
        expect(childAnchors.length).toBeGreaterThanOrEqual(1);
        expect(childAnchors.every((a) => a === "tool:call_1")).toBe(true);
        expect(envelopes.some((e) => e.parentToolCallId === "call_1" && e.contextInputId === "message:b-user-id")).toBe(false);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );


  it(
    "anchors a resumed delegate's first request to the new Task call, not the original delegation's Task row",
    async () => {
      // The resume Task call's arguments carry the delegationId minted by
      // the first Task, which only exists at runtime — so step 4's args are
      // written into the shared array once the first TaskWait has returned
      // the id, before the parent generation that emits step 4 starts.
      const steps: Array<
        | { kind: "tool"; name: string; args: unknown }
        | { kind: "text"; text: string }
      > = [
        // 1: parent delegates (call_1).
        { kind: "tool", name: "Task", args: { agent: "worker", task: "Read target.txt and report." } },
        // 2: child answers and settles.
        { kind: "text", text: "child report one" },
        // 3: parent waits for the first delegation.
        { kind: "tool", name: "TaskWait", args: {} },
        // 4: parent resumes it under a NEW Task call (call_4); args filled
        // below with the runtime-minted delegationId.
        { kind: "tool", name: "Task", args: { agent: "worker", task: "Follow up.", resume: "__MINTED__" } },
        // 5: resumed child answers.
        { kind: "text", text: "child report two" },
        // 6: parent waits again.
        { kind: "tool", name: "TaskWait", args: {} },
        // 7: parent integrates.
        { kind: "text", text: "integrated both" },
      ];
      const provider = new ScriptedProvider(steps);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes, { subagents: [worker] });
      try {
        const promptPromise = runtime.prompt(
          { text: "delegate twice" },
          "a-user-id",
          "turn-main",
        );
        promptPromise.catch(() => {});
        // Wait until the first Task tool result is visible on the wire;
        // its details carry the minted delegationId.
        const tick = () => new Promise<void>((r) => setImmediate(r));
        let delegationId: string | undefined;
        while (!delegationId) {
          await tick();
          const taskEnd = envelopes.find(
            (e) =>
              !e.parentToolCallId &&
              e.event.type === "tool_end" &&
              (e.event as { toolCallId?: string }).toolCallId === "call_1",
          );
          const details = (
            taskEnd?.event as {
              result?: { details?: { delegationId?: unknown } };
            }
          )?.result?.details;
          if (typeof details?.delegationId === "string" && details.delegationId) {
            delegationId = details.delegationId;
          }
        }
        expect(delegationId).toBeTruthy();
        (steps[3] as { args: { resume: string } }).args.resume = delegationId!;
        await promptPromise;

        // Request accounting: 1 parent Task, 2 child, 3 parent TaskWait,
        // 4 parent resume-Task (payload names the resumed delegation),
        // 5 resumed child, 6 parent TaskWait, 7 parent integration.
        expect(provider.requests).toHaveLength(7);
        expect(JSON.stringify(provider.requests[3].messages)).toContain(delegationId);
        expect(JSON.stringify(provider.requests[4].messages)).toContain("child report one");
        // The resumed child's generations anchor to the NEW Task row
        // (call_4, minted for the resume call), never the original call_1.
        expect(assistantAnchors(envelopes, "call_1")).toEqual(["tool:call_1"]);
        expect(assistantAnchors(envelopes, "call_4")).toEqual(["tool:call_4"]);
        expect(
          envelopes.some(
            (e) => e.parentToolCallId === "call_4" && e.contextInputId === "tool:call_1",
          ),
        ).toBe(false);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );
});
