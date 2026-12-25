import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  getSessionMessageSnapshot,
  peekSessionMessageSnapshot,
  registerSessionMessageAppend,
  registerSessionMessageInsert,
  registerSessionMessageReplacement,
  registerSessionMessageReplacements,
  registerSessionMessageRewrite,
  snapshotHasProjectedChildRows,
} = await import("../src/lib/session-transcript-updates.ts");
const {
  dedupeSessionMessages,
  preserveFullChildRows,
  upsertLiveSessionMessage,
} = await import("../src/lib/session-transcript.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { isProjectedChildMessage } = await import("@pi-desktop/shared");

const message = (id, overrides = {}) => ({
  id, role: "assistant", content: id, createdAt: "2026-09-30T00:00:00Z", ...overrides,
});
const projected = (id, overrides = {}) => message(id, {
  parentToolCallId: "call-1",
  childPayloadSummary: { hasContent: true, hasThinking: false },
  ...overrides,
});
const presence = (rows) => snapshotHasProjectedChildRows(peekSessionMessageSnapshot(rows));

test("cold build counts projected rows exactly; malformed summaries are not projected", () => {
  const empty = [];
  assert.equal(getSessionMessageSnapshot(empty).projectedChildCount, 0);
  assert.equal(presence(empty), false);

  const rows = [message("a"), projected("b"), message("c"), projected("d")];
  const snapshot = getSessionMessageSnapshot(rows);
  assert.equal(snapshot.projectedChildCount, 2);
  assert.equal(presence(rows), true);
  assert.equal(isProjectedChildMessage(rows[1]), true);

  const malformed = [
    message("m1", { childPayloadSummary: null }),
    message("m2", { childPayloadSummary: { hasContent: "yes", hasThinking: true } }),
    message("m3", { childPayloadSummary: "summary" }),
    message("m4", { childPayloadSummary: {} }),
    message("m5", { childPayloadSummary: { hasContent: true } }),
  ];
  assert.equal(getSessionMessageSnapshot(malformed).projectedChildCount, 0);
  assert.equal(presence(malformed), false);
  for (const row of malformed) assert.equal(isProjectedChildMessage(row), false);
});

test("snapshot presence helper trusts no shape: invalid counts stay unknown", () => {
  assert.equal(snapshotHasProjectedChildRows(undefined), undefined);
  for (const bad of ["2", -1, 1.5, Number.NaN, null, undefined, {}]) {
    assert.equal(
      snapshotHasProjectedChildRows({ projectedChildCount: bad }),
      undefined,
      `count ${String(bad)} must not be trusted`,
    );
  }
  assert.equal(snapshotHasProjectedChildRows({ projectedChildCount: 0 }), false);
  assert.equal(snapshotHasProjectedChildRows({ projectedChildCount: 3 }), true);
});

test("append maintains the count in both directions and never mutates the old snapshot", () => {
  const base = [message("a"), projected("b")];
  const baseSnapshot = getSessionMessageSnapshot(base);
  assert.equal(baseSnapshot.projectedChildCount, 1);

  const withFull = registerSessionMessageAppend(base, [...base, message("c")]);
  assert.equal(getSessionMessageSnapshot(withFull).projectedChildCount, 1);
  assert.equal(presence(withFull), true);

  const withProjected = registerSessionMessageAppend(withFull, [...withFull, projected("d")]);
  assert.equal(getSessionMessageSnapshot(withProjected).projectedChildCount, 2);

  // Restoration direction through appends of full rows keeps, never drops, the existing count.
  assert.equal(baseSnapshot.projectedChildCount, 1, "published snapshot is immutable");
  assert.equal(getSessionMessageSnapshot(base), baseSnapshot);

  // A duplicate-id append forks to a rewrite; the count still describes the new array.
  const duplicated = registerSessionMessageAppend(withProjected, [...withProjected, projected("a")]);
  assert.equal(getSessionMessageSnapshot(duplicated).projectedChildCount, 3);
  assert.equal(getSessionMessageSnapshot(duplicated).unique, false);
});

test("replacement, restoration to full, and multi-replacement keep the count exact", () => {
  const rows = [message("a"), message("b"), projected("c")];
  getSessionMessageSnapshot(rows);

  const toProjected = [...rows];
  toProjected[0] = projected("a");
  registerSessionMessageReplacement(rows, toProjected, 0);
  assert.equal(getSessionMessageSnapshot(toProjected).projectedChildCount, 2);

  const restored = [...toProjected];
  restored[0] = message("a", { content: "full again" });
  restored[2] = message("c", { content: "full too" });
  registerSessionMessageReplacements(toProjected, restored, [0, 2, 2]);
  assert.equal(getSessionMessageSnapshot(restored).projectedChildCount, 0);
  assert.equal(presence(restored), false, "restoration to full clears presence");

  // Same-row projected -> projected replacement keeps the count.
  const again = [...rows];
  again[2] = projected("c", { childPayloadSummary: { hasContent: false, hasThinking: true } });
  registerSessionMessageReplacement(rows, again, 2);
  assert.equal(getSessionMessageSnapshot(again).projectedChildCount, 1);

  // The live upsert path (tail streaming replacement) maintains it too.
  const live = upsertLiveSessionMessage(restored, projected("b"));
  assert.equal(getSessionMessageSnapshot(live).projectedChildCount, 1);
  const liveFull = upsertLiveSessionMessage(live, message("b"));
  assert.equal(getSessionMessageSnapshot(liveFull).projectedChildCount, 0);
});

test("insert and rewrite maintain the count; predecessors keep theirs", () => {
  const rows = [message("a"), message("c")];
  const before = getSessionMessageSnapshot(rows);

  const inserted = [rows[0], projected("b"), rows[1]];
  registerSessionMessageInsert(rows, inserted, 1);
  assert.equal(getSessionMessageSnapshot(inserted).projectedChildCount, 1);
  assert.equal(before.projectedChildCount, 0);

  const rewritten = [message("a")];
  registerSessionMessageRewrite(inserted, rewritten);
  assert.equal(getSessionMessageSnapshot(rewritten).projectedChildCount, 0);
  assert.equal(presence(rewritten), false);
  assert.equal(getSessionMessageSnapshot(inserted).projectedChildCount, 1);
});

test("branching from older generations keeps each lineage's count separate", () => {
  const gen0 = [message("a"), message("b")];
  getSessionMessageSnapshot(gen0);
  const gen1 = registerSessionMessageAppend(gen0, [...gen0, projected("c")]);
  assert.equal(getSessionMessageSnapshot(gen1).projectedChildCount, 1);

  // Append from the older prefix forks: the branch never sees gen1's entry.
  const branch = registerSessionMessageAppend(gen0, [...gen0, message("d")]);
  assert.equal(getSessionMessageSnapshot(branch).projectedChildCount, 0);
  assert.equal(presence(branch), false);
  assert.equal(getSessionMessageSnapshot(gen1).projectedChildCount, 1);
  assert.equal(getSessionMessageSnapshot(gen1).positions.has("d"), false);
});

test("duplicate ids: cold count is physical; dedupe recounts the normalized array", () => {
  const rows = [projected("a"), message("b"), message("a", { content: "full a last" })];
  assert.equal(getSessionMessageSnapshot(rows).projectedChildCount, 1);
  assert.equal(getSessionMessageSnapshot(rows).unique, false);

  const normalized = dedupeSessionMessages(rows);
  assert.deepEqual(normalized.map((row) => row.id), ["a", "b"]);
  assert.equal(normalized[0].content, "full a last");
  assert.equal(getSessionMessageSnapshot(normalized).projectedChildCount, 0);
  assert.equal(presence(normalized), false);

  const rows2 = [message("a"), message("b"), projected("a")];
  assert.equal(getSessionMessageSnapshot(rows2).projectedChildCount, 1);
  const normalized2 = dedupeSessionMessages(rows2);
  assert.equal(getSessionMessageSnapshot(normalized2).projectedChildCount, 1);
  assert.equal(normalized2[0], rows2[2], "last value wins and its projected shape is counted");
});

test("preserveFullChildRows: registered projected input preserves; registered clean input is identity", () => {
  const full = message("child", { parentToolCallId: "call-1", content: "full report" });
  const reduced = projected("child");
  const other = message("other");
  const existing = [other, full];
  getSessionMessageSnapshot(existing);

  const incoming = [other, reduced];
  getSessionMessageSnapshot(incoming);
  const preserved = preserveFullChildRows(existing, incoming);
  assert.equal(preserved[1], full, "registered projected row is replaced by the full cached copy");
  assert.equal(preserved[0], other);

  // No projected rows and a registered incoming array: identity, no copy.
  const clean = [message("other"), message("child", { content: "another full" })];
  getSessionMessageSnapshot(clean);
  assert.equal(preserveFullChildRows(existing, clean), clean);

  // Unregistered incoming still takes the conservative scan path and preserves.
  const cold = [projected("child"), message("other")];
  assert.equal(peekSessionMessageSnapshot(cold), undefined);
  const coldPreserved = preserveFullChildRows(existing, cold);
  assert.equal(coldPreserved[0], full);

  // Unregistered clean incoming keeps identity via the scan.
  const coldClean = [message("x")];
  assert.equal(preserveFullChildRows(existing, coldClean), coldClean);
  assert.equal(preserveFullChildRows(undefined, cold), cold);
});

test("cache publication reads no historical summaries when registration proves cleanliness", () => {
  let summaryReads = 0;
  const counted = (id) => ({
    ...message(id),
    get childPayloadSummary() { summaryReads += 1; return undefined; },
  });
  const history = Array.from({ length: 2_000 }, (_, index) => counted(`row-${index}`));
  let state = {
    activeSessionId: "s", messages: history, retainedTranscripts: {}, runningSessions: {}, sessionHistory: {},
  };
  const runtime = createSessionRuntime({
    get: () => state,
    set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
  });
  const window = { messageStart: 0, hasMoreBefore: true };
  runtime.cacheSessionTranscript("s", history, window);
  getSessionMessageSnapshot(history);

  const edited = upsertLiveSessionMessage(history, { ...history.at(-1), content: "tail update" });
  summaryReads = 0;
  const published = runtime.cacheSessionTranscript("s", edited, window);
  assert.equal(published, edited);
  assert.equal(summaryReads, 0, "neither preserve nor the marker scan reads historical rows");
  assert.deepEqual(runtime.sessionHistoryCache.get("s"), window);
});

function makeRuntime() {
  let state = {
    activeSessionId: "s", messages: [], retainedTranscripts: {}, runningSessions: {}, sessionHistory: {},
  };
  const runtime = createSessionRuntime({
    get: () => state,
    set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
  });
  return runtime;
}

test("cache window marker follows normalized actual content; omitted window is untouched", () => {
  const runtime = makeRuntime();
  const full = message("child", { parentToolCallId: "call-1", content: "full report" });
  const reduced = projected("child");
  const other = message("other");

  // Prime with the full rows, no window: history cache stays empty.
  runtime.cacheSessionTranscript("s", [other, full]);
  assert.equal(runtime.sessionHistoryCache.has("s"), false);

  // Omitted window: a later cache call must not touch the stored marker.
  runtime.cacheSessionTranscript("s", [other, full]);
  assert.equal(runtime.sessionHistoryCache.has("s"), false);

  // Supplied stale-projected window over a registered clean array: marker cleared.
  const cleanWindow = { messageStart: 0, hasMoreBefore: false, childPayloadProjected: true };
  const clean = [message("other"), message("child", { content: "fresh full" })];
  getSessionMessageSnapshot(clean);
  runtime.cacheSessionTranscript("s", clean, cleanWindow);
  assert.deepEqual(
    runtime.sessionHistoryCache.get("s"),
    { messageStart: 0, hasMoreBefore: false },
    "supplied marker is cleared when normalized content has no projected rows",
  );

  // Supplied window over a registered projected array with no full counterpart: marker set.
  const projectedRows = [other, projected("lone-child")];
  getSessionMessageSnapshot(projectedRows);
  const plainWindow = { messageStart: 0, hasMoreBefore: false };
  runtime.cacheSessionTranscript("s", projectedRows, plainWindow);
  assert.deepEqual(
    runtime.sessionHistoryCache.get("s"),
    { messageStart: 0, hasMoreBefore: false, childPayloadProjected: true },
  );

  // Omitted window again: the stored projected marker survives verbatim.
  const stored = runtime.sessionHistoryCache.get("s");
  runtime.cacheSessionTranscript("s", [other, full]);
  assert.equal(runtime.sessionHistoryCache.get("s"), stored);

  // Preservation restores the full row, so normalized content is clean and the marker clears,
  // even though the incoming array itself carried the projected row.
  runtime.cacheSessionTranscript("s", [other, full]);
  const incomingProjected = [other, projected("child")];
  getSessionMessageSnapshot(incomingProjected);
  const cached = runtime.cacheSessionTranscript("s", incomingProjected, { ...cleanWindow });
  assert.equal(cached[1], full, "full cached row stands over the reduced incoming row");
  assert.deepEqual(
    runtime.sessionHistoryCache.get("s"),
    { messageStart: 0, hasMoreBefore: false },
  );

  // Empty array with a supplied projected window: cleared, same as clean content.
  runtime.cacheSessionTranscript("s", [], { ...cleanWindow });
  assert.deepEqual(
    runtime.sessionHistoryCache.get("s"),
    { messageStart: 0, hasMoreBefore: false },
  );
});

test("cache marker for unregistered arrays still scans and reflects actual content", () => {
  const runtime = makeRuntime();
  const coldProjected = [message("other"), projected("child")];
  assert.equal(peekSessionMessageSnapshot(coldProjected), undefined);
  runtime.cacheSessionTranscript("s", coldProjected, { messageStart: 0, hasMoreBefore: false });
  assert.equal(runtime.sessionHistoryCache.get("s").childPayloadProjected, true);

  const coldClean = [message("other"), message("child")];
  runtime.cacheSessionTranscript("s", coldClean, {
    messageStart: 0, hasMoreBefore: false, childPayloadProjected: true,
  });
  assert.equal(runtime.sessionHistoryCache.get("s").childPayloadProjected, undefined);
});
