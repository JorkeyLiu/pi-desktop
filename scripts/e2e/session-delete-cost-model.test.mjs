// Pure-model tests for the session delete-cost harness
// (scripts/e2e-session-delete-cost.mjs). No host process, no Electron:
// fixture shape, case expectations, snapshot diffing, pack-behavior
// classification and report summarization.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  attachCompactionSource,
  COMPACTION_FIXTURE_BASIS,
  buildCompactionRecords,
  buildDeleteCostFixtureRows,
  buildRevisionFamilyMessages,
  checkCaseExpectations,
  classifyPackBehavior,
  compareDeleteCostReports,
  DELETE_COST_CASE_IDS,
  DELETE_COST_PRESETS,
  diffFileSnapshots,
  isChildPackPath,
  parseDeleteCostArgs,
  planDeleteCostCases,
  plannedUnrelatedBytes,
  summarizeDeleteCostReport,
} from "./session-delete-cost-model.mjs";

const smallConfig = () => parseDeleteCostArgs([]);
const smallFixture = () => buildDeleteCostFixtureRows(smallConfig());

test("parseDeleteCostArgs: small defaults and full preset scale", () => {
  const small = smallConfig();
  assert.equal(small.preset, "small");
  assert.equal(small.childRows, DELETE_COST_PRESETS.small.childRows);
  assert.equal(small.compactions, 15);
  assert.equal(small.reps, 1);
  assert.deepEqual(small.cases, [...DELETE_COST_CASE_IDS]);

  const full = parseDeleteCostArgs(["--preset=full"]);
  assert.equal(full.childRows, 6000);
  assert.equal(full.childBodyBytes, 65536);
  // ~=370MiB of raw unrelated bodies before JSON overhead.
  assert.equal(plannedUnrelatedBytes(full), 6000 * 65536);
  assert.ok(plannedUnrelatedBytes(full) > 350 * 1024 * 1024);

  const override = parseDeleteCostArgs(["--preset=full", "--child-rows=10"]);
  assert.equal(override.childRows, 10);
  assert.equal(override.childBodyBytes, 65536);
});

test("parseDeleteCostArgs: unknown flags/cases and bad integers are rejected", () => {
  assert.throws(() => parseDeleteCostArgs(["--bogus=1"]), /unknown flag/);
  assert.throws(() => parseDeleteCostArgs(["--cases=nope"]), /unknown case/);
  assert.throws(() => parseDeleteCostArgs(["--cases="]), /at least one case/);
  assert.throws(() => parseDeleteCostArgs(["--child-rows=0"]), /integer >= 1/);
  assert.throws(() => parseDeleteCostArgs(["--reps=1.5"]), /integer >= 1/);
  assert.throws(() => parseDeleteCostArgs(["--preset=huge"]), /--preset must be one of/);
});

test("buildDeleteCostFixtureRows: one producer run, child set attributed to task-0", () => {
  const fixture = smallFixture();
  const rowsById = new Map();
  for (const row of fixture.rows) {
    if (!rowsById.has(row.id)) rowsById.set(row.id, []);
    rowsById.get(row.id).push(row);
  }
  // Producer order: running task-0 then settled task-0 rewrite.
  assert.equal(rowsById.get("task-0").length, 2);
  assert.equal(fixture.ids.bulkChildIds.length, smallConfig().childRows);
  for (const id of fixture.ids.bulkChildIds) {
    const [child] = rowsById.get(id);
    assert.equal(child.parentToolCallId, "task-0");
    assert.equal(child.agentName, "explorer");
  }
  // Turn boundaries every case relies on.
  for (const id of ["u0", "u-bulk", "u-rev", "u-mid", "u-anchor", "u-last"]) {
    assert.equal(rowsById.get(id).length, 1, id);
    assert.equal(rowsById.get(id)[0].role, "user");
  }
  assert.equal(rowsById.get("u-rev")[0].content, "REV-CURRENT-QUESTION");
});

test("buildRevisionFamilyMessages: v1 archived, v2 reproduces seeded rows", () => {
  const { v1, v2 } = buildRevisionFamilyMessages();
  assert.deepEqual(v1.map((m) => m.id), ["u-rev", "a-rev-v1"]);
  assert.deepEqual(v2.map((m) => m.id), ["u-rev", "a-rev"]);
  assert.equal(v2[0].content, "REV-CURRENT-QUESTION");
  assert.equal(v1[0].content, "REV-FIRST-QUESTION");
});

test("buildCompactionRecords: 15 source-less templates on real parent anchors only; only a proven anchorSource attaches", () => {
  const fixture = smallFixture();
  const rowIds = new Set(fixture.rows.map((r) => r.id));
  const records = buildCompactionRecords(fixture, 15);
  assert.equal(records.length, 15);
  // The host issues new proofs for parent rows only: a child row anchor
  // reads back anchorSource null and can never become a valid record.
  // Every template anchor must therefore be a real parent row of the
  // seeded fixture (deduplicated; task-0 appears twice in producer
  // order), never a bulk child id.
  const childIds = new Set(fixture.ids.bulkChildIds);
  const parentIds = [];
  for (const row of fixture.rows) {
    if (!childIds.has(row.id) && !parentIds.includes(row.id)) parentIds.push(row.id);
  }
  const anchors = records.map((r) => r.throughMessageId);
  for (const anchor of anchors) {
    assert.ok(parentIds.includes(anchor), `anchor ${anchor} is a real parent row`);
    assert.ok(!childIds.has(anchor), `anchor ${anchor} is not a bulk child row`);
  }
  // All anchors file before every case cut (the earliest cut is the
  // bulk turn's own a-bulk row), in non-decreasing parent order with
  // adjacent repeats — the chain a real parent-only history builds.
  const bulkEndIndex = parentIds.indexOf("a-bulk");
  assert.ok(bulkEndIndex > 0, "fixture parent rows include a-bulk");
  const parentPool = parentIds.slice(0, bulkEndIndex + 1);
  assert.deepEqual(parentPool, [
    "u0", "a0", "u-bulk", "carrier-0", "task-0", "tail-carrier", "tail-wait", "a-bulk",
  ]);
  let previousIndex = -1;
  for (const anchor of anchors) {
    const index = parentIds.indexOf(anchor);
    assert.ok(index <= bulkEndIndex, `anchor ${anchor} files before every case cut`);
    assert.ok(index >= previousIndex, `anchor ${anchor} is in non-decreasing parent order`);
    previousIndex = index;
  }
  // Pinned distribution for the default 15: spread evenly over the
  // parent pool (counts 2,2,2,2,2,2,2,1), never cycling into children.
  const expectedAnchors = Array.from(
    { length: 15 },
    (_, i) => parentPool[Math.floor((i * parentPool.length) / 15)],
  );
  assert.deepEqual(anchors, expectedAnchors);
  for (const [i, record] of records.entries()) {
    assert.equal(record.id, `compact-${i}`);
    assert.ok(rowIds.has(record.throughMessageId), record.throughMessageId);
    assert.equal(record.firstKeptMessageId, record.throughMessageId);
    assert.equal(typeof record.tokensBefore, "number");
    // Templates carry no source of their own: a new source-less append
    // is refused by the host, so the runner must attach the proven
    // anchorSource for the record's exact anchor before filing.
    assert.ok(!("source" in record), "template shape: no source until the host proves the anchor");
    const proven = {
      throughMessageId: record.throughMessageId,
      prefixDigest: "sha256-main-v1:probe",
      baseCheckpointId: null,
    };
    const sourced = attachCompactionSource(record, proven);
    assert.equal(sourced.source, proven);
    assert.equal(sourced.throughMessageId, record.throughMessageId);
    assert.ok(!("source" in record), "attaching never mutates the template");
    assert.throws(() => attachCompactionSource(record, null), /no proven anchorSource/);
    assert.throws(
      () => attachCompactionSource(record, { ...proven, throughMessageId: "some-other-row" }),
      /no proven anchorSource/,
    );
    assert.throws(
      () => attachCompactionSource(record, { ...proven, prefixDigest: "" }),
      /carries no prefix digest/,
    );
  }
  assert.equal(buildCompactionRecords(fixture, 0).length, 0);
});

test("attachCompactionSource: child-row anchor with the host's null anchorSource stays refused (counterexample)", () => {
  const fixture = smallFixture();
  // The host reads a child-row anchor back as anchorSource null (it
  // issues new proofs for parent rows only). That null must stay a
  // hard refusal here — never a filed record — even though the child
  // row itself exists in the seeded transcript.
  const childId = fixture.ids.bulkChildIds[0];
  assert.ok(fixture.rows.some((r) => r.id === childId), "child anchor row exists in the fixture");
  const childRecord = {
    id: "compact-child",
    summary: "counterexample: child-anchored template",
    firstKeptMessageId: childId,
    throughMessageId: childId,
    tokensBefore: 100_000,
    createdAt: "2026-01-01T00:04:00.000Z",
  };
  assert.throws(() => attachCompactionSource(childRecord, null), /no proven anchorSource/);
  const records = buildCompactionRecords(fixture, 15);
  assert.ok(
    records.every((r) => r.throughMessageId !== childId),
    "no generated template anchors at the child row",
  );
});

test("planDeleteCostCases: scopes, targets and compaction counts", () => {
  const config = smallConfig();
  const fixture = buildDeleteCostFixtureRows(config);
  const defs = planDeleteCostCases(config, fixture);
  assert.deepEqual(defs.map((d) => d.id), [...DELETE_COST_CASE_IDS]);
  const byId = new Map(defs.map((d) => [d.id, d]));
  assert.equal(byId.get("unchanged-turn").scope, "turn");
  assert.equal(byId.get("unchanged-turn").targetId, "u-mid");
  assert.equal(byId.get("unchanged-tail").scope, "after");
  assert.equal(byId.get("unchanged-tail").targetId, "u-anchor");
  assert.equal(byId.get("unchanged-turn-compactions15").compactions, 15);
  assert.equal(byId.get("unchanged-tail-compactions15").compactions, 15);
  assert.equal(byId.get("unchanged-turn").compactions, 0);
  assert.equal(byId.get("unchanged-revision").scope, "revision");
  assert.equal(byId.get("unchanged-revision").expectedRevision, 2);
  assert.equal(byId.get("affected-turn").targetId, "u-bulk");
  assert.equal(byId.get("affected-turn").affectedRun, true);
});

test("checkCaseExpectations: unchanged case keeps every bulk child", () => {
  const config = smallConfig();
  const fixture = buildDeleteCostFixtureRows(config);
  const defs = new Map(planDeleteCostCases(config, fixture).map((d) => [d.id, d]));
  const presentedFrom = (rows) => ({
    ids: rows.map((r) => r.id),
    messagesById: new Map(rows.map((r) => [r.id, r])),
  });
  const withoutMid = fixture.rows.filter((r) => !["u-mid", "a-mid"].includes(r.id));
  assert.equal(checkCaseExpectations(defs.get("unchanged-turn"), fixture, presentedFrom(withoutMid)).pass, true);

  const alsoLostChild = withoutMid.filter((r) => r.id !== fixture.ids.bulkChildIds[3]);
  const lost = checkCaseExpectations(defs.get("unchanged-turn"), fixture, presentedFrom(alsoLostChild));
  assert.equal(lost.pass, false);
  assert.ok(lost.failures.some((f) => f.includes("bulk child ids lost")));

  const stillHasMid = checkCaseExpectations(defs.get("unchanged-turn"), fixture, presentedFrom(fixture.rows));
  assert.equal(stillHasMid.pass, false);
  assert.ok(stillHasMid.failures.some((f) => f.includes("expected absent")));
});

test("checkCaseExpectations: revision case requires version-1 root content", () => {
  const config = smallConfig();
  const fixture = buildDeleteCostFixtureRows(config);
  const defs = new Map(planDeleteCostCases(config, fixture).map((d) => [d.id, d]));
  const afterRevision = fixture.rows
    .filter((r) => !["a-rev", "u-mid", "a-mid", "u-anchor", "a-anchor", "u-last", "a-last"].includes(r.id))
    .map((r) => (r.id === "u-rev" ? { ...r, content: "REV-FIRST-QUESTION" } : r));
  const presented = {
    ids: afterRevision.map((r) => r.id),
    messagesById: new Map(afterRevision.map((r) => [r.id, r])),
  };
  assert.equal(checkCaseExpectations(defs.get("unchanged-revision"), fixture, presented).pass, true);

  const stillCurrent = {
    ids: presented.ids,
    messagesById: new Map(presented.messagesById),
  };
  stillCurrent.messagesById.set("u-rev", { id: "u-rev", content: "REV-CURRENT-QUESTION" });
  const bad = checkCaseExpectations(defs.get("unchanged-revision"), fixture, stillCurrent);
  assert.equal(bad.pass, false);
  assert.ok(bad.failures.some((f) => f.includes("version-1")));
});

test("checkCaseExpectations: affected case requires the whole bulk run gone", () => {
  const config = smallConfig();
  const fixture = buildDeleteCostFixtureRows(config);
  const defs = new Map(planDeleteCostCases(config, fixture).map((d) => [d.id, d]));
  const bulkIds = new Set([fixture.ids.bulkUser, "a-bulk", fixture.ids.bulkTask, ...fixture.ids.bulkChildIds]);
  const after = fixture.rows.filter((r) => !bulkIds.has(r.id));
  const presented = {
    ids: after.map((r) => r.id),
    messagesById: new Map(after.map((r) => [r.id, r])),
  };
  assert.equal(checkCaseExpectations(defs.get("affected-turn"), fixture, presented).pass, true);
});

test("diffFileSnapshots: written bytes count created+modified after-sizes only", () => {
  const before = [
    { path: "s.jsonl", size: 100, hash: "a" },
    { path: "s.children.gen1.pack", size: 1000, hash: "b" },
    { path: "s.children.gen2.pack", size: 500, hash: "c" },
  ];
  const after = [
    { path: "s.jsonl", size: 90, hash: "a2" },
    { path: "s.children.gen1.pack", size: 1000, hash: "b" },
  ];
  const diff = diffFileSnapshots(before, after);
  assert.equal(diff.writtenBytes, 90);
  assert.equal(diff.deletedBytes, 500);
  assert.equal(diff.unchangedBytes, 1000);
  assert.deepEqual(diff.modified.map((e) => e.path), ["s.jsonl"]);
  assert.deepEqual(diff.deleted.map((e) => e.path), ["s.children.gen2.pack"]);
  assert.equal(isChildPackPath("s.children.gen2.pack"), true);
  assert.equal(isChildPackPath("s.jsonl"), false);
});

test("classifyPackBehavior: retained vs repack fallback vs affected reclaim", () => {
  const ownerOnly = diffFileSnapshots(
    [{ path: "s.jsonl", size: 100, hash: "a" }, { path: "s.children.gen1.pack", size: 1000, hash: "b" }],
    [{ path: "s.jsonl", size: 90, hash: "a2" }, { path: "s.children.gen1.pack", size: 1000, hash: "b" }],
  );
  assert.equal(
    classifyPackBehavior({ affectedRun: false, diff: ownerOnly, beforeRelevantPackBytes: 1000, afterRelevantPackBytes: 1000 }).classification,
    "unchanged-child-set-retained",
  );

  const repacked = diffFileSnapshots(
    [{ path: "s.jsonl", size: 100, hash: "a" }, { path: "s.children.gen1.pack", size: 1000, hash: "b" }],
    [
      { path: "s.jsonl", size: 90, hash: "a2" },
      { path: "s.children.gen1.pack", size: 1000, hash: "b" },
      { path: "s.children.gen2.pack", size: 1000, hash: "b" },
    ],
  );
  const repack = classifyPackBehavior({ affectedRun: false, diff: repacked, beforeRelevantPackBytes: 1000, afterRelevantPackBytes: 1000 });
  assert.equal(repack.classification, "full-repack-fallback");
  assert.equal(repack.packCreatedBytes, 1000);

  const reclaimed = diffFileSnapshots(
    [{ path: "s.jsonl", size: 100, hash: "a" }, { path: "s.children.gen1.pack", size: 1000, hash: "b" }],
    [{ path: "s.jsonl", size: 90, hash: "a2" }],
  );
  const reclaim = classifyPackBehavior({ affectedRun: true, diff: reclaimed, beforeRelevantPackBytes: 1000, afterRelevantPackBytes: 0 });
  assert.equal(reclaim.classification, "affected-reclaim");
  assert.equal(reclaim.packDeletedBytes, 1000);
});

test("summarize + compare: medians and descriptive ratios, no thresholds", () => {
  const rep = (opMs, writtenBytes) => ({
    verdict: "pass", opMs, menuOptionsMs: opMs / 10, writtenBytes,
    diff: { writtenBytes },
    packBehavior: { classification: "unchanged-child-set-retained", packCreatedBytes: 0, packDeletedBytes: 0 },
  });
  const candidate = { cases: [{ id: "unchanged-turn", reps: [rep(10, 100), rep(20, 300)] }] };
  const summary = summarizeDeleteCostReport(candidate);
  assert.equal(summary["unchanged-turn"].opMs.median, 15);
  assert.equal(summary["unchanged-turn"].writtenBytes.median, 200);

  const baseline = { cases: [{ id: "unchanged-turn", reps: [rep(100, 1000)] }] };
  const compared = compareDeleteCostReports(candidate, baseline);
  assert.equal(compared["unchanged-turn"].opMsMedianRatio, 0.15);
  assert.equal(compared["unchanged-turn"].writtenBytesMedianRatio, 0.2);
  // Reports without the proven-parent fixture basis (the old
  // source-less samples, whose filings are invalid under the strict
  // contract) are explicitly not directly comparable.
  assert.equal(compared.fixtureBasisComparability.comparable, false);
  assert.equal(compared.fixtureBasisComparability.candidate, null);
  assert.equal(compared.fixtureBasisComparability.baseline, null);
  assert.match(compared.fixtureBasisComparability.note, /not directly comparable/);
  assert.match(COMPACTION_FIXTURE_BASIS.note, /not directly comparable/);
  assert.equal(COMPACTION_FIXTURE_BASIS.id, "proven-parent-anchors-v2");

  const current = {
    fixture: { compactionBasis: COMPACTION_FIXTURE_BASIS.id },
    cases: [{ id: "unchanged-turn", reps: [rep(10, 100)] }],
  };
  const sameBasis = compareDeleteCostReports(current, {
    fixture: { compactionBasis: COMPACTION_FIXTURE_BASIS.id },
    cases: [{ id: "unchanged-turn", reps: [rep(100, 1000)] }],
  });
  assert.equal(sameBasis.fixtureBasisComparability.comparable, true);
});
