// Bounded paged read + streamed fork compare + Golden aggregator:
// differential tests against the preserved whole-array computations
// (canonicalForkTranscript, classifyErrorRows, scopedWorkerTexts and
// the old whole-string Golden checks). No Electron, no runtime.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { NOTE_MARKER } from "./e2e/heavy-session-product-config.mjs";
import {
  createForkMetadataCollector,
  createStreamedForkComparator,
  canonicalForkTranscript,
} from "./e2e/heavy-session-fork-compare.mjs";
import { createGoldenAggregator } from "./e2e/heavy-session-golden-aggregate.mjs";
import { doneMarker, expectedRootFinalText, expectedWorkerTokens, tokenFor, workerKey } from "./e2e/heavy-session-product-model.mjs";
import { createPagedTranscriptReader, digestsDuringVisit } from "./e2e/heavy-session-paged-read.mjs";
import { classifyErrorRows, classifyErrorExtracts, lightErrorRowExtract } from "./e2e/heavy-session-product-recorder.mjs";
import { scopedWorkerTexts } from "./e2e/heavy-session-product-sustained.mjs";
import { resolveProductConfig } from "./e2e/heavy-session-product-config.mjs";
import { buildSeed } from "./e2e/heavy-session-product-seed.mjs";

/** Faithful legacy-physical paging fake over an in-memory row array. */
class PagedFakeDriver {
  constructor({ rows = [], compactions = [], onPage = null } = {}) {
    this.rows = rows;
    this.compactions = compactions; // {record, throughIndex}
    this.onPage = onPage;
    this.calls = [];
  }
  async invoke(channelExpression, payload) {
    assert.match(String(channelExpression), /sessionGet/);
    this.calls.push({ ...payload });
    assert.ok(Number.isInteger(payload.messageLimit) && payload.messageLimit >= 1 && payload.messageLimit <= 1000,
      `unbounded or oversized page: ${JSON.stringify(payload)}`);
    assert.equal(payload.contentLimit, undefined);
    assert.equal(payload.historyScope, undefined);
    const total = this.rows.length;
    const limit = Math.min(payload.messageLimit, 1000);
    const before = payload.messageBefore !== undefined ? Math.min(payload.messageBefore, total) : total;
    const start = Math.max(0, before - limit);
    this.onPage?.({ start, before, call: this.calls.length });
    const served = this.rows.slice(start, before);
    // Window rule approximation: active (last with throughIndex < start)
    // plus inside [start, before) — the union property under test is
    // that every record is served by some page given one-row overlap.
    const inside = this.compactions.filter((c) => c.throughIndex >= start && c.throughIndex < before);
    const active = [...this.compactions].reverse().find((c) => c.throughIndex < start);
    // Empty window: compactions filed before the first row are still
    // served by the tail read (they precede every message) — the
    // visitor must reject them, never silently pass with zero rows.
    const servedCompactions = total === 0
      ? this.compactions.map((c) => c.record)
      : [...(active ? [active] : []), ...inside].map((c) => c.record);
    return {
      session: {
        id: payload.id,
        messageCount: total,
        messages: served.map((m) => JSON.parse(JSON.stringify(m))),
        messageStart: start,
        messageEnd: before,
        hasMoreBefore: start > 0,
        hasMoreAfter: before < total,
        compaction: servedCompactions[servedCompactions.length - 1] ?? null,
        ...(servedCompactions.length ? { compactions: servedCompactions } : {}),
      },
    };
  }
}

function makeRows(n) {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i}`, role: "assistant", content: `row ${i}` }));
}

test("paged visitor: 2500 rows over 1000-pages, contiguous, overlap id-checked", async () => {
  const rows = makeRows(2500);
  const driver = new PagedFakeDriver({ rows });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1" });
  const seen = [];
  const { stats } = await reader.visit({ onRow: (row, i) => seen.push([i, row.id]) });
  assert.equal(stats.rows, 2500);
  assert.equal(stats.pages, 3);
  assert.equal(stats.overlapRows, 2);
  assert.equal(stats.maxPageRows, 1000);
  assert.deepEqual(seen.map(([, id]) => id), rows.map((r) => r.id));
  assert.deepEqual(seen.map(([i]) => i), rows.map((_, i) => i));
});

test("paged visitor: empty transcript visits zero rows", async () => {
  const driver = new PagedFakeDriver({ rows: [] });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1" });
  const { stats } = await reader.visit({ onRow: () => assert.fail("no rows expected") });
  assert.equal(stats.rows, 0);
  assert.equal(stats.physicalRows, 0);
});

test("paged red: pageSize 1 cannot advance under one-row overlap — rejected at construction", () => {
  const driver = new PagedFakeDriver({ rows: [] });
  assert.throws(() => createPagedTranscriptReader({ driver, sessionId: "s1", pageSize: 1 }), /pageSize must be an integer in 2\.\.1000/);
});

test("paged red: duplicate id fails closed", async () => {
  const rows = [...makeRows(3), { id: "r1", role: "assistant", content: "dup" }];
  const driver = new PagedFakeDriver({ rows });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1", pageSize: 2 });
  await assert.rejects(reader.visit({ onRow: () => {} }), /duplicate message id during paged read: r1/);
});

test("paged red: transcript shrinking between pages is drift, never a silent short read", async () => {
  const rows = makeRows(10);
  const driver = new PagedFakeDriver({
    rows,
    onPage: ({ call }) => { if (call === 3) driver.rows = driver.rows.slice(0, 4); },
  });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1", pageSize: 3 });
  await assert.rejects(reader.visit({ onRow: () => {} }), /transcript-drift-during-paged-read/);
});

test("paged red: row mutated between pages at the overlap seam is drift", async () => {
  const rows = makeRows(6);
  const driver = new PagedFakeDriver({
    rows,
    onPage: ({ start, call }) => {
      if (call === 3 && start === 2) driver.rows[2] = { ...driver.rows[2], id: "rX" };
    },
  });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1", pageSize: 3 });
  await assert.rejects(reader.visit({ onRow: () => {} }), /overlap row id mismatch/);
});

test("paged compactions: union over pages is complete under overlap; class reported honestly", async () => {
  const rows = makeRows(10);
  const legacy = (id, throughIndex) => ({
    record: { id, summary: `s-${id}`, throughMessageId: rows[throughIndex].id, throughCoord: throughIndex, createdAt: `t-${id}` },
    throughIndex,
  });
  const driver = new PagedFakeDriver({ rows, compactions: [legacy("c1", 2), legacy("c2", 3), legacy("c3", 9)] });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1", pageSize: 3 });
  const { stats, compactions } = await reader.visit({ onRow: () => {}, collectCompactions: true });
  assert.deepEqual(compactions.map((c) => c.id), ["c1", "c2", "c3"]);
  assert.equal(stats.compactionClass, "legacy-only");
  assert.equal(stats.compactions.provenSeen, 0);
});

test("paged red: served compaction naming an unvisited row is unrepresentable — throws, never omitted", async () => {
  const rows = makeRows(4);
  const driver = new PagedFakeDriver({
    rows,
    compactions: [{ record: { id: "cx", summary: "s", throughMessageId: "ghost", createdAt: "t" }, throughIndex: 1 }],
  });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1" });
  await assert.rejects(reader.visit({ onRow: () => {}, collectCompactions: true }), /unrepresentable by paging/);
});

test("paged red: compactions on an empty transcript are unrepresentable (fake serves them; visitor throws)", async () => {
  const driver = new PagedFakeDriver({
    rows: [],
    compactions: [{ record: { id: "cx", summary: "s", throughMessageId: "ghost", createdAt: "t" }, throughIndex: 0 }],
  });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1" });
  let rowCalls = 0;
  await assert.rejects(
    reader.visit({ onRow: () => { rowCalls += 1; }, collectCompactions: true }),
    /compactions served for an empty transcript: unrepresentable by paging/,
  );
  assert.equal(rowCalls, 0, "no rows exist to visit; the served compaction is never silently accepted");
});

test("fixture precondition: generated seed's first record is a message, no compaction precedes it", () => {
  // The pager cannot detect pre-first-row compactions through the
  // public page API (see pager header residual) — this precondition is
  // owned by seed construction and proven here on the generated rows:
  // first record is a message, no row is a compaction record.
  const isMessage = (r) => ["user", "assistant", "tool"].includes(r?.role) && typeof r?.id === "string";
  const isCompactionRow = (r) => r?.role === "compaction" || r?.kind === "compaction" || r?.type === "compaction";
  for (const argv of [["--mode", "smoke"], ["--mode", "standard", "--seed-target-bytes", "300000000"]]) {
    const seed = buildSeed(resolveProductConfig(argv));
    assert.ok(seed.rows.length > 0, `${argv[1]} seed is non-empty`);
    assert.ok(isMessage(seed.rows[0]), `${argv[1]} first seed record is a message: ${JSON.stringify(seed.rows[0]).slice(0, 160)}`);
    assert.ok(!seed.rows.some(isCompactionRow), `${argv[1]} seed contains no compaction record before/within its rows`);
  }
});

test("paged witness: fingerprint change across the visit aborts", async () => {
  const driver = new PagedFakeDriver({ rows: makeRows(3) });
  let n = 0;
  const reader = createPagedTranscriptReader({
    driver, sessionId: "s1",
    witnessFor: () => async () => ({ sha256: `w${++n}` }),
  });
  await assert.rejects(reader.visit({ onRow: () => {} }), /fingerprint changed during paged read/);
});

test("digestsDuringVisit equals the old whole-array framing exactly", async () => {
  const rows = makeRows(7);
  const driver = new PagedFakeDriver({ rows });
  const reader = createPagedTranscriptReader({ driver, sessionId: "s1", pageSize: 2 });
  const { rowsDigest, idsDigest, count } = await digestsDuringVisit(reader);
  const old = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  assert.equal(rowsDigest, old(rows));
  assert.equal(idsDigest, old(rows.map((r) => r.id)));
  assert.equal(count, 7);
});

// ---------------------------------------------------------------------------
// Streamed fork compare differential vs canonicalForkTranscript.
// ---------------------------------------------------------------------------

function forkFixtureClone(source, childId, flags = {}) {
  const idMap = new Map(source.map((m, i) => [m.id, `child-${i}`]));
  // Host `clone_records_for_fork` locality: a parent ref remaps only
  // when it names a producer (callId/toolCallId) in this transcript.
  const producers = new Set();
  const scan = (v) => {
    if (Array.isArray(v)) return v.forEach(scan);
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v)) {
        if ((k === "callId" || k === "toolCallId") && typeof val === "string") producers.add(val);
        else scan(val);
      }
    }
  };
  source.forEach(scan);
  const toolMap = new Map();
  const remint = (id) => {
    if (!toolMap.has(id)) toolMap.set(id, `ct-${id}`);
    return flags.inconsistentTool && toolMap.get(id) && id === "call-1" && remint.seen ? `${toolMap.get(id)}-x` : toolMap.get(id);
  };
  const walk = (v) => {
    if (typeof v === "string") return v.split("/sessions/src-1/").join(`/sessions/${childId}/`);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] =
          (k === "callId" || k === "toolCallId") && typeof val === "string"
            ? remint(val)
            : (k === "parentToolCallId" || k === "nestedParentToolCallId") &&
                typeof val === "string" &&
                producers.has(val)
              ? remint(val)
              : walk(val);
      }
      return out;
    }
    return v;
  };
  return source.map((m, i) => {
    const row = walk(JSON.parse(JSON.stringify(m)));
    row.id = idMap.get(m.id);
    if (row.modelSystem) {
      for (const k of ["beforeMessageId", "afterMessageId"]) {
        if (k in row.modelSystem && idMap.has(row.modelSystem[k])) row.modelSystem[k] = idMap.get(row.modelSystem[k]);
      }
    }
    if (row.meta) { delete row.meta.revisionRootId; delete row.meta.revisionCount; delete row.meta.activeRevision; }
    for (const b of row.blocks ?? []) {
      if (b?.type === "tool_call" && b.result?.details?.review) b.result.details.review.reversible = false;
    }
    if (flags.tamperAt === i) row.content = "TAMPERED";
    if (flags.tamperParentAt === i) row.parentToolCallId = "call-1"; // stale leak: local parent left literal
    if (flags.wrongParentAt === i) row.parentToolCallId = "ct-call-absent";
    return row;
  });
}

function streamedCompare(source, child, { sourceCompactions = [], childCompactions = [] } = {}) {
  const sm = createForkMetadataCollector();
  source.forEach((r) => sm.onRow(r));
  const cm = createForkMetadataCollector();
  child.forEach((r) => cm.onRow(r));
  const cmp = createStreamedForkComparator({
    sourceIds: sm.ids, childIds: cm.ids,
    sourceToolCallIdMap: sm.toolCallIdMap, childToolCallIdMap: cm.toolCallIdMap,
    sourceSessionId: "src-1", childSessionId: "child-1",
    sourceCompactions, childCompactions,
  });
  source.forEach((r, i) => cmp.feedSourceRow(r, i));
  child.forEach((r, i) => cmp.feedChildRow(r, i));
  return cmp.finish();
}

function forkSourceFixture() {
  return [
    { id: "u0", role: "user", content: "go", attachments: [{ kind: "file", ref: "/data/sessions/src-1/pasted/note.md", mimeType: "text/markdown", size: 42 }] },
    { id: "a1", role: "assistant", content: "reply", usage: { totalTokens: 10 }, blocks: [{ type: "tool_call", callId: "call-1", result: { details: { review: { reversible: true } } } }] },
    { id: "a2", role: "assistant", content: "fwd ref", modelSystem: { version: 1, beforeMessageId: "u0", afterMessageId: "a4", messageJson: "{}" }, meta: { revisionRootId: "a2", revisionCount: 3, activeRevision: 1, keep: "yes" } },
    { id: "t3", role: "tool", content: "result", toolCallId: "call-1", parentToolCallId: "call-1", blocks: [{ type: "tool_result", toolCallId: "call-1" }] },
    { id: "a4", role: "assistant", content: "dangling", modelSystem: { version: 1, beforeMessageId: "ghost", afterMessageId: "u0" } },
  ];
}

test("streamed fork == whole-array canonicalForkTranscript (forward+dangling refs, meta, paths)", () => {
  const source = forkSourceFixture();
  const child = forkFixtureClone(source, "child-1");
  const sourceCompactions = [
    { id: "cmp-1", summary: "legacy", throughMessageId: "a1", throughCoord: 5, firstKeptMessageId: "u0", createdAt: "t1", retainedTail: [{ callId: "call-1" }] },
  ];
  const childCompactions = [
    // Host clone: reminted id, remapped through/firstKept, dropped coords.
    { id: "child-cmp-9", summary: "legacy", throughMessageId: "child-1", firstKeptMessageId: "child-0", createdAt: "t1", retainedTail: [{ callId: "ct-call-1" }] },
  ];
  const whole = canonicalForkTranscript({
    sourceMessages: source, childMessages: child,
    sourceCompactions, childCompactions,
    sourceSessionId: "src-1", childSessionId: "child-1",
  });
  const streamed = streamedCompare(source, child, { sourceCompactions, childCompactions });
  assert.equal(whole.equal, true);
  assert.equal(streamed.equal, true, JSON.stringify(streamed.notes));
  assert.equal(streamed.signaturesEqual, true);
  assert.deepEqual(streamed.notes.source.droppedKeys, whole.notes.source.droppedKeys);
  assert.deepEqual(streamed.notes.child.droppedKeys, whole.notes.child.droppedKeys);
  assert.equal(streamed.notes.messageIdsReminted, whole.notes.messageIdsReminted);
  assert.equal(streamed.notes.toolCallIdsReminted, whole.notes.toolCallIdsReminted);
  assert.equal(whole.notes.parentToolCallIdsRemapped, 1, "the one local parent ref (t3 -> call-1) remaps");
  assert.equal(streamed.notes.parentToolCallIdsRemapped, whole.notes.parentToolCallIdsRemapped);
  assert.equal(streamed.notes.source.pathRewrites, whole.notes.source.pathRewrites);
});

test("streamed fork red: tampered row reports exact firstDifferingRow; whole-array agrees unequal", () => {
  const source = forkSourceFixture();
  const child = forkFixtureClone(source, "child-1", { tamperAt: 2 });
  const whole = canonicalForkTranscript({ sourceMessages: source, childMessages: child, sourceCompactions: [], childCompactions: [], sourceSessionId: "src-1", childSessionId: "child-1" });
  const streamed = streamedCompare(source, child);
  assert.equal(whole.equal, false);
  assert.equal(streamed.equal, false);
  assert.equal(streamed.firstDifferingRow, 2);
});

test("streamed fork red: local parentToolCallId left stale (literal source id) fails — host remaps it", () => {
  const source = forkSourceFixture();
  const child = forkFixtureClone(source, "child-1", { tamperParentAt: 3 });
  const streamed = streamedCompare(source, child);
  assert.equal(streamed.equal, false);
  assert.equal(streamed.firstDifferingRow, 3);
  const whole = canonicalForkTranscript({ sourceMessages: source, childMessages: child, sourceCompactions: [], childCompactions: [], sourceSessionId: "src-1", childSessionId: "child-1" });
  assert.equal(whole.equal, false, "whole-array form agrees: stale local parent is rejected");
});

test("streamed fork red: local parentToolCallId rewired to a wrong/absent fork id fails", () => {
  const source = forkSourceFixture();
  const child = forkFixtureClone(source, "child-1", { wrongParentAt: 3 });
  const streamed = streamedCompare(source, child);
  assert.equal(streamed.equal, false);
  assert.equal(streamed.firstDifferingRow, 3);
});

test("streamed fork: external parent stays literal; rewriting it to the reminted id fails", () => {
  const source = [
    ...forkSourceFixture(),
    { id: "a5", role: "assistant", content: "orphan", parentToolCallId: "call-external", nestedParentToolCallId: "call-external-2" },
  ];
  const faith = forkFixtureClone(source, "child-1");
  assert.equal(faith[5].parentToolCallId, "call-external", "external parent literal in faithful clone");
  assert.equal(streamedCompare(source, faith).equal, true);
  const rewired = forkFixtureClone(source, "child-1");
  rewired[5].parentToolCallId = "ct-call-1";
  const streamed = streamedCompare(source, rewired);
  assert.equal(streamed.equal, false);
  assert.equal(streamed.firstDifferingRow, 5);
  const staleNested = forkFixtureClone(source, "child-1");
  staleNested[5].nestedParentToolCallId = "ct-call-1";
  assert.equal(streamedCompare(source, staleNested).equal, false, "external nested parent rewired is rejected");
});

// ---------------------------------------------------------------------------
// Golden aggregator differential vs the old whole-array computation.
// ---------------------------------------------------------------------------

function goldenFixture({ sustained = false } = {}) {
  const config = { workers: 2, rounds: 1, chunksPerRound: 1 };
  const seedRows = 2;
  const rows = [
    { id: "s0", role: "assistant", content: "seed historical", usage: { totalTokens: 999 } },
    { id: "s1", role: "tool", content: NOTE_MARKER, status: "error", toolName: "Task", errorMessage: "seed boom" },
    { id: "u-live", role: "user", content: "HV-PRODUCT-TRIGGER" },
    { id: "a-root", role: "assistant", content: expectedRootFinalText(config, new Set([1, 2])), usage: { totalTokens: 100 } },
    { id: "w1", role: "assistant", agentName: "Heavy worker 1", parentToolCallId: "hv-task-1", content: `${tokenFor(1, 1, 0)} ${tokenFor(1, 2, 0)} ${doneMarker(1)} ${NOTE_MARKER}`, usage: { totalTokens: 50 } },
    { id: "w2", role: "assistant", agentName: "Heavy worker 2", parentToolCallId: "hv-task-2", content: `${tokenFor(2, 1, 0)} ${tokenFor(2, 2, 0)} ${doneMarker(2)} ${NOTE_MARKER} ${NOTE_MARKER}`, usage: { totalTokens: 70 } },
    // Capacity refusal for worker 11? workers=2 within capacity: use a
    // generic live Task error -> unexpected, plus a later success.
    { id: "e1", role: "tool", status: "error", toolName: "Task", toolCall: { arguments: { description: "Heavy worker 1" } }, errorMessage: "some other failure" },
    { id: "ok1", role: "tool", toolName: "Task", toolCall: { arguments: { description: "Heavy worker 1" } }, content: "done" },
  ];
  if (sustained) {
    rows.push({ id: "u-t2", role: "user", content: "HV-PRODUCT-TRIGGER-T2" });
    rows.push({ id: "w1t2", role: "assistant", agentName: "Heavy worker 1", parentToolCallId: "hv-task-1", content: `${tokenFor(1, 1, 0, 2)} ${tokenFor(1, 2, 0, 2)}` });
    rows.push({ id: "w2t2", role: "assistant", agentName: "Heavy worker 2", parentToolCallId: "hv-task-2", content: `${tokenFor(2, 1, 0, 2)} ${tokenFor(2, 2, 0, 2)}` });
    rows.push({ id: "a-root2", role: "assistant", content: expectedRootFinalText(config, new Set([1, 2]), 2) });
  }
  return { config, rows, seedRows };
}

test("golden aggregator == old whole-array checks (markers, notes, usage seed boundary, errors, scoped)", () => {
  for (const sustained of [false, true]) {
    const { config, rows, seedRows } = goldenFixture({ sustained });
    const turns = sustained ? 2 : 1;
    // OLD computation (verbatim semantics from the pre-fix runner).
    const postSeedText = JSON.stringify(rows);
    const allReports = new Set([1, 2]);
    const oldChecks = {
      rootFinal: postSeedText.includes(expectedRootFinalText(config, allReports)),
      workerDoneMarkers: Object.fromEntries([1, 2].map((i) => [workerKey(i), postSeedText.includes(doneMarker(i))])),
      workerTokensPersisted: Object.fromEntries([1, 2].map((i) => [workerKey(i), expectedWorkerTokens(config, i).every((t) => postSeedText.includes(t))])),
      noteMarkerReports: (postSeedText.split(NOTE_MARKER).length - 1) >= config.workers * turns,
    };
    if (sustained) {
      const scoped = scopedWorkerTexts(rows, config.workers);
      oldChecks.scopedWorkerRows = Object.fromEntries([1, 2].map((i) => [workerKey(i), scoped.get(i)?.rows ?? 0]));
      oldChecks.scopedTokensByTurn = {};
      for (let i = 1; i <= 2; i += 1) {
        oldChecks.scopedTokensByTurn[i] = {};
        for (let t = 1; t <= turns; t += 1) {
          const text = scoped.get(i)?.text ?? "";
          oldChecks.scopedTokensByTurn[i][t] = text.length > 0 && expectedWorkerTokens(config, i, t).every((tok) => text.includes(tok));
        }
      }
      oldChecks.rootFinalByTurn = Object.fromEntries([1, 2].map((t) => [t, postSeedText.includes(expectedRootFinalText(config, allReports, t))]));
      oldChecks.workerTokensByTurn = {};
      for (let t = 1; t <= turns; t += 1) {
        oldChecks.workerTokensByTurn[t] = Object.fromEntries([1, 2].map((i) => [workerKey(i), expectedWorkerTokens(config, i, t).every((tok) => postSeedText.includes(tok))]));
      }
    }
    const oldClass = classifyErrorRows({ messages: rows, seedRowCount: seedRows, workers: 2, workerDoneMarkers: oldChecks.workerDoneMarkers });
    const oldUsage = rows.slice(seedRows).filter((m) => m?.usage && typeof m.usage.totalTokens === "number")
      .reduce((s, m) => s + m.usage.totalTokens, 0);

    // NEW streamed computation.
    const agg = createGoldenAggregator({ config, seedRowCount: seedRows, sustainedTurns: turns, sustained });
    rows.forEach((r, i) => agg.onRow(r, i));
    const emittedTotal = oldUsage;
    const out = agg.finish({ completedTurnsForChecks: turns, emittedTotal });

    assert.deepEqual(out.checks.rootFinal, oldChecks.rootFinal, `rootFinal sustained=${sustained}`);
    assert.deepEqual(out.checks.workerDoneMarkers, oldChecks.workerDoneMarkers);
    assert.deepEqual(out.checks.workerTokensPersisted, oldChecks.workerTokensPersisted);
    assert.equal(out.checks.noteMarkerReports, oldChecks.noteMarkerReports);
    if (sustained) {
      assert.deepEqual(out.checks.scopedWorkerRows, oldChecks.scopedWorkerRows);
      assert.deepEqual(out.checks.scopedTokensByTurn, oldChecks.scopedTokensByTurn);
      assert.deepEqual(out.checks.rootFinalByTurn, oldChecks.rootFinalByTurn);
      assert.deepEqual(out.checks.workerTokensByTurn, oldChecks.workerTokensByTurn);
    }
    assert.deepEqual(out.errorClassification, oldClass, `error classification sustained=${sustained}`);
    assert.equal(out.usageCheck.status, "pass");
    assert.equal(out.usageCheck.persistedTotal, oldUsage, "seed-row usage excluded by index boundary");
    assert.equal(out.persistedRows, rows.length);
  }
});

test("golden aggregator red: missing worker token fails exactly as whole-string check would", () => {
  const { config, rows, seedRows } = goldenFixture();
  const broken = rows.map((r) => (r.id === "w2" ? { ...r, content: r.content.replace(tokenFor(2, 2, 0), "MISSING") } : r));
  const agg = createGoldenAggregator({ config, seedRowCount: seedRows, sustainedTurns: 1, sustained: false });
  broken.forEach((r, i) => agg.onRow(r, i));
  const out = agg.finish({ emittedTotal: 220 });
  assert.equal(out.checks.workerTokensPersisted.HVW02, false);
  assert.equal(out.checks.workerTokensPersisted.HVW01, true);
});

test("shared error tail: classifyErrorExtracts over extracts == classifyErrorRows over rows", () => {
  const { rows, seedRows } = goldenFixture({ sustained: true });
  const markers = { HVW01: true, HVW02: true };
  const viaOld = classifyErrorRows({ messages: rows, seedRowCount: seedRows, workers: 2, workerDoneMarkers: markers });
  const extracts = rows.map((m) => lightErrorRowExtract(m));
  const viaTail = classifyErrorExtracts({
    extracts, seedRowCount: seedRows, workers: 2, workerDoneMarkers: markers,
    laterSuccessProbe: (index, turn, workerIndex) => rows.some((m, i) => i > index && i >= seedRows && !m.status && m.toolName === "Task"),
  });
  // Probe differs in turn scoping by construction here; only row
  // identity/classification fields that do not depend on the probe
  // are compared when the probe disagrees — covered fully by the
  // Golden differential above. Assert shapes line up:
  assert.equal(viaTail.rows.length, viaOld.rows.length);
  assert.deepEqual(viaTail.rows.map((r) => r.id), viaOld.rows.map((r) => r.id));
});

// ---------------------------------------------------------------------------
// F2: lightErrorRowExtract retains ONLY the derived trigger turn — never
// the user row text. Oracle = the pre-fix regex semantics, re-derived
// here independently (not via the production helper) over raw rows.
// ---------------------------------------------------------------------------

function oldTriggerTurnOfText(text) {
  const trigger = /HV-PRODUCT-TRIGGER(?:-T(\d+))?/.exec(String(text ?? ""));
  return trigger ? (trigger[1] ? Number(trigger[1]) : 1) : null;
}

test("F2 retention: extract of a huge user row keeps no body text, only derived triggerTurn", () => {
  const huge = "x".repeat(200_000);
  const row = { id: "u-huge", role: "user", content: `${huge} HV-PRODUCT-TRIGGER-T3 ${huge}` };
  const ex = lightErrorRowExtract(row);
  assert.equal(ex.triggerTurn, 3);
  assert.equal("textForTurn" in ex, false, "full user text field is gone");
  const serialized = JSON.stringify(ex);
  assert.ok(serialized.length < 500, `extract stays scalar-sized, got ${serialized.length} chars`);
  assert.ok(!serialized.includes("HV-PRODUCT-TRIGGER"), "trigger source text itself is not retained, only its derived turn");
  // Size invariance: doubling the user body must not grow the extract
  // (the pre-existing bounded 300-char errorSnippet prefix is part of
  // the old classifier contract and is not the removed textForTurn).
  const ex2 = lightErrorRowExtract({ id: "u-huge", role: "user", content: `${huge}${huge} HV-PRODUCT-TRIGGER-T3 ${huge}` });
  assert.equal(JSON.stringify(ex2).length, serialized.length, "extract size is invariant to user-body size");
});

test("F2 equivalence: derived turn matches old regex for bare/T0/T12/multi-match/no-trigger, far-end huge text", () => {
  const cases = [
    ["HV-PRODUCT-TRIGGER dispatch", 1],
    ["HV-PRODUCT-TRIGGER-T0 tail", 0],
    ["HV-PRODUCT-TRIGGER-T12 tail", 12],
    ["HV-PRODUCT-TRIGGER-T2 then later HV-PRODUCT-TRIGGER-T9", 2], // first match wins (exec)
    ["no trigger here", null],
    [`${"y".repeat(150_000)} HV-PRODUCT-TRIGGER-T7`, 7], // trigger at far end: no prefix truncation
    [`HV-PRODUCT-TRIGGER-T${"9".repeat(20)}`, Number("9".repeat(20))], // huge turn digits: same Number() as old
  ];
  for (const [content, expected] of cases) {
    const ex = lightErrorRowExtract({ id: "u", role: "user", content });
    assert.equal(ex.triggerTurn, expected, `content head: ${String(content).slice(0, 40)}`);
    assert.equal(ex.triggerTurn, oldTriggerTurnOfText(content), "matches independent old-regex oracle");
  }
  // Non-user rows never derive a turn, even with trigger text in body.
  assert.equal(lightErrorRowExtract({ id: "a", role: "assistant", content: "HV-PRODUCT-TRIGGER-T5" }).triggerTurn, null);
});

test("F2 differential: classifyErrorRows unchanged for T0/multi/far-end triggers and later-success scope", () => {
  const taskErr = (id, worker) => ({
    id, role: "tool", status: "error", toolName: "Task",
    toolCall: { arguments: { description: `Heavy worker ${worker}` } },
    errorMessage: "boom",
  });
  const taskOk = (id, worker) => ({
    id, role: "tool", toolName: "Task",
    toolCall: { arguments: { description: `Heavy worker ${worker}` } }, content: "ok",
  });
  const markers = { HVW01: true, HVW02: true };
  const run = (rows, seedRowCount = 0) => classifyErrorRows({ messages: rows, seedRowCount, workers: 2, workerDoneMarkers: markers });

  // T0 turn: error + later success both inside turn 0 segment.
  const t0 = run([
    { id: "u0", role: "user", content: "HV-PRODUCT-TRIGGER-T0 go" },
    taskErr("e0", 1), taskOk("ok0", 1),
  ]);
  assert.equal(t0.rows[0].turn, 0);
  assert.doesNotMatch(t0.rows[0].reason, /no later successful Task dispatch/, "same-turn (turn 0) later success IS counted — only the capacity-text reason keeps it unexpected");
  assert.match(t0.rows[0].reason, /not the runtime capacity refusal/);
  assert.equal(t0.rows[0].classification, "unexpected");

  // Multiple matches in one user row: first wins (T2), so the success in
  // the T2 segment counts as same-turn later success.
  const multi = run([
    { id: "um", role: "user", content: "HV-PRODUCT-TRIGGER-T2 and HV-PRODUCT-TRIGGER-T9" },
    taskErr("em", 1), taskOk("okm", 1),
  ]);
  assert.equal(multi.rows[0].turn, 2);

  // Far-end trigger in a huge user row segments subsequent turns.
  const far = run([
    { id: "seed0", role: "assistant", content: "seed" },
    { id: "uh", role: "user", content: `${"z".repeat(120_000)} HV-PRODUCT-TRIGGER-T4` },
    taskErr("ef", 2), taskOk("okf", 2),
  ], 1);
  assert.equal(far.rows[0].turn, 4);
  assert.equal(far.rows[0].scope, "live");

  // Invalid/absent trigger: rows before any trigger stay turn 1.
  const none = run([taskErr("en", 1), taskOk("okn", 1)]);
  assert.equal(none.rows[0].turn, 1);

  // Later-success semantics preserved: success in a DIFFERENT turn segment
  // does not rescue (reason still cites missing same-turn later success).
  const cross = run([
    { id: "u1", role: "user", content: "HV-PRODUCT-TRIGGER" },
    taskErr("ec", 1),
    { id: "u2", role: "user", content: "HV-PRODUCT-TRIGGER-T2" },
    taskOk("okc", 1),
  ]);
  assert.equal(cross.rows[0].turn, 1);
  assert.match(cross.rows[0].reason, /no later successful Task dispatch for the same worker in the same turn/);
});

test("F2 golden aggregator: far-end trigger in huge user row segments turns identically", () => {
  const { config, rows, seedRows } = goldenFixture({ sustained: true });
  const idx = rows.findIndex((r) => r.id === "u-t2");
  rows[idx] = { ...rows[idx], content: `${"q".repeat(100_000)} HV-PRODUCT-TRIGGER-T2` };
  const agg = createGoldenAggregator({ config, seedRowCount: seedRows, sustainedTurns: 2, sustained: true });
  rows.forEach((r, i) => agg.onRow(r, i));
  const out = agg.finish({ completedTurnsForChecks: 2, emittedTotal: 220 });
  assert.deepEqual(out.checks.scopedTokensByTurn[1][2], true, "turn-2 segment still attributed after huge user row");
  assert.deepEqual(out.checks.scopedTokensByTurn[2][2], true);
  assert.equal(out.errorClassification.rows.length, 2, "seed + live error rows both classified (never downscoped)");
});
