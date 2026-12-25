import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { register } from "node:module";
import test from "node:test";
import { loadInstrumentedTranscriptGrowth } from "./helpers/snapshot-instrumentation.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  buildTranscriptEntries,
  createSessionRuntime,
  getSessionMessageSnapshot,
  getTranscriptProjection,
  upsertLiveSessionMessage,
  counts,
  growth,
  resetCounts,
  dispose,
} = await loadInstrumentedTranscriptGrowth();
test.after(async () => {
  await dispose();
});

// Loaded-history growth diagnostic (deterministic counts, no wall time).
//
// The sibling copy-bounds suite proves the *projection* step is bounded by
// excluding the source edit from its measured window ("The row edit itself
// ... is outside the measured window"). This file measures the whole real
// wiring end to end — `upsertLiveSessionMessage` -> snapshot registration
// -> `cacheSessionTranscript` -> `getTranscriptProjection` — at 1k / 4k /
// 16k loaded active messages for one fixed text replacement, one tail
// append, and one mixed update, and checks every result against the
// independent `buildTranscriptEntries` oracle plus old-snapshot
// immutability.
//
// It is intentionally a DIAGNOSTIC, not a complexity budget: the linear
// costs below are recorded as the current baseline in the comment table
// and pinned by exact-count assertions so a drift is a conscious,
// reviewed change — not green-washed as a bound. When the measured costs
// are fixed, update the table and the pins together; until then a pin
// failure means "the baseline moved", never "the product regressed".
//
// Expected removed costs: cacheScans (preserve + marker) are now 0 at
// every size — the registered snapshot's exact projected-child count
// proves absence without scanning, so neither whole-history presence
// scan runs on the measured publication. The earlier baseline that
// recorded `n+n` (text-replacement) / `(n+1)+(n+1)` (tail-append) /
// `(n+3)+(n+3)` (mixed) cache scans is preserved verbatim in the
// "removed costs" table below as evidence; the current-baseline table
// is the one the pins assert.
//
// Baseline measured on this source identity (see test below):
//   git HEAD=2b30d91d806a2228031eed3e2f710e5ba0ccc18a (dirty tree; production
//   call sites are the
//   working-tree files the anchors are spliced into — the anchors throw
//   at load if that text drifts, which is the identity check that matters
//   here). Regenerate with:
//     node --test apps/desktop/test/transcript-loaded-history-growth-diagnostic.test.mjs
//   and read the printed DIAGNOSTIC table.
//
//   scenario            n      srcCopied blockList blockRows annRows annProbes projBlocks changedBlocks changedRows treapNodes cacheScans(preserve+marker)
//   text-replacement    1000   1000      16        64        0       0         16         1             64          70         1000+1000
//   text-replacement    4000   4000      63        64        0       0         63         1             64          111        4000+4000
//   text-replacement    16000  16000     250       64        0       0         250        1             64          118        16000+16000
//   tail-append         1000   1000      16        41        0       1         16         1             40          96         1001+1001
//   tail-append         4000   4000      63        33        0       1         63         1             32          159        4001+4001
//   tail-append         16000  16000     250       1         0       1         250        0             0           158        16001+16001
//   mixed               1000   2004      32        85        0       1         16         1             42          99         1003+1003
//   mixed               4000   8004      126       69        0       1         63         1             34          101        4003+4003
//   mixed               16000  32004     502       5         0       1         251        1             2           143        16003+16003
//
// Current baseline after the projected-presence fix (identical except
// cacheScans, which the registered snapshot count now proves at 0):
//   scenario            n      srcCopied blockList blockRows annRows annProbes projBlocks changedBlocks changedRows treapNodes cacheScans(preserve+marker)
//   text-replacement    1000   1000      16        64        0       0         16         1             64          70         0+0
//   text-replacement    4000   4000      63        64        0       0         63         1             64          111        0+0
//   text-replacement    16000  16000     250       64        0       0         250        1             64          118        0+0
//   tail-append         1000   1000      16        41        0       1         16         1             40          96         0+0
//   tail-append         4000   4000      63        33        0       1         63         1             32          159        0+0
//   tail-append         16000  16000     250       1         0       1         250        0             0           158        0+0
//   mixed               1000   2004      32        85        0       1         16         1             42          99         0+0
//   mixed               4000   8004      126       69        0       1         63         1             34          101        0+0
//   mixed               16000  32004     502       5         0       1         251        1             2           143        0+0
//
// Removed costs (earlier baseline above, cacheScans column only):
//   text-replacement 1000+1000 / 4000+4000 / 16000+16000;
//   tail-append 1001+1001 / 4001+4001 / 16001+16001;
//   mixed 1003+1003 / 4003+4003 / 16003+16003 — all now 0+0.
//
// What the counters are (all spliced into the bundled copy by
// exactly-once anchored transforms in helpers/snapshot-instrumentation.mjs;
// no production switches, no globals, no monkeypatching):
//   srcCopied   whole source-array element copies (normalized.slice() on
//               replacement; [...messages] / splice copy in
//               insertMessageByAnnouncementOrder on append)
//   blockList   snapshot block-list entries copied (blocks.slice())
//   blockRows   rows copied into rebuilt 64-row blocks
//   annRows     announcement-order rows inspected (reused-seed some() +
//               coordinate tail walk + splice shift) plus
//               preserveFullChildRows' incoming-length scan is reported
//               separately as cacheScans
//   projBlocks  blocks visited by mixedTransition's prefix scan
//               (changed-block row comparisons reported in the table too)
//   treapNodes  persistent-collection nodes created (path copies)
//   cacheScans  cache fallback scans that actually ran: the
//               preserveFullChildRows `some` and the normalized marker
//               `some`, each only when no registered exact count proves
//               presence/absence (0 on the registered clean path)
//
// Unmeasured runtime scans (named, not hidden): React rendering, the
// events-slice frame coalescing around the upsert, and any consumer that
// materializes a projection (toArray) are outside this window; the
// projection step here ends at the returned immutable snapshot, exactly
// as the sibling suite measures it.

const SIZES = [1_000, 4_000, 16_000];
const BLOCK_SIZE = 64;

const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-09-30T00:00:00.000Z", ...extra,
});

// Same shape as the sibling suite's fixture: alternating user/assistant
// rows, one announced Task + child so every projection index is populated,
// and a settled tail Task for the mixed scenario.
function fixture(count, { settledTaskAtTail = false } = {}) {
  const rows = [];
  for (let index = 0; index < count; index++) {
    rows.push(message(`m-${index}`, index % 2 ? "assistant" : "user", `Content ${index}`));
  }
  rows[10] = message("task", "tool", "", {
    toolName: "Task", toolCallId: "call-1", toolArgs: {},
    toolResult: { details: { delegationId: "dlg-1" } },
  });
  rows[11] = message("child", "assistant", "Child report", {
    parentToolCallId: "call-1", agentName: "worker",
  });
  if (settledTaskAtTail) {
    rows.push(message("tail-task", "tool", "", {
      toolName: "Task", toolCallId: "tail-call", toolArgs: {}, toolStatus: "running",
    }));
    rows.push(message("tail-child", "assistant", "First tail report", {
      parentToolCallId: "tail-call", agentName: "worker",
    }));
  }
  return rows;
}

function materialize(sequence) {
  return Array.isArray(sequence) ? sequence : sequence.toArray();
}

function assertMatchesOracle(messages, projection, label) {
  const expected = buildTranscriptEntries(messages, []);
  assert.deepEqual(materialize(projection.entries), expected.entries, `${label}: entries vs full builder`);
  assert.deepEqual(materialize(projection.visible), expected.visible, `${label}: visible vs full builder`);
  assert.deepEqual(materialize(projection.history), expected.entries.slice(0, -1), `${label}: history vs full builder`);
}

// Minimal real StoreAccess for createSessionRuntime: the harness pattern
// from session-runtime-updates.test.mjs, reduced to what
// cacheSessionTranscript actually touches (get/set are never invoked by
// cacheSessionTranscript itself; syncTranscriptProjection is).
function makeRuntime() {
  let state = {
    activeSessionId: "diag",
    messages: [],
    retainedTranscripts: {},
    runningSessions: {},
    sessionHistory: {},
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const next = typeof patch === "function" ? patch(state) : patch;
      state = { ...state, ...next };
    },
  };
  return { runtime: createSessionRuntime(access), state: () => state };
}

function snapshotOf(rows) {
  return {
    snapshot: getSessionMessageSnapshot(rows),
    json: JSON.stringify(rows.map((row) => row.id)),
  };
}

function assertSnapshotUnchanged(before, rows, label) {
  const after = getSessionMessageSnapshot(rows);
  assert.equal(after.owner, before.snapshot.owner, `${label}: owner retained`);
  assert.equal(after.generation, before.snapshot.generation, `${label}: old snapshot generation unchanged`);
  assert.equal(after.blocks.length, before.snapshot.blocks.length, `${label}: old block count unchanged`);
  for (let index = 0; index < after.blocks.length; index++) {
    assert.equal(after.blocks[index], before.snapshot.blocks[index], `${label}: old block ${index} identity unchanged`);
  }
  assert.equal(JSON.stringify(rows.map((row) => row.id)), before.json, `${label}: old rows unchanged`);
}

function rowCounts() {
  return {
    sourceArrayCopiedRefs: growth.sourceArrayCopiedRefs,
    sourceArrayCopyCalls: growth.sourceArrayCopyCalls,
    blockListCopiedRefs: growth.blockListCopiedRefs,
    blockListCopyCalls: growth.blockListCopyCalls,
    blockRowRefsCopied: growth.blockRowRefsCopied,
    announcementRowsInspected: growth.announcementRowsInspected,
    announcementPositionProbes: growth.announcementPositionProbes,
    preserveChildRowsInspected: growth.preserveChildRowsInspected,
    cacheMarkerRowsInspected: growth.cacheMarkerRowsInspected,
    projectionBlocksScanned: growth.projectionBlocksScanned,
    changedBlocksCompared: growth.changedBlocksCompared,
    changedBlockRowsCompared: growth.changedBlockRowsCompared,
    treapCreated: counts.created,
    treapVisited: counts.visited,
  };
}

// The current linear baseline, derived from the anchored sites (see the
// header table). These pins record reality; they are NOT a budget.
function expectedBaseline(scenario, n) {
  const base = scenario === "mixed" ? n + 2 : n;
  const blocks = Math.ceil(base / BLOCK_SIZE);
  const sum = base + 1; // length after the append step (mixed/replacement: see below)
  switch (scenario) {
    case "text-replacement":
      // normalized.slice() copies n refs; one 64-row block rebuilt;
      // block list cloned once; projection scans every block.
      return {
        sourceArrayCopiedRefs: n, sourceArrayCopyCalls: 1,
        blockListCopiedRefs: blocks, blockListCopyCalls: 1,
        blockRowRefsCopied: BLOCK_SIZE,
        announcementRowsInspected: 0, announcementPositionProbes: 0,
        preserveChildRowsInspected: 0, cacheMarkerRowsInspected: 0,
        projectionBlocksScanned: blocks,
        changedBlocksCompared: 1, changedBlockRowsCompared: BLOCK_SIZE,
      };
    case "tail-append": {
      // Coordinateless append reaches insertMessageByAnnouncementOrder
      // once (1 position probe of the new row, 0 existing rows inspected)
      // and copies all n refs; append registration clones the block list
      // and rebuilds the tail block (base%64 rows, or a fresh 1-row block
      // when base is block-aligned).
      const tail = base % BLOCK_SIZE;
      return {
        sourceArrayCopiedRefs: n, sourceArrayCopyCalls: 1,
        blockListCopiedRefs: blocks, blockListCopyCalls: 1,
        blockRowRefsCopied: tail === 0 ? 1 : tail + 1,
        announcementRowsInspected: 0, announcementPositionProbes: 1,
        preserveChildRowsInspected: 0, cacheMarkerRowsInspected: 0,
        projectionBlocksScanned: blocks,
        changedBlocksCompared: tail === 0 ? 0 : 1,
        changedBlockRowsCompared: tail,
      };
    }
    case "mixed": {
      // Replacement slice of base rows, then the append copy of base
      // rows: two whole-list copies, two block-list clones, two tail
      // block rebuilds (replacement block + append tail block, same
      // block here), one announcement probe (the appended child).
      const taskBlockStart = Math.floor(n / BLOCK_SIZE) * BLOCK_SIZE;
      const replacementRows = Math.min(BLOCK_SIZE, base - taskBlockStart);
      const tail = base % BLOCK_SIZE;
      const appendRows = tail === 0 ? 1 : tail + 1;
      return {
        sourceArrayCopiedRefs: 2 * base, sourceArrayCopyCalls: 2,
        blockListCopiedRefs: 2 * blocks, blockListCopyCalls: 2,
        blockRowRefsCopied: replacementRows + appendRows,
        announcementRowsInspected: 0, announcementPositionProbes: 1,
        preserveChildRowsInspected: 0, cacheMarkerRowsInspected: 0,
        projectionBlocksScanned: blocks,
        changedBlocksCompared: 1, changedBlockRowsCompared: replacementRows,
      };
    }
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
}

function assertBaseline(scenario, n, actual) {
  const expected = expectedBaseline(scenario, n);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(actual[key], value,
      `${scenario} @ ${n}: ${key} = ${actual[key]}, baseline ${value} — update the recorded baseline consciously`);
  }
}

const tableRows = [];
function recordRow(scenario, n, c) {
  tableRows.push(
    `DIAGNOSTIC ${scenario} n=${n}` +
    ` srcCopied=${c.sourceArrayCopiedRefs}(${c.sourceArrayCopyCalls}x)` +
    ` blockList=${c.blockListCopiedRefs}(${c.blockListCopyCalls}x)` +
    ` blockRows=${c.blockRowRefsCopied}` +
    ` annRows=${c.announcementRowsInspected} annProbes=${c.announcementPositionProbes}` +
    ` projBlocks=${c.projectionBlocksScanned} changedBlocks=${c.changedBlocksCompared} changedRows=${c.changedBlockRowsCompared}` +
    ` treapCreated=${c.treapCreated} treapVisited=${c.treapVisited}` +
    ` cacheScans=preserve:${c.preserveChildRowsInspected}+marker:${c.cacheMarkerRowsInspected}`,
  );
}

for (const n of SIZES) {
  test(`text replacement @ ${n}: whole-list copy recorded, oracle + immutability hold`, () => {
    const rows = fixture(n);
    const before = getTranscriptProjection(rows);
    const beforeSnap = snapshotOf(rows);
    const publish = primeRuntimeCache(rows);
    const index = Math.floor(n / 2);
    resetCounts();
    const edited = upsertLiveSessionMessage(rows, { ...rows[index], content: "Updated text" });
    const cached = publish(edited);
    const after = getTranscriptProjection(cached);
    const c = rowCounts();
    recordRow("text-replacement", n, c);
    assertBaseline("text-replacement", n, c);

    assertMatchesOracle(edited, after, `replacement @ ${n}`);
    assert.equal(cached, edited, "cache publishes the upserted array verbatim (no tagged child rows)");
    assert.equal(materialize(after.visible).find((row) => row.id === `m-${index}`).content, "Updated text");
    assert.notEqual(after, before);
    // Old snapshots unchanged: same source snapshot + same projection answers.
    assertSnapshotUnchanged(beforeSnap, rows, `replacement @ ${n} source`);
    assert.equal(getTranscriptProjection(rows), before, "retained projection still served verbatim");
    assert.equal(materialize(before.entries).length > 0, true);
  });

  test(`tail append @ ${n}: whole-list copy recorded, oracle + immutability hold`, () => {
    const rows = fixture(n);
    const before = getTranscriptProjection(rows);
    const beforeSnap = snapshotOf(rows);
    const publish = primeRuntimeCache(rows);
    resetCounts();
    const edited = upsertLiveSessionMessage(rows,
      message(`live-${n}`, "assistant", "Live answer", { thinking: "Plan", status: "streaming" }));
    const cached = publish(edited);
    const after = getTranscriptProjection(cached);
    const c = rowCounts();
    recordRow("tail-append", n, c);
    assertBaseline("tail-append", n, c);

    assertMatchesOracle(edited, after, `append @ ${n}`);
    assert.equal(cached, edited);
    assert.equal(edited.length, n + 1);
    assert.equal(edited.at(-1).id, `live-${n}`);
    assertSnapshotUnchanged(beforeSnap, rows, `append @ ${n} source`);
    assert.equal(getTranscriptProjection(rows), before);
  });

  test(`mixed replacement+append @ ${n}: both whole-list copies recorded, oracle + immutability hold`, () => {
    const rows = fixture(n, { settledTaskAtTail: true });
    // Settle the tail task BEFORE the first projection (the sibling
    // suite's coalesced scenario does the same): projecting the
    // unsettled form and then replacing it forces a full rebuild, which
    // is not the ordinary mixed update being measured.
    const taskIndex = rows.findIndex((row) => row.id === "tail-task");
    rows[taskIndex] = { ...rows[taskIndex], toolResult: { details: { delegationId: "tail-call" } } };
    const before = getTranscriptProjection(rows);
    const beforeSnap = snapshotOf(rows);
    const publish = primeRuntimeCache(rows);
    const updatedTask = { ...rows[taskIndex], toolResult: { details: { delegationId: "tail-call" }, progressText: "Still working" } };
    resetCounts();
    let edited = upsertLiveSessionMessage(rows, updatedTask);
    edited = upsertLiveSessionMessage(edited, message("tail-child-2", "assistant", "Second tail report", {
      parentToolCallId: "tail-call", agentName: "worker", thinking: "Child plan",
    }));
    const cached = publish(edited);
    const after = getTranscriptProjection(cached);
    const c = rowCounts();
    recordRow("mixed", n, c);
    assertBaseline("mixed", n, c);

    assertMatchesOracle(edited, after, `mixed @ ${n}`);
    assert.equal(cached, edited);
    assertSnapshotUnchanged(beforeSnap, rows, `mixed @ ${n} source`);
    assert.equal(getTranscriptProjection(rows), before);
    const entries = materialize(after.entries);
    const turn = entries.find((entry) => entry.kind === "assistant-turn" &&
      entry.parts.some((part) => part.kind === "activity" && part.items.some(
        (item) => item.kind === "tool" && item.message.id === "tail-task")));
    const run = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : [])
      .find((item) => item.kind === "tool" && item.message.id === "tail-task").delegate;
    assert.deepEqual(run.items.map((item) => item.message.id),
      ["tail-child", "tail-child-2", "tail-child-2"]);
  });
}

// Prime the real runtime cache with the pre-edit array (so
// preserveFullChildRows sees a cached predecessor). Priming MUST happen
// before resetCounts() in each scenario: the measured window is exactly
// one publication of the edited array, and priming registers the
// pre-edit snapshot whose exact count the publication reuses. Returns a
// function that performs that one measured publication and returns what
// the cache holds.
const WINDOW = { messageStart: 0, hasMoreBefore: false };
function primeRuntimeCache(previous) {
  const { runtime } = makeRuntime();
  runtime.cacheSessionTranscript("diag", previous, WINDOW);
  return (next) => runtime.cacheSessionTranscript("diag", next, WINDOW);
}

test("source identity: diagnostic ran against the current checkout", () => {
  let head = "unknown";
  try {
    head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch { /* identity is reported, not asserted */ }
  let dirty = "unknown";
  try {
    dirty = execFileSync("git", ["status", "--porcelain", "--",
      "apps/desktop/src/lib/session-transcript.ts",
      "apps/desktop/src/lib/session-transcript-updates.ts",
      "apps/desktop/src/lib/transcript-projection.ts",
      "packages/shared/src/announcement-order.ts",
      "apps/desktop/src/stores/runtime/session-runtime.ts",
    ], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length + " seam file(s) modified";
  } catch { /* reported only */ }
  for (const line of tableRows) console.log(line);
  console.log(`DIAGNOSTIC source HEAD=${head} ${dirty}`);
  assert.match(head, /^[0-9a-f]{40}$/, "git HEAD resolution failed");
});
