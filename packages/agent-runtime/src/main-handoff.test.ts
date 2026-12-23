import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionThinkingLevel } from "@pi-desktop/shared";
import {
  assistantMessage,
  createHarness,
  handoffCheckpoints,
  handoffReply,
  installedTokens,
  providerWithWindow,
  textReply,
} from "./main-handoff-test-fixture.js";

describe("main-agent self-handoff (MainHandoff)", () => {
  it("asks at the threshold, parks the submission, and installs system + message-flow projection + latest injection + tail on the same run", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await h.runtime.prompt("continue please", "u-live-1", "turn-1");
    expect(h.requests.length).toBeGreaterThanOrEqual(2);
    // First request carried the transient ask and the tool declaration
    // (the fake stream sees tools as declarations on the system message).
    expect(h.requests[0]!.texts.join("\n")).toContain("[Context handoff required]");
    expect(h.requests[0]!.texts.join("\n")).toContain("system-tools:");
    expect(h.requests[0]!.texts.join("\n")).toContain("MainHandoff");
    // Continuation request: injection present, progress text dropped by message flow.
    const second = h.requests[1]!.texts.join("\n");
    expect(second).toContain("HANDOFF PROSE ONE");
    expect(second).toContain("[main-session handoff");
    expect(second).not.toContain("Let me check the workspace first.");
    // Durable: one handoff checkpoint, prose landed on the assistant row, no user row carries it.
    const checkpoints = handoffCheckpoints(h);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.details).toMatchObject({
      strategy: "task_flow",
      rebuildMode: "message_flow",
      // Exact metadata: generation identity only, no injection body copy —
      // the retained tail is the body's sole authority.
      mainHandoff: { version: 1, generation: 1 },
    });
    expect(
      (checkpoints[0]!.details as { mainHandoff?: unknown }).mainHandoff,
    ).toEqual({ version: 1, generation: 1 });
    const amended = h.messages.filter((m) => m.content.includes("HANDOFF PROSE ONE"));
    expect(amended.length).toBeGreaterThanOrEqual(1);
    expect(amended.every((m) => m.role === "assistant")).toBe(true);
    expect(
      h.appendedMessages.some(
        (m) => m.role === "user" && m.content.includes("HANDOFF PROSE ONE"),
      ),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("exposes agent_end exactly once, after the handoff continuation resolves", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await h.runtime.prompt("continue please", "u-live-1", "turn-1");
    await h.runtime.dispose();
    const types = h.events.map(
      (e) => (e as { event?: { type?: string } }).event?.type,
    );
    expect(types.filter((t) => t === "agent_end")).toHaveLength(1);
    expect(types.at(-1)).toBe("agent_end");
  });

  it("does not ask one token below the threshold and never when off (tool absent)", async () => {
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();

    const below = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: tokens + 4096 },
      replies: [textReply("plain answer")],
    });
    await below.runtime.prompt("hi", "u-below", "turn-below");
    // One request below the threshold; the follow-up turn is the ordinary
    // second request a tool-free answer may still make — assert on asks and
    // checkpoints, plus that no second prompt cycle happened beyond it.
    expect(below.requests.length).toBeGreaterThanOrEqual(1);
    expect(below.requests[0]!.texts.join("\n")).not.toContain("[Context handoff required]");
    expect(handoffCheckpoints(below)).toHaveLength(0);
    await below.runtime.dispose();

    const off = createHarness({ replies: [textReply("plain answer")] });
    const r = off.runtime as unknown as { declaredTools: () => Array<{ name: string }> };
    expect(r.declaredTools().map((t) => t.name)).not.toContain("MainHandoff");
    await off.runtime.dispose();
  });

  it("fires at exactly the token threshold (equality)", async () => {
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();

    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: Math.max(1, tokens - 4096) },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await h.runtime.prompt("continue please", "u-eq", "turn-eq");
    expect(h.requests[0]!.texts.join("\n")).toContain("[Context handoff required]");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await h.runtime.dispose();
  });

  it("percent denominator is the full active model window: 60% of 1M does not fire at a small context, 50% of a fitted window does", async () => {
    const big = createHarness({
      provider: providerWithWindow(1_000_000),
      mainSelfHandoff: { kind: "context-percent", value: 60 },
      replies: [textReply("plain answer")],
    });
    await big.runtime.prompt("hi", "u-big", "turn-big");
    expect(big.requests[0]!.texts.join("\n")).not.toContain("[Context handoff required]");
    expect(handoffCheckpoints(big)).toHaveLength(0);
    await big.runtime.dispose();

    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    const fitted = createHarness({
      provider: providerWithWindow(tokens * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await fitted.runtime.prompt("continue please", "u-fit", "turn-fit");
    expect(fitted.requests[0]!.texts.join("\n")).toContain("[Context handoff required]");
    expect(handoffCheckpoints(fitted)).toHaveLength(1);
    await fitted.runtime.dispose();
  });

  it("rejects an unrequested submission, an invalid one, and a duplicate", async () => {
    const rogue = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000_000 },
      replies: [
        handoffReply("call-r1", "sneaky prose", "sneaky prose"),
        textReply("plain answer"),
      ],
    });
    await rogue.runtime.prompt("hi", "u-rogue", "turn-rogue");
    expect(handoffCheckpoints(rogue)).toHaveLength(0);
    const rogueSecond = rogue.requests[1]!.texts.join("\n");
    expect(rogueSecond).toContain("No handoff was requested");
    await rogue.runtime.dispose();

    const dup = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        assistantMessage({
          content: [
            { type: "toolCall", id: "call-bad", name: "MainHandoff", arguments: { handoff: "" } },
          ],
          stopReason: "toolUse",
        }),
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        handoffReply("call-h2", "HANDOFF PROSE TWO", "HANDOFF PROSE TWO"),
        textReply("continued answer"),
      ],
    });
    await dup.runtime.prompt("continue please", "u-dup", "turn-dup");
    const checkpoints = handoffCheckpoints(dup);
    expect(checkpoints).toHaveLength(1);
    const tail = JSON.stringify(checkpoints[0]!.retainedTail ?? []);
    expect(tail).toContain("HANDOFF PROSE ONE");
    expect(tail).not.toContain("HANDOFF PROSE TWO");
    await dup.runtime.dispose();
  });

  it("a failed checkpoint write fails soft: the run continues on the old context and a later boundary installs", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("survived failure"),
        handoffReply("call-h2", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("installed eventually"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    await h.runtime.prompt("continue please", "u-f1", "turn-f1");
    expect(handoffCheckpoints(h)).toHaveLength(0);
    h.failHandoffCheckpoint.current = false;
    await h.runtime.prompt("again please", "u-f2", "turn-f2");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await h.runtime.dispose();
  });

  it("an explicit abort after a soft-failed install discards the parked submission: no silent install or auto-continue after cancellation", async () => {
    // The checkpoint write stays down for the whole first run, so the
    // valid submission's install soft-fails at both the in-turn and the
    // terminal boundary. The user then aborts. Cancellation is
    // deliberate: the parked submission must be discarded with the run —
    // the next prompt must NOT silently install it or auto-continue on a
    // rebuilt context the user never asked for. Raw history is untouched
    // (no checkpoint, no injection row); the submitted prose stays an
    // ordinary assistant row, exactly as the model wrote it.
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("plain next answer"),
        textReply("after abort prompt"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    await h.runtime.prompt("continue please", "u-ab1", "turn-ab1");
    expect(handoffCheckpoints(h)).toHaveLength(0);
    const requestsBeforeAbort = h.requests.length;
    await h.runtime.abort();
    h.failHandoffCheckpoint.current = false;
    await h.runtime.prompt("again please", "u-ab2", "turn-ab2");
    // No checkpoint was installed by the post-abort prompt, no request
    // after the abort carries the framed injection, and abort did not
    // consume the bounded ask budget: over threshold a FRESH ask may
    // legitimately park on the new prompt (model declines it with the
    // plain text reply, ending that run normally) — what cancellation
    // forbids is installing or continuing on the CANCELLED submission.
    expect(handoffCheckpoints(h)).toHaveLength(0);
    const afterAbortTexts = h.requests
      .slice(requestsBeforeAbort)
      .map((r) => r.texts.join("\n"));
    expect(afterAbortTexts.some((t) => t.includes("[main-session handoff"))).toBe(false);
    const afterAbort = h.requests.at(-1)!.texts.join("\n");
    expect(afterAbort).not.toContain("[main-session handoff");
    // The durable install predating the abort is unaffected; here there
    // was none, and the raw rows carry prose only, never a user handoff.
    expect(
      h.messages.some(
        (m) => m.role === "user" && m.content.includes("HANDOFF PROSE ONE"),
      ),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("a parked submission whose install soft-failed installs at the terminal boundary of the same run and continues on the rebuilt context", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("plain next answer"),
        textReply("continued on rebuilt context"),
      ],
    });
    // The checkpoint write fails only ONCE: the first install attempt at
    // the in-turn boundary after the submission soft-fails; the terminal
    // boundary retry of the SAME run must succeed, and the run must
    // continue once on the rebuilt context before agent_end is exposed.
    const realCall = (h.runtime as unknown as { host: { call: (m: string, p: Record<string, unknown>) => Promise<unknown> } }).host.call;
    let failuresLeft = 1;
    (h.runtime as unknown as { host: { call: typeof realCall } }).host.call = async (method, params) => {
      const details = (params.compaction as { details?: { mainHandoff?: unknown } } | undefined)?.details;
      if (method === "session.appendCompaction" && details?.mainHandoff && failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("host down");
      }
      return realCall(method, params);
    };
    await h.runtime.prompt("continue please", "u-term-1", "turn-term-1");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    expect(h.requests.length).toBe(3);
    const continued = h.requests[2]!.texts.join("\n");
    expect(continued).toContain("[main-session handoff");
    expect(continued).toContain("HANDOFF PROSE ONE");
    expect(continued).not.toContain("[Context handoff required]");
    const types = h.events.map(
      (e) => (e as { event?: { type?: string } }).event?.type,
    );
    expect(types.filter((t) => t === "agent_end")).toHaveLength(1);
    expect(types.at(-1)).toBe("agent_end");
    await h.runtime.dispose();
  });

  it("survives restart: a fresh runtime replays latest injection plus post-boundary raw tail", async () => {
    const first = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await first.runtime.prompt("continue please", "u-r1", "turn-r1");
    expect(handoffCheckpoints(first)).toHaveLength(1);
    await first.runtime.dispose();

    const second = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000_000 },
      messages: first.messages,
      compactions: first.compactions,
      replies: [textReply("after restart")],
    });
    await second.runtime.prompt("what next", "u-r2", "turn-r2");
    const texts = second.requests[0]!.texts.join("\n");
    expect(texts).toContain("HANDOFF PROSE ONE");
    expect(texts).toContain("continued answer");
    await second.runtime.dispose();
  });

  it("installs ten deterministic handoffs, latest only each time", async () => {
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const installed = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    // Threshold sits between the installed occupancy (system + tools +
    // projection) and the occupancy after one large tool result, so each
    // rollover genuinely drops below it — the no-progress safeguard only
    // fires when a rollover cannot. The large result is tool traffic the
    // message-flow projection drops, which is exactly the growth a real
    // long session accumulates.
    const replies: AssistantMessage[] = [];
    for (let i = 1; i <= 10; i += 1) {
      replies.push(
        assistantMessage({
          content: [
            { type: "text", text: `progress ${i} ${"p".repeat(24_000)}` },
            {
              type: "toolCall",
              id: `call-bash-${i}`,
              name: "Bash",
              arguments: { command: "true" },
            },
          ],
          stopReason: "toolUse",
        }),
      );
      replies.push(handoffReply(`call-h${i}`, `HANDOFF PROSE ${i}`, `HANDOFF PROSE ${i}`));
      replies.push(textReply(`answer ${i}`));
    }
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: installed + 1_500 },
      replies,
    });
    for (let i = 1; i <= 10; i += 1) {
      await h.runtime.prompt(`step ${i}`, `u-ten-${i}`, `turn-ten-${i}`);
    }
    const checkpoints = handoffCheckpoints(h);
    expect(checkpoints).toHaveLength(10);
    const generations = checkpoints.map(
      (c) => (c.details as { mainHandoff?: { generation?: number } }).mainHandoff?.generation,
    );
    expect(generations).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const lastTail = JSON.stringify(checkpoints.at(-1)!.retainedTail ?? []);
    expect(lastTail).toContain("HANDOFF PROSE 10");
    expect(lastTail).not.toContain("HANDOFF PROSE 9");
    await h.runtime.dispose();
  });

  it("a manual task-flow rebuild after install keeps the prose generically, with no MainHandoff flag", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await h.runtime.prompt("continue please", "u-m1", "turn-m1");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await h.runtime.requestTaskFlowRebuild("task_flow");
    const manual = h.compactions.at(-1)!;
    expect(manual.details).toMatchObject({ strategy: "task_flow", rebuildMode: "task_flow" });
    const tail = JSON.stringify(manual.retainedTail ?? []);
    expect(tail).toContain("HANDOFF PROSE ONE");
    // No tool-name flagging in the projector: the only "MainHandoff"
    // occurrences are the generic historical record of the call itself
    // (tool=MainHandoff, like tool=Bash), never a name-based preserve rule.
    expect(tail).not.toContain("[call MainHandoff]");
    expect(tail).not.toContain("\"preserve\":");
    expect(tail).not.toContain("mainHandoff");
    await h.runtime.dispose();
  });

  it("a declined ask does not stay answerable into the next prompt: unasked submission rejected, crossed threshold re-asks", async () => {
    // Isolate "unasked": percent kind over a fitted window fires in
    // prompt 1; between prompts the adopted model becomes a 1M window, so
    // prompt 2 is far below the percent threshold and no ask is legitimately
    // outstanding. The declined ask's flag must not survive the prompt
    // reset — a spontaneous submission is refused.
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    const h = createHarness({
      provider: providerWithWindow(tokens * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      replies: [
        textReply("declined, plain answer"),
        // The bounded continuation request of prompt 1.
        textReply("declined again"),
        handoffReply("call-spont", "SPONTANEOUS PROSE", "SPONTANEOUS PROSE"),
        textReply("plain answer two"),
      ],
    });
    await h.runtime.prompt("continue please", "u-decline-1", "turn-decline-1");
    expect(h.requests[0]!.texts.join("\n")).toContain("[Context handoff required]");
    const runtime = h.runtime as unknown as {
      model: { contextWindow: number };
      agent: { state: { model: { contextWindow: number } } };
    };
    runtime.model = { ...runtime.model, contextWindow: 1_000_000 };
    runtime.agent.state.model = runtime.model;
    const before = h.requests.length;
    await h.runtime.prompt("again please", "u-decline-2", "turn-decline-2");
    const secondPrompt = h.requests.slice(before).map((r) => r.texts.join("\n")).join("\n");
    expect(secondPrompt).not.toContain("[Context handoff required]");
    expect(secondPrompt).toContain("No handoff was requested");
    expect(handoffCheckpoints(h)).toHaveLength(0);
    await h.runtime.dispose();

    // Control: threshold still crossed in both prompts (tokens kind,
    // unchanged model). The decline is charged once; prompt 2 re-issues
    // the ask and a submission under it installs normally.
    const control = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [
        textReply("declined one"),
        handoffReply("call-h1", "HANDOFF PROSE ONE", "HANDOFF PROSE ONE"),
        textReply("continued answer"),
      ],
    });
    await control.runtime.prompt("continue please", "u-ctl-1", "turn-ctl-1");
    await control.runtime.prompt("again please", "u-ctl-2", "turn-ctl-2");
    const asks = control.requests.filter((r) =>
      r.texts.join("\n").includes("[Context handoff required]"),
    );
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(handoffCheckpoints(control)).toHaveLength(1);
    const ctlState = (control.runtime as unknown as { mainHandoffState: { requested: boolean } }).mainHandoffState;
    expect(ctlState.requested).toBe(false);
    await control.runtime.dispose();
  });

  it("a parked ask is revalidated against the adopted model window at the next request boundary", async () => {
    // Percent setting over a fitted small window: the ask is scheduled
    // under threshold = 25% of that window. Mid-turn, a steer adopts a
    // 1M-window binding; at the next request boundary the resolved
    // threshold jumps far above occupancy, so the parked ask is stale and
    // must be dropped (charged, not answered) — a submission against it
    // is refused as unrequested. Same prompt, no reset involved: this
    // isolates the within-run revalidation from the prompt-boundary one.
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    let steered = false;
    const h = createHarness({
      provider: providerWithWindow(tokens * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      onAsk: (runtime) => {
        if (steered) return;
        steered = true;
        const turnId = (runtime as unknown as { turnId: string }).turnId;
        runtime.steer(
          { text: "switch to the big-window model" },
          turnId,
          {
            id: "u-steer-switch",
            role: "user",
            content: "switch to the big-window model",
            createdAt: new Date().toISOString(),
            status: "complete",
          },
          {
            provider: providerWithWindow(1_000_000),
            thinkingLevel: "medium" as SessionThinkingLevel,
          },
        );
      },
      replies: [
        // Request 1 carries the ask under the small window; decline.
        textReply("ignore the ask"),
        // Request 2 runs under the adopted 1M model: the stale ask must
        // not ride it, so this spontaneous call is unrequested.
        handoffReply("call-stale", "STALE PROSE", "STALE PROSE"),
        textReply("plain after switch"),
      ],
    });
    await h.runtime.prompt("continue please", "u-win-1", "turn-win-1");
    expect(steered).toBe(true);
    expect(h.requests[0]!.texts.join("\n")).toContain("[Context handoff required]");
    const later = h.requests.slice(1).map((r) => r.texts.join("\n")).join("\n");
    expect(later).toContain("No handoff was requested");
    expect(h.requests.slice(1).some((r) => r.texts.join("\n").includes("[Context handoff required]"))).toBe(false);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    await h.runtime.dispose();
  });
});
