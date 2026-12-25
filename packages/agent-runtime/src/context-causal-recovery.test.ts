import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import {
  ScriptedProvider,
  assistantAnchors,
  closeTrackedProviders,
  deferred,
  makeRuntime,
  pendingSteeringCount,
  providers,
  runtimeAgent,
  toolCatalog,
  userRow,
} from "./context-causal-fixture.js";

/**
 * Source-generation tool anchors and history recovery seeding, through the
 * real loops: a late tool frame inherits the generation that named the
 * call, and a restarted runtime recovers its anchor from the last
 * persistent user row already in its model context.
 */

afterEach(async () => {
  await closeTrackedProviders();
});

describe("tool source anchors and recovery seed (real loops)", () => {
  it(
    "keeps a late tool_end on its source generation after a newer input is consumed and frozen",
    async () => {
      const provider = new ScriptedProvider([
        { kind: "tool", name: "Read", args: { path: "target.txt" } },
        { kind: "text", text: "after read" },
        { kind: "text", text: "final answer" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes);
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
        const promptPromise = runtime.prompt(
          { text: "read it" },
          "a-user-id",
          "turn-main",
        );
        promptPromise.catch(() => {});
        await entered;
        // The steer is accepted while the Read from generation A is in
        // flight; it is consumed only after that tool batch completes.
        runtime.steer({ text: "steer B" }, "turn-main", userRow("b-user-id", "steer B"));
        release();
        await promptPromise;

        expect(JSON.stringify(provider.requests[1].messages)).toContain("steer B");
        const toolEnd = envelopes.find(
          (e) => !e.parentToolCallId && e.event.type === "tool_end",
        );
        // Source generation A, never the anchor frozen for a later request.
        expect(toolEnd?.contextInputId).toBe("message:a-user-id");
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
    "anchors the internal continuation after abort-retained steering to the retained steer",
    async () => {
      // Gate the first provider request before its first frame: steering
      // accepted now can only be admitted by retainPendingSteering when the
      // abort ends the run — the loop never gets another poll to deliver it.
      const requestGate = deferred();
      const provider = new ScriptedProvider([
        { kind: "tool", name: "Read", args: { path: "target.txt" }, gate: requestGate },
        { kind: "text", text: "after abort answer" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const runtime = makeRuntime(provider, envelopes);
      try {
        const promptPromise = runtime.prompt(
          { text: "read it" },
          "a-user-id",
          "turn-main",
        );
        promptPromise.catch(() => {});
        await provider.whenRequest(1);
        // B is accepted while A's Read is in flight and never delivered by
        // the loop: the abort below ends the run with B still pending.
        runtime.steer({ text: "steer B retained" }, "turn-main", userRow("b-user-id", "steer B retained"));
        expect(JSON.stringify(provider.requests[0].messages)).not.toContain("steer B retained");
        await runtime.abort();
        await promptPromise.catch(() => {});
        requestGate.resolve();
        // The abort run retained B into the model context (the real
        // retainPendingSteering admission), not the steering queue.
        expect(pendingSteeringCount(runtime)).toBe(0);
        // The retained steer left pi's queue entirely: nothing is left
        // for a later loop pass to deliver or re-send.
        expect(runtimeAgent(runtime).peekQueuedMessages()).toEqual([]);
        expect(runtimeAgent(runtime).hasQueuedMessages()).toBe(false);
        // Internal continuation (the heartbeat/resume path prompts the
        // agent directly; no new registered input) must send B in context
        // and anchor its generation to B, the latest input actually in
        // context — not back to A.
        await runtimeAgent(runtime).prompt("internal continuation");
        expect(provider.requests).toHaveLength(2);
        expect(JSON.stringify(provider.requests[1].messages)).toContain("steer B retained");
        // Retained exactly once: not duplicated into the continuation's
        // context, and a third drive still carries it exactly once (the
        // abort run never re-sends it).
        const occurrences = (requestIndex: number) =>
          JSON.stringify(provider.requests[requestIndex]!.messages)
            .split("steer B retained").length - 1;
        expect(occurrences(1)).toBe(1);
        await runtimeAgent(runtime).prompt("internal continuation again");
        expect(provider.requests).toHaveLength(3);
        expect(occurrences(2)).toBe(1);
        expect(assistantAnchors(envelopes)).toEqual([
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
    "a steer accepted during the delegation-resume wait is retained exactly once when the cancelled run settles",
    async () => {
      // Real prompt boundary, real delegation: request 1 delegates to a
      // gated child, the parent settles into resumeAfterDelegations'
      // wait, and a user steer lands mid-wait — accepted (wake fired)
      // but never delivered (the child never reports). The same-tick
      // abort then settles the run through the cancelled exit, which
      // has no retain of its own: the prompt's finally must retain
      // the run's still-unconfirmed steer into history exactly once
      // instead of clearing it into loss.
      const childGate = deferred();
      const provider = new ScriptedProvider([
        { kind: "tool", name: "Task", args: { agent: "explorer", task: "Find it." } },
        { kind: "text", text: "child report", gate: childGate },
        { kind: "text", text: "after abort answer" },
        { kind: "text", text: "after abort answer again" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const explorer = {
        id: "explorer",
        name: "explorer",
        description: "Search.",
        tools: [],
        prompt: "Report.",
        scope: "builtin" as const,
      };
      const runtime = makeRuntime(provider, envelopes, { subagents: [explorer] });
      try {
        const promptPromise = runtime.prompt(
          { text: "delegate it" },
          "a-user-id",
          "turn-main",
        );
        promptPromise.catch(() => {});
        // The child is gated inside its first request and the parent
        // is parked in the delegation-resume wait for its report.
        await provider.whenRequest(2);
        await vi.waitFor(() =>
          expect(runtime.getStatus().activity?.phase).toBe("waiting-subagents"),
        );
        // Accepted mid-wait: queued in pi + registered pending. The
        // same-tick abort cancels the wait before its release can
        // deliver the steer, so the run settles with it unconfirmed.
        runtime.steer(
          { text: "steer during wait retained" },
          "turn-main",
          userRow("b-user-id", "steer during wait retained"),
        );
        expect(pendingSteeringCount(runtime)).toBe(1);
        await runtime.abort();
        await promptPromise.catch(() => {});
        childGate.resolve();
        // Settlement retained the steer: pending cleared through
        // retention, pi queue empty, exactly once in the next
        // request, still exactly once on a further drive (no resend).
        expect(pendingSteeringCount(runtime)).toBe(0);
        expect(runtimeAgent(runtime).peekQueuedMessages()).toEqual([]);
        expect(runtimeAgent(runtime).hasQueuedMessages()).toBe(false);
        const occurrences = (requestIndex: number) =>
          JSON.stringify(provider.requests[requestIndex]!.messages)
            .split("steer during wait retained").length - 1;
        await runtimeAgent(runtime).prompt("internal continuation");
        // Every request after settlement carries the retained steer
        // exactly once in history — the settling run's own requests
        // never saw it.
        expect(provider.requests.length).toBeGreaterThan(2);
        expect(occurrences(provider.requests.length - 1)).toBe(1);
        await runtimeAgent(runtime).prompt("internal continuation again");
        expect(occurrences(provider.requests.length - 1)).toBe(1);
        expect(assistantAnchors(envelopes)).toEqual([
          "message:a-user-id",
          "message:a-user-id",
          "message:b-user-id",
          "message:b-user-id",
        ]);
      } finally {
        childGate.resolve();
        await runtime.dispose();
      }
    },
    30_000,
  );

  it(
    "recovers the anchor from the last persistent user row already in context",
    async () => {
      const provider = new ScriptedProvider([
        { kind: "text", text: "recovered answer" },
      ]);
      providers.push(provider);
      await provider.listen();
      const envelopes: AgentEventEnvelope[] = [];
      const history = [
        userRow("old-1", "first old question"),
        {
          id: "old-assistant",
          role: "assistant" as const,
          content: "old answer",
          createdAt: new Date().toISOString(),
          status: "complete" as const,
          modelId: "fixture-model",
          providerId: "fixture",
        },
        userRow("old-2", "second old question"),
      ];
      const runtime = makeRuntime(provider, envelopes, { history });
      try {
        // An internal continuation prompt (the heartbeat/resume path calls
        // `agent.prompt` directly) registers no new input, so the recovered
        // seed — the last persistent user row in context — anchors it.
        await runtimeAgent(runtime).prompt("internal continuation");
        expect(assistantAnchors(envelopes)).toEqual(["message:old-2"]);
        // A fresh accepted prompt supersedes the seed with its own identity.
        await runtime.prompt({ text: "continue please" }, "c-user-id", "turn-second");
        expect(assistantAnchors(envelopes)).toEqual([
          "message:old-2",
          "message:c-user-id",
        ]);
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );
});
