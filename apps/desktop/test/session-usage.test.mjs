import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { selectSessionUsage, foldUsageRows, mergeSessionUsageSelections } = await import(
  "../src/lib/session-usage.ts"
);
const { calculateCacheRate, contextOccupancyTokens } = await import(
  "../src/lib/context-usage.ts"
);
const { sumSessionTiming, combineSessionTimingTotals } = await import(
  "../src/lib/session-timing.ts"
);

/*
 * The inspector's provider-usage row and turn total are session figures, not
 * the last request: every own (non-child) request of the current main session
 * folds through the shared operation-deduping aggregation, earlier paged
 * history included. Child rows never join. The turn total is the same fold
 * restricted to the latest usage-bearing turn (the projection's turn boundary:
 * a non-nested user/system row or a compaction divider), so a multi-request
 * tool loop reports its whole turn instead of its final request alone.
 */

const at = "2026-09-08T00:00:00.000Z";
const row = (id, role, extra = {}) => ({ id, role, content: "", createdAt: at, ...extra });

const usageA = {
  inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 100,
  reasoningTokens: 50, totalTokens: 4_350,
  cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
  costStatus: "reported", operationId: "op-a", aggregation: "operation",
};
const usageB = { inputTokens: 500, outputTokens: 100, cacheReadTokens: 2_000, totalTokens: 2_600, operationId: "op-b", aggregation: "operation" };
const opC = {
  inputTokens: 4_000, outputTokens: 400, cacheReadTokens: 4_000, totalTokens: 8_400,
  operationId: "op-c", costStatus: "estimated",
};
const opD = {
  inputTokens: 5_000, outputTokens: 500, cacheReadTokens: 5_000, totalTokens: 10_500,
  operationId: "op-d", costStatus: "estimated",
};
// A settled turn whose own usage is the aggregate of its two requests: the
// ledger dedups the aggregate against its operations, never double-counts.
const usageTurn2 = {
  inputTokens: 9_000, outputTokens: 900, cacheReadTokens: 9_000, totalTokens: 18_900,
  costStatus: "estimated", aggregation: "aggregate", operations: [opC, opD],
};

const turn1 = [
  row("u1", "user"),
  row("a1", "assistant", { usage: usageA }),
  row("child1", "assistant", {
    parentToolCallId: "task-1",
    usage: { inputTokens: 999_000, outputTokens: 999, totalTokens: 999_999 },
  }),
  row("a2", "assistant", { usage: usageB }),
];
const turn2 = [
  row("u2", "user"),
  row("a3", "assistant", { usage: usageTurn2 }),
  row("a4", "assistant", { status: "streaming" }),
];
const fullTranscript = [...turn1, ...turn2];

test("session usage folds every own request and excludes child rows", () => {
  const { sessionUsage } = selectSessionUsage(fullTranscript);
  assert.equal(sessionUsage.inputTokens, 10_500);
  assert.equal(sessionUsage.outputTokens, 1_200);
  assert.equal(sessionUsage.cacheReadTokens, 14_000);
  assert.equal(sessionUsage.cacheWriteTokens, 100);
  assert.equal(sessionUsage.reasoningTokens, 50);
  assert.equal(sessionUsage.totalTokens, 25_850);
});

test("the turn total is the latest usage-bearing turn across its requests", () => {
  const { latestTurnUsage } = selectSessionUsage(fullTranscript);
  // Both requests of turn 2 (the aggregate's ledger), not its final request.
  assert.equal(latestTurnUsage.inputTokens, 9_000);
  assert.equal(latestTurnUsage.outputTokens, 900);
  assert.equal(latestTurnUsage.cacheReadTokens, 9_000);
  assert.equal(latestTurnUsage.totalTokens, 18_900);
  assert.equal(latestTurnUsage.cacheWriteTokens, undefined);
  assert.equal(latestTurnUsage.reasoningTokens, undefined);
  // Occupancy of that turn is its request sum, not the last request alone.
  assert.equal(contextOccupancyTokens(latestTurnUsage), 18_900);
});

test("a multi-request tool-loop turn sums every request, never the last alone", () => {
  const { latestTurnUsage } = selectSessionUsage(turn1);
  assert.equal(latestTurnUsage.inputTokens, 1_500);
  assert.equal(latestTurnUsage.outputTokens, 300);
  assert.equal(latestTurnUsage.cacheReadTokens, 5_000);
  assert.equal(latestTurnUsage.cacheWriteTokens, 100);
  assert.equal(latestTurnUsage.reasoningTokens, 50);
  assert.equal(latestTurnUsage.totalTokens, 6_950);
});

test("a trailing usage-less turn does not replace the latest measured turn", () => {
  const { latestTurnUsage } = selectSessionUsage([
    ...turn1,
    row("u3", "user"),
    row("a5", "assistant", { status: "streaming" }),
  ]);
  assert.equal(latestTurnUsage.inputTokens, 1_500);
  assert.equal(latestTurnUsage.totalTokens, 6_950);
});

test("a compaction divider ends the turn like a user row does", () => {
  const { latestTurnUsage } = selectSessionUsage(turn1, new Set(["a1"]));
  assert.equal(latestTurnUsage.inputTokens, 500);
  assert.equal(latestTurnUsage.totalTokens, 2_600);
});

test("a later user row with no measured turn keeps session usage whole", () => {
  const selection = selectSessionUsage([...fullTranscript, row("u9", "user")]);
  assert.equal(selection.sessionUsage.totalTokens, 25_850);
  assert.equal(selection.latestTurnUsage.totalTokens, 18_900);
});

test("overlapping history and live rows dedup by operation identity", () => {
  const earlier = turn1;
  const liveWindow = [...turn1, ...turn2]; // the retained window still holds turn 1
  const combined = foldUsageRows([...earlier, ...liveWindow]);
  assert.equal(combined.inputTokens, 10_500);
  assert.equal(combined.totalTokens, 25_850);
  // Folding the same page twice never double-counts its operations.
  const twice = foldUsageRows([...turn1, ...turn1]);
  assert.equal(twice.totalTokens, 6_950);
});

test("session timing totals carry the same deduped usage fold", () => {
  const earlierTotals = sumSessionTiming(turn1);
  assert.equal(earlierTotals.usage.totalTokens, 6_950);
  const liveTotals = sumSessionTiming([...turn1, ...turn2]);
  const combined = combineSessionTimingTotals(earlierTotals, liveTotals);
  assert.equal(combined.usage.inputTokens, 10_500);
  assert.equal(combined.usage.cacheReadTokens, 14_000);
  assert.equal(combined.usage.totalTokens, 25_850);
});

test("legacy unattributed rows still sum additively and join the session fold", () => {
  const legacy = { inputTokens: 700, outputTokens: 70, cacheReadTokens: 300, totalTokens: 1_070 };
  const selection = selectSessionUsage([
    row("u1", "user"),
    row("a1", "assistant", { usage: legacy }),
    row("a2", "assistant", { usage: { ...legacy } }),
  ]);
  assert.equal(selection.sessionUsage.inputTokens, 1_400);
  assert.equal(selection.sessionUsage.totalTokens, 2_140);
});

test("no usage-bearing own rows fold to absent, never an invented zero", () => {
  const selection = selectSessionUsage([
    row("u1", "user"),
    row("a1", "assistant", { status: "streaming" }),
    row("c1", "assistant", {
      parentToolCallId: "task-1",
      usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
    }),
  ]);
  assert.equal(selection.sessionUsage, undefined);
  assert.equal(selection.latestTurnUsage, undefined);
  assert.equal(foldUsageRows([]), undefined);
});

test("cache hit rate divides reads by the whole prompt: input + reads + writes", () => {
  // SDK input excludes both cache reads and writes, so the prompt the model
  // saw is their sum; writes are misses that belong in the denominator.
  assert.equal(calculateCacheRate(1_000, 3_000, 100), Math.round((3_000 / 4_100) * 100));
  assert.equal(calculateCacheRate(100, 300, 100), 60);
  // Session totals: 14_000 reads over 10_500 + 14_000 + 100 prompt tokens.
  assert.equal(calculateCacheRate(10_500, 14_000, 100), 57);
  // An absent write is zero for this denominator, not a disqualification.
  assert.equal(calculateCacheRate(100, 300), 75);
  assert.equal(calculateCacheRate(100, 300, undefined), 75);
  assert.equal(calculateCacheRate(100, 300, 0), 75);
  // All-cache-write prompt: nothing was served from cache.
  assert.equal(calculateCacheRate(0, 0, 50), 0);
  assert.equal(calculateCacheRate(0, 0, 0), undefined);
  assert.equal(calculateCacheRate(100, 300, -1), undefined);
  assert.equal(calculateCacheRate(100, 300, Number.NaN), undefined);
});

test("the same legacy row replayed across pages counts once, by row identity", () => {
  const legacy = { inputTokens: 700, outputTokens: 70, cacheReadTokens: 300, totalTokens: 1_070 };
  const replayed = [
    row("u1", "user"),
    row("a1", "assistant", { usage: legacy }),
    row("a1", "assistant", { usage: { ...legacy } }),
  ];
  const selection = selectSessionUsage(replayed);
  assert.equal(selection.sessionUsage.inputTokens, 700);
  assert.equal(selection.sessionUsage.totalTokens, 1_070);
  // Through timing totals over disjoint pages (history cursor vs live
  // window): each page folds its own rows, then they combine additively.
  const page = sumSessionTiming([row("a1", "assistant", { usage: legacy })]);
  const other = sumSessionTiming([row("a2", "assistant", { usage: { ...legacy } })]);
  const combined = combineSessionTimingTotals(page, other);
  assert.equal(combined.usage.inputTokens, 1_400);
});

test("a turn spanning the history boundary sums both sides", () => {
  // Earlier page ends mid-turn (its last segment is the open turn); the live
  // window continues the same turn with no user row between.
  const earlier = selectSessionUsage([
    row("u0", "user"),
    row("a0", "assistant", { usage: { ...usageA, operationId: "op-a0" } }),
    row("u1", "user"),
    row("a1", "assistant", { usage: usageA }),
  ]);
  const live = selectSessionUsage([
    row("a2", "assistant", { usage: usageB }),
    row("a3", "assistant", { status: "streaming" }),
  ]);
  const merged = mergeSessionUsageSelections(earlier, live);
  // Latest turn = a1 (earlier tail segment) + a2 (live head segment).
  assert.equal(merged.latestTurnUsage.inputTokens, 1_500);
  assert.equal(merged.latestTurnUsage.totalTokens, 6_950);
  // Session = every own request exactly once.
  assert.equal(merged.sessionUsage.inputTokens, 2_500);
  assert.equal(merged.sessionUsage.totalTokens, 11_300);
});

test("a live window starting with a user row keeps the earlier turn separate", () => {
  const earlier = selectSessionUsage([
    row("u1", "user"),
    row("a1", "assistant", { usage: usageA }),
  ]);
  const live = selectSessionUsage([
    row("u2", "user"),
    row("a2", "assistant", { usage: usageB }),
  ]);
  const merged = mergeSessionUsageSelections(earlier, live);
  assert.equal(merged.latestTurnUsage.inputTokens, 500);
  assert.equal(merged.sessionUsage.inputTokens, 1_500);
});
