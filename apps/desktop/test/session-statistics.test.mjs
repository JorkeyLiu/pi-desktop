/**
 * The inspector's earlier-history fold crosses three boundaries in order:
 * the renderer asks Electron Main once (`sessionGetStatistics`), Main asks
 * host-core once (`session.getStatistics`), and the returned own-row prefix
 * folds against the live window in ONE `sumSessionTiming` pass over the
 * merged sequence (live rows win same-id prefix overlaps) — never a
 * second host-side aggregate, never 1000/256 legacy pages on the supported
 * path, and never a prefix-totals/live-totals merge that would lose the
 * user-turn boundary at the seam. Unsupported surfaces (remote/native, and a local host that
 * predates the method) fall back to the legacy pager; every other failure
 * stays visible instead of silently degrading.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import * as historyScopeForward from "../electron/main/ipc/history-scope-forward.ts";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const backendRouterModule = await import("../electron/main/remote/backend-router.ts");

const {
  foldSessionTimingStatisticsWithLive,
  loadEarlierSessionTiming,
  loadEarlierSessionTimingWithStatistics,
  StatisticsUnavailableError,
  sumSessionTiming,
} = await import("../src/lib/session-timing.ts");
const { selectSessionUsage } = await import("../src/lib/session-usage.ts");

const at = (offsetMs) => new Date(Date.UTC(2026, 9, 1) + offsetMs).toISOString();
const usage = (totalTokens, operationId) => ({
  inputTokens: totalTokens,
  outputTokens: 0,
  totalTokens,
  ...(operationId ? { operationId } : {}),
});

function loadSessionIpc(hostCall) {
  const file = new URL("../electron/main/ipc/session-ipc.ts", import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const handlers = new Map();
  const calls = [];
  const host = {
    call: async (method, input) => {
      calls.push({ method, input });
      return hostCall(method, input);
    },
  };
  const mod = { exports: {} };
  const shared = { ErrorCodes, IPC, IPC_WHITELIST };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      const imports = {
        electron: { shell: {} },
        "node:fs": fs,
        "node:path": path,
        "@pi-desktop/shared": shared,
        "../importers": {},
        "./history-scope-forward": historyScopeForward,
        "../services/session-collaboration": { readSessionCollaboration: async () => ({}) },
        "../bootstrap/remote-hosts.js": { getActiveRemoteHostsBoot: () => null },
"../remote/backend-router": backendRouterModule,
"../remote/backend-router.js": backendRouterModule,
        "../services/session-search": { searchSessionsAcrossSources: async () => ({}) },
      };
      assert.ok(Object.hasOwn(imports, id), `unexpected IPC dependency: ${id}`);
      return imports[id];
    },
    mod.exports,
    mod,
  );
  mod.exports.registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => null,
    dataDir: "/tmp",
    activeTurns: new Map(),
    sessionProjects: new Map(),
    persistenceOutbox: { waitForSession: async () => ({ remaining: 0, failed: 0, paused: false }) },
    logger: { app: () => undefined },
    plugins: { broadcastEvent: () => undefined },
    sessionCapabilityContext: async () => ({ providers: {}, defaults: {} }),
    enrichSession: (session) => session,
    acquireSessionOperation: async () => () => undefined,
    stripWinLongPrefix: (value) => value,
  });
  return { handlers, calls };
}

test("frozen wire: one statistics request folds the physical prefix, no legacy paging", async () => {
  const rows = [
    { id: "u1", role: "user", createdAt: at(0) },
    { id: "a1", role: "assistant", createdAt: at(1_000), providerWaitMs: 100, modelStreamDurationMs: 2_000, responseDurationMs: 9_999, usage: usage(1_000, "op-1"), throughput: { tokens: 100, durationMs: 2_000, samples: 1, basis: "request" } },
    { id: "t1", role: "tool", createdAt: at(3_000), toolStatus: "success", toolCompletedAt: at(7_000), toolDurationMs: 4_000 },
    { id: "a2", role: "assistant", createdAt: at(8_000), providerWaitMs: 50, modelStreamDurationMs: 1_000, usage: usage(500) },
  ];
  let pageReads = 0;
  const totals = await loadEarlierSessionTimingWithStatistics(
    4,
    async (messageBefore) => {
      assert.equal(messageBefore, 4);
      return { supported: true, rows, startsWithBoundary: true };
    },
    async () => {
      pageReads += 1;
      throw new Error("legacy paging must not run on the statistics path");
    },
  );
  assert.equal(totals.kind, "statistics");
  assert.deepEqual(totals.rows, rows);
  assert.equal(totals.startsWithBoundary, true);
  // The caller folds prefix + live window in ONE pass; with an empty live
  // window that equals the prefix fold the paged path would produce.
  const folded = foldSessionTimingStatisticsWithLive(totals.rows, [], totals.startsWithBoundary);
  assert.deepEqual(folded, sumSessionTiming(rows));
  assert.equal(folded.providerWaitMs, 150);
  assert.equal(folded.modelResponseMs, 3_000);
  assert.equal(folded.toolMessageCount, 1);
  assert.deepEqual(folded.throughput, { tokens: 100, durationMs: 2_000, samples: 1, basis: "request" });
  assert.equal(folded.usage.totalTokens, 1_500);
  assert.equal(pageReads, 0);
});

test("differential: statistics prefix equals legacy paging over the same physical rows", async () => {
  const stamp = (s) => at(s * 1_000);
  const rows = [
    { id: "u1", role: "user", createdAt: stamp(0) },
    { id: "a1", role: "assistant", createdAt: stamp(1), providerWaitMs: 10, modelStreamDurationMs: 100, usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1_000, operationId: "op-1", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, costStatus: "reported", aggregation: "operation" } },
    { id: "t1", role: "tool", createdAt: stamp(2), toolStatus: "success", toolCompletedAt: stamp(5), toolDurationMs: 3_000 },
    // Nested child facts ride in the prefix but never join the parent fold.
    { id: "c1", role: "assistant", createdAt: stamp(3), parentToolCallId: "t1", providerWaitMs: 999, modelStreamDurationMs: 999, usage: usage(777, "op-child"), throughput: { tokens: 777, durationMs: 1_000, samples: 1, basis: "request" } },
    { id: "c2", role: "tool", createdAt: stamp(3), nestedParentToolCallId: "t1", toolDurationMs: 999 },
    { id: "a2", role: "assistant", createdAt: stamp(6), providerWaitMs: 20, responseDurationMs: 200, usage: { ...usage(2_000), cacheReadTokens: 5_000, cacheWriteTokens: 100, reasoningTokens: 7 } },
    // Legacy replay of a1's operation under a second row id: operation dedup counts it once.
    { id: "a1-replay", role: "assistant", createdAt: stamp(7), usage: usage(1_000, "op-1") },
    { id: "u2", role: "user", createdAt: stamp(8) },
    { id: "a3", role: "assistant", createdAt: stamp(9), modelStreamDurationMs: 300, usage: usage(300, "op-3") },
  ];
  const pages = new Map([
    [rows.length, { messages: rows.slice(3), messageStart: 3, hasMoreBefore: true }],
    [3, { messages: rows.slice(0, 3), messageStart: 0, hasMoreBefore: false }],
  ]);
  // Independent oracle, hand-computed from the rows above (NOT derived from
  // either implementation): own provider waits 10 (a1) + 20 (a2) = 30; own
  // model spans 100 (a1, modelStream wins) + 200 (a2, legacy response) +
  // 300 (a3) = 600; one own tool row 2s->5s = 3000ms placed interval; own
  // throughput only a1 is excluded here (no throughput field on a1 in this
  // fixture beyond the child row) so it stays absent; session usage unions
  // op-1 (1000, replay deduped) + a2 legacy (2000+5000 cacheRead+100
  // cacheWrite+7 reasoning) + op-3 (300). The latest turn is a3 alone (300)
  // because u2 opens a fresh turn after a2.
  const HAND_EXPECTED = {
    providerWaitMs: 30,
    modelResponseMs: 600,
    toolMessageCount: 1,
    toolTimingCount: 1,
    sessionTotalTokens: 3_300,
    sessionInputTokens: 900 + 2_000 + 300,
    sessionOutputTokens: 100,
    sessionCacheReadTokens: 5_000,
    sessionCacheWriteTokens: 100,
    sessionReasoningTokens: 7,
    latestTurnTotalTokens: 300,
  };
  const legacy = await loadEarlierSessionTiming(rows.length, async (o) => pages.get(o.messageBefore) ?? null);
  const loaded = await loadEarlierSessionTimingWithStatistics(
    rows.length,
    async () => ({ supported: true, rows, startsWithBoundary: true }),
    async () => { throw new Error("no paging expected"); },
  );
  assert.equal(loaded.kind, "statistics");
  const viaStats = foldSessionTimingStatisticsWithLive(loaded.rows, [], loaded.startsWithBoundary);
  // Every additive/session figure matches the paged fold exactly. The one
  // divergence is latestTurnUsage at a page seam: the paged merge joins the
  // earlier page's last turn into the later page's latest turn whenever the
  // later page opens mid-turn, even when that page later crosses its own
  // user boundary — so legacy reports a1+a3 (1300) across the u2 turn. The
  // one-fold statistics prefix keeps the projection's turn boundary (a3
  // only, 300), matching selectSessionUsage over the full rows. Recorded
  // here as the seam contract question for the caller; the merge itself is
  // not changed by this feature.
  const stripLatestTurn = (totals) => {
    const copy = structuredClone(totals);
    delete copy.usageSelection.latestTurnUsage;
    return copy;
  };
  assert.deepEqual(stripLatestTurn(viaStats), stripLatestTurn(legacy));
  assert.deepEqual(
    viaStats.usageSelection.latestTurnUsage,
    selectSessionUsage(rows).latestTurnUsage,
  );
  // Hand-oracle assertions on BOTH paths: every figure below was computed by
  // hand from the fixture rows, independent of sumSessionTiming/selectSessionUsage.
  for (const [path, totals] of [["statistics", viaStats], ["legacy", legacy]]) {
    assert.equal(totals.providerWaitMs, HAND_EXPECTED.providerWaitMs, path);
    assert.equal(totals.modelResponseMs, HAND_EXPECTED.modelResponseMs, path);
    assert.equal(totals.toolMessageCount, HAND_EXPECTED.toolMessageCount, path);
    assert.equal(totals.toolTimingCount, HAND_EXPECTED.toolTimingCount, path);
    assert.equal(totals.usage.totalTokens, HAND_EXPECTED.sessionTotalTokens, path);
    assert.equal(totals.usage.inputTokens, HAND_EXPECTED.sessionInputTokens, path);
    assert.equal(totals.usage.outputTokens, HAND_EXPECTED.sessionOutputTokens, path);
    assert.equal(totals.usage.cacheReadTokens, HAND_EXPECTED.sessionCacheReadTokens, path);
    assert.equal(totals.usage.cacheWriteTokens, HAND_EXPECTED.sessionCacheWriteTokens, path);
    assert.equal(totals.usage.reasoningTokens, HAND_EXPECTED.sessionReasoningTokens, path);
    assert.equal(totals.throughput, undefined, path);
  }
  // The single documented correctness delta: latestTurnUsage across the
  // page seam. Legacy merge joins the earlier page tail turn (a1, 1000)
  // into the later page's latest turn (a3, 300) = 1300 — a pre-existing
  // legacy seam defect (the later page crossed u2's boundary). The single
  // fold keeps the projection boundary: a3 alone = 300. Legacy fallback
  // behavior is otherwise unchanged by this feature.
  assert.equal(legacy.usageSelection.latestTurnUsage.totalTokens, 1_300);
  assert.equal(viaStats.usageSelection.latestTurnUsage.totalTokens, HAND_EXPECTED.latestTurnTotalTokens);
  assert.equal(viaStats.usage.totalTokens, 1_000 + 2_000 + 300);
  assert.equal(viaStats.toolMessageCount, 1);
});

test("physical seam: returned startsWithBoundary overrides the prefix fold's own seam", async () => {
  // The prefix's first physical row is mid-turn (its user row sits at/after
  // the boundary in the live window), so the host reports false even though
  // the folded rows alone would open with a boundary.
  const rows = [
    { id: "u1", role: "user", createdAt: at(0) },
    { id: "a1", role: "assistant", createdAt: at(1_000), usage: usage(100) },
  ];
  const loaded = await loadEarlierSessionTimingWithStatistics(
    2,
    async () => ({ supported: true, rows, startsWithBoundary: false }),
    async () => { throw new Error("no paging expected"); },
  );
  assert.equal(loaded.kind, "statistics");
  const liveMessages = [
    { id: "a2", role: "assistant", content: "", createdAt: at(2_000), usage: usage(50) },
  ];
  // One sequence: the prefix opens mid-turn (host seam false), so the live
  // assistant request joins the prefix's last turn across the seam.
  const totals = foldSessionTimingStatisticsWithLive(
    loaded.rows,
    liveMessages,
    loaded.startsWithBoundary,
  );
  assert.equal(totals.usageSelection.startsWithBoundary, false);
  assert.equal(totals.usageSelection.latestTurnUsage.totalTokens, 150);
  assert.equal(totals.usage.totalTokens, 150);
});

test("unsupported falls back to legacy paging; real errors never do", async () => {
  const page = {
    messages: [{ id: "a1", role: "assistant", createdAt: at(0), modelStreamDurationMs: 42 }],
    messageStart: 0,
    hasMoreBefore: false,
  };
  let reads = 0;
  const fallback = await loadEarlierSessionTimingWithStatistics(
    1,
    async () => ({ supported: false }),
    async () => { reads += 1; return page; },
  );
  assert.equal(fallback.kind, "legacy");
  assert.equal(fallback.totals.modelResponseMs, 42);
  assert.equal(reads, 1);

  // The tagged unsupported error (old local host) takes the same fallback.
  reads = 0;
  const tagged = await loadEarlierSessionTimingWithStatistics(
    1,
    async () => { throw new StatisticsUnavailableError(); },
    async () => { reads += 1; return page; },
  );
  assert.equal(tagged.kind, "legacy");
  assert.equal(tagged.totals.modelResponseMs, 42);
  assert.equal(reads, 1);

  // A decode/IO-class failure surfaces as-is; paging must not mask it.
  reads = 0;
  await assert.rejects(
    loadEarlierSessionTimingWithStatistics(
      1,
      async () => { throw Object.assign(new Error("host stats decode failed"), { errorCode: "INTERNAL" }); },
      async () => { reads += 1; return page; },
    ),
    /decode failed/,
  );
  assert.equal(reads, 0);

  // rows:null for a known-supported call is an error state, never fallback.
  reads = 0;
  await assert.rejects(
    loadEarlierSessionTimingWithStatistics(
      1,
      async () => ({ supported: true, rows: null, startsWithBoundary: true }),
      async () => { reads += 1; return page; },
    ),
    /unavailable/,
  );
  assert.equal(reads, 0);
});

test("abort discards the statistics result instead of folding a partial prefix", async () => {
  const controller = new AbortController();
  let reads = 0;
  const totals = await loadEarlierSessionTimingWithStatistics(
    3,
    async () => {
      controller.abort();
      return { supported: true, rows: [{ id: "a1", role: "assistant", createdAt: at(0), modelStreamDurationMs: 5 }], startsWithBoundary: true };
    },
    async () => { reads += 1; return null; },
    controller.signal,
  );
  assert.deepEqual(totals, { kind: "legacy", totals: sumSessionTiming([]) });
  assert.equal(reads, 0);
});

test("host canonical contract: duplicate ids and missing required fields are protocol errors, never dropped", async () => {
  const good = { id: "a1", role: "assistant", createdAt: at(0), providerWaitMs: 5 };
  const noFallback = async () => { throw new Error("malformed statistics must not fall back"); };
  const cases = [
    // duplicate canonical id (even across owners): host guarantees uniqueness;
    // a repeat means the response is not the canonical prefix.
    [{ supported: true, rows: [good, { ...good }], startsWithBoundary: true }],
    [{ supported: true, rows: [good, { id: "a1", role: "assistant", createdAt: at(1) }], startsWithBoundary: true }],
    // missing required string fields
    [{ supported: true, rows: [{ role: "assistant", createdAt: at(0) }], startsWithBoundary: true }],
    [{ supported: true, rows: [{ id: "a1", createdAt: at(0) }], startsWithBoundary: true }],
    [{ supported: true, rows: [{ id: "a1", role: "assistant" }], startsWithBoundary: true }],
    [{ supported: true, rows: [{ id: 7, role: "assistant", createdAt: at(0) }], startsWithBoundary: true }],
    [{ supported: true, rows: [null], startsWithBoundary: true }],
    // malformed envelope shapes
    [{ supported: true, rows: "nope", startsWithBoundary: true }],
    [{ supported: true, startsWithBoundary: true }],
    [{ supported: true, rows: [good], startsWithBoundary: "yes" }],
    [{ supported: true, rows: [good] }],
    [null],
    ["garbage"],
  ];
  for (const [response] of cases) {
    await assert.rejects(
      loadEarlierSessionTimingWithStatistics(2, async () => response, noFallback),
      /invalid session statistics|duplicate/i,
    );
  }
});

test("empty-string id is canonical-legal: folds normally, repeat empty id is a duplicate error", async () => {
  const rows = [
    { id: "", role: "assistant", createdAt: at(0), providerWaitMs: 11, modelStreamDurationMs: 22 },
  ];
  const totals = await loadEarlierSessionTimingWithStatistics(
    1,
    async () => ({ supported: true, rows, startsWithBoundary: true }),
    async () => { throw new Error("no paging expected"); },
  );
  assert.equal(totals.kind, "statistics");
  const foldedEmptyId = foldSessionTimingStatisticsWithLive(totals.rows, [], totals.startsWithBoundary);
  assert.equal(foldedEmptyId.providerWaitMs, 11);
  assert.equal(foldedEmptyId.modelResponseMs, 22);
  await assert.rejects(
    loadEarlierSessionTimingWithStatistics(
      2,
      async () => ({ supported: true, rows: [rows[0], { ...rows[0] }], startsWithBoundary: true }),
      async () => { throw new Error("no fallback"); },
    ),
    /duplicate/i,
  );
});

test("unknown optional row fields are stripped at load, known facts kept as-is (no clamping)", async () => {
  const rows = [{
    id: "a1", role: "assistant", createdAt: at(0),
    providerWaitMs: 3, bogusField: "drop me", content: "also drop",
  }];
  const totals = await loadEarlierSessionTimingWithStatistics(
    1,
    async () => ({ supported: true, rows, startsWithBoundary: false }),
    async () => { throw new Error("no paging expected"); },
  );
  assert.equal(totals.kind, "statistics");
  const foldedStripped = foldSessionTimingStatisticsWithLive(totals.rows, [], totals.startsWithBoundary);
  assert.equal(foldedStripped.providerWaitMs, 3);
  assert.equal(foldedStripped.usageSelection.startsWithBoundary, false);
  assert.equal(foldedStripped.rows, undefined);
});

test("electron handler: local host call, exact old-host unsupported conversion, remote/native unsupported", async () => {
  assert.equal(IPC.invoke.sessionGetStatistics, "pi-desktop/session/statistics");
  assert.ok(IPC_WHITELIST.has(IPC.invoke.sessionGetStatistics));

  const rows = [{ id: "a1", role: "assistant", status: "complete", createdAt: at(0), usage: usage(10) }];
  const ok = loadSessionIpc(async (method, input) => {
    assert.equal(method, "session.getStatistics");
    assert.deepEqual(input, { id: "s1", messageBefore: 7 });
    return { rows, startsWithBoundary: false };
  });
  const handler = ok.handlers.get(IPC.invoke.sessionGetStatistics);
  assert.equal(typeof handler, "function");
  assert.deepEqual(await handler({ id: "s1", messageBefore: 7 }), {
    supported: true,
    rows,
    startsWithBoundary: false,
  });

  // Unknown session: host rows:null stays a supported null, never fallback.
  const unknown = loadSessionIpc(async () => ({ rows: null, startsWithBoundary: true }));
  assert.deepEqual(await unknown.handlers.get(IPC.invoke.sessionGetStatistics)({ id: "nope", messageBefore: 0 }), {
    supported: true,
    rows: null,
    startsWithBoundary: true,
  });

  // Old local host: only the exact method-not-found code pair converts.
  const oldHost = loadSessionIpc(async () => {
    throw Object.assign(new Error("method not found: session.getStatistics"), {
      code: -32601,
      errorCode: "NOT_FOUND",
    });
  });
  assert.deepEqual(await oldHost.handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 1 }), { supported: false });

  // Same code, different errorCode (or vice versa) must stay a visible error.
  for (const error of [
    Object.assign(new Error("gone"), { code: -32601, errorCode: "SESSION_NOT_FOUND" }),
    Object.assign(new Error("bad decode"), { code: -32700, errorCode: "NOT_FOUND" }),
    Object.assign(new Error("io"), { errorCode: "HOST_UNAVAILABLE" }),
  ]) {
    const failing = loadSessionIpc(async () => { throw error; });
    await assert.rejects(
      failing.handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 1 }),
      (thrown) => thrown === error,
    );
  }

  // Malformed remote ids fail closed in the handler even though the router
  // bypassed them to this local capability handler.
  await assert.rejects(
    ok.handlers.get(IPC.invoke.sessionGetStatistics)({ id: "remote:broken", messageBefore: 1 }),
    (thrown) => thrown?.errorCode === "INVALID_ARGUMENT",
  );

  // A malformed host statistics response is a protocol error, never a
  // coerced empty/null/unsupported answer.
  for (const badResult of [
    { rows: [{ role: "assistant", createdAt: at(0) }], startsWithBoundary: true },
    { rows: [{ id: "a1", role: "assistant", createdAt: at(0) }, { id: "a1", role: "assistant", createdAt: at(1) }], startsWithBoundary: true },
    { rows: "nope", startsWithBoundary: true },
    { rows: [], startsWithBoundary: "yes" },
    null,
  ]) {
    const bad = loadSessionIpc(async () => badResult);
    await assert.rejects(
      bad.handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 1 }),
      /invalid session statistics|duplicate/i,
    );
  }

  // Remote and native ids never reach a host; they report unsupported so the
  // renderer keeps its legacy paging for those backends.
  let hostCalls = 0;
  const remoteNative = loadSessionIpc(async () => { hostCalls += 1; return { rows: [], startsWithBoundary: true }; });
  const remoteNativeHandler = remoteNative.handlers.get(IPC.invoke.sessionGetStatistics);
  assert.deepEqual(await remoteNativeHandler({ id: "remote:h:s1", messageBefore: 1 }), { supported: false });
  assert.deepEqual(await remoteNativeHandler({ id: "native-pi:codex:a1", messageBefore: 1 }), { supported: false });
  assert.equal(hostCalls, 0);

  // Malformed params are rejected before any host call: messageBefore is a
  // required non-negative integer.
  for (const input of [
    { id: "s1" },
    { id: "s1", messageBefore: -1 },
    { id: "s1", messageBefore: 1.5 },
    { id: "s1", messageBefore: "3" },
    { id: "", messageBefore: 0 },
    null,
  ]) {
    await assert.rejects(remoteNativeHandler(input), /INVALID_ARGUMENT|messageBefore|session id/);
  }
  assert.equal(hostCalls, 0);
});

test("statistics rows never carry content: handler projects to the frozen row shape", async () => {
  const dirty = [{
    id: "a1", role: "assistant", status: "complete", createdAt: at(0),
    content: "secret body", blocks: [{ type: "text", text: "hidden" }],
    toolName: "Read", usage: usage(10),
  }];
  const { handlers } = loadSessionIpc(async () => ({ rows: dirty, startsWithBoundary: true }));
  const result = await handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 1 });
  assert.equal(result.supported, true);
  assert.equal(result.rows[0].content, undefined);
  assert.equal(result.rows[0].blocks, undefined);
  assert.equal(result.rows[0].toolName, undefined);
  assert.deepEqual(Object.keys(result.rows[0]).sort(), ["createdAt", "id", "role", "status", "usage"]);
});


test("single fold: retained older live row replaces its prefix copy once (no double count, live wins)", () => {
  // The prefix carries a1's durable facts (provider 10, model 100, usage
  // op-1 1000, throughput absent). The retained live copy of a1 is newer:
  // provider 25, model 250, same operation op-1 at 1200, throughput set.
  // Hand-computed one-fold result: provider 25 (live), model 250 (live),
  // usage 1200 once (operation union keeps the larger live report),
  // throughput from the live row only. A two-totals merge would instead
  // report provider 35 / model 350 / usage 2200-or-operation-union quirks.
  const prefix = [
    { id: "u1", role: "user", createdAt: at(0) },
    { id: "a1", role: "assistant", createdAt: at(1_000), providerWaitMs: 10, modelStreamDurationMs: 100, usage: usage(1_000, "op-1") },
  ];
  const live = [
    { id: "a1", role: "assistant", content: "", createdAt: at(1_000), providerWaitMs: 25, modelStreamDurationMs: 250, usage: usage(1_200, "op-1"), throughput: { tokens: 40, durationMs: 500, samples: 1, basis: "request" } },
    { id: "u2", role: "user", content: "", createdAt: at(2_000) },
    { id: "a2", role: "assistant", content: "", createdAt: at(3_000), providerWaitMs: 5, modelStreamDurationMs: 50, usage: usage(300, "op-2") },
  ];
  const totals = foldSessionTimingStatisticsWithLive(prefix, live, true);
  assert.equal(totals.providerWaitMs, 25 + 5);
  assert.equal(totals.modelResponseMs, 250 + 50);
  assert.deepEqual(totals.throughput, { tokens: 40, durationMs: 500, samples: 1, basis: "request" });
  assert.equal(totals.usage.totalTokens, 1_200 + 300);
  // User boundary u2 survives the single sequence: latest turn is a2 alone.
  assert.equal(totals.usageSelection.latestTurnUsage.totalTokens, 300);
  // Matches an independent fold over the hand-merged sequence (live copy at
  // the prefix slot, then the remaining live rows in order).
  const handMerged = [prefix[0], live[0], live[1], live[2]];
  assert.deepEqual(totals, { ...sumSessionTiming(handMerged), usageSelection: { ...sumSessionTiming(handMerged).usageSelection, startsWithBoundary: true } });
});

test("electron handler forwards boundaryMessageId only when present; bad anchor shape rejected pre-host", async () => {
  const seen = [];
  const { handlers } = loadSessionIpc(async (method, input) => {
    seen.push(input);
    return { rows: [], startsWithBoundary: true };
  });
  const handler = handlers.get(IPC.invoke.sessionGetStatistics);
  assert.deepEqual(await handler({ id: "s1", messageBefore: 3, boundaryMessageId: "" }), {
    supported: true, rows: [], startsWithBoundary: true,
  });
  assert.deepEqual(seen[0], { id: "s1", messageBefore: 3, boundaryMessageId: "" });
  await handler({ id: "s1", messageBefore: 3 });
  assert.deepEqual(seen[1], { id: "s1", messageBefore: 3 });
  for (const bad of [
    { id: "s1", messageBefore: 3, boundaryMessageId: 9 },
    { id: "s1", messageBefore: 3, boundaryMessageId: null },
  ]) {
    await assert.rejects(handler(bad), /INVALID_ARGUMENT|boundaryMessageId/);
  }
  assert.equal(seen.length, 2, "malformed anchor must never reach the host");
});

test("electron handler maps only the three frozen unsupportedReasons; conflicts and unknowns are decode errors", async () => {
  for (const reason of ["ambiguousMessageIdentity", "legacyPackedIdentity", "unstableSource"]) {
    const { handlers } = loadSessionIpc(async () => ({ unsupportedReason: reason }));
    assert.deepEqual(
      await handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 5 }),
      { supported: false },
      reason,
    );
  }
  // Unknown reason, non-string reason, and known reasons riding a normal or
  // conflicting rows envelope must all stay visible protocol errors — never
  // a generalized fallback (the renderer would silently page instead).
  for (const badResult of [
    { unsupportedReason: "somethingNew" },
    { unsupportedReason: 42 },
    { unsupportedReason: "unstableSource", rows: [], startsWithBoundary: true },
    { unsupportedReason: "ambiguousMessageIdentity", rows: null, startsWithBoundary: false },
    { unsupportedReason: "legacyPackedIdentity", rows: [{ id: "a1", role: "assistant", createdAt: at(0) }] },
  ]) {
    const { handlers } = loadSessionIpc(async () => badResult);
    await assert.rejects(
      handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 5 }),
      /invalid session statistics/i,
    );
  }
  // Genuine failures keep surfacing unchanged: stale anchor (1008) and I/O.
  for (const error of [
    Object.assign(new Error("stale boundary"), { code: 1008, errorCode: "STALE_BOUNDARY" }),
    Object.assign(new Error("disk read failed"), { errorCode: "INTERNAL" }),
  ]) {
    const { handlers } = loadSessionIpc(async () => { throw error; });
    await assert.rejects(
      handlers.get(IPC.invoke.sessionGetStatistics)({ id: "s1", messageBefore: 5, boundaryMessageId: "gone" }),
      (thrown) => thrown === error,
    );
  }
});
