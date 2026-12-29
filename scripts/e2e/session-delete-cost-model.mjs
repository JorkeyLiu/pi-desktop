// Pure model for the session delete-cost harness
// (scripts/e2e-session-delete-cost.mjs): fixture plan, case matrix,
// file-snapshot diffing, eligibility classification and report
// summarization. No I/O, no host process, no Electron — every function
// here is exercised directly by session-delete-cost-model.test.mjs.
//
// The question: when a local message action (turn delete, tail delete,
// revision delete) runs on a session carrying a large unrelated
// delegated-child payload, what does the operation cost in wall time
// and in on-disk writes, and does the child set outside the cut stay
// byte-identical (refs retained, no repack) or get rewritten?
//
// Honesty rules baked into this module:
//   - Host read/deserialize bytes are NOT measured here. The runner
//     reports actual pack file before/after size+hash+gen (writes are
//     externally observable as file diffs) and the unrelated payload
//     bytes on disk. Unrelated bytes still on disk unchanged are
//     exposure, never labelled "bytes read by the host".
//   - Timing thresholds are never asserted. Correctness expectations
//     (ids present/absent) gate pass/fail; eligibility is a reported
//     classification, compared baseline-vs-final by the caller.

import { buildProducerRunRows, taskWaitRow } from "./heavy-session-main-compare-model.mjs";

const AT = "2026-01-01T00:00:00.000Z";

function isoAt(offsetMs) {
  return new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString();
}

export const DELETE_COST_PRESETS = Object.freeze({
  // Quick deterministic shape for model/unit runs: ~1 MiB of unrelated
  // child payload (240 rows x 4096 B). Exercises every code path.
  small: Object.freeze({ childRows: 240, childBodyBytes: 4096 }),
  // Acceptance shape: ~370 MiB of unrelated child payload
  // (6000 rows x 65536 B = 393,216,000 B raw bodies before JSON
  // overhead). Baseline and final evidence runs use this preset.
  full: Object.freeze({ childRows: 6000, childBodyBytes: 65536 }),
});

export const DELETE_COST_CASE_IDS = Object.freeze([
  "unchanged-turn",
  "unchanged-tail",
  "unchanged-turn-compactions15",
  "unchanged-tail-compactions15",
  "unchanged-revision",
  "affected-turn",
]);

/**
 * Identity of the compaction fixture basis the 15-record samples are
 * built on. Reports carry this id so a reader can tell which samples
 * can be compared: samples filed under the old source-less basis are
 * invalid under the strict new-write contract and are not directly
 * comparable with samples filed under this proven-parent basis —
 * their setup cost, chain state, and delete timings describe
 * different sessions.
 */
export const COMPACTION_FIXTURE_BASIS = Object.freeze({
  id: "proven-parent-anchors-v2",
  note: "costs from samples filed under different compaction fixture bases are not directly comparable",
});

export const DELETE_COST_DEFAULTS = Object.freeze({
  preset: "small",
  childRows: DELETE_COST_PRESETS.small.childRows,
  childBodyBytes: DELETE_COST_PRESETS.small.childBodyBytes,
  compactions: 15,
  reps: 1,
  cases: DELETE_COST_CASE_IDS,
  rpcTimeoutMs: 600_000,
});

function intArg(argv, flag, fallback, { min = 0 } = {}) {
  const hit = argv.find((a) => a.startsWith(`${flag}=`));
  if (!hit) return fallback;
  const text = hit.slice(flag.length + 1);
  const n = Number(text);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${flag} must be an integer >= ${min}, got ${JSON.stringify(text)}`);
  }
  return n === 0 && min === 0 ? 0 : n;
}

/**
 * Parse `--flag=value` args (the heavy-harness convention). Unknown
 * flags are rejected so a typo cannot silently shrink the fixture.
 * `--preset=full` sets the acceptance scale; explicit --child-rows /
 * --child-body-bytes override the preset. `--dry-run`, `--keep-tmp`
 * and `--help` are booleans; `--out=<path>` writes the JSON report;
 * `--host-bin=<path>` and `--baseline=<report.json>` are strings;
 * `--cases=a,b` selects a subset of DELETE_COST_CASE_IDS.
 */
export function parseDeleteCostArgs(argv = []) {
  const known = new Set([
    "--preset", "--child-rows", "--child-body-bytes", "--compactions",
    "--reps", "--cases", "--host-bin", "--out", "--baseline",
    "--dry-run", "--keep-tmp", "--help",
  ]);
  for (const arg of argv) {
    const name = arg.split("=")[0];
    if (!known.has(name)) throw new Error(`unknown flag: ${name}`);
  }
  if (argv.includes("--help")) return { help: true };
  const presetName =
    argv.find((a) => a.startsWith("--preset="))?.slice("--preset=".length) ??
    DELETE_COST_DEFAULTS.preset;
  const preset = DELETE_COST_PRESETS[presetName];
  if (!preset) {
    throw new Error(
      `--preset must be one of ${Object.keys(DELETE_COST_PRESETS).join(", ")}, got ${JSON.stringify(presetName)}`,
    );
  }
  let cases = [...DELETE_COST_DEFAULTS.cases];
  const casesHit = argv.find((a) => a.startsWith("--cases="));
  if (casesHit) {
    cases = casesHit.slice("--cases=".length).split(",").map((s) => s.trim()).filter(Boolean);
    for (const id of cases) {
      if (!DELETE_COST_CASE_IDS.includes(id)) {
        throw new Error(`unknown case ${JSON.stringify(id)}; expected subset of ${DELETE_COST_CASE_IDS.join(", ")}`);
      }
    }
    if (cases.length === 0) throw new Error("--cases must name at least one case");
  }
  const stringArg = (flag) =>
    argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1) || null;
  return {
    help: false,
    preset: presetName,
    childRows: intArg(argv, "--child-rows", preset.childRows, { min: 1 }),
    childBodyBytes: intArg(argv, "--child-body-bytes", preset.childBodyBytes, { min: 1 }),
    compactions: intArg(argv, "--compactions", DELETE_COST_DEFAULTS.compactions, { min: 0 }),
    reps: intArg(argv, "--reps", DELETE_COST_DEFAULTS.reps, { min: 1 }),
    cases,
    hostBin: stringArg("--host-bin"),
    out: stringArg("--out"),
    baseline: stringArg("--baseline"),
    dryRun: argv.includes("--dry-run"),
    keepTmp: argv.includes("--keep-tmp"),
    rpcTimeoutMs: DELETE_COST_DEFAULTS.rpcTimeoutMs,
  };
}

/** Rough raw unrelated-payload size of the planned fixture (bodies only). */
export function plannedUnrelatedBytes({ childRows, childBodyBytes }) {
  return childRows * childBodyBytes;
}

/**
 * The one synthetic session layout every case starts from (golden seed,
 * copied per case/rep by the runner):
 *
 *   u0/a0                 early turn (compaction anchors live here)
 *   u-bulk/carrier-0      bulk turn user + carrier
 *   task-0 run            ONE delegated run in producer order
 *                         (running Task -> child rows -> settled Task
 *                         rewrite, via buildProducerRunRows) — the
 *                         ~370MB unrelated payload at full scale
 *   tail-carrier/tail-wait/a-bulk
 *   u-rev/a-rev           revision turn (family built per-case)
 *   u-mid/a-mid           unchanged-turn delete target
 *   u-anchor/a-anchor     unchanged-tail anchor (kept)
 *   u-last/a-last         unchanged-tail victims
 *
 * Turn-scope expectations only make sense against top-level user rows,
 * so every turn is user+assistant pairs around the single Task run.
 */
export function buildDeleteCostFixtureRows({ childRows, childBodyBytes }) {
  const plain = (id, role, content, extra = {}) => ({
    id, role, content, status: "complete", createdAt: AT, ...extra,
  });
  const bulkRun = buildProducerRunRows({ r: 0, childRows, childBodyBytes });
  const bulkChildIds = bulkRun
    .filter((row) => row.parentToolCallId === "task-0")
    .map((row) => row.id);
  const rows = [
    plain("u0", "user", "EARLY-QUESTION"),
    plain("a0", "assistant", "EARLY-ANSWER"),
    plain("u-bulk", "user", "BULK-TURN-QUESTION"),
    plain("carrier-0", "assistant", ""),
    ...bulkRun,
    plain("tail-carrier", "assistant", ""),
    taskWaitRow([0]),
    plain("a-bulk", "assistant", "BULK-TURN-ANSWER"),
    plain("u-rev", "user", "REV-CURRENT-QUESTION"),
    plain("a-rev", "assistant", "REV-CURRENT-ANSWER"),
    plain("u-mid", "user", "MID-TARGET-QUESTION"),
    plain("a-mid", "assistant", "MID-TARGET-ANSWER"),
    plain("u-anchor", "user", "TAIL-ANCHOR-QUESTION"),
    plain("a-anchor", "assistant", "TAIL-ANCHOR-ANSWER"),
    plain("u-last", "user", "LAST-QUESTION"),
    plain("a-last", "assistant", "LAST-ANSWER"),
  ];
  // Producer split (same contract as buildProducerCompareRows): the
  // skeleton through carrier-0 is imported; every later row — running
  // Task, children, same-id settled Task rewrite — is appended in
  // producer order. Importing both task-0 copies in one import would
  // violate the messages.id uniqueness the append rewrite relies on.
  return {
    rows,
    importRows: rows.slice(0, 4),
    appendRows: rows.slice(4),
    ids: {
      earlyUser: "u0",
      bulkUser: "u-bulk",
      bulkCarrier: "carrier-0",
      bulkTask: "task-0",
      bulkChildIds,
      revRoot: "u-rev",
      revAssistant: "a-rev",
      midUser: "u-mid",
      midAssistant: "a-mid",
      anchorUser: "u-anchor",
      anchorAssistant: "a-anchor",
      lastUser: "u-last",
      lastAssistant: "a-last",
    },
  };
}

/**
 * The revision family for u-rev, built per-case through
 * `session.saveRevision` exactly like the edit flow: version 1
 * archived (makeActive false), version 2 saved active. Version 2 rows
 * reproduce the seeded u-rev/a-rev rows byte-for-byte in id/role/
 * content so the presented transcript does not change shape.
 */
export function buildRevisionFamilyMessages() {
  const plain = (id, role, content, extra = {}) => ({
    id, role, content, status: "complete", createdAt: AT, ...extra,
  });
  return {
    v1: [
      plain("u-rev", "user", "REV-FIRST-QUESTION", { revisionRootId: "u-rev" }),
      plain("a-rev-v1", "assistant", "REV-FIRST-ANSWER"),
    ],
    v2: [
      plain("u-rev", "user", "REV-CURRENT-QUESTION", { revisionRootId: "u-rev" }),
      plain("a-rev", "assistant", "REV-CURRENT-ANSWER"),
    ],
  };
}

/**
 * `count` historical compaction record templates anchored through
 * parent rows only (all before every case cut). These are shapes
 * only: under the strict new-write contract a source-less append is
 * refused, so the runner takes the proven `anchorSource` for each
 * record's anchor from an anchored `session.getCompactionSource`
 * read and attaches it via `attachCompactionSource` before appending
 * through `session.appendCompaction`. Templates therefore never
 * carry a `source` of their own.
 *
 * Anchor pool = the fixture's deduplicated parent rows in seeded
 * order, up to and including `a-bulk` (the bulk turn's closing row;
 * every case cut is at or after it, so no anchor names a row a case
 * deletes). The host issues new proofs for parent rows only — a
 * child row reads back `anchorSource: null` and can never anchor a
 * valid record — so bulk child ids are excluded by construction,
 * never cycled. Anchors spread evenly over the pool in
 * non-decreasing parent order with adjacent repeats
 * (`floor(i * pool.length / count)`), the chain a real parent-only
 * history files: each record's proven base is the record before it.
 * For the default 15 over the 8-row pool the distribution is
 * u0 u0 a0 a0 u-bulk u-bulk carrier-0 carrier-0 task-0 task-0
 * tail-carrier tail-carrier tail-wait tail-wait a-bulk.
 */
export function buildCompactionRecords(fixture, count) {
  const childIds = new Set(fixture.ids.bulkChildIds);
  const parentIds = [];
  for (const row of fixture.rows) {
    if (!childIds.has(row.id) && !parentIds.includes(row.id)) parentIds.push(row.id);
  }
  const bulkEndIndex = parentIds.indexOf("a-bulk");
  const anchors = bulkEndIndex >= 0 ? parentIds.slice(0, bulkEndIndex + 1) : parentIds;
  if (count > 0 && anchors.length === 0) {
    throw new Error("compaction fixture has no parent row to anchor a proven record to");
  }
  const records = [];
  for (let i = 0; i < count; i += 1) {
    const through = anchors[Math.floor((i * anchors.length) / count)];
    records.push({
      id: `compact-${i}`,
      summary: `synthetic historical summary ${i}`,
      firstKeptMessageId: through,
      throughMessageId: through,
      tokensBefore: 100_000 + i * 1_000,
      createdAt: isoAt(i * 60_000),
    });
  }
  return records;
}

/**
 * Attach the proven `anchorSource` the host returned for `record`'s
 * anchor to a fresh copy of the template. Strict new writes: the
 * anchorSource must name the record's own `throughMessageId` and carry
 * a prefix digest — anything else is refused here, before any append,
 * rather than filed and discovered refused by the host. The template
 * itself is never mutated.
 */
export function attachCompactionSource(record, source) {
  if (!record || typeof record.throughMessageId !== "string" || record.throughMessageId.length === 0) {
    throw new Error(`compaction template ${JSON.stringify(record?.id ?? null)} has no throughMessageId anchor`);
  }
  if (!source || source.throughMessageId !== record.throughMessageId) {
    throw new Error(
      `compaction ${record.id} anchor ${record.throughMessageId} has no proven anchorSource (got ${JSON.stringify(source?.throughMessageId ?? null)})`,
    );
  }
  if (typeof source.prefixDigest !== "string" || source.prefixDigest.length === 0) {
    throw new Error(`compaction ${record.id} anchorSource carries no prefix digest`);
  }
  return { ...record, source };
}

/** Ordered case definitions with correctness expectations. */
export function planDeleteCostCases(config, fixture) {
  const { ids } = fixture;
  const bulkPresent = [ids.bulkUser, ids.bulkTask, ids.anchorUser, ids.revRoot];
  const defs = {
    "unchanged-turn": {
      id: "unchanged-turn", kind: "turn", targetId: ids.midUser, scope: "turn",
      compactions: 0, affectedRun: false,
      absentIds: [ids.midUser, ids.midAssistant],
      presentIds: [...bulkPresent, ids.lastUser],
    },
    "unchanged-tail": {
      id: "unchanged-tail", kind: "after", targetId: ids.anchorUser, scope: "after",
      compactions: 0, affectedRun: false,
      absentIds: [ids.lastUser, ids.lastAssistant],
      presentIds: [...bulkPresent, ids.anchorAssistant],
    },
    "unchanged-turn-compactions15": {
      id: "unchanged-turn-compactions15", kind: "turn", targetId: ids.midUser, scope: "turn",
      compactions: config.compactions, affectedRun: false,
      absentIds: [ids.midUser, ids.midAssistant],
      presentIds: [...bulkPresent, ids.lastUser],
    },
    "unchanged-tail-compactions15": {
      id: "unchanged-tail-compactions15", kind: "after", targetId: ids.anchorUser, scope: "after",
      compactions: config.compactions, affectedRun: false,
      absentIds: [ids.lastUser, ids.lastAssistant],
      presentIds: [...bulkPresent, ids.anchorAssistant],
    },
    "unchanged-revision": {
      id: "unchanged-revision", kind: "revision", targetId: ids.revRoot, scope: "revision",
      expectedRevision: 2, compactions: 0, affectedRun: false,
      // Revision delete removes the current version AND its suffix
      // (the shipped semantics proven by e2e-transcript-delete.mjs
      // session B): every row after u-rev leaves with it.
      absentIds: [ids.revAssistant, ids.midUser, ids.midAssistant, ids.anchorUser, ids.anchorAssistant, ids.lastUser, ids.lastAssistant],
      presentIds: [ids.earlyUser, ids.bulkUser, ids.bulkTask, ids.revRoot],
      // After deleting the current version the root stays and presents
      // version 1: active content carries REV-FIRST-*, not REV-CURRENT-*.
      expectRootContentIncludes: "REV-FIRST-QUESTION",
      rejectRootContentIncludes: "REV-CURRENT-QUESTION",
    },
    "affected-turn": {
      id: "affected-turn", kind: "turn", targetId: ids.bulkUser, scope: "turn",
      compactions: 0, affectedRun: true,
      absentIds: [ids.bulkUser, "a-bulk", ids.bulkTask],
      presentIds: [ids.earlyUser, ids.revRoot, ids.midUser, ids.lastUser],
    },
  };
  return config.cases.map((id) => {
    const def = defs[id];
    if (!def) throw new Error(`unplanned case ${JSON.stringify(id)}`);
    return def;
  });
}

/**
 * Correctness check over the post-op presented transcript (ids +
 * root content). Bulk child ids are checked through `affectedRun`:
 * an affected case must drop every bulk child id; an unchanged case
 * must keep them all (the child outside the cut survives intact).
 */
export function checkCaseExpectations(def, fixture, presented) {
  const failures = [];
  const present = new Set(presented.ids);
  for (const id of def.absentIds) {
    if (present.has(id)) failures.push(`expected absent but present: ${id}`);
  }
  for (const id of def.presentIds) {
    if (!present.has(id)) failures.push(`expected present but absent: ${id}`);
  }
  const bulkIds = fixture.ids.bulkChildIds;
  if (def.affectedRun) {
    const survivors = bulkIds.filter((id) => present.has(id));
    if (survivors.length > 0) {
      failures.push(`affected run: ${survivors.length} bulk child ids still presented (first ${survivors[0]})`);
    }
  } else {
    const missing = bulkIds.filter((id) => !present.has(id));
    if (missing.length > 0) {
      failures.push(`unchanged run: ${missing.length} bulk child ids lost (first ${missing[0]})`);
    }
  }
  if (def.expectRootContentIncludes) {
    const root = presented.messagesById.get(def.targetId);
    if (!root) failures.push(`revision root ${def.targetId} missing after revision delete`);
    else if (root.content !== def.expectRootContentIncludes) {
      failures.push(`revision root content ${JSON.stringify(root.content)} !== expected version-1 ${JSON.stringify(def.expectRootContentIncludes)}`);
    }
  }
  return { pass: failures.length === 0, failures };
}

/**
 * Diff two file snapshots (arrays of {path, size, hash}) by path.
 * `writtenBytes` counts bytes actually written by the host as observed
 * on disk: full after-size of every created or modified file. Deleted
 * bytes are reported as reclaimed, never as written. This measures
 * writes only — nothing here claims host read bytes.
 */
export function diffFileSnapshots(before, after) {
  const beforeMap = new Map(before.map((e) => [e.path, e]));
  const afterMap = new Map(after.map((e) => [e.path, e]));
  const created = [];
  const modified = [];
  const deleted = [];
  const unchanged = [];
  for (const [path, entry] of afterMap) {
    const prev = beforeMap.get(path);
    if (!prev) created.push({ path, size: entry.size });
    else if (prev.hash !== entry.hash || prev.size !== entry.size) {
      modified.push({ path, beforeSize: prev.size, afterSize: entry.size });
    } else unchanged.push({ path, size: entry.size });
  }
  for (const [path, entry] of beforeMap) {
    if (!afterMap.has(path)) deleted.push({ path, size: entry.size });
  }
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  created.sort(byPath); modified.sort(byPath); deleted.sort(byPath); unchanged.sort(byPath);
  const createdBytes = created.reduce((s, e) => s + e.size, 0);
  const modifiedAfterBytes = modified.reduce((s, e) => s + e.afterSize, 0);
  const deletedBytes = deleted.reduce((s, e) => s + e.size, 0);
  const unchangedBytes = unchanged.reduce((s, e) => s + e.size, 0);
  return {
    created, modified, deleted, unchanged,
    createdBytes,
    modifiedAfterBytes,
    deletedBytes,
    unchangedBytes,
    writtenBytes: createdBytes + modifiedAfterBytes,
  };
}

export function isChildPackPath(path) {
  return /\.children\.gen\d+\.pack$/.test(path);
}

/**
 * Classify what the host did to child packs, from the file diff alone:
 *   unchanged-child-set-retained — no pack file created/modified/
 *     deleted; only owner/snapshot/layout churn (the settled
 *     architecture for unchanged-child-set ops).
 *   full-repack-fallback — new pack bytes >= half the pre-op relevant
 *     pack bytes were written for an unchanged-child-set case (the
 *     pre-fix behavior this harness exists to measure).
 *   affected-reclaim — affected case physically dropped pack bytes
 *     (deleted files or relevant-pack total shrank by >= half the
 *     bulk payload).
 *   mixed — anything else; the diff detail in the report explains it.
 * `beforeRelevantPackBytes`/`afterRelevantPackBytes` come from the
 * persisted-bytes accounting (referenced gens only); the diff carries
 * the physical file truth. Both are reported; neither is a read count.
 */
export function classifyPackBehavior({
  affectedRun, diff, beforeRelevantPackBytes, afterRelevantPackBytes,
}) {
  const packCreated = diff.created.filter((e) => isChildPackPath(e.path));
  const packModified = diff.modified.filter((e) => isChildPackPath(e.path));
  const packDeleted = diff.deleted.filter((e) => isChildPackPath(e.path));
  const packCreatedBytes = packCreated.reduce((s, e) => s + e.size, 0);
  const packDeletedBytes = packDeleted.reduce((s, e) => s + e.size, 0);
  const packTouched = packCreated.length + packModified.length + packDeleted.length;
  let classification;
  if (!affectedRun && packTouched === 0) {
    classification = "unchanged-child-set-retained";
  } else if (!affectedRun && beforeRelevantPackBytes > 0 && packCreatedBytes >= beforeRelevantPackBytes / 2) {
    classification = "full-repack-fallback";
  } else if (
    affectedRun &&
    (packDeletedBytes > 0 ||
      (beforeRelevantPackBytes > 0 && afterRelevantPackBytes !== null && afterRelevantPackBytes <= beforeRelevantPackBytes / 2))
  ) {
    classification = "affected-reclaim";
  } else {
    classification = "mixed";
  }
  return {
    classification,
    packCreatedBytes,
    packDeletedBytes,
    packCreatedCount: packCreated.length,
    packModifiedCount: packModified.length,
    packDeletedCount: packDeleted.length,
  };
}

export function summarizeNumbers(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { count: 0, min: null, median: null, max: null };
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return { count: nums.length, min: nums[0], median, max: nums[nums.length - 1] };
}

/**
 * Per-case medians of one runner report (the exact JSON the runner
 * writes), plus baseline ratios when a baseline report is supplied.
 * Ratios are descriptive only — no threshold is asserted anywhere.
 */
export function summarizeDeleteCostReport(report) {
  const cases = {};
  for (const caseResult of report.cases ?? []) {
    const reps = caseResult.reps ?? [];
    cases[caseResult.id] = {
      verdicts: reps.map((r) => r.verdict),
      classifications: reps.map((r) => r.packBehavior?.classification ?? null),
      opMs: summarizeNumbers(reps.map((r) => r.opMs)),
      menuOptionsMs: summarizeNumbers(reps.map((r) => r.menuOptionsMs)),
      writtenBytes: summarizeNumbers(reps.map((r) => r.diff?.writtenBytes)),
      packCreatedBytes: summarizeNumbers(reps.map((r) => r.packBehavior?.packCreatedBytes)),
      packDeletedBytes: summarizeNumbers(reps.map((r) => r.packBehavior?.packDeletedBytes)),
    };
  }
  return cases;
}

export function compareDeleteCostReports(candidate, baseline) {
  const summarize = (report) => summarizeDeleteCostReport(report);
  const cand = summarize(candidate);
  const base = summarize(baseline);
  const candidateBasis = candidate?.fixture?.compactionBasis ?? null;
  const baselineBasis = baseline?.fixture?.compactionBasis ?? null;
  // Ratios are only meaningful between reports filed under the same
  // compaction fixture basis. The old source-less samples (no basis
  // recorded, filings invalid under the strict contract) must never
  // be silently ratioed against proven-parent samples.
  const fixtureBasisComparability = {
    comparable: candidateBasis !== null && candidateBasis === baselineBasis,
    candidate: candidateBasis,
    baseline: baselineBasis,
    note: COMPACTION_FIXTURE_BASIS.note,
  };
  const out = {};
  for (const id of Object.keys(cand)) {
    const b = base[id];
    if (!b) { out[id] = { candidate: cand[id], baseline: null }; continue; }
    const ratio = (c, v) =>
      c && v && v > 0 && typeof c === "number" ? c / v : null;
    out[id] = {
      candidate: cand[id],
      baseline: b,
      opMsMedianRatio: ratio(cand[id].opMs.median, b.opMs.median),
      writtenBytesMedianRatio: ratio(cand[id].writtenBytes.median, b.writtenBytes.median),
      menuOptionsMsMedianRatio: ratio(cand[id].menuOptionsMs.median, b.menuOptionsMs.median),
    };
  }
  return { ...out, fixtureBasisComparability };
}
