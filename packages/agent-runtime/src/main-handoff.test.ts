import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  assistantMessage,
  createHarness,
  deferred,
  errorReply,
  handoffCheckpoints,
  installedTokens,
  providerWithWindow,
  textReply,
} from "./main-handoff-test-fixture.js";

/**
 * Runtime-owned main handoff (ADR 0357): at a safe boundary the runtime
 * sends ONE isolated no-tool summary on its current model and installs it
 * durable-first as system + message-flow projection + latest injection +
 * tail. No MainHandoff tool is ever declared; conversational requests
 * never carry an ask. The scripted `completeSimple` in the fixture stands
 * in for the summary transport and records every send.
 */

function usageEventCount(h: ReturnType<typeof createHarness>): number {
  return h.events.filter(
    (e) => (e as { event?: { type?: string } }).event?.type === "usage",
  ).length;
}

describe("main-agent runtime-owned handoff", () => {
  it("sends one isolated no-tool summary before the first request and installs system + message-flow projection + latest injection + tail on the same run", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h.runtime.prompt("continue please", "u-live-1", "turn-1");

    // Exactly one isolated summary: no tools offered, continuation
    // disabled (the existing compaction isolation), prompt asks for the
    // handoff. It precedes the conversational request, so the first (and
    // only) conversational request already carries the installed context.
    expect(h.summaryRequests).toHaveLength(1);
    expect(h.summaryRequests[0]!.tools).toEqual([]);
    expect(h.summaryRequests[0]!.disableContinuation).toBe(true);
    expect(
      h.summaryRequests[0]!.texts.join("\n"),
    ).toContain("handoff your future self needs");
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.tools).not.toContain("MainHandoff");
    const first = h.requests[0]!.texts.join("\n");
    expect(first).toContain("HANDOFF PROSE ONE");
    expect(first).toContain("[main-session handoff");
    expect(first).not.toContain("[Context handoff required]");
    // Progress prose is dropped by the message-flow projection.
    expect(first).not.toContain("Let me check the workspace first.");
    // Summary usage is emitted exactly once (plus the one conversational
    // reply's own usage): the summary never double-counts.
    expect(usageEventCount(h)).toBe(2);

    const checkpoints = handoffCheckpoints(h);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.details).toMatchObject({
      strategy: "task_flow",
      rebuildMode: "message_flow",
      // Exact metadata: generation identity only, no injection body copy --
      // the retained tail is the body's sole authority.
      mainHandoff: { version: 1, generation: 1 },
    });
    const mainHandoffDetails = (
      checkpoints[0]!.details as {
        mainHandoff?: {
          version: number;
          generation: number;
          handoffActivity?: {
            startedAt: number;
            endedAt: number;
            attempts: number;
            maxAttempts: number;
            thresholdTokens?: number;
            estimatedContextTokens?: number;
            latestMeasuredContextTokens?: number;
          };
        };
      }
    ).mainHandoff;
    expect(mainHandoffDetails?.version).toBe(1);
    expect(mainHandoffDetails?.generation).toBe(1);
    expect(mainHandoffDetails?.handoffActivity).toMatchObject({
      attempts: 1,
      maxAttempts: 3,
      thresholdTokens: 1_000,
    });
    expect(mainHandoffDetails!.handoffActivity!.endedAt).toBeGreaterThanOrEqual(
      mainHandoffDetails!.handoffActivity!.startedAt,
    );
    expect(typeof mainHandoffDetails!.handoffActivity!.estimatedContextTokens).toBe("number");
    expect(JSON.stringify(mainHandoffDetails)).not.toContain("HANDOFF PROSE ONE");
    // The summary body lives only in the retained tail: no raw row (and
    // specifically no user row) carries it.
    expect(
      h.messages.some((m) => m.content.includes("HANDOFF PROSE ONE")),
    ).toBe(false);
    expect(
      h.appendedMessages.some(
        (m) => m.role === "user" && m.content.includes("HANDOFF PROSE ONE"),
      ),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("exposes agent_end exactly once, after the terminal-boundary attempt resolves", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h.runtime.prompt("continue please", "u-live-1", "turn-1");
    await h.runtime.dispose();
    const types = h.events.map(
      (e) => (e as { event?: { type?: string } }).event?.type,
    );
    expect(types.filter((t) => t === "agent_end")).toHaveLength(1);
    expect(types.at(-1)).toBe("agent_end");
  });

  it("sends no summary one token below the threshold and never when off (tool always absent)", async () => {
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
    expect(below.summaryRequests).toHaveLength(0);
    expect(below.requests[0]!.texts.join("\n")).not.toContain("[Context handoff required]");
    expect(handoffCheckpoints(below)).toHaveLength(0);
    await below.runtime.dispose();

    const off = createHarness({ replies: [textReply("plain answer")] });
    const r = off.runtime as unknown as { declaredTools: () => Array<{ name: string }> };
    expect(r.declaredTools().map((t) => t.name)).not.toContain("MainHandoff");
    await off.runtime.prompt("hi", "u-off", "turn-off");
    expect(off.summaryRequests).toHaveLength(0);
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
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h.runtime.prompt("continue please", "u-eq", "turn-eq");
    expect(h.summaryRequests).toHaveLength(1);
    expect(h.requests[0]!.texts.join("\n")).toContain("[main-session handoff");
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
    expect(big.summaryRequests).toHaveLength(0);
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
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await fitted.runtime.prompt("continue please", "u-fit", "turn-fit");
    expect(fitted.summaryRequests).toHaveLength(1);
    expect(handoffCheckpoints(fitted)).toHaveLength(1);
    // Durable activity: the percent trigger is persisted RESOLVED to
    // tokens (25% of tokens*4 == tokens, never the stored 25), and the
    // estimate/anchor match the live frames' frozen snapshot.
    const fittedDetails = (
      handoffCheckpoints(fitted)[0]!.details as {
        mainHandoff?: {
          handoffActivity?: {
            thresholdTokens?: number;
            estimatedContextTokens?: number;
            latestMeasuredContextTokens?: number;
          };
        };
      }
    ).mainHandoff?.handoffActivity;
    expect(fittedDetails?.thresholdTokens).toBe(tokens);
    const fittedLive = handoffActivity(fitted)[0]!.status;
    expect(fittedDetails?.estimatedContextTokens).toBe(
      fittedLive.estimatedContextTokens,
    );
    expect("latestMeasuredContextTokens" in (fittedDetails ?? {})).toBe(
      "latestMeasuredContextTokens" in fittedLive,
    );
    if (fittedDetails?.latestMeasuredContextTokens !== undefined) {
      expect(fittedDetails.latestMeasuredContextTokens).toBe(
        fittedLive.latestMeasuredContextTokens,
      );
    }
    await fitted.runtime.dispose();
  });

  it("invalid summary outputs are retried within the boundary, then fail soft: no checkpoint, run continues plain, tool never declared", async () => {
    const invalid = () => textReply("");
    const truncated = () =>
      assistantMessage({
        content: [{ type: "text", text: "partial" }],
        stopReason: "length",
      });
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("plain answer")],
      // Three bounded sends at the request boundary, three more at the
      // terminal boundary (the landed answer changes the fingerprint).
      summaryReplies: [invalid(), truncated(), invalid(), invalid(), truncated(), invalid()],
    });
    const r = h.runtime as unknown as { declaredTools: () => Array<{ name: string }> };
    expect(r.declaredTools().map((t) => t.name)).not.toContain("MainHandoff");
    await h.runtime.prompt("continue please", "u-inv", "turn-inv");
    expect(h.summaryRequests.length).toBeGreaterThanOrEqual(3);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    for (const request of h.requests) {
      expect(request.texts.join("\n")).not.toContain("[main-session handoff");
      expect(request.tools).not.toContain("MainHandoff");
    }
    await h.runtime.dispose();
  });

  it("a failed checkpoint write fails soft: the run continues on the old context and a later boundary installs a fresh summary", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("survived failure"), textReply("installed eventually")],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE TWO"),
        textReply("HANDOFF PROSE FINAL"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    await h.runtime.prompt("continue please", "u-f1", "turn-f1");
    // Both boundary attempts soft-failed; nothing installed and the
    // conversational request ran on the old context.
    expect(handoffCheckpoints(h)).toHaveLength(0);
    expect(h.requests[0]!.texts.join("\n")).not.toContain("[main-session handoff");
    h.failHandoffCheckpoint.current = false;
    await h.runtime.prompt("again please", "u-f2", "turn-f2");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    // Each attempt re-summarizes: only the finally-installed summary body
    // reached the tail, never a parked earlier payload.
    const tail = JSON.stringify(handoffCheckpoints(h)[0]!.retainedTail ?? []);
    expect(tail).toContain("HANDOFF PROSE FINAL");
    expect(tail).not.toContain("HANDOFF PROSE ONE");
    await h.runtime.dispose();
  });

  it("an explicit abort in the precommit preparation window settles cancelled: no checkpoint, no failure budget charged, no reset", async () => {
    // Deterministic precommit seam: the fixture fires the preparation
    // reader hook synchronously inside `prepareMainHandoff` (the
    // transaction's post-preparation cancel check at its ~822 line is
    // what then refuses the commit). The abort's synchronous prefix
    // (`contextCheckpoints.cancel()` bumps the transaction generation)
    // lands before anything is created or appended, so the typed
    // transaction outcome is failed/cancelled and the runtime adapter
    // must carry that explicit cancellation to the runner -- settling
    // it as cancelled, never charged as an install failure. The seeded
    // streak (2) makes a wrongful charge visible: install-failed would
    // drive it to 3 and spend the finite budget.
    let aborted = false;
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      onCheckpointPreparationRead: (runtime) => {
        if (aborted) return;
        aborted = true;
        // Synchronous prefix only: abort()'s settlement awaits this
        // very prompt, so awaiting it here would deadlock. The cancel
        // generation bump is part of the synchronous prefix.
        void runtime.abort();
      },
      replies: [textReply("first answer"), textReply("second answer")],
      summaryReplies: [textReply("CANCELLED PROSE"), textReply("FRESH PROSE")],
    });
    const state = (h.runtime as unknown as {
      mainHandoffState: { failures: number; handoffs: number; requested: boolean };
    }).mainHandoffState;
    state.failures = 2;

    await h.runtime.prompt("continue please", "u-pre-1", "turn-pre-1");

    expect(aborted).toBe(true);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    // The abort also stops the conversational request itself: the turn
    // was cancelled, so no request ever carried anything for this prompt.
    expect(h.requests).toHaveLength(0);
    // Uncharged and unreset: the seeded streak stands exactly as seeded.
    expect(state.failures).toBe(2);
    expect(state.handoffs).toBe(0);
    expect(state.requested).toBe(false);
    const cancelledActivities = handoffActivity(h);
    expect(cancelledActivities.map((a) => a.status.phase)).toEqual(["generating", "cancelled"]);
    expect(cancelledActivities.at(-1)!.status).toMatchObject({
      disposition: "cancelled",
      continued: false,
    });

    // The next prompt over threshold makes its own fresh attempt and
    // installs: cancellation neither poisoned the budget nor parked
    // the cancelled attempt's summary.
    await h.runtime.prompt("again please", "u-pre-2", "turn-pre-2");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    const tail = JSON.stringify(handoffCheckpoints(h)[0]!.retainedTail ?? []);
    expect(tail).toContain("FRESH PROSE");
    expect(tail).not.toContain("CANCELLED PROSE");
    expect(state.handoffs).toBe(1);
    await h.runtime.dispose();
  });

  it("a stop during the durable append keeps the committed install: completed, checkpoint filed, no failure charged", async () => {
    // Postcommit window: the host append is held in flight while the
    // user stops. The append is the commit point -- once it resolves,
    // the transaction reports the installed checkpoint exactly as
    // persisted and the runner completes; the late cancel must never
    // fake-roll-back or report the install as failed/cancelled.
    const gate = deferred();
    const appendSeen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdCompactionAppendIndex: 0,
      holdCompactionAppendPromise: gate.promise,
      onCompactionAppend: (count) => {
        if (count === 0) appendSeen.resolve();
      },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const state = (h.runtime as unknown as {
      mainHandoffState: { failures: number; handoffs: number };
    }).mainHandoffState;

    const running = h.runtime.prompt("continue please", "u-post-1", "turn-post-1");
    await appendSeen.promise;
    const aborting = h.runtime.abort();
    gate.resolve();
    await aborting;
    await running;

    expect(handoffCheckpoints(h)).toHaveLength(1);
    expect(state.handoffs).toBe(1);
    expect(state.failures).toBe(0);
    const activities = handoffActivity(h);
    expect(activities.map((a) => a.status.phase)).toEqual(["generating", "completed"]);
    expect(activities.at(-1)!.status).toMatchObject({
      disposition: "installed",
      continued: true,
    });
    await h.runtime.dispose();
  });

  it("an explicit abort after a soft-failed install discards that attempt: the next prompt installs only its own fresh summary", async () => {
    // The checkpoint write is down for the whole first run, so both
    // boundary attempts soft-fail. The user then aborts. Cancellation is
    // deliberate: no cancelled attempt may install afterwards. The next
    // prompt over threshold makes a FRESH attempt (new fingerprint, its
    // own summary) -- what cancellation forbids is installing the
    // cancelled run's summary.
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("plain next answer"), textReply("after abort prompt")],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE TWO"),
        textReply("HANDOFF PROSE FRESH"),
      ],
    });
    h.failHandoffCheckpoint.current = true;
    await h.runtime.prompt("continue please", "u-ab1", "turn-ab1");
    expect(handoffCheckpoints(h)).toHaveLength(0);
    const requestsBeforeAbort = h.requests.length;
    await h.runtime.abort();
    h.failHandoffCheckpoint.current = false;
    await h.runtime.prompt("again please", "u-ab2", "turn-ab2");
    const checkpoints = handoffCheckpoints(h);
    expect(checkpoints).toHaveLength(1);
    const tail = JSON.stringify(checkpoints[0]!.retainedTail ?? []);
    expect(tail).toContain("HANDOFF PROSE FRESH");
    expect(tail).not.toContain("HANDOFF PROSE ONE");
    expect(tail).not.toContain("HANDOFF PROSE TWO");
    // No request of the cancelled run ever carried an injection.
    for (const request of h.requests.slice(0, requestsBeforeAbort)) {
      expect(request.texts.join("\n")).not.toContain("[main-session handoff");
    }
    expect(
      h.messages.some(
        (m) => m.role === "user" && m.content.includes("HANDOFF PROSE"),
      ),
    ).toBe(false);
    await h.runtime.dispose();
  });

  it("survives restart: a fresh runtime replays latest injection plus post-boundary raw tail", async () => {
    const first = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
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
    // rollover genuinely drops below it. The large result is tool traffic
    // the message-flow projection drops, which is exactly the growth a
    // real long session accumulates.
    const replies: AssistantMessage[] = [];
    const summaryReplies: AssistantMessage[] = [];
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
      replies.push(textReply(`answer ${i}`));
      summaryReplies.push(textReply(`HANDOFF PROSE ${i}`));
    }
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: installed + 1_500 },
      replies,
      summaryReplies,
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
    expect(h.summaryRequests).toHaveLength(10);
    await h.runtime.dispose();
  });

  it("a manual task-flow rebuild after install converges on the raw rows: the injection is not raw prose and is not carried", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h.runtime.prompt("continue please", "u-m1", "turn-m1");
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await h.runtime.requestTaskFlowRebuild("task_flow");
    const manual = h.compactions.at(-1)!;
    expect(manual.details).toMatchObject({ strategy: "task_flow", rebuildMode: "hybrid" });
    const tail = JSON.stringify(manual.retainedTail ?? []);
    // ADR 0357: the injected summary is not raw-transcript prose, so a
    // generic rebuild converges on the baseline from the raw rows. The
    // raw conversation is retained generically; the injection body is
    // not resurrected as an authored reply.
    expect(tail).toContain("list the files and tell me what you find");
    expect(tail).toContain("continued answer");
    expect(tail).not.toContain("HANDOFF PROSE ONE");
    expect(tail).not.toContain("[call MainHandoff]");
    expect(tail).not.toContain("\"preserve\":");
    expect(tail).not.toContain("mainHandoff");
    await h.runtime.dispose();
  });

  it("a failed summary does not stay answerable into the next prompt: enlarged window sends nothing, crossed threshold retries fresh", async () => {
    // Percent kind over a fitted window fires in prompt 1, but every
    // summary send throws. Between prompts the adopted model becomes a
    // 1M window, so prompt 2 is far below the percent threshold: no new
    // summary send, no checkpoint. Failure budget/fingerprint state from
    // prompt 1 never authorizes a send prompt 2's boundary did not decide.
    const probe = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
    });
    const tokens = installedTokens(probe.runtime);
    await probe.runtime.dispose();
    const h = createHarness({
      provider: providerWithWindow(tokens * 4),
      mainSelfHandoff: { kind: "context-percent", value: 25 },
      replies: [textReply("plain answer one"), textReply("plain answer two")],
      summaryReplies: [
        new Error("summary down"), new Error("summary down"), new Error("summary down"),
        new Error("summary down"), new Error("summary down"), new Error("summary down"),
      ],
    });
    await h.runtime.prompt("continue please", "u-decline-1", "turn-decline-1");
    expect(h.summaryRequests.length).toBeGreaterThanOrEqual(3);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    const sendsAfterFirst = h.summaryRequests.length;
    const state1 = (h.runtime as unknown as { mainHandoffState: { requested: boolean } }).mainHandoffState;
    expect(state1.requested).toBe(false);
    const runtime = h.runtime as unknown as {
      model: { contextWindow: number };
      agent: { state: { model: { contextWindow: number } } };
    };
    runtime.model = { ...runtime.model, contextWindow: 1_000_000 };
    runtime.agent.state.model = runtime.model;
    await h.runtime.prompt("again please", "u-decline-2", "turn-decline-2");
    expect(h.summaryRequests.length).toBe(sendsAfterFirst);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    await h.runtime.dispose();

    // Control: threshold still crossed in both prompts (tokens kind,
    // unchanged model). Prompt 1's installs soft-fail on the down host;
    // prompt 2 makes a fresh attempt and installs normally.
    const control = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("first answer"), textReply("continued answer")],
      summaryReplies: [
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE ONE"),
        textReply("HANDOFF PROSE ONE"),
      ],
    });
    control.failHandoffCheckpoint.current = true;
    await control.runtime.prompt("continue please", "u-ctl-1", "turn-ctl-1");
    expect(handoffCheckpoints(control)).toHaveLength(0);
    control.failHandoffCheckpoint.current = false;
    await control.runtime.prompt("again please", "u-ctl-2", "turn-ctl-2");
    expect(handoffCheckpoints(control)).toHaveLength(1);
    const ctlState = (control.runtime as unknown as { mainHandoffState: { requested: boolean } }).mainHandoffState;
    expect(ctlState.requested).toBe(false);
    await control.runtime.dispose();
  });

  it("a summary decided under one model identity is discarded when the identity changes during the send", async () => {
    // The isolated summary is in flight when the adopted model binding
    // changes (different model id). The runner's freshness probe fails
    // after the await: the reply is discarded, nothing installs, and the
    // conversational request runs plain on the new identity.
    let switched = false;
    let switchCount = 0;
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      onAsk: (runtime) => {
        // Every send's identity changes mid-flight: each attempt (the
        // request boundary's and the terminal boundary's fresh retry) is
        // decided under one binding and stale by the time it replies.
        switched = true;
        switchCount += 1;
        const r = runtime as unknown as {
          model: { id: string };
          agent: { state: { model: { id: string } } };
        };
        r.model = { ...r.model, id: `other-model-${switchCount}` };
        r.agent.state.model = r.model;
      },
      replies: [textReply("plain answer")],
      summaryReplies: [textReply("STALE PROSE")],
    });
    await h.runtime.prompt("continue please", "u-win-1", "turn-win-1");
    expect(switched).toBe(true);
    expect(h.summaryRequests.length).toBeGreaterThanOrEqual(1);
    expect(handoffCheckpoints(h)).toHaveLength(0);
    for (const request of h.requests) {
      const text = request.texts.join("\n");
      expect(text).not.toContain("[main-session handoff");
      expect(text).not.toContain("STALE PROSE");
      expect(text).not.toContain("[Context handoff required]");
    }
    await h.runtime.dispose();
  });
});

function handoffActivity(h: ReturnType<typeof createHarness>) {
  return h.events
    .map((e) => e as { sessionId?: string; turnId?: string; event?: { type?: string; status?: Record<string, unknown> } })
    .filter((e) => e.event?.type === "handoff_activity")
    .map((e) => ({ sessionId: e.sessionId, turnId: e.turnId, status: e.event!.status! }));
}

describe("main handoff activity visibility", () => {
  it("streams generating then completed(auto-continue) on the session envelope", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    await h.runtime.prompt("continue please", "u-act-1", "turn-act-1");
    const activities = handoffActivity(h);
    expect(activities.map((a) => a.status.phase)).toEqual(["generating", "completed"]);
    expect(activities[0]!.sessionId).toBe("session-1");
    expect(activities[0]!.turnId).toBe("turn-act-1");
    expect(activities[0]!.status).toMatchObject({
      owner: "main",
      generation: 1,
      attempt: 1,
      maxAttempts: 3,
      continued: false,
    });
    expect(activities[1]!.status).toMatchObject({
      operationId: activities[0]!.status.operationId,
      continued: true,
      disposition: "installed",
    });
    expect(activities[1]!.status.startedAt).toBe(activities[0]!.status.startedAt);
    // Trigger evidence (main, context-tokens): the configured resolved
    // threshold, frozen identically on both frames; the decision
    // estimate is a finite token count at/above it; an anchor, when the
    // transcript carries one, is a positive integer — never reconciled
    // arithmetically against the other two.
    for (const a of activities) {
      expect(a.status.thresholdTokens).toBe(1_000);
      expect(typeof a.status.estimatedContextTokens).toBe("number");
      expect(a.status.estimatedContextTokens as number).toBeGreaterThanOrEqual(1_000);
      if ("latestMeasuredContextTokens" in a.status) {
        expect(a.status.latestMeasuredContextTokens as number).toBeGreaterThanOrEqual(1);
        expect(Number.isInteger(a.status.latestMeasuredContextTokens)).toBe(true);
      }
    }
    expect(activities[1]!.status.estimatedContextTokens).toBe(
      activities[0]!.status.estimatedContextTokens,
    );
    expect("latestMeasuredContextTokens" in activities[1]!.status).toBe(
      "latestMeasuredContextTokens" in activities[0]!.status,
    );
    expect(typeof activities[1]!.status.endedAt).toBe("number");
    expect(JSON.stringify(activities)).not.toContain("HANDOFF PROSE ONE");
    await h.runtime.dispose();
  });

  it("reports retrying on a transient failure then completed, one operation id", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("continued answer")],
      summaryReplies: [
        errorReply("503: service temporarily unavailable"),
        textReply("HANDOFF PROSE ONE"),
      ],
    });
    await h.runtime.prompt("continue please", "u-act-2", "turn-act-2");
    const activities = handoffActivity(h);
    const byOperation = new Map<string, Array<[unknown, unknown]>>();
    for (const a of activities) {
      const id = String(a.status.operationId);
      byOperation.set(id, [...(byOperation.get(id) ?? []), [a.status.phase, a.status.attempt]]);
    }
    expect([...byOperation.values()].some((frames) =>
      frames.some(([phase, attempt]) => phase === "retrying" && attempt === 2),
    )).toBe(true);
    for (const frames of byOperation.values()) {
      expect(frames[0]?.[0]).toBe("generating");
      expect(["completed", "failed", "cancelled"]).toContain(frames.at(-1)?.[0]);
    }
    expect(handoffCheckpoints(h)).toHaveLength(1);
    await h.runtime.dispose();
  });

  it("reports a terminal failed activity and keeps the original context running", async () => {
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      replies: [textReply("plain answer")],
      summaryReplies: [
        errorReply("401: invalid api key"),
        errorReply("401: invalid api key"),
      ],
    });
    await h.runtime.prompt("continue please", "u-act-3", "turn-act-3");
    const activities = handoffActivity(h);
    // Request and terminal boundaries may each make one real attempt;
    // every operation ends in exactly one failed terminal.
    const byOperation = new Map<string, string[]>();
    for (const a of activities) {
      const id = String(a.status.operationId);
      byOperation.set(id, [...(byOperation.get(id) ?? []), String(a.status.phase)]);
    }
    expect(byOperation.size).toBeGreaterThanOrEqual(1);
    for (const phases of byOperation.values()) {
      expect(phases[0]).toBe("generating");
      expect(phases.at(-1)).toBe("failed");
      expect(phases.filter((p) => p === "failed")).toHaveLength(1);
    }
    expect(activities.at(-1)!.status).toMatchObject({
      continued: false,
      disposition: "failed",
      errorCode: "summary-failed",
    });
    expect(handoffCheckpoints(h)).toHaveLength(0);
    // The run continued on its original context: no handoff injection
    // ever reached a conversational request.
    const requestTexts = h.requests.map((r) => r.texts.join("\n")).join("\n");
    expect(requestTexts).toContain("continue please");
    expect(requestTexts).not.toContain("[main-session handoff");
    await h.runtime.dispose();
  });

  it("reports cancelled when the user stops the turn during generation, installing nothing", async () => {
    const gate = deferred();
    const seen = deferred();
    const h = createHarness({
      mainSelfHandoff: { kind: "context-tokens", value: 1_000 },
      holdSummaryIndex: 0,
      holdSummaryPromise: gate.promise,
      onAsk: () => seen.resolve(),
      replies: [textReply("plain answer")],
      summaryReplies: [textReply("HANDOFF PROSE ONE")],
    });
    const running = h.runtime.prompt("continue please", "u-act-4", "turn-act-4");
    await seen.promise;
    // Start the abort without awaiting it: abort settles only once the
    // held summary is released, and the release is what lets the runner
    // observe the aborted signal.
    const aborting = h.runtime.abort();
    gate.resolve();
    await aborting;
    await running;
    const activities = handoffActivity(h);
    const byOperation = new Map<string, string[]>();
    for (const a of activities) {
      const id = String(a.status.operationId);
      byOperation.set(id, [...(byOperation.get(id) ?? []), String(a.status.phase)]);
    }
    expect(byOperation.size).toBeGreaterThanOrEqual(1);
    for (const phases of byOperation.values()) {
      expect(phases[0]).toBe("generating");
      expect(phases.at(-1)).toBe("cancelled");
      expect(phases.filter((p) => p === "cancelled")).toHaveLength(1);
    }
    expect(activities.at(-1)!.status).toMatchObject({
      disposition: "cancelled",
      continued: false,
    });
    expect(handoffCheckpoints(h)).toHaveLength(0);
    await h.runtime.dispose();
  });
});
