import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { createServer } from "vite";
import test from "node:test";

// Handoff visibility: main handoff rows distinct from rebuild rows with a
// lazy exact-identity summary read, live truthful activity frames, and
// child runtime checkpoints anchored at their real through-row. Pure lib
// behavior is bundled with esbuild; rendered rows come from the production
// components through vite SSR.

const root = join(new URL(".", import.meta.url).pathname, "../../..");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

async function loadLib() {
  const temp = await mkdtemp(join(root, "apps/desktop/.handoff-visibility-"));
  try {
    const outfile = join(temp, "lib.mjs");
    await build({
      stdin: {
        contents: [
          `export {`,
          `  mainHandoffOf, isMainHandoffMark, isExactHandoffSummary,`,
          `  parseHandoffActivityStatus, reduceHandoffActivity, pruneHandoffActivities,`,
          `  handoffActivityTriggerSnapshot,`,
          `  mainHandoffActivities, delegateHandoffActivities,`,
          `  delegationHandoffCheckpointOf, runtimeHandoffCheckpoints,`,
          `  isHandoffActivityVisibleAt, visibleHandoffActivities,`,
          `  HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS, HANDOFF_ACTIVITY_MAX_TOMBSTONES,`,
          `  recordClosedHandoffRuns, isHandoffActivityRunClosed, HANDOFF_ACTIVITY_MAX_CLOSED_RUNS, terminalTaskSettlementParent,`,
          `} from "../src/lib/handoff-visibility.ts";`,
          `export { projectableCompactionMarks } from "../src/lib/context-rebuild.ts";`,
          ``,
        ].join("\n"),
        resolveDir: join(root, "apps/desktop/test"),
        loader: "ts",
      },
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      alias: { "@pi-desktop/shared": join(root, "packages/shared/src") },
      logLevel: "silent",
    });
    return await import(outfile);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const read = (path) => readFile(join(root, path), "utf8");

const mark = (overrides = {}) => ({
  id: "cp1",
  throughMessageId: "m1",
  generation: 2,
  summaryTokens: 10,
  summarized: false,
  strategy: "task_flow",
  rebuildMode: "message_flow",
  mainHandoff: { version: 1, generation: 2 },
  ...overrides,
});

test("mainHandoff identity: only validated effective task_flow marks qualify", async () => {
  const lib = await loadLib();
  assert.equal(lib.isMainHandoffMark(mark()), true);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: undefined })), false, "ordinary message_flow rebuild is not a handoff");
  assert.equal(lib.isMainHandoffMark(mark({ strategy: "summary" })), false);
  assert.equal(lib.isMainHandoffMark(mark({ strategy: "context_restore" })), false, "undo restore never relabels");
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 2, generation: 2 } })), false);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: 0 } })), false);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: 1.5 } })), false);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: "2" } })), false);
  assert.equal(
    lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: 2, text: "  " } })),
    false,
    "blank legacy text is a malformed record",
  );
  assert.deepEqual(lib.mainHandoffOf({ mainHandoff: { version: 1, generation: 3 } }), { version: 1, generation: 3 });
});

test("projectableCompactionMarks: active line only, undo drops, later rebuild supersedes", async () => {
  const lib = await loadLib();
  const main = mark({ id: "main1" });
  const restore = { ...mark({ id: "r1", mainHandoff: undefined }), strategy: "context_restore" };
  const manual = mark({ id: "man1", mainHandoff: undefined, rebuildMode: "hybrid" });
  assert.deepEqual(lib.projectableCompactionMarks([main]).map((m) => m.id), ["main1"]);
  assert.deepEqual(lib.projectableCompactionMarks([main, restore]), [], "undo ends the handoff line");
  assert.deepEqual(
    lib.projectableCompactionMarks([main, manual]).map((m) => m.id),
    ["man1"],
    "a later manual rebuild supersedes the handoff row",
  );
  assert.deepEqual(
    lib.projectableCompactionMarks([manual, main]).map((m) => m.id),
    ["main1"],
    "a later main handoff supersedes the manual rebuild",
  );
});

test("activity frames validate whole and reduce first-terminal-wins", async () => {
  const lib = await loadLib();
  const base = {
    operationId: "op1", owner: "main", phase: "generating", generation: 2,
    attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
  };
  assert.deepEqual(lib.parseHandoffActivityStatus(base), base);
  assert.equal(lib.parseHandoffActivityStatus({ ...base, attempt: 4 }), undefined, "attempt beyond budget");
  assert.equal(lib.parseHandoffActivityStatus({ ...base, generation: 0 }), undefined);
  assert.equal(lib.parseHandoffActivityStatus({ ...base, continued: true }), undefined, "non-terminal never continued");
  assert.equal(
    lib.parseHandoffActivityStatus({ ...base, phase: "completed", continued: true }),
    undefined,
    "completed without installed disposition is malformed",
  );
  assert.equal(
    lib.parseHandoffActivityStatus({ ...base, phase: "completed", continued: false, disposition: "installed", endedAt: 2000 }),
    undefined,
    "completed must be continued+installed",
  );
  const completed = { ...base, phase: "completed", continued: true, disposition: "installed", endedAt: 2500 };
  assert.deepEqual(lib.parseHandoffActivityStatus(completed), completed);

  let ops = lib.reduceHandoffActivity(undefined, { status: base });
  ops = lib.reduceHandoffActivity(ops, { status: { ...base, phase: "retrying", attempt: 2 } });
  assert.equal(ops.op1.status.attempt, 2);
  ops = lib.reduceHandoffActivity(ops, { status: completed });
  assert.equal(ops.op1.status.phase, "completed");
  const afterTerminal = lib.reduceHandoffActivity(ops, {
    status: { ...base, phase: "cancelled", continued: false, disposition: "cancelled", endedAt: 3000 },
  });
  assert.equal(afterTerminal, ops, "second terminal ignored: first terminal wins");
  const staleFrame = lib.reduceHandoffActivity(ops, { status: { ...base, startedAt: 500 } });
  assert.equal(staleFrame, ops, "post-terminal frame ignored");

  const withDelegate = lib.reduceHandoffActivity(ops, {
    status: { ...base, operationId: "op2", owner: "delegate" },
    parentToolCallId: "call-9",
  });
  assert.deepEqual(lib.mainHandoffActivities(withDelegate).map((e) => e.status.operationId), [], "completed success is never a visible footer activity");
  assert.deepEqual(
    lib.delegateHandoffActivities(withDelegate, new Set(["call-9"])).map((e) => e.status.operationId),
    ["op2"],
  );
  assert.deepEqual(lib.delegateHandoffActivities(withDelegate, new Set(["other"])), []);
});

test("visible activities: completed absent, failed/cancelled temporary until expiry, late frames do not resurrect retained tombstones", async () => {
  const lib = await loadLib();
  const base = { generation: 2, attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false };
  const completed = { status: { ...base, operationId: "done", owner: "main", phase: "completed", continued: true, disposition: "installed", endedAt: 2000 } };
  const failed = { status: { ...base, operationId: "bad", owner: "main", phase: "failed", disposition: "failed", endedAt: 2000, errorCode: "summary-failed" } };
  const cancelled = { status: { ...base, operationId: "stop", owner: "delegate", phase: "cancelled", disposition: "cancelled", endedAt: 2000 }, parentToolCallId: "call-1" };
  const live = { status: { ...base, operationId: "live", owner: "main", phase: "generating" } };
  const ttl = lib.HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS;
  assert.equal(typeof ttl, "number");
  assert.equal(lib.isHandoffActivityVisibleAt(completed, 2500), false, "completed immediately absent");
  assert.equal(lib.isHandoffActivityVisibleAt(failed, 2000 + ttl - 1), true, "failure stays briefly visible");
  assert.equal(lib.isHandoffActivityVisibleAt(failed, 2000 + ttl), false, "failure expires at TTL");
  assert.equal(lib.isHandoffActivityVisibleAt(cancelled, 2000 + ttl - 1), true);
  assert.equal(lib.isHandoffActivityVisibleAt(live, 999999), true, "live activity has no TTL");
  assert.deepEqual(lib.visibleHandoffActivities([completed, failed, live], 2500).map((e) => e.status.operationId), ["bad", "live"]);
  // Run-end prune keeps a failed terminal visible (not swallowed) but closes live ops as tombstones.
  let ops = lib.reduceHandoffActivity(undefined, live, { now: 2500 });
  ops = lib.reduceHandoffActivity(ops, failed, { now: 2500 });
  const afterEnd = lib.pruneHandoffActivities(ops, {}, "end", 2500);
  assert.equal(lib.isHandoffActivityVisibleAt(afterEnd.bad, 2500), true, "run end does not immediately swallow failure");
  assert.equal(lib.isHandoffActivityVisibleAt(afterEnd.live, 2500), false, "closed live op is not visible");
  // A late/duplicated frame for the closed op (even a completed one) cannot resurrect it.
  const late = lib.reduceHandoffActivity(afterEnd, { status: { ...base, operationId: "live", owner: "main", phase: "completed", continued: true, disposition: "installed", endedAt: 3000 } }, { now: 3500 });
  assert.equal(late, afterEnd, "closed run tombstone blocks late completed frame");
  // Next run start also keeps the tombstone: a stale generating frame arriving in the new run is ignored.
  const afterStart = lib.pruneHandoffActivities(afterEnd, {}, "start", 4000);
  const staleGen = lib.reduceHandoffActivity(afterStart, { status: { ...base, operationId: "live", owner: "main", phase: "generating" } }, { now: 4500 });
  assert.equal(staleGen, afterStart, "tombstone survives run start so late frames cannot resurrect");
  assert.equal(lib.isHandoffActivityVisibleAt(afterStart.bad, 4000), false, "new run start closes prior temporary failure");
  // Ownership mismatch: same operationId under a different delegate parent is a different run's frame.
  const owned = lib.reduceHandoffActivity(undefined, { status: { ...base, operationId: "own", owner: "delegate" }, parentToolCallId: "call-1", turnId: "t1" });
  const alien = lib.reduceHandoffActivity(owned, { status: { ...base, operationId: "own", owner: "delegate", phase: "retrying", attempt: 2 }, parentToolCallId: "call-2", turnId: "t2" });
  assert.equal(alien, owned, "parent/turn ownership mismatch is ignored (resume chain isolation)");
  // Bounded tombstones: many closed ops never grow the record without bound.
  let many = undefined;
  for (let i = 0; i < lib.HANDOFF_ACTIVITY_MAX_TOMBSTONES + 25; i++) {
    const id = `m${i}`;
    many = lib.reduceHandoffActivity(many, { status: { ...base, operationId: id, owner: "main", phase: "completed", continued: true, disposition: "installed", startedAt: 1000 + i, endedAt: 2000 + i } });
  }
  const tombstoneCount = Object.values(many).filter((e) => e.status.phase === "completed" || e.closed).length;
  assert.ok(tombstoneCount <= lib.HANDOFF_ACTIVITY_MAX_TOMBSTONES, `bounded tombstones, saw ${tombstoneCount}`);
});

test("F4: expired failed/cancelled terminals count toward the bounded tombstone cap on reduce/prune, across scopes", async () => {
  const lib = await loadLib();
  const base = { generation: 1, attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false };
  const ttl = lib.HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS;
  // A still-visible failure (inside TTL at the reduction's clock) stays open.
  const fresh = lib.reduceHandoffActivity(undefined, {
    status: { ...base, operationId: "fresh", owner: "main", phase: "failed", disposition: "failed", endedAt: 2000 },
  }, { now: 2500 });
  assert.equal(fresh.fresh.closed, undefined, "inside TTL the failure is not closed");
  assert.equal(lib.isHandoffActivityVisibleAt(fresh.fresh, 2500), true);
  // Expired failures (past TTL) become closed tombstones and are capped even
  // though no lifecycle prune ever scoped them.
  let many = undefined;
  const now = 2000 + ttl + 5000;
  for (let i = 0; i < lib.HANDOFF_ACTIVITY_MAX_TOMBSTONES + 25; i++) {
    many = lib.reduceHandoffActivity(many, {
      status: { ...base, operationId: `f${i}`, owner: i % 2 ? "delegate" : "main", phase: "failed", disposition: "failed", startedAt: 1000 + i, endedAt: 2000 + i },
      ...(i % 2 ? { parentToolCallId: `call-${i}` } : {}),
    }, { now });
  }
  const tombstones = Object.values(many).filter((e) => e.closed || e.status.phase === "completed");
  assert.ok(tombstones.length <= lib.HANDOFF_ACTIVITY_MAX_TOMBSTONES, `expired failures bounded, saw ${tombstones.length}`);
  assert.ok(Object.values(many).every((e) => !lib.isHandoffActivityVisibleAt(e, now)), "nothing expired remains visible");
  assert.ok(Object.values(many).some((e) => e.closed === true), "expired terminals are normalized to closed tombstones on reduction");
});

test("F3: a first frame arriving after its run ended does not revive activity while retained; a reopened run does", async () => {
  const lib = await loadLib();
  const base = { generation: 2, attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false };
  // Run t1 ends (main scope): its scope becomes a closed run.
  let closedRuns = lib.recordClosedHandoffRuns(undefined, { owner: "main", turnId: "t1" }, "end", 5000);
  // Unknown operation, first-ever frame, same ended run: rejected whole.
  const lateFirst = { status: { ...base, operationId: "never-seen", owner: "main", phase: "generating" }, turnId: "t1" };
  assert.equal(lib.isHandoffActivityRunClosed(closedRuns, lateFirst), true);
  assert.equal(lib.reduceHandoffActivity(undefined, lateFirst, { now: 6000, closedRuns }), undefined, "late first frame after run end creates nothing");
  // The turnless wildcard also closes a turn-carrying frame whose turn was
  // never reopened by a run start: an unknown new turn does not flow until
  // its own start records the reopen (production turn_start precedes frames).
  const newRunFrame = { status: { ...base, operationId: "op-new", owner: "main", phase: "generating", startedAt: 7000 }, turnId: "t2" };
  assert.equal(lib.isHandoffActivityRunClosed(closedRuns, newRunFrame), true, "unreopened turn closed by the turnless wildcard");
  closedRuns = lib.recordClosedHandoffRuns(closedRuns, { owner: "main", turnId: "t2" }, "start", 6500);
  assert.equal(lib.isHandoffActivityRunClosed(closedRuns, newRunFrame), false, "reopened current run flows");
  assert.equal(lib.isHandoffActivityRunClosed(closedRuns, lateFirst), true, "prior turn closure survives the new run's start");
  const accepted = lib.reduceHandoffActivity(undefined, newRunFrame, { now: 7000, closedRuns });
  assert.equal(accepted["op-new"].status.phase, "generating");
  // Turnless frames of the ended generic main run are also rejected until a start reopens the lane.
  const turnlessLate = { status: { ...base, operationId: "never-seen-2", owner: "main", phase: "retrying", attempt: 2 } };
  assert.equal(lib.isHandoffActivityRunClosed(closedRuns, turnlessLate), false, "t2 reopen marker supersedes the turnless wildcard");
  // A turnless-only end closes turn-carrying frames, and a later turnless
  // end closes a previously reopened turn again.
  let turnlessClosed = lib.recordClosedHandoffRuns(undefined, { owner: "main" }, "end", 5000);
  const carrying = { status: { ...base, operationId: "carry-1", owner: "main", phase: "generating" }, turnId: "t9" };
  assert.equal(lib.isHandoffActivityRunClosed(turnlessClosed, carrying), true, "turn-carrying frame after turnless end rejected");
  turnlessClosed = lib.recordClosedHandoffRuns(turnlessClosed, { owner: "main", turnId: "t9" }, "start", 6000);
  assert.equal(lib.isHandoffActivityRunClosed(turnlessClosed, carrying), false, "own start reopens the turn");
  turnlessClosed = lib.recordClosedHandoffRuns(turnlessClosed, { owner: "main" }, "end", 7000);
  assert.equal(lib.isHandoffActivityRunClosed(turnlessClosed, carrying), true, "later turnless end re-closes the reopened turn");
  // Delegate resume: closing T1's parent run rejects late T1 frames during T2, accepts T2's own.
  let delegateClosed = lib.recordClosedHandoffRuns(undefined, { owner: "delegate", parentToolCallId: "call-1", turnId: "run-1" }, "end", 5000);
  const lateT1 = { status: { ...base, operationId: "t1-op", owner: "delegate" }, parentToolCallId: "call-1", turnId: "run-1" };
  const legitT2 = { status: { ...base, operationId: "t2-op", owner: "delegate", startedAt: 9000 }, parentToolCallId: "call-2", turnId: "run-2" };
  assert.equal(lib.isHandoffActivityRunClosed(delegateClosed, lateT1), true, "late T1 frame rejected inside T2 resume");
  assert.equal(lib.isHandoffActivityRunClosed(delegateClosed, legitT2), false, "T2's own frame accepted");
  // Same parent, next turn: its own start reopens it, T1 stays closed.
  delegateClosed = lib.recordClosedHandoffRuns(delegateClosed, { owner: "delegate", parentToolCallId: "call-1", turnId: "run-2" }, "start", 8000);
  const legitSameParent = { status: { ...base, operationId: "t2-same", owner: "delegate", startedAt: 9000 }, parentToolCallId: "call-1", turnId: "run-2" };
  assert.equal(lib.isHandoffActivityRunClosed(delegateClosed, legitSameParent), false, "reopened same-parent turn flows");
  assert.equal(lib.isHandoffActivityRunClosed(delegateClosed, lateT1), true, "T1 specific closure kept after same-parent reopen");
  // Known operation after tombstone-cap eviction: the closed run still blocks revival.
  let ops = undefined;
  for (let i = 0; i < lib.HANDOFF_ACTIVITY_MAX_TOMBSTONES + 10; i++) {
    ops = lib.reduceHandoffActivity(ops, {
      status: { ...base, operationId: `done-${i}`, owner: "main", phase: "completed", continued: true, disposition: "installed", startedAt: 1000 + i, endedAt: 2000 + i },
      turnId: "t1",
    }, { now: 3000 });
  }
  assert.equal(ops["done-0"], undefined, "oldest tombstone evicted at the cap");
  const closedRunsAgain = lib.recordClosedHandoffRuns(undefined, { owner: "main", turnId: "t1" }, "end", 3500);
  const revive = lib.reduceHandoffActivity(ops, {
    status: { ...base, operationId: "done-0", owner: "main", phase: "generating", startedAt: 1000 },
    turnId: "t1",
  }, { now: 4000, closedRuns: closedRunsAgain });
  assert.equal(revive, ops, "evicted operation cannot revive while its run is closed");
  assert.equal(lib.HANDOFF_ACTIVITY_MAX_CLOSED_RUNS > 0, true);
});

test("terminal Task settlement parent: only a proven terminal summary closes, by the row's own call id", async () => {
  const lib = await loadLib();
  const settlement = (status, extra = {}) => taskRow(checkpoint(), {
    toolResult: {
      content: [{ type: "text", text: "Delegation d1: x." }],
      details: { delegationId: "d1", agent: "explorer", status, turns: 1, toolCalls: 0 },
    },
    ...extra,
  });
  for (const status of ["completed", "failed", "aborted", "timed_out", "stopped"]) {
    assert.equal(lib.terminalTaskSettlementParent(settlement(status)), "call-1", `${status} closes`);
  }
  assert.equal(lib.terminalTaskSettlementParent(settlement("running")), undefined, "running progress never closes");
  assert.equal(
    lib.terminalTaskSettlementParent(taskRow(checkpoint(), {
      toolResult: { content: [], details: { status: "completed" } },
    })),
    undefined,
    "summary without delegation identity proves nothing",
  );
  assert.equal(
    lib.terminalTaskSettlementParent(settlement("completed", { toolName: "Bash" })),
    undefined,
    "a non-Task row never closes a delegation run",
  );
  assert.equal(
    lib.terminalTaskSettlementParent(settlement("completed", { role: "assistant" })),
    undefined,
    "only the tool row itself settles",
  );
});

test("event-slice user path: main agent_end closes its run, delegate closes at terminal Task settlement", async () => {
  const { vite } = await setup();
  try {
    // Minimal events-slice harness (the session-runtime-updates pattern):
    // the production slice wired to a production session runtime, with only
    // the unrelated session-list refresh stubbed — dispatching a real
    // agent_end through the full app store would refresh sessions over IPC.
    const eventsMod = await vite.ssrLoadModule("/src/stores/slices/events-slice.ts");
    const runtimeMod = await vite.ssrLoadModule("/src/stores/runtime/session-runtime.ts");
    let state = {
      activeSessionId: "s1",
      messages: [],
      retainedSessionIds: ["s1"],
      retainedTranscripts: {},
      runningSessions: { s1: true },
      agentStatuses: {},
      sessionOutcomes: {},
      latestTurnResults: {},
      sessionHistory: {},
      pendingPermissions: {},
      pendingAsks: {},
      sessionTodos: {},
      handoffActivities: {},
      handoffClosedRuns: {},
      refreshQueuedPrompts: async () => {},
      refreshSessions: async () => {},
      restorePendingPlan: async () => {},
      showToast: () => {},
    };
    let runtime;
    const access = {
      get: () => state,
      set: (patch) => {
        const previous = state;
        const next = typeof patch === "function" ? patch(state) : patch;
        if (next === state) return;
        state = { ...state, ...next };
        runtime?.syncTranscriptProjection?.(state, previous);
      },
    };
    runtime = runtimeMod.createSessionRuntime(access);
    Object.assign(state, eventsMod.createEventsSlice({
      ...access,
      runtime,
      withoutRecordKey: (record, key) => {
        const next = { ...record };
        delete next[key];
        return next;
      },
      openPlanArtifact: () => {},
      notifyInteractivePrompt: () => {},
      flushPendingSessionConfiguration: async () => {},
      assistantErrorMessage: () => "",
      withCompactionMark: (mark) => mark,
      refreshSessions: async () => {},
    }));
    const send = (envelope) => state.handleAgentEvent(envelope);
    const activities = () => state.handoffActivities.s1 ?? {};
    const AT = "2026-10-13T00:00:00.000Z";
    const frame = (operationId, owner, extra = {}) => ({
      type: "handoff_activity",
      status: {
        operationId, owner, phase: "generating", generation: 1,
        attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
        ...extra,
      },
    });
    // Main: t1 ends before any frame exists; a late unknown t1 frame creates
    // nothing, t2 reopens and flows, and late t1 stays rejected during t2.
    send({ sessionId: "s1", turnId: "t1", ts: 5000, event: { type: "agent_end" } });
    send({ sessionId: "s1", turnId: "t1", ts: 5100, event: frame("late-t1", "main") });
    assert.equal(activities()["late-t1"], undefined, "late t1 first frame creates nothing");
    send({ sessionId: "s1", turnId: "t2", ts: 6000, event: { type: "agent_start" } });
    send({ sessionId: "s1", turnId: "t2", ts: 6100, event: frame("op-t2", "main") });
    assert.equal(activities()["op-t2"]?.status.phase, "generating", "t2 frame accepted after its start");
    send({ sessionId: "s1", turnId: "t1", ts: 6200, event: frame("late-t1-2", "main") });
    assert.equal(activities()["late-t1-2"], undefined, "unknown t1 frame still rejected during t2");
    // Delegate: no lifecycle events exist in production, so closure rides the
    // forwarded terminal Task settlement message_end. The envelope carries
    // NO parent (root settlement) — closure must scope by the row's call id.
    state.handoffActivities = {};
    state.handoffClosedRuns = {};
    const delegateFrame = (operationId, parentToolCallId, extra = {}) => ({
      sessionId: "s1", turnId: "parent-turn", parentToolCallId, ts: 7000,
      event: frame(operationId, "delegate", extra),
    });
    send(delegateFrame("d-op", "call-1"));
    assert.equal(activities()["d-op"]?.status.phase, "generating");
    const settlementMessage = (status) => ({
      id: "call-1", role: "tool", content: JSON.stringify({
        content: [{ type: "text", text: `Delegation d1: ${status}.` }],
        details: { delegationId: "d1", agent: "explorer", status, turns: 2, toolCalls: 0 },
      }),
      createdAt: AT, status: "complete", toolName: "Task", toolCallId: "call-1",
      toolStatus: "success",
      toolResult: {
        content: [{ type: "text", text: `Delegation d1: ${status}.` }],
        details: { delegationId: "d1", agent: "explorer", status, turns: 2, toolCalls: 0 },
      },
    });
    send({
      sessionId: "s1", turnId: "parent-turn", ts: 7100,
      event: { type: "message_end", message: settlementMessage("running") },
    });
    send(delegateFrame("d-op", "call-1", { phase: "retrying", attempt: 2 }));
    assert.equal(activities()["d-op"]?.status.attempt, 2, "running progress snapshot closes nothing");
    send({
      sessionId: "s1", turnId: "parent-turn", ts: 7200,
      event: { type: "message_end", message: settlementMessage("completed") },
    });
    assert.equal(activities()["d-op"]?.closed, true, "settlement closes the delegate op as a tombstone");
    send(delegateFrame("d-late", "call-1"));
    assert.equal(activities()["d-late"], undefined, "late T1 first frame after settlement creates nothing");
    send(delegateFrame("d-t2", "call-2"));
    assert.equal(activities()["d-t2"]?.status.phase, "generating", "resumed T2 (new Task call) flows");
    send(delegateFrame("d-late", "call-1", { phase: "retrying", attempt: 2 }));
    assert.equal(activities()["d-late"], undefined, "late T1 frame still rejected during T2");
  } finally { await vite.close(); }
});


test("trigger snapshot: optional fields validate whole, retry consistency is frozen", async () => {
  const lib = await loadLib();
  const base = {
    operationId: "opT", owner: "main", phase: "generating", generation: 2,
    attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
  };
  const snapshot = { thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000 };
  // Old producer frames (no snapshot fields) still validate unchanged.
  assert.deepEqual(lib.parseHandoffActivityStatus(base), base);
  assert.deepEqual(lib.parseHandoffActivityStatus({ ...base, ...snapshot }), { ...base, ...snapshot });
  // Each field is independently omittable.
  assert.deepEqual(
    lib.parseHandoffActivityStatus({ ...base, estimatedContextTokens: 0 }),
    { ...base, estimatedContextTokens: 0 },
  );
  assert.deepEqual(lib.handoffActivityTriggerSnapshot(base), undefined);
  assert.deepEqual(lib.handoffActivityTriggerSnapshot({ ...base, ...snapshot }), snapshot);
  // Untrusted snapshot values reject the whole frame.
  for (const bad of [
    { thresholdTokens: 0 }, { thresholdTokens: -1 }, { thresholdTokens: 1.5 },
    { thresholdTokens: "180000" }, { thresholdTokens: Number.NaN },
    { estimatedContextTokens: -1 }, { estimatedContextTokens: Infinity },
    { latestMeasuredContextTokens: 0 }, { latestMeasuredContextTokens: null },
  ]) {
    assert.equal(lib.parseHandoffActivityStatus({ ...base, ...bad }), undefined, JSON.stringify(bad));
    assert.equal(lib.handoffActivityTriggerSnapshot({ ...base, ...snapshot, ...bad }), undefined);
  }
  // Retries carry the identical snapshot; a disagreeing retry is ignored whole.
  let trigOps = lib.reduceHandoffActivity(undefined, { status: { ...base, ...snapshot } });
  const retrySame = lib.reduceHandoffActivity(trigOps, { status: { ...base, phase: "retrying", attempt: 2, ...snapshot } });
  assert.equal(retrySame.opT.status.attempt, 2);
  assert.equal(retrySame.opT.status.thresholdTokens, 180000);
  const retryDisagree = lib.reduceHandoffActivity(retrySame, {
    status: { ...base, phase: "retrying", attempt: 3, ...snapshot, estimatedContextTokens: 999 },
  });
  assert.equal(retryDisagree, retrySame, "snapshot disagreement cannot splice onto the operation");
  // An older-producer retry that omits the snapshot keeps the stated one.
  const retryOmits = lib.reduceHandoffActivity(retrySame, { status: { ...base, phase: "retrying", attempt: 3 } });
  assert.equal(retryOmits.opT.status.attempt, 3);
  assert.equal(retryOmits.opT.status.latestMeasuredContextTokens, 24000);
  // The terminal frame with the same snapshot settles; a later disagreeing terminal is ignored.
  const done = lib.reduceHandoffActivity(retryOmits, {
    status: { ...base, phase: "completed", continued: true, disposition: "installed", endedAt: 5000, ...snapshot },
  });
  assert.equal(done.opT.status.phase, "completed");
  assert.equal(done.opT.status.estimatedContextTokens, 200000);
  // Regression: a terminal frame with the same identity but disagreeing
  // snapshot values must still settle (never dropped over its numbers),
  // retaining the snapshot the operation first stated.
  const termBase = { ...base, operationId: "opT2" };
  let termOps = lib.reduceHandoffActivity(undefined, { status: { ...termBase, ...snapshot } });
  const settled = lib.reduceHandoffActivity(termOps, {
    status: {
      ...termBase, phase: "completed", continued: true, disposition: "installed", endedAt: 6000,
      thresholdTokens: 999, estimatedContextTokens: 12345, latestMeasuredContextTokens: 7,
    },
  });
  assert.equal(settled.opT2.status.phase, "completed", "terminal settles despite snapshot disagreement");
  assert.equal(settled.opT2.status.disposition, "installed");
  assert.equal(settled.opT2.status.endedAt, 6000);
  assert.equal(settled.opT2.status.thresholdTokens, 180000, "first-stated snapshot retained");
  assert.equal(settled.opT2.status.estimatedContextTokens, 200000);
  assert.equal(settled.opT2.status.latestMeasuredContextTokens, 24000);
  const afterSettled = lib.reduceHandoffActivity(settled, {
    status: { ...termBase, phase: "cancelled", continued: false, disposition: "cancelled", endedAt: 7000, ...snapshot },
  });
  assert.equal(afterSettled, settled, "first terminal still wins after a disagreeing settle");
  // Same for a failed terminal carrying different values.
  let failOps = lib.reduceHandoffActivity(undefined, { status: { ...termBase, operationId: "opT3", ...snapshot } });
  const failed = lib.reduceHandoffActivity(failOps, {
    status: {
      ...termBase, operationId: "opT3", phase: "failed", continued: false,
      disposition: "failed", endedAt: 6500, errorCode: "summary-failed", estimatedContextTokens: 1,
    },
  });
  assert.equal(failed.opT3.status.phase, "failed", "failed terminal settles despite disagreement");
  assert.equal(failed.opT3.status.estimatedContextTokens, 200000, "failed settle retains first snapshot");
});
test("summary result must exactly match the requested identity", async () => {
  const lib = await loadLib();
  const req = { checkpointId: "cp1", generation: 2, throughMessageId: "m1" };
  assert.equal(lib.isExactHandoffSummary({ ...req, text: "Body" }, req), true);
  assert.equal(lib.isExactHandoffSummary(null, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, generation: 3, text: "Body" }, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, checkpointId: "x", text: "Body" }, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, throughMessageId: "x", text: "Body" }, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, text: "  " }, req), false);
});

function checkpoint(overrides = {}) {
  return {
    version: 1,
    delegateSessionId: "chain-1",
    delegationId: "d1",
    sourceToolCallId: "call-1",
    agentName: "explorer",
    generation: 1,
    throughRowId: "row-2",
    summary: "**Done** the thing.\n\n- next step",
    originalTask: "Do it",
    directives: [],
    installedAt: "2026-10-13T00:00:00.000Z",
    ...overrides,
  };
}
const taskRow = (cp, extra = {}) => ({
  id: "task-1", role: "tool", content: "", createdAt: "2026-10-13T00:00:00.000Z", status: "complete",
  toolName: "Task", toolCallId: "call-1", toolStatus: "success",
  toolResult: { content: [{ type: "text", text: "ok" }], details: { delegationId: "d1", handoffCheckpoint: cp } },
  ...extra,
});

test("child checkpoint extraction validates delegation/source and dedupes", async () => {
  const lib = await loadLib();
  assert.equal(lib.delegationHandoffCheckpointOf(taskRow(checkpoint()))?.generation, 1);
  assert.equal(
    lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ delegationId: "other" }))),
    undefined,
    "another delegation's record renders nothing",
  );
  assert.equal(
    lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ sourceToolCallId: "nope" }))),
    undefined,
    "source mismatch renders nothing",
  );
  assert.equal(lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ summary: " " }))), undefined);
  assert.equal(lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ version: 2 }))), undefined);
  assert.equal(
    lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ generation: 0 }))),
    undefined,
  );
  const rows = [taskRow(checkpoint()), taskRow(checkpoint())];
  assert.equal(lib.runtimeHandoffCheckpoints(rows).length, 1, "same Task yields only its latest record, deduped");
});

async function setup() {
  const vite = await createServer({
    root: join(root, "apps/desktop"), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: flattenCatalog(catalogs.en) } },
    interpolation: { escapeValue: false },
  });
  const fast = (path) => vite.ssrLoadModule(path);
  const mods = {
    Main: await fast("/src/features/chat/transcript/MainHandoffCheckpointRow.tsx"),
    Activity: await fast("/src/features/chat/transcript/HandoffActivity.tsx"),
    Md: await fast("/src/features/chat/transcript/HandoffSummaryMarkdown.tsx"),
    Body: await fast("/src/features/chat/transcript/HandoffSummaryBody.tsx"),
    Child: await fast("/src/features/chat/transcript/SubagentHandoffCheckpoint.tsx"),
    Tab: await fast("/src/components/workpanel/SubagentTranscriptTab.tsx"),
    slots: await fast("/src/plugins/renderer-slots/use-slots.tsx"),
    store: await fast("/src/stores/app-store.ts"),
  };
  const withProviders = (node) => createElement(
    I18nextProvider, { i18n },
    createElement(mods.slots.SlotSessionProvider, { sessionId: "s1" }, node),
  );
  const render = (node) => renderToStaticMarkup(withProviders(node));
  return { vite, mods, render };
}

test("main handoff row SSR: collapsed, identity attrs, no summary, no fetch trigger in markup", async () => {
  const { vite, mods, render } = await setup();
  try {
    let calls = 0;
    const loader = async () => { calls += 1; return null; };
    const html = render(createElement(mods.Main.MainHandoffCheckpointRow, {
      mark: mark(), sessionId: "s1", loadSummary: loader,
    }));
    assert.match(html, /data-testid="main-handoff-checkpoint"/);
    assert.match(html, /data-testid="handoff-summary-toggle"[^>]*aria-expanded="false"/);
    assert.match(html, /data-checkpoint-id="cp1"/);
    assert.match(html, /data-generation="2"/);
    assert.match(html, /data-through-message-id="m1"/);
    assert.match(html, /Context handoff · #2/);
    assert.doesNotMatch(html, /message flow/i, "main handoff never says message flow");
    assert.doesNotMatch(html, /handoff-summary-body/, "collapsed: no body rendered");
    assert.equal(calls, 0, "no fetch while collapsed");

    const withSavings = render(createElement(mods.Main.MainHandoffCheckpointRow, {
      mark: mark({
        contextUsage: { version: 1, measurement: "estimate", beforeTokens: 1000, afterTokens: 400 },
      }),
      sessionId: "s1", loadSummary: loader,
    }));
    assert.match(withSavings, /Context handoff · #2/);
    assert.doesNotMatch(withSavings, /smaller|60%/, "collapsed title states only the handoff count, never savings");
    const noGain = render(createElement(mods.Main.MainHandoffCheckpointRow, {
      mark: mark({
        contextUsage: { version: 1, measurement: "estimate", beforeTokens: 400, afterTokens: 900 },
      }),
      sessionId: "s1", loadSummary: loader,
    }));
    assert.doesNotMatch(noGain, /smaller/, "no savings invented when estimate did not improve");
    assert.match(noGain, /Context handoff · #2</, "collapsed title is exactly the count even with usage present");
  } finally { await vite.close(); }
});

test("restricted markdown: hostile HTML/resources/links are inert, GFM renders", async () => {
  const { vite, mods, render } = await setup();
  try {
    const hostile = [
      "**Bold** and [click](javascript:alert(1)) and [file](/etc/passwd)",
      "![remote](https://evil.example/x.png)",
      '<img src="x" onerror="alert(1)">',
      "<script>alert(1)</script>",
      "`code`",
    ].join("\n\n");
    const html = render(createElement(mods.Md.HandoffSummaryMarkdown, { text: hostile }));
    assert.match(html, /<strong>Bold<\/strong>/);
    assert.match(html, /<code>code<\/code>/);
    assert.doesNotMatch(html, /node=/, "F3: hast node prop never spreads onto the DOM");
    assert.doesNotMatch(html, /<code class=/, "F3: dropped code props stay dropped");
    assert.doesNotMatch(html, /<script/, "no script element");
    assert.doesNotMatch(html, /<img/, "no image load");
    assert.doesNotMatch(html, /href=/, "no href survives");
    assert.doesNotMatch(html, /onerror/, "no handler survives");
    assert.doesNotMatch(html, /javascript:/);
    assert.ok(html.includes("click"), "link text stays as inert text");

    const body = render(createElement(mods.Body.HandoffSummaryBody, { text: "**Hi**" }));
    assert.match(body, /data-testid="handoff-summary-body"/);
    assert.match(body, /data-testid="handoff-summary-copy"/);
    assert.match(body, /Handoff summary/);
  } finally { await vite.close(); }
});

test("activity rows state generation/attempt/elapsed and truthful terminals", async () => {
  const { vite, mods, render } = await setup();
  try {
    const retrying = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op1", owner: "main", phase: "retrying", generation: 2,
          attempt: 2, maxAttempts: 3, startedAt: 1000, continued: false,
        },
      },
      now: 61000,
    }));
    assert.match(retrying, /data-testid="handoff-activity"/);
    assert.match(retrying, /data-phase="retrying"/);
    assert.match(retrying, /data-generation="2"/);
    assert.match(retrying, /data-attempt="2"/);
    assert.match(retrying, /data-max-attempts="3"/);
    assert.match(retrying, /data-elapsed-ms="60000"/);
    assert.match(retrying, /Regenerating handoff summary · 2\/3/, "retrying states only the regeneration attempt");
    const generatingRow = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op1g", owner: "main", phase: "generating", generation: 2,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
        },
      },
      now: 2000,
    }));
    assert.match(generatingRow, /Handing off context · #2/, "generating label is the handoff wording with generation");
    assert.doesNotMatch(retrying, /attempt 2\/3|Retrying handoff/, "retrying label is the regeneration wording");

    const failed = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op2", owner: "main", phase: "failed", generation: 2,
          attempt: 3, maxAttempts: 3, startedAt: 1000, continued: false,
          disposition: "failed", endedAt: 4000, errorCode: "summary-failed",
        },
      },
      now: 5000,
    }));
    const failedExpired = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op2x", owner: "main", phase: "failed", generation: 2,
          attempt: 3, maxAttempts: 3, startedAt: 1000, continued: false,
          disposition: "failed", endedAt: 4000, errorCode: "summary-failed",
        },
      },
      now: 999999,
    }));
    assert.equal(failedExpired, "", "expired temporary failure renders nothing");
    assert.match(failed, /data-outcome="failed"/);
    assert.match(failed, /summary-failed/, "category code only");
    assert.doesNotMatch(failed, /original context kept/, "failure never claims the original context was kept");
    assert.doesNotMatch(failed, /continuing automatically/, "failure never claims continuation");
    const cancelledRow = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op2c", owner: "delegate", phase: "cancelled", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
          disposition: "cancelled", endedAt: 4000,
        },
        parentToolCallId: "call-1",
      },
      now: 5000,
    }));
    assert.match(cancelledRow, /Handoff cancelled · #1/);
    assert.doesNotMatch(cancelledRow, /original context kept|continuing automatically/, "cancellation claims no unproven outcome");

    const completed = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op3", owner: "delegate", phase: "completed", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 0, continued: true,
          disposition: "installed", endedAt: 2000,
        },
        parentToolCallId: "call-1",
      },
      now: 999999,
    }));
    assert.equal(completed, "", "completed activity renders nothing immediately");
    assert.doesNotMatch(completed, /continuing automatically|installed/, "no stale success footer survives completion");
    // Trigger snapshot figures stay available only as invisible data
    // attributes: no phase renders a second, numeric trigger line.
    const withSnapshot = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op4", owner: "main", phase: "retrying", generation: 2,
          attempt: 2, maxAttempts: 3, startedAt: 1000, continued: false,
          thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000,
        },
      },
      now: 61000,
    }));
    assert.match(withSnapshot, /data-threshold-tokens="180000"/);
    assert.match(withSnapshot, /data-estimated-context-tokens="200000"/);
    assert.match(withSnapshot, /data-latest-measured-context-tokens="24000"/);
    assert.match(withSnapshot, /Regenerating handoff summary · 2\/3/, "first line keeps the retry attempt");
    assert.doesNotMatch(withSnapshot, /handoff-activity-trigger|trigger threshold 180K|estimated request context 200K|latest measured 24K/,
      "retrying renders no visible trigger snapshot line");
    // Partial snapshot (delegate non-token trigger / unanchored estimate):
    // Partial snapshot (delegate generating, unanchored estimate only):
    // the invisible data attribute remains but nothing numeric renders.
    const partial = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op5", owner: "delegate", phase: "generating", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
          estimatedContextTokens: 5000,
        },
        parentToolCallId: "call-1",
      },
      now: 2000,
    }));
    assert.match(partial, /data-estimated-context-tokens="5000"/);
    assert.match(partial, /Handing off context · #1/, "generating first line keeps its generation");
    assert.doesNotMatch(partial, /handoff-activity-trigger|estimated request context 5K|trigger threshold|latest measured/,
      "generating renders no visible trigger snapshot line");
    // Terminal failure/cancel with a full snapshot: first line and error
    // code survive, the numeric second line does not.
    const failedWithSnapshot = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op5f", owner: "main", phase: "failed", generation: 2,
          attempt: 3, maxAttempts: 3, startedAt: 1000, continued: false,
          disposition: "failed", endedAt: 4000, errorCode: "summary-failed",
          thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000,
        },
      },
      now: 5000,
    }));
    assert.match(failedWithSnapshot, /data-threshold-tokens="180000"/);
    assert.match(failedWithSnapshot, /Handoff failed · #2/);
    assert.match(failedWithSnapshot, /summary-failed/, "failure keeps its category code");
    assert.doesNotMatch(failedWithSnapshot, /handoff-activity-trigger|trigger threshold 180K|estimated request context 200K/,
      "failed terminal renders no visible trigger snapshot line");
    const cancelledWithSnapshot = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op5c", owner: "delegate", phase: "cancelled", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
          disposition: "cancelled", endedAt: 4000,
          thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000,
        },
        parentToolCallId: "call-1",
      },
      now: 5000,
    }));
    assert.match(cancelledWithSnapshot, /data-threshold-tokens="180000"/);
    assert.match(cancelledWithSnapshot, /Handoff cancelled · #1/);
    assert.doesNotMatch(cancelledWithSnapshot, /handoff-activity-trigger|trigger threshold 180K|estimated request context 200K/,
      "cancelled terminal renders no visible trigger snapshot line");
    assert.doesNotMatch(retrying, /handoff-activity-trigger|data-threshold-tokens/, "legacy frame renders no snapshot");
    // Untrusted snapshot values never render, even bypassing the parser.
    const hostile = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op6", owner: "main", phase: "generating", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
          thresholdTokens: -5, estimatedContextTokens: 1.5, latestMeasuredContextTokens: "x",
        },
      },
      now: 2000,
    }));
    assert.doesNotMatch(hostile, /handoff-activity-trigger|data-threshold-tokens|NaN/, "untrusted figures render nothing");
  } finally { await vite.close(); }
});

test("real runtime child checkpoint anchors in the delegate tab and numbers with legacy", async () => {
  const { vite, mods, render } = await setup();
  try {
    const AT = "2026-10-13T00:00:00.000Z";
    const msg = (id, role, content = "", extra = {}) => ({
      id, role, content, createdAt: AT, status: "complete", ...extra,
    });
    const withCp = taskRow(checkpoint());
    const legacy = msg("h1", "tool", "", {
      parentToolCallId: "call-1", agentName: "explorer", toolName: "SubagentHandoff",
      toolCallId: "c1", toolStatus: "success", toolArgs: { handoff: "legacy text" },
      toolResult: { content: [{ type: "text", text: "ok" }], details: { accepted: true } },
    });
    const childLink = { parentToolCallId: "call-1", agentName: "explorer" };
    const anchor = msg("row-2", "assistant", "absorbed reply", childLink);
    const after = msg("row-3", "assistant", "later reply", childLink);
    Object.assign(mods.store.useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages: [withCp, legacy, anchor, after],
      agentStatuses: { s1: { currentTurnId: "turn-parent" } },
      runningSessions: { s1: true },
      settings: { enterToSend: true },
      handoffActivities: {},
    });
    const html = render(createElement(mods.Tab.SubagentTranscriptTab, { delegationId: "d1" }));
    assert.match(html, /data-testid="subagent-handoff-checkpoint"/, "runtime child row rendered");
    assert.match(html, /data-through-row-id="row-2"/);
    assert.match(html, /data-delegation-id="d1"/);
    assert.match(html, /data-generation="1"/);
    assert.match(html, /data-testid="handoff-summary-toggle"/);
    assert.doesNotMatch(html, /Done<\/strong>|the thing/, "collapsed runtime row previews no summary text");
    // Anchor order: runtime row appears after row-2's content, before row-3.
    const anchorAt = html.indexOf("absorbed reply");
    const runtimeAt = html.indexOf('data-testid="subagent-handoff-checkpoint"');
    const afterAt = html.indexOf("later reply");
    assert.ok(anchorAt !== -1 && runtimeAt > anchorAt && (afterAt === -1 || runtimeAt < afterAt),
      "runtime row anchored immediately after its through-row");
    // Legacy numbering still present alongside.
    assert.match(html, /Context handoff/);
    // Scoped-history restart regression: the auxiliary checkpoint row must
    // NOT duplicate the anchor row's data-message-id (hydration uniqueness,
    // deep links, search focus all key on it). Every data-message-id in
    // the rendered Tab is unique, row-2 appears exactly once (the real
    // anchor row), and the checkpoint carries its anchor only via
    // data-through-row-id under its own testid.
    const messageIds = [...html.matchAll(/data-message-id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(messageIds).size, messageIds.length,
      `all data-message-id values unique, saw ${JSON.stringify(messageIds)}`);
    assert.equal(messageIds.filter((id) => id === "row-2").length, 1,
      "anchor row-2 owns its data-message-id exactly once");
    const checkpointTag = html.match(/<[^>]*data-testid="subagent-handoff-checkpoint"[^>]*>/)?.[0] ?? "";
    assert.ok(checkpointTag, "checkpoint opening tag found");
    assert.doesNotMatch(checkpointTag, /data-message-id=/, "auxiliary checkpoint row fabricates no message id");
    assert.match(checkpointTag, /data-through-row-id="row-2"/, "anchor referenced via through-row-id only");
  } finally { await vite.close(); }
});

test("expanded handoff body: summary heading, copy and markdown only — no diagnostic stats even when fully populated", async () => {
  const { vite, mods, render } = await setup();
  try {
    assert.equal(mods.Body.HandoffMetadataList, undefined, "no metadata list component remains for either row");
    const body = render(createElement(mods.Body.HandoffSummaryBody, { text: "**Done** the thing." }));
    assert.match(body, /Handoff summary/, "original section heading retained");
    assert.match(body, /data-testid="handoff-summary-copy"/, "copy control retained");
    assert.match(body, /data-testid="handoff-summary-body"/);
    assert.match(body, /<strong>Done<\/strong>/, "readable Markdown retained");
    assert.doesNotMatch(body, /handoff-metadata|generation time|attempts \d+\/\d+|context usage|reduction|trigger threshold|estimated request context|latest measured/,
      "summary body itself states no diagnostic stats");
    // Both expanded rows delegate to this same body and render no list
    // above it: the runtime subagent row's fully-populated checkpoint
    // (timing + trigger snapshot + occupancy) must not surface any of
    // those figures in rendered markup, collapsed or otherwise.
    const cp = checkpoint({
      contextTokens: 90000,
      handoffActivity: { startedAt: 1000, endedAt: 3000, attempts: 1, maxAttempts: 3, thresholdTokens: 50000, estimatedContextTokens: 42000, latestMeasuredContextTokens: 24000 },
    });
    const runtime = render(createElement(mods.Child.RuntimeHandoffCheckpointRow, { checkpoint: cp, times: 1 }));
    assert.doesNotMatch(runtime, /handoff-metadata|generation time|attempts 1\/3|context usage|trigger threshold|estimated request context|latest measured/,
      "runtime subagent row states no diagnostic stats even for a fully populated record");
  } finally { await vite.close(); }
});

test("handoff i18n: zh live/activity wording and en parity", async () => {
  const zh = flattenCatalog(catalogs["zh-CN"]);
  const en = flattenCatalog(catalogs.en);
  assert.equal(zh["chat.handoffActivityGenerating"], "正在交接上下文 · 第 {{generation}} 次");
  assert.equal(zh["chat.handoffActivityRetrying"], "正在重新生成交接摘要 · {{attempt}}/{{maxAttempts}}");
  for (const key of [
    "chat.handoffMetadataDuration", "chat.handoffMetadataAttempts",
    "chat.handoffMetadataUsage", "chat.handoffMetadataUsageBefore", "chat.handoffMetadataSavings",
  ]) {
    assert.equal(en[key], undefined, `en carries no expanded-metadata wording ${key}`);
    assert.equal(zh[key], undefined, `zh carries no expanded-metadata wording ${key}`);
  }
  for (const key of [
    "chat.handoffActivityThreshold", "chat.handoffActivityEstimatedContext",
    "chat.handoffActivityLatestMeasured",
  ]) {
    assert.equal(en[key], undefined, `en carries no visible snapshot wording ${key}`);
    assert.equal(zh[key], undefined, `zh carries no visible snapshot wording ${key}`);
  }
  for (const key of [
    "chat.handoffActivityGenerating", "chat.handoffActivityRetrying",
    "chat.handoffActivityFailed", "chat.handoffActivityCancelled",
    "chat.mainHandoffRow", "chat.subagentHandoffCheckpointCount",
  ]) {
    assert.ok(typeof en[key] === "string" && en[key], `en has ${key}`);
    assert.ok(typeof zh[key] === "string" && zh[key], `zh has ${key}`);
  }
  assert.equal(en["chat.handoffActivityCompleted"], undefined, "no completed footer wording remains");
  assert.equal(zh["chat.handoffActivityCompleted"], undefined);
  assert.doesNotMatch(zh["chat.handoffActivityFailed"], /已保留原上下文/, "failure claims no unproven kept context");
});

test("resume chain: T1 checkpoint dedupes to one anchor under T2 and no completed footer survives", async () => {
  const { vite, mods, render } = await setup();
  try {
    const AT = "2026-10-13T00:00:00.000Z";
    const cp = checkpoint({
      handoffActivity: { startedAt: 1000, endedAt: 3000, attempts: 1, maxAttempts: 3 },
    });
    const t1 = taskRow(cp); // call-1 / d1, source matches this row
    const t2 = taskRow(cp, {
      id: "task-2", toolCallId: "call-2", toolArgs: { resume: "d1" },
      toolResult: { content: [{ type: "text", text: "ok" }], details: { delegationId: "d2", handoffCheckpoint: cp } },
    });
    const msg = (id, role, content = "", extra = {}) => ({
      id, role, content, createdAt: AT, status: "complete", ...extra,
    });
    const anchor = msg("row-2", "assistant", "absorbed reply", { parentToolCallId: "call-2", agentName: "explorer" });
    const after = msg("row-3", "assistant", "later reply", { parentToolCallId: "call-2", agentName: "explorer" });
    Object.assign(mods.store.useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages: [t1, t2, anchor, after],
      agentStatuses: { s1: { currentTurnId: "turn-parent" } },
      runningSessions: { s1: true },
      settings: { enterToSend: true },
      handoffActivities: {
        s1: {
          doneT1: {
            status: {
              operationId: "doneT1", owner: "delegate", phase: "completed", generation: 1,
              attempt: 1, maxAttempts: 3, startedAt: 1000, continued: true,
              disposition: "installed", endedAt: 2000,
            },
            parentToolCallId: "call-1",
          },
        },
      },
    });
    const html = render(createElement(mods.Tab.SubagentTranscriptTab, { delegationId: "d1" }));
    const anchors = html.match(/data-testid="subagent-handoff-checkpoint"/g) ?? [];
    assert.equal(anchors.length, 1, "T1 checkpoint anchors exactly once in the resumed chain");
    assert.match(html, /data-through-row-id="row-2"/);
    assert.match(html, /Context handoff · #1/, "collapsed resumed-chain title is only the count");
    assert.doesNotMatch(html, /continuing automatically|Handoff installed|data-testid="handoff-activity"/,
      "no completed handoff footer rides into the resumed chain");
  } finally { await vite.close(); }
});

/**
 * F1/F2 mounted-clock regression: the real HandoffActivityList (not SSR
 * Row pins) must tick live elapsed on its own and must rearm terminal
 * expiry after the first expiry fires, so a second failure behind the
 * first still disappears on schedule. Real timers, timestamps anchored
 * to the probe's own Date.now(); Electron binary via the supported
 * PI_ELECTRON_BINARY override or the worktree dist.
 */
test("activity list mounted clock: live elapsed ticks and overlapping terminal expiries both fire (Electron DOM)", async (t) => {
  const override = process.env.PI_ELECTRON_BINARY?.trim();
  const electronBinary = override || join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-handoff-list-clock-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { HandoffActivityList } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/HandoffActivity.tsx"))};
let setActivities = null;
function Harness() {
  const [activities, setA] = useState([]);
  setActivities = setA;
  return createElement(HandoffActivityList, { activities });
}
window.__setActivities = (a) => { flushSync(() => { setActivities(a); }); };
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  createRoot(document.getElementById("root")).render(createElement(I18nextProvider, { i18n }, createElement(Harness)));
});
`);
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = \`(() => {
  const rows = [...document.querySelectorAll('[data-testid="handoff-activity"]')];
  return rows.map((r) => ({
    op: r.getAttribute("data-operation-id"),
    phase: r.getAttribute("data-phase"),
    elapsedMs: Number(r.getAttribute("data-elapsed-ms")),
    text: r.textContent,
  }));
})()\`;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const set = (js) => win.webContents.executeJavaScript("window.__setActivities(" + js + ")");
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100; i++) { await pause(50); const ok = await win.webContents.executeJavaScript("Boolean(window.__setActivities)").catch(() => false); if (ok) break; }
    const t0 = Date.now();
    const gen = (op, startedAt) => ({ status: { operationId: op, owner: "main", phase: "generating", generation: 1, attempt: 1, maxAttempts: 3, startedAt, continued: false } });
    const fail = (op, endedAt) => ({ status: { operationId: op, owner: "main", phase: "failed", generation: 1, attempt: 3, maxAttempts: 3, startedAt: endedAt - 1000, continued: false, disposition: "failed", endedAt, errorCode: "summary-failed" } });
    // F1: live elapsed must advance while mounted with no new props.
    await set(JSON.stringify([gen("live-1", t0 - 2000)])); await pause(300);
    steps.liveAtMount = await read();
    await pause(1400);
    steps.liveAfterWait = await read();
    // F2: A expires ~0.6s after mount, B ~2.2s; both must disappear.
    const tf = Date.now();
    await set(JSON.stringify([fail("fail-a", tf - 9400), fail("fail-b", tf - 7800)])); await pause(300);
    steps.bothFailed = await read();
    await pause(900);
    steps.afterFirstExpiry = await read();
    await pause(1600);
    steps.afterSecondExpiry = await read();
    console.log("HANDOFF_LIST_CLOCK_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("HANDOFF_LIST_CLOCK_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("HANDOFF_LIST_CLOCK_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("HANDOFF_LIST_CLOCK_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    const live0 = s.liveAtMount.find((r) => r.op === "live-1");
    const live1 = s.liveAfterWait.find((r) => r.op === "live-1");
    assert.ok(live0 && live1, `live row present both reads: ${JSON.stringify(s)}`);
    assert.ok(live1.elapsedMs >= live0.elapsedMs + 1000, `F1: mounted elapsed advances (was ${live0.elapsedMs}, now ${live1.elapsedMs})`);
    assert.deepEqual(s.bothFailed.map((r) => r.op).sort(), ["fail-a", "fail-b"], "both failures initially visible");
    assert.deepEqual(s.afterFirstExpiry.map((r) => r.op), ["fail-b"], "F2: first expiry fires, second failure remains");
    assert.deepEqual(s.afterSecondExpiry, [], "F2: rearmed expiry removes the second failure too");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("lazy-fetch lifecycle is token-cancelled on collapse (source contract)", async () => {
  const src = await read("apps/desktop/src/features/chat/transcript/MainHandoffCheckpointRow.tsx");
  assert.match(src, /requestTokenRef\.current \+= 1/, "collapse/unmount bumps the request token");
  assert.match(src, /requestTokenRef\.current !== token/, "late responses are discarded");
  assert.match(src, /cacheRef/, "loaded text cached so reopen is non-empty");
  assert.match(src, /getHandoffSummary/, "narrow IPC via api.getHandoffSummary");
  const api = await read("apps/desktop/src/lib/api.ts");
  assert.match(api, /sessionGetHandoffSummary/);
  const events = await read("apps/desktop/src/stores/slices/events-slice.ts");
  assert.match(events, /handoff_activity/);
  assert.match(events, /parseHandoffActivityStatus/);
});

test("F4: activity pruning is scoped to the envelope run and closes tombstones, never deletes dedup state", async () => {
  const lib = await loadLib();
  const base = { generation: 1, attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false };
  const visibleIds = (record, now = 2500) =>
    lib.visibleHandoffActivities(Object.values(record), now).map((e) => e.status.operationId).sort();
  const ops = {
    mainLive: { status: { ...base, operationId: "mainLive", owner: "main", phase: "generating" } },
    mainDone: { status: { ...base, operationId: "mainDone", owner: "main", phase: "completed", continued: true, disposition: "installed", endedAt: 2000 } },
    mainBad: { status: { ...base, operationId: "mainBad", owner: "main", phase: "failed", disposition: "failed", endedAt: 2000 } },
    childA: { status: { ...base, operationId: "childA", owner: "delegate", phase: "generating" }, parentToolCallId: "callA" },
    childB: { status: { ...base, operationId: "childB", owner: "delegate", phase: "retrying" }, parentToolCallId: "callB" },
  };
  // A delegate's lifecycle end closes only its own live attempt (as a
  // tombstone); concurrent main and sibling attempts stay visible, and a
  // completed main attempt is never visible at all.
  const afterChildAEnd = lib.pruneHandoffActivities(ops, { parentToolCallId: "callA" }, "end", 2500);
  assert.equal(afterChildAEnd.childA.closed, true, "scoped live op closed as tombstone, not deleted");
  assert.deepEqual(visibleIds(afterChildAEnd), ["childB", "mainBad", "mainLive"]);
  // A main run's start closes only main scope (incl. its temporary failure), never delegates.
  const afterMainStart = lib.pruneHandoffActivities(ops, {}, "start", 2500);
  assert.deepEqual(visibleIds(afterMainStart), ["childA", "childB"]);
  assert.equal(afterMainStart.mainLive.closed, true);
  assert.equal(afterMainStart.mainBad.closed, true);
  // A main run's end closes live scope but does not swallow its fresh failure.
  const afterMainEnd = lib.pruneHandoffActivities(ops, {}, "end", 2500);
  assert.deepEqual(visibleIds(afterMainEnd), ["childA", "childB", "mainBad"]);
  assert.equal(afterMainEnd.mainLive.closed, true);
  // The expired failure (past TTL) is closed by a later prune and leaves visibility.
  const afterExpiry = lib.pruneHandoffActivities(afterMainEnd, {}, "end", 2000 + lib.HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS + 1);
  assert.deepEqual(visibleIds(afterExpiry, 2000 + lib.HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS + 1), ["childA", "childB"]);
  // R2: a new main run (new turnId) closes the previous run's main failure, delegate untouched.
  const oldTurn = {
    mainOld: { status: { ...base, operationId: "mainOld", owner: "main", phase: "failed", disposition: "failed", endedAt: 2000 }, turnId: "turn-1" },
    childKeep: { status: { ...base, operationId: "childKeep", owner: "delegate", phase: "generating" }, parentToolCallId: "callB", turnId: "turn-1" },
  };
  const newRun = lib.pruneHandoffActivities(oldTurn, { turnId: "turn-2" }, "start", 2500);
  assert.deepEqual(visibleIds(newRun), ["childKeep"], "new main turn closes prior main failure, delegate untouched");
  // Unscoped/no-op prune returns the same record.
  assert.equal(lib.pruneHandoffActivities(ops, { parentToolCallId: "missing" }, "end", 2500), ops);
  const events = await read("apps/desktop/src/stores/slices/events-slice.ts");
  assert.match(events, /pruneHandoffActivities\(/, "F4: events slice prunes scoped, not whole-session");
  assert.doesNotMatch(events, /withoutRecordKey\(\s*state\.handoffActivities/, "F4: no whole-session wipe remains");
});

test("F2/F5/F6 source contracts: keyed identity state, exact parent attribution, measured runtime rows", async () => {
  const main = await read("apps/desktop/src/features/chat/transcript/MainHandoffCheckpointRow.tsx");
  assert.match(main, /record\.identityKey === identityKey/, "F2: state projected only for current identity");
  assert.match(main, /state\.kind === "idle"\) load\(\)/, "F2: identity change while open reloads via idle");
  const tab = await read("apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx");
  assert.match(tab, /chainIds\.has\(ownerId\)/, "F5: only this chain's Task calls are delegate parents");
  assert.doesNotMatch(tab, /parents\.add\(message\.toolCallId\)\);\s*\n\s*\}\s*\n\s*return delegateHandoffActivities\(sessionHandoffActivities, parents\);\s*\n\s*\}, \[sessionHandoffActivities, messages, history\.liveActivity\]\);/, "F5: all-toolCalls parent collection removed");
  const rows = await read("apps/desktop/src/features/chat/transcript/SubagentTranscriptRows.tsx");
  assert.match(rows, /<MeasuredRow[^>]*rowKey=\{`runtime-handoff:\$\{view\.key\}`\}/, "F6: runtime rows measured like other units");
});

/**
 * R1 interactive lifecycle in a real (hidden, isolated) Electron renderer:
 * expand -> pending -> collapse -> reopen -> second response renders, plus
 * identity change while open. The loader is a deferred stub at the IPC
 * boundary, settled by the probe on a schedule, so pending/collapse/reopen
 * ordering is exact. Modeled on subagent-handoff-checkpoint.test.mjs.
 */
test("main handoff summary: expand-pending-collapse-reopen and identity-change-while-open (Electron DOM)", async (t) => {
  const electronBinary = process.env.PI_ELECTRON_BINARY?.trim() || join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-main-handoff-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { TranscriptDisclosureProvider } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/disclosure.tsx"))};
import { MainHandoffCheckpointRow } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/MainHandoffCheckpointRow.tsx"))};
const marks = {
  a: { id: "cpA", throughMessageId: "mA", generation: 1, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", contextUsage: { version: 1, measurement: "estimate", beforeTokens: 100000, afterTokens: 40000 }, mainHandoff: { version: 1, generation: 1, handoffActivity: { startedAt: 1000, endedAt: 4500, attempts: 2, maxAttempts: 3, thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000 } } },
  b: { id: "cpB", throughMessageId: "mB", generation: 3, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 3 } },
};
window.__pending = [];
window.__calls = [];
const loader = (request) => {
  window.__calls.push({ ...request });
  return new Promise((resolve) => { window.__pending.push({ request, resolve }); });
};
window.__settleNext = (text) => {
  const next = window.__pending.shift();
  if (!next) return false;
  next.resolve(text === null ? null : { checkpointId: next.request.checkpointId, generation: next.request.generation, throughMessageId: next.request.throughMessageId, text });
  return true;
};
let setMark = null;
function Harness() {
  const [markId, setMarkId] = window.__useStateMark();
  setMark = setMarkId;
  return createElement(MainHandoffCheckpointRow, { mark: marks[markId], sessionId: "s1", loadSummary: loader });
}
import { useState } from "react";
window.__useStateMark = () => useState("a");
window.__swapMark = (id) => { flushSync(() => { setMark(id); }); };
const rootNode = createRoot(document.getElementById("root"));
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  rootNode.render(createElement(I18nextProvider, { i18n },
    createElement(TranscriptDisclosureProvider, null, createElement(Harness))));
});
`, );
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = ${JSON.stringify(`(() => {
  const row = document.querySelector('[data-testid="main-handoff-checkpoint"]');
  const head = row && row.querySelector('[data-testid="handoff-summary-toggle"]');
  const body = row && row.querySelector('[data-testid="handoff-summary-body"]');
  return {
    expanded: head ? head.getAttribute("aria-expanded") : null,
    checkpointId: row ? row.getAttribute("data-checkpoint-id") : null,
    generation: row ? row.getAttribute("data-generation") : null,
    text: body ? body.textContent : (row ? (row.querySelector(".handoff-summary-status")?.textContent ?? null) : null),
    rowText: row ? row.textContent : null,
    html: row ? row.innerHTML : null,
    calls: window.__calls ? window.__calls.map((c) => c.checkpointId + ":" + c.generation + ":" + c.throughMessageId) : null,
    pending: window.__pending ? window.__pending.length : null,
  };
})()`)}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const click = async () => {
    const pt = await win.webContents.executeJavaScript('(() => { const r = document.querySelector(\".transcript-handoff-head\").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await pause(250);
  };
  const settle = async (text) => { await win.webContents.executeJavaScript("window.__settleNext(" + JSON.stringify(text) + ")"); await pause(250); };
  const swap = async (id) => { await win.webContents.executeJavaScript("window.__swapMark(" + JSON.stringify(id) + ")"); await pause(300); };
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100 && !(await read().catch(() => null))?.checkpointId; i++) await pause(50);
    steps.mounted = await read();
    await click(); steps.expandedPending = await read();
    await click(); steps.collapsedPending = await read();
    await settle("STALE-FIRST-RESPONSE"); steps.staleSettledWhileCollapsed = await read();
    await click(); steps.reopenedPending = await read();
    await settle("SECOND-RESPONSE-BODY"); steps.reopenedLoaded = await read();
    await swap("b"); steps.identitySwappedCollapsed = await read();
    await click(); steps.identitySwappedPending = await read();
    await settle("IDENTITY-B-BODY"); steps.identityLoaded = await read();
    console.log("MAIN_HANDOFF_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("MAIN_HANDOFF_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("MAIN_HANDOFF_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("MAIN_HANDOFF_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    assert.equal(s.mounted.expanded, "false");
    assert.deepEqual(s.mounted.calls, [], "no fetch while collapsed");
    assert.equal(s.expandedPending.expanded, "true");
    assert.match(s.expandedPending.text ?? "", /Loading handoff summary/, "first expand is pending");
    assert.deepEqual(s.expandedPending.calls, ["cpA:1:mA"]);
    assert.equal(s.collapsedPending.expanded, "false");
    // Stale first response lands while collapsed: must paint nothing, cache nothing.
    assert.equal(s.staleSettledWhileCollapsed.expanded, "false");
    assert.equal(s.staleSettledWhileCollapsed.text, null);
    // Reopen (R1): a SECOND exact read starts — not a permanent loading spinner.
    assert.equal(s.reopenedPending.expanded, "true");
    assert.deepEqual(s.reopenedPending.calls, ["cpA:1:mA", "cpA:1:mA"], "reopen refetches after in-flight cancel");
    assert.match(s.reopenedPending.text ?? "", /Loading handoff summary/, "reopen is pending on the second read, not stuck");
    assert.equal(s.reopenedLoaded.expanded, "true");
    assert.match(s.reopenedLoaded.text ?? "", /SECOND-RESPONSE-BODY/, "second response renders non-empty");
    assert.doesNotMatch(s.reopenedLoaded.text ?? "", /STALE-FIRST-RESPONSE/);
    // Identity change: disclosure is scoped per mark id, so the new mark
    // starts collapsed with no stale body; expanding it issues a fresh
    // exact read for the new identity only.
    assert.equal(s.identitySwappedCollapsed.checkpointId, "cpB");
    assert.equal(s.identitySwappedCollapsed.expanded, "false");
    assert.doesNotMatch(s.identitySwappedCollapsed.text ?? "", /SECOND-RESPONSE-BODY/);
    assert.equal(s.identitySwappedPending.checkpointId, "cpB");
    assert.equal(s.identitySwappedPending.generation, "3");
    assert.deepEqual(s.identitySwappedPending.calls, ["cpA:1:mA", "cpA:1:mA", "cpB:3:mB"]);
    assert.doesNotMatch(s.identitySwappedPending.text ?? "", /SECOND-RESPONSE-BODY/, "previous identity body not shown for new mark");
    assert.match(s.identityLoaded.text ?? "", /IDENTITY-B-BODY/);
    // Expanded main row: even a fully populated mark (timing, attempts,
    // usage, savings, trigger snapshot) states no diagnostic stats —
    // only the Handoff summary heading, copy control and body.
    assert.match(s.reopenedLoaded.rowText ?? "", /Handoff summary/, "expanded main row keeps the summary heading");
    assert.doesNotMatch(s.reopenedLoaded.rowText ?? "", /generation time|attempts 2\/3|context usage|reduction|trigger threshold|estimated request context|latest measured/,
      "expanded main row states no diagnostic stats even when fully populated");
    assert.doesNotMatch(s.reopenedLoaded.html ?? "", /data-testid="handoff-metadata"/, "no metadata block remains in expanded markup");
    assert.doesNotMatch(s.mounted.rowText ?? "", /generation time|context usage/, "collapsed title carries no metadata");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

/**
 * First-open through the ACTUAL api path (no loadSummary injection): the
 * default loader calls api.getHandoffSummary -> window.piDesktop.invoke
 * (the preload boundary stubbed here, returning the production
 * {ok,data} envelope). The invoke is gated deferred so the probe can
 * prove the loading state, then settle and poll for the loaded body —
 * the same wait the E2E fixture now performs — on the very first expand.
 */
test("main handoff first-open resolves through the real api/IPC boundary (Electron DOM)", async (t) => {
  const electronBinary = process.env.PI_ELECTRON_BINARY?.trim() || join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-main-handoff-api-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { TranscriptDisclosureProvider } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/disclosure.tsx"))};
import { MainHandoffCheckpointRow } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/MainHandoffCheckpointRow.tsx"))};
const mark = { id: "cpReal", throughMessageId: "mReal", generation: 1, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 1 } };
window.__ipcCalls = [];
window.__gate = null;
window.piDesktop = {
  platform: "darwin",
  channels: {},
  on: () => () => {},
  invoke: async (channel, request) => {
    window.__ipcCalls.push({ channel, request });
    await new Promise((resolve) => { window.__gate = resolve; });
    return { ok: true, data: { checkpointId: request.checkpointId, generation: request.generation, throughMessageId: request.throughMessageId, text: "REAL-API-BODY **PC-STRONG**" } };
  },
};
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  createRoot(document.getElementById("root")).render(
    createElement(I18nextProvider, { i18n },
      createElement(TranscriptDisclosureProvider, null,
        createElement(MainHandoffCheckpointRow, { mark, sessionId: "s1" }))));
});
`);
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = ${JSON.stringify(`(() => {
  const row = document.querySelector('[data-testid="main-handoff-checkpoint"]');
  const head = row && row.querySelector('[data-testid="handoff-summary-toggle"]');
  const body = row && row.querySelector('[data-testid="handoff-summary-body"]');
  const status = row && row.querySelector(".handoff-summary-status");
  return {
    expanded: head ? head.getAttribute("aria-expanded") : null,
    bodyText: body ? body.textContent : null,
    bodyHtml: body ? body.innerHTML : null,
    statusText: status ? status.textContent : null,
    ipcCalls: window.__ipcCalls ? window.__ipcCalls.map((c) => ({ channel: c.channel, checkpointId: c.request && c.request.checkpointId, generation: c.request && c.request.generation, throughMessageId: c.request && c.request.throughMessageId, sessionId: c.request && c.request.sessionId })) : null,
  };
})()`)}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100 && !(await read().catch(() => null))?.expanded; i++) await pause(50);
    steps.mounted = await read();
    const pt = await win.webContents.executeJavaScript('(() => { const r = document.querySelector(".transcript-handoff-head").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await pause(400);
    steps.firstOpenPending = await read();
    await win.webContents.executeJavaScript("window.__gate && window.__gate(); true");
    // Proper loaded wait (what the patched E2E helper now does): poll for the body.
    for (let i = 0; i < 100; i++) {
      const snap = await read();
      if (snap.bodyText && snap.bodyText.includes("REAL-API-BODY")) { steps.firstOpenLoaded = snap; break; }
      await pause(100);
    }
    steps.firstOpenLoaded ??= await read();
    console.log("MAIN_HANDOFF_API_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("MAIN_HANDOFF_API_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("MAIN_HANDOFF_API_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("MAIN_HANDOFF_API_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    assert.equal(s.mounted.expanded, "false");
    assert.deepEqual(s.mounted.ipcCalls, [], "no IPC while collapsed");
    assert.equal(s.firstOpenPending.expanded, "true");
    assert.match(s.firstOpenPending.statusText ?? "", /Loading handoff summary/, "first expand shows loading while IPC gated");
    assert.deepEqual(s.firstOpenPending.ipcCalls, [{
      channel: "pi-desktop/session/get-handoff-summary",
      checkpointId: "cpReal", generation: 1, throughMessageId: "mReal", sessionId: "s1",
    }], "first expand issues exactly one real-api IPC with pinned identity");
    assert.match(s.firstOpenLoaded.bodyText ?? "", /REAL-API-BODY/, "first-open resolves to the authored body without a second click");
    assert.match(s.firstOpenLoaded.bodyHtml ?? "", /<strong>PC-STRONG<\/strong>/, "body renders restricted markdown");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

/**
 * Phase-E-shaped reopen: row unmounts while its summary read is pending
 * and remounts (disclosure choice persisted in the provider above it)
 * still open. The remount must issue a fresh exact read and render the
 * body — never an orphaned permanent loading state. Deferred loader at
 * the IPC boundary, settled on schedule by the probe.
 */
test("main handoff summary: unmount-remount while pending re-reads and renders (Electron DOM)", async (t) => {
  const electronBinary = process.env.PI_ELECTRON_BINARY?.trim() || join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-main-handoff-remount-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { TranscriptDisclosureProvider } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/disclosure.tsx"))};
import { MainHandoffCheckpointRow } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/MainHandoffCheckpointRow.tsx"))};
const mark = { id: "cpHist", throughMessageId: "mHist", generation: 2, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 2 } };
window.__pending = [];
window.__calls = [];
const loader = (request) => {
  window.__calls.push(request.checkpointId + ":" + request.generation + ":" + request.throughMessageId);
  return new Promise((resolve) => { window.__pending.push({ request, resolve }); });
};
window.__settleNext = (text) => {
  const next = window.__pending.shift();
  if (!next) return false;
  next.resolve({ checkpointId: next.request.checkpointId, generation: next.request.generation, throughMessageId: next.request.throughMessageId, text });
  return true;
};
let setShow = null;
function Harness() {
  const [show, setShowState] = useState(true);
  setShow = setShowState;
  return show ? createElement(MainHandoffCheckpointRow, { mark, sessionId: "s1", loadSummary: loader }) : null;
}
window.__setShow = (show) => { flushSync(() => { setShow(show); }); };
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  createRoot(document.getElementById("root")).render(
    createElement(I18nextProvider, { i18n },
      createElement(TranscriptDisclosureProvider, null, createElement(Harness))));
});
`);
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = ${JSON.stringify(`(() => {
  const row = document.querySelector('[data-testid="main-handoff-checkpoint"]');
  const head = row && row.querySelector('[data-testid="handoff-summary-toggle"]');
  const body = row && row.querySelector('[data-testid="handoff-summary-body"]');
  const status = row && row.querySelector(".handoff-summary-status");
  return {
    present: Boolean(row),
    expanded: head ? head.getAttribute("aria-expanded") : null,
    text: body ? body.textContent : (status ? status.textContent : null),
    loaded: Boolean(body),
    calls: window.__calls ? window.__calls.slice() : null,
  };
})()`)}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const click = async () => {
    const pt = await win.webContents.executeJavaScript('(() => { const r = document.querySelector(".transcript-handoff-head").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await pause(300);
  };
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100 && !(await read().catch(() => null))?.present; i++) await pause(50);
    steps.mounted = await read();
    await click(); steps.expandedPending = await read();
    await win.webContents.executeJavaScript("window.__setShow(false)"); await pause(300);
    steps.unmounted = await read();
    await win.webContents.executeJavaScript("window.__settleNext('STALE-UNMOUNTED')");
    await pause(250);
    await win.webContents.executeJavaScript("window.__setShow(true)"); await pause(400);
    steps.remountedPending = await read();
    await win.webContents.executeJavaScript("window.__settleNext('HISTORICAL-BODY')");
    await pause(400);
    steps.remountedLoaded = await read();
    console.log("MAIN_HANDOFF_REMOUNT_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("MAIN_HANDOFF_REMOUNT_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("MAIN_HANDOFF_REMOUNT_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("MAIN_HANDOFF_REMOUNT_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    assert.equal(s.expandedPending.expanded, "true");
    assert.deepEqual(s.expandedPending.calls, ["cpHist:2:mHist"]);
    assert.equal(s.unmounted.present, false, "row unmounted while pending");
    assert.equal(s.remountedPending.present, true);
    assert.equal(s.remountedPending.expanded, "true", "persisted disclosure choice reopens the remounted row");
    assert.deepEqual(s.remountedPending.calls, ["cpHist:2:mHist", "cpHist:2:mHist"], "remount issues a fresh exact read, not an orphaned loading state");
    assert.equal(s.remountedLoaded.loaded, true);
    assert.match(s.remountedLoaded.text ?? "", /HISTORICAL-BODY/, "remounted historical row renders its body nonempty");
    assert.doesNotMatch(s.remountedLoaded.text ?? "", /STALE-UNMOUNTED/);
    const src = await read("apps/desktop/src/features/chat/transcript/MainHandoffCheckpointRow.tsx");
    assert.match(src, /loading[\s\S]{0,200}kind: "idle"/, "loading resets to idle on cleanup");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
