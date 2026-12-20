import { afterEach, describe, expect, it } from "vitest";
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
        // Internal continuation (the heartbeat/resume path prompts the
        // agent directly; no new registered input) must send B in context
        // and anchor its generation to B, the latest input actually in
        // context — not back to A.
        await runtimeAgent(runtime).prompt("internal continuation");
        expect(provider.requests).toHaveLength(2);
        expect(JSON.stringify(provider.requests[1].messages)).toContain("steer B retained");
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
