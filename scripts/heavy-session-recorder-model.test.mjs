#!/usr/bin/env node
/**
 * Attribution/aggregation checks for the heavy-session recorder model
 * (scripts/e2e/heavy-session-recorder-model.mjs) — the pure finalize-time
 * reduction the renderer applies to its in-memory records.
 *
 * Exercises the real public interface (`summarizeHeavySessionRecords`)
 * with hand-stamped records: a directly observed delta, a superseded
 * task-snapshot proven by a later same-entity stamp, an unobservable
 * task-start (never superseded), a delta with only an *earlier* same-entity
 * observation (still missing), and not-eligible terminal/child-end events.
 * Asserts clock attribution (offset-corrected emitted splits, handler
 * entry/exit stamps, store->DOM split), per-kind/category/aggregate
 * coverage counts, and that inputs are not mutated. No Electron, no
 * source-string mirroring.
 *
 * Run: node --test scripts/heavy-session-recorder-model.test.mjs
 *  (or pnpm test:e2e:heavy-session:recorder-model)
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeHeavySessionRecords } from "./e2e/heavy-session-recorder-model.mjs";

const OFFSET = 4;

function rec(overrides) {
  return {
    seq: 0,
    kind: "delta",
    token: "tok",
    rowId: "tail",
    entityId: "tail",
    expectText: "tok",
    expectTextAny: [],
    emittedWallMs: 1000,
    handlerWallMs: 1010,
    handlerPerfMs: 10,
    handlerDurationMs: 5,
    handlerEndWallMs: 1015,
    handlerEndPerfMs: 15,
    storeWallMs: 1020,
    storePerfMs: 20,
    domWallMs: null,
    domPerfMs: null,
    supersededBySeq: null,
    supersededDomWallMs: null,
    ...overrides,
  };
}

const records = [
  // seq 3 (proving observation for seq 2): later same-entity snapshot, direct.
  rec({ seq: 3, kind: "task-snapshot", rowId: "card-b", entityId: "chain-A", emittedWallMs: 2100, handlerWallMs: 2110, handlerEndWallMs: 2115, storeWallMs: 2120, domWallMs: 2600, domPerfMs: 600 }),
  // seq 1: direct delta with full clock chain (offset = 4).
  rec({ seq: 1, kind: "delta", domWallMs: 1100, domPerfMs: 100 }),
  // seq 7: terminal, no DOM predicate.
  rec({ seq: 7, kind: "terminal", expectText: null, rowId: "tail", emittedWallMs: 3000, handlerWallMs: 3005, handlerDurationMs: 2, handlerEndWallMs: 3007, storeWallMs: 3010, domWallMs: null }),
  // seq 2: snapshot never observed; seq 3 (same entity chain-A) proves it.
  rec({ seq: 2, kind: "task-snapshot", rowId: "card-a", entityId: "chain-A", emittedWallMs: 2000, handlerWallMs: 2010, handlerEndWallMs: 2015, storeWallMs: 2020, domWallMs: null }),
  // seq 5: later task-start observed on the SAME entity seq 4 claims —
  // task-start is first-appearance, so seq 4 must still be missing.
  rec({ seq: 5, kind: "task-start", rowId: "card-c", entityId: "chain-B", emittedWallMs: 2200, handlerWallMs: 2210, handlerEndWallMs: 2215, storeWallMs: 2220, domWallMs: 2250, domPerfMs: 250 }),
  rec({ seq: 4, kind: "task-start", rowId: "card-c", entityId: "chain-B", emittedWallMs: 2150, handlerWallMs: 2160, handlerEndWallMs: 2165, storeWallMs: 2170, domWallMs: null }),
  // seq 6: delta never observed; seq 1 (same entity "tail") is EARLIER, so
  // it cannot prove supersession -> missing.
  rec({ seq: 6, kind: "delta", emittedWallMs: 2500, handlerWallMs: 2510, handlerEndWallMs: 2515, storeWallMs: 2520, domWallMs: null }),
  // seq 8: child-end, no DOM predicate.
  rec({ seq: 8, kind: "child-end", expectText: null, rowId: "child-1", entityId: "child-1", emittedWallMs: 3100, handlerWallMs: 3105, handlerDurationMs: 3, handlerEndWallMs: 3108, storeWallMs: 3112, domWallMs: null }),
];

const summary = summarizeHeavySessionRecords(records, OFFSET);
const bySeq = new Map(summary.events.map((e) => [e.seq, e]));

test("per-event rows are seq-ordered with identity, clocks and classification", () => {
  assert.deepEqual(summary.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  const e1 = bySeq.get(1);
  assert.equal(e1.kind, "delta");
  assert.equal(e1.category, "delta-text");
  assert.equal(e1.rowId, "tail");
  assert.equal(e1.entityId, "tail");
  assert.equal(e1.observation, "direct");
  assert.equal(e1.domEligible, true);
  // Raw stage clocks pass through, incl. handler exit stamps.
  assert.equal(e1.emittedWallMs, 1000);
  assert.equal(e1.handlerWallMs, 1010);
  assert.equal(e1.handlerEndWallMs, 1015);
  assert.equal(e1.handlerEndPerfMs, 15);
  assert.equal(e1.storeWallMs, 1020);
  assert.equal(e1.domWallMs, 1100);
});

test("direct event: offset-corrected clock attribution to handler/store/DOM", () => {
  const e1 = bySeq.get(1);
  assert.equal(e1.emittedToHandlerMs, 1010 - OFFSET - 1000); // 6
  assert.equal(e1.handlerToStoreMs, 1020 - 1010); // 10 (handler entry basis)
  assert.equal(e1.emittedToStoreMs, 1020 - OFFSET - 1000); // 16
  assert.equal(e1.storeToDomVisibleMs, 1100 - 1020); // 80
  assert.equal(e1.emittedToDomVisibleMs, 1100 - OFFSET - 1000); // 96
  assert.equal(e1.emittedToEffectiveDomVisibleMs, 96);
  assert.equal(e1.effectiveBasis, "direct");
  assert.equal(e1.supersededBySeq, null);
});

test("superseded snapshot: later same-entity stamp proves an upper bound only", () => {
  const e2 = bySeq.get(2);
  assert.equal(e2.category, "task-snapshot");
  assert.equal(e2.entityId, "chain-A");
  assert.equal(e2.observation, "superseded");
  assert.equal(e2.domWallMs, null);
  assert.equal(e2.supersededBySeq, 3);
  assert.equal(e2.supersededDomWallMs, 2600);
  // Effective latency is the proving stamp minus emitted (offset-corrected):
  // an upper bound, never the seq's own observed latency.
  assert.equal(e2.emittedToEffectiveDomVisibleMs, 2600 - OFFSET - 2000); // 596
  assert.equal(e2.effectiveBasis, "superseded-upper-bound");
  assert.equal(e2.emittedToDomVisibleMs, null);
  assert.equal(e2.storeToDomVisibleMs, null);
  // The proving event itself is direct.
  const e3 = bySeq.get(3);
  assert.equal(e3.observation, "direct");
  assert.equal(e3.emittedToDomVisibleMs, 2600 - OFFSET - 2100); // 496
  // Per-kind basis separation: observed-only excludes the superseded seq,
  // the upper-bound field isolates it, effective pools both.
  const snap = summary.byKind["task-snapshot"];
  assert.equal(snap.domObserved, 1);
  assert.equal(snap.domSupersededCovered, 1);
  assert.equal(snap.domUncovered, 0);
  assert.equal(snap.emittedToDomVisibleMs.p95Ms, 496);
  assert.equal(snap.emittedToSupersededUpperBoundMs.p95Ms, 596);
  assert.equal(snap.emittedToEffectiveDomVisibleMs.p95Ms, 596);
});

test("missing: task-start is never superseded; earlier same-entity observation does not cover a later delta", () => {
  const e4 = bySeq.get(4);
  assert.equal(e4.observation, "missing");
  assert.equal(e4.supersededBySeq, null);
  assert.equal(e4.emittedToEffectiveDomVisibleMs, null);
  assert.equal(e4.effectiveBasis, null);
  const e6 = bySeq.get(6);
  assert.equal(e6.observation, "missing");
  assert.equal(e6.supersededBySeq, null);
  const start = summary.byKind["task-start"];
  assert.equal(start.domEligible, 2);
  assert.equal(start.domObserved, 1);
  assert.equal(start.domSupersededCovered, 0);
  assert.equal(start.domUncovered, 1);
  assert.match(start.domUncoveredSample[0].reason, /supersession inapplicable/);
  assert.equal(start.domUncoveredSample[0].seq, 4);
});

test("not-eligible: terminal and child-end carry no DOM predicate", () => {
  for (const seq of [7, 8]) {
    const e = bySeq.get(seq);
    assert.equal(e.observation, "not-eligible", `seq ${seq}`);
    assert.equal(e.domEligible, false);
    assert.equal(e.emittedToEffectiveDomVisibleMs, null);
  }
  assert.equal(bySeq.get(7).category, "terminal");
  assert.equal(summary.byKind.terminal.domNotApplicable, 1);
  assert.equal(summary.byKind.terminal.domEligible, 0);
});

test("aggregate retains legacy fields but is a mixed-kind pool, not per-card; categories split", () => {
  const agg = summary.cardVisible;
  // delta(1,6) + task-start(4,5) + task-snapshot(2,3); terminal/child-end excluded.
  assert.equal(agg.count, 6);
  assert.equal(agg.domEligible, 6);
  assert.equal(agg.domObserved, 3);
  assert.equal(agg.domSupersededCovered, 1);
  assert.equal(agg.domUncovered, 2);
  assert.equal(agg.domNotApplicable, 0);
  // Alias is the same aggregate object/values under the accurate name.
  assert.deepEqual(summary.cardVisibleAggregate, agg);
  assert.match(summary.notes.aggregate, /NOT a per-card latency/);
  assert.match(summary.notes.supersededUpperBound, /UPPER BOUND/);
  assert.match(summary.notes.domVisibleProxy, /NOT MEASURED/);
  // Category split (delta text stream is its own summary).
  assert.equal(summary.byCategory["delta-text"].count, 2);
  assert.equal(summary.byCategory["delta-text"].domUncovered, 1);
  assert.equal(summary.byCategory["task-snapshot"].domSupersededCovered, 1);
  assert.equal(summary.byCategory["task-start"].domUncovered, 1);
  assert.equal(summary.byCategory.terminal.count, 1);
  assert.deepEqual(summary.byKind.delta, summary.byCategory["delta-text"]);
});

test("inputs are not mutated and empty input yields zero-denominator summaries", () => {
  const seq2Input = records.find((r) => r.seq === 2);
  assert.equal(seq2Input.supersededBySeq, null);
  assert.equal(seq2Input.supersededDomWallMs, null);
  const empty = summarizeHeavySessionRecords([], OFFSET);
  assert.deepEqual(empty.events, []);
  assert.equal(empty.cardVisible.count, 0);
  assert.equal(empty.cardVisible.domEligible, 0);
  assert.equal(empty.cardVisible.emittedToEffectiveDomVisibleMs.p95Ms, null);
});

test("first-commit outside-window evidence moves an unobserved row out of uncovered with evidence; unstamped stays missing", () => {
  const base = {
    kind: "task-snapshot",
    token: "HS900",
    entityId: "root-1",
    expectText: "Turns 42",
    expectTextAny: [],
    emittedWallMs: 1000,
    handlerWallMs: 1000,
    handlerPerfMs: 10,
    handlerDurationMs: 1,
    handlerEndWallMs: 1001,
    handlerEndPerfMs: 11,
    storeWallMs: 1001,
    storePerfMs: 11,
    domWallMs: null,
    domPerfMs: null,
    supersededBySeq: null,
    supersededDomWallMs: null,
  };
  const stamped = {
    ...base,
    seq: 900,
    rowId: "task-old",
    visibilityEvidence: {
      schema: "history-window-evidence/v1",
      capturedPostHandler: true,
      handlerSucceeded: true,
      outcome: "not-exposed-history-window",
      reason: "outside-window-at-first-ui-commit",
      storeGeneration: 40,
      uiGeneration: 41,
      ownerMatches: true,
      decidedWallMs: 1002,
      decidedPerfMs: 12,
      sourcePos: 42,
      storeSourcePos: 42,
      frontier: 1500,
      mountedCount: 61,
      rowMounted: false,
    },
  };
  const unstamped = { ...base, seq: 901, rowId: "task-recent", token: "HS901" };
  const observed = { ...base, seq: 902, rowId: "task-visible", token: "HS902", entityId: "root-2", domWallMs: 1010, domPerfMs: 12 };
  const summary = summarizeHeavySessionRecords([stamped, unstamped, observed], 0);
  const snap = summary.byKind["task-snapshot"];
  assert.equal(snap.domEligible, 3);
  assert.equal(snap.domObserved, 1);
  assert.equal(snap.domHistoryWindowExempt, 1);
  assert.equal(snap.domUncovered, 1, "only the unstamped in-window miss stays uncovered");
  assert.equal(snap.domHistoryWindowExemptSample[0].rowId, "task-old");
  assert.equal(snap.domHistoryWindowExemptSample[0].sourcePos, 42);
  assert.equal(snap.domHistoryWindowExemptSample[0].frontier, 1500);
  const events = Object.fromEntries(summary.events.map((e) => [e.seq, e]));
  assert.equal(events[900].observation, "not-exposed-history-window");
  assert.equal(events[900].historyWindowExempt.frontier, 1500);
  assert.equal(events[900].historyWindowExempt.sourcePos, 42);
  assert.equal(events[901].observation, "missing");
  assert.equal(events[901].historyWindowExempt, null);
  assert.equal(events[902].observation, "direct");
  // Aggregate gate basis: uncovered counts only true misses.
  assert.equal(summary.cardVisible.domUncovered, 1);
  // Default-mode records (no stamp field at all) classify exactly as before.
  const legacy = summarizeHeavySessionRecords([{ ...base, seq: 910, rowId: "task-old" }], 0);
  assert.equal(legacy.byKind["task-snapshot"].domUncovered, 1);
  assert.equal(legacy.byKind["task-snapshot"].domHistoryWindowExempt, 0);
  assert.equal(legacy.events[0].observation, "missing");
});

test("strict first-post-publish visibility contract A-D", () => {
  const base = {
    kind: "task-snapshot",
    entityId: "root-1",
    expectText: "Turns 42",
    expectTextAny: [],
    emittedWallMs: 1000,
    handlerWallMs: 1000,
    handlerPerfMs: 10,
    handlerDurationMs: 1,
    handlerEndWallMs: 1001,
    handlerEndPerfMs: 11,
    storeWallMs: 1001,
    storePerfMs: 11,
    domWallMs: null,
    domPerfMs: null,
    supersededBySeq: null,
    supersededDomWallMs: null,
  };
  const WIN = { firstStoreIndex: 1500, lastStoreIndex: 1560, mountedCount: 61 };
  const ev = (over) => ({
    schema: "history-window-evidence/v1",
    capturedPostHandler: true,
    handlerSucceeded: true,
    outcome: "not-exposed-history-window",
    reason: "outside-window-at-first-ui-commit",
    storeGeneration: 40,
    uiGeneration: 41,
    ownerMatches: true,
    decidedWallMs: 1002,
    decidedPerfMs: 12,
    sourcePos: 1204,
    storeSourcePos: 1204,
    frontier: WIN.firstStoreIndex,
    mountedCount: WIN.mountedCount,
    rowMounted: false,
    ...over,
  });
  const rounds = {};

  // A: visible-but-old at first UI commit (mounted, text missing), later
  // scrolled out of the window. Eligibility was decided "exposed" at that
  // first commit and must stay missing forever — plus a record carrying
  // ONLY the old finalize-only stamp (no visibilityEvidence) must NOT be
  // exempt (old artifacts' passes are not strict exposure evidence).
  const aVisibleOld = {
    ...base, seq: 100, rowId: "task-a",
    visibilityEvidence: ev({ outcome: "exposed", reason: "mounted-at-first-ui-commit", rowMounted: true, sourcePos: 1505, storeSourcePos: 1505 }),
  };
  const aLegacyStampOnly = {
    ...base, seq: 101, rowId: "task-a2", entityId: "root-9",
    historyWindowExempt: { storeIndex: 1204, mountedWindow: WIN, reason: "history-window-unmounted" },
  };
  const sumA = summarizeHeavySessionRecords([aVisibleOld, aLegacyStampOnly], 0);
  assert.equal(sumA.byKind["task-snapshot"].domUncovered, 2, "A: both stay uncovered hard-missing");
  assert.equal(sumA.byKind["task-snapshot"].domHistoryWindowExempt, 0);
  assert.equal(sumA.events.find((e) => e.seq === 100).observation, "missing");
  assert.equal(sumA.events.find((e) => e.seq === 101).observation, "missing", "A: finalize-only stamp ignored");

  // B: already outside the real window at first post-publish UI commit.
  const bOutside = { ...base, seq: 200, rowId: "task-b", visibilityEvidence: ev({}) };
  const sumB = summarizeHeavySessionRecords([bOutside], 0);
  assert.equal(sumB.byKind["task-snapshot"].domHistoryWindowExempt, 1);
  assert.equal(sumB.byKind["task-snapshot"].domUncovered, 0);
  assert.equal(sumB.events[0].observation, "not-exposed-history-window");
  assert.equal(sumB.events[0].visibilityEvidence.storeGeneration, 40);
  assert.equal(sumB.events[0].visibilityEvidence.uiGeneration, 41);
  assert.equal(sumB.events[0].visibilityEvidence.sourcePos, 1204);
  assert.equal(sumB.events[0].visibilityEvidence.frontier, 1500);
  rounds.B = sumB;

  // C: never-exempt shapes, each claimed as not-exposed but failing one
  // strict precondition — all must stay missing.
  const cCases = [
    ["in-window-unmounted", { ...base, seq: 300, rowId: "task-c1", visibilityEvidence: ev({ sourcePos: 1520, storeSourcePos: 1520 }) }],
    ["unknown-store-generation", { ...base, seq: 301, rowId: "task-c2", entityId: "root-c2", visibilityEvidence: ev({ storeGeneration: null }) }],
    ["ui-behind-store-generation", { ...base, seq: 302, rowId: "task-c3", entityId: "root-c3", visibilityEvidence: ev({ uiGeneration: 39 }) }],
    ["owner-mismatch", { ...base, seq: 303, rowId: "task-c4", entityId: "root-c4", visibilityEvidence: ev({ ownerMatches: false }) }],
    ["reordered-since-store", { ...base, seq: 304, rowId: "task-c5", entityId: "root-c5", visibilityEvidence: ev({ storeSourcePos: 1199 }) }],
    ["row-was-mounted", { ...base, seq: 305, rowId: "task-c6", entityId: "root-c6", visibilityEvidence: ev({ rowMounted: true }) }],
    ["no-frontier-proof", { ...base, seq: 306, rowId: "task-c7", entityId: "root-c7", visibilityEvidence: ev({ frontier: null }) }],
    ["absent-from-ui-source", { ...base, seq: 307, rowId: "task-c8", entityId: "root-c8", visibilityEvidence: ev({ sourcePos: null, storeSourcePos: null }) }],
    // E: generation bound to an EARLY in-handler metadata write (g=40)
    // instead of the post-handler completion snapshot (g+1): UI committed
    // only g — must never classify early, even though uiGen >= storeGen.
    ["captured-early-not-post-handler", { ...base, seq: 308, rowId: "task-c9", entityId: "root-c9", visibilityEvidence: ev({ capturedPostHandler: false, uiGeneration: 40 }) }],
    ["handler-failed", { ...base, seq: 309, rowId: "task-c10", entityId: "root-c10", visibilityEvidence: ev({ handlerSucceeded: false }) }],
  ];
  for (const [name, rec] of cCases) {
    const s = summarizeHeavySessionRecords([rec], 0);
    assert.equal(s.byKind["task-snapshot"].domUncovered, 1, `C/${name} stays uncovered`);
    assert.equal(s.byKind["task-snapshot"].domHistoryWindowExempt, 0, `C/${name} never exempt`);
    assert.equal(s.events[0].observation, "missing", `C/${name} observation`);
  }

  // D: supersession stays same-entity only; a valid exemption on one
  // entity never covers another entity's miss, and supersession never
  // rescues a cross-entity record.
  const dObserved = { ...base, seq: 400, rowId: "task-d", entityId: "root-d", domWallMs: 1010, domPerfMs: 20 };
  const dSameEntityMiss = { ...base, seq: 399, rowId: "task-d", entityId: "root-d" };
  const dOtherEntityMiss = { ...base, seq: 398, rowId: "task-e", entityId: "root-e" };
  const sumD = summarizeHeavySessionRecords([dOtherEntityMiss, dSameEntityMiss, dObserved], 0);
  const bySeq = Object.fromEntries(sumD.events.map((e) => [e.seq, e]));
  assert.equal(bySeq[399].observation, "superseded");
  assert.equal(bySeq[399].supersededBySeq, 400);
  assert.equal(bySeq[398].observation, "missing", "D: supersession does not cross entity");
  assert.equal(sumD.byKind["task-snapshot"].domUncovered, 1);

  // Legacy default: no visibilityEvidence anywhere => identical legacy
  // classification (missing), zero exemptions.
  const legacy = summarizeHeavySessionRecords([{ ...base, seq: 500, rowId: "task-leg" }], 0);
  assert.equal(legacy.events[0].observation, "missing");
  assert.equal(legacy.byKind["task-snapshot"].domHistoryWindowExempt, 0);
  assert.equal(legacy.events[0].visibilityEvidence, null);
});

// ---- Earliest-evidence selection (direct vs superseded upper bound) ----
//
// The snapshot predicate is a literal ("Turns N") and the producer's turns
// counter wraps (%800), so the same literal can REAPPEAR long after a seq's
// own state was replaced. A late raw direct stamp (literal seen again) must
// not outrank an earlier same-entity observation that already proved
// replacement: the effective/coverage basis is the EARLIEST valid evidence.
// Raw direct time is retained (domWallMs / rawDirectDomWallMs) but never
// double-counted: rawObserved counts raw stamps, effective lists partition
// eligible records exactly once (direct XOR superseded XOR exempt XOR missing).

test("earliest evidence: earlier later-seq observation outranks a late literal reappearance", () => {
  const mk = (seq, expectText, domWallMs) => ({
    seq, kind: "task-snapshot", token: `HS${seq}`, rowId: "card-x", entityId: "chain-X",
    expectText, expectTextAny: [], emittedWallMs: 1000 + seq * 10, handlerWallMs: 1000 + seq * 10,
    handlerPerfMs: 1, handlerDurationMs: 1, handlerEndWallMs: 1001 + seq * 10, handlerEndPerfMs: 2,
    storeWallMs: 1002 + seq * 10, storePerfMs: 3, domWallMs, domPerfMs: domWallMs === null ? null : 9,
    supersededBySeq: null, supersededDomWallMs: null,
  });
  // seq10 raw-direct at 5000 (its literal reappeared late); seq11 observed
  // at 3000 already proved replacement. seq12 observed at 6000.
  const s = summarizeHeavySessionRecords([
    mk(10, "Turns 100", 5000),
    mk(11, "Turns 200", 3000),
    mk(12, "Turns 300", 6000),
  ], 0);
  const bySeq = Object.fromEntries(s.events.map((e) => [e.seq, e]));
  assert.equal(bySeq[10].observation, "superseded", "earliest evidence (seq11@3000) wins over late raw direct@5000");
  assert.equal(bySeq[10].supersededBySeq, 11);
  assert.equal(bySeq[10].supersededDomWallMs, 3000);
  assert.equal(bySeq[10].domWallMs, 5000, "raw direct stamp retained verbatim");
  assert.equal(bySeq[10].rawDirectDomWallMs, 5000);
  assert.equal(bySeq[10].effectiveBasis, "superseded-upper-bound");
  assert.equal(bySeq[10].emittedToEffectiveDomVisibleMs, 3000 - bySeq[10].emittedWallMs);
  assert.equal(bySeq[10].emittedToDomVisibleMs, null, "late reappearance is not an observed-only actual");
  assert.equal(bySeq[10].storeToDomVisibleMs, null);
  assert.equal(bySeq[11].observation, "direct", "seq11's own stamp is earliest for seq11");
  assert.equal(bySeq[11].supersededBySeq, null);
  assert.equal(bySeq[12].observation, "direct");
  const snap = s.byKind["task-snapshot"];
  assert.equal(snap.domEligible, 3);
  assert.equal(snap.domObserved, 2, "effective direct partition (seq11, seq12)");
  assert.equal(snap.domRawObserved, 3, "raw stamps counted separately (all three have domWallMs)");
  assert.equal(snap.domSupersededCovered, 1);
  assert.equal(snap.domUncovered, 0);
  assert.equal(
    snap.domObserved + snap.domSupersededCovered + snap.domHistoryWindowExempt + snap.domUncovered,
    snap.domEligible,
    "no double counting across the effective partition",
  );
});

test("earliest evidence: tie keeps direct; unobserved seq picks min-wall later observation, not first later seq", () => {
  const mk = (seq, entityId, domWallMs) => ({
    seq, kind: "task-snapshot", token: `HS${seq}`, rowId: "card-y", entityId,
    expectText: `Turns ${seq}`, expectTextAny: [], emittedWallMs: 1000, handlerWallMs: 1000,
    handlerPerfMs: 1, handlerDurationMs: 1, handlerEndWallMs: 1001, handlerEndPerfMs: 2,
    storeWallMs: 1002, storePerfMs: 3, domWallMs, domPerfMs: domWallMs === null ? null : 9,
    supersededBySeq: null, supersededDomWallMs: null,
  });
  const s = summarizeHeavySessionRecords([
    mk(20, "chain-T", 4000), // direct
    mk(21, "chain-T", 4000), // later seq, SAME wall time: tie -> seq20 stays direct
    mk(30, "chain-M", null), // unobserved
    mk(31, "chain-M", 2500), // first later seq observed @2500
    mk(32, "chain-M", 2400), // later seq but EARLIER observation @2400 -> tightest bound
  ], 0);
  const bySeq = Object.fromEntries(s.events.map((e) => [e.seq, e]));
  assert.equal(bySeq[20].observation, "direct", "tie: direct is the stronger evidence");
  assert.equal(bySeq[20].supersededBySeq, null);
  assert.equal(bySeq[20].emittedToEffectiveDomVisibleMs, 4000 - 1000);
  assert.equal(bySeq[30].observation, "superseded");
  assert.equal(bySeq[30].supersededBySeq, 32, "minimum wall time among later-seq observations");
  assert.equal(bySeq[30].supersededDomWallMs, 2400);
});
