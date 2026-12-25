#!/usr/bin/env node
/**
 * Producer-model verification for the heavy-session benchmark.
 *
 * Two contracts:
 *   - DEFAULT mode (`mainMessageDeltas` unset/0) is the legacy single-tail
 *     producer under the repaired mint-once delegation identity: the
 *     SHA-256 over the JSON-serialized payload stream (300 next() +
 *     terminal) for fixed seed/mix/fixture matches the frozen oracle
 *     below (rebased at the identity repair; see the oracle comment).
 *     Any drift here means the formal 10s short benchmark changed.
 *   - ROTATION mode (`--main-message-deltas N`): at N main deltas the
 *     producer enqueues the real lifecycle boundary (message_end ->
 *     turn_end -> user followup message_start -> turn_start ->
 *     message_start) with consecutive global seqs, unique message/turn
 *     ids and bounded per-segment bodies; `beginFinish()` + `drainPending()`
 *     complete the final open segment so stop/drain loses no boundary.
 *     Every segment's full content hash/length/usage in
 *     `expectedFinalState().mainMessages` is recomputed here from the
 *     wire messages themselves.
 *
 * Run: node --test scripts/heavy-session-producer-model.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "./e2e/heavy-session-config.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { createProducer, fnv1a } = require(join(root, "scripts/e2e/heavy-session-producer.cjs"));

const CHAINS = [
  { root: "r1", latestCallId: "c1", latestDelegation: "d1", latestDescription: "desc1", title: "Chain One" },
];
function fixtureFor(seed) {
  return { sessionId: `heavy-session-${seed}`, tailId: `heavy-session-${seed}-tail`, chains: CHAINS };
}
function streamHash(config, seed, count) {
  const producer = createProducer({ ...config, seed }, fixtureFor(seed));
  const payloads = [];
  for (let i = 0; i < count; i += 1) payloads.push(producer.next());
  payloads.push(producer.terminal());
  return {
    sha256: createHash("sha256").update(JSON.stringify(payloads)).digest("hex"),
    producer,
  };
}

// Frozen oracle for 300 next() + terminal, fixture chains=[Chain One] as
// above, deltaBytes=128, concurrency=12. Rebased when the snapshot identity
// was repaired to the runtime mint-once contract: the superseded hashes
// encoded `${root}-hs${seq}` re-minted per snapshot, which no real running
// delegate produces, so those byte streams are invalid and must never be
// restored to "pass". Any future drift from THESE hashes now means the
// default single-tail stream changed under the repaired identity contract.
const ORACLE = [
  {
    name: "text seed 20260901",
    config: { deltaBytes: 128, mix: { delta: 98, taskStart: 0, taskSnapshot: 1, childEnd: 1 }, concurrency: 12 },
    seed: 20260901,
    sha256: "8616be386df2db27b0804e2efe53bb9c1b13704e312b2e28e7263c8b24f4981c",
  },
  {
    name: "lifecycle seed 20260901",
    config: { deltaBytes: 128, mix: { delta: 60, taskStart: 0, taskSnapshot: 20, childEnd: 20 }, concurrency: 12 },
    seed: 20260901,
    sha256: "96aa4f64c0bc97a4a50f22e2ee7ed51308bebdd070bf54e2a7417406fa24bc2c",
  },
  {
    name: "lifecycle seed 42",
    config: { deltaBytes: 128, mix: { delta: 60, taskStart: 0, taskSnapshot: 20, childEnd: 20 }, concurrency: 12 },
    seed: 42,
    sha256: "6abdb34f99b7413b494a5ca7f19b74c725fac19e590b1ccde4788afdbd9c7f09",
  },
];

for (const arm of ORACLE) {
  test(`default mode byte-identical to oracle: ${arm.name}`, () => {
    const { sha256, producer } = streamHash(arm.config, arm.seed, 300);
    assert.equal(sha256, arm.sha256);
    const expected = producer.expectedFinalState();
    assert.equal(expected.mainMessages.length, 1);
    assert.equal(expected.mainMessages[0].id, fixtureFor(arm.seed).tailId);
    assert.equal(expected.mainMessages[0].turnId, "heavy-turn-1");
    assert.equal(expected.mainMessages[0].completed, false);
    assert.equal(expected.mainMessages[0].hash, expected.tailHash);
    assert.equal(expected.mainMessages[0].bytes, expected.tailLength);
    assert.equal(expected.rotation.enabled, false);
  });
}

test("explicit mainMessageDeltas=0 equals unset default", () => {
  const base = { deltaBytes: 128, mix: { delta: 60, taskStart: 0, taskSnapshot: 20, childEnd: 20 }, concurrency: 12 };
  const a = streamHash({ ...base }, 99, 120).sha256;
  const b = streamHash({ ...base, mainMessageDeltas: 0 }, 99, 120).sha256;
  assert.equal(a, b);
});

function collectRotation({ deltasPerMessage, totalNext, mix = { delta: 100, taskStart: 0, taskSnapshot: 0, childEnd: 0 }, seed = 7, deltaBytes = 32 }) {
  const producer = createProducer(
    { seed, deltaBytes, mix, concurrency: 1, mainMessageDeltas: deltasPerMessage },
    { sessionId: "s", tailId: "s-tail", chains: CHAINS },
  );
  const payloads = [];
  for (let i = 0; i < totalNext; i += 1) payloads.push(producer.next());
  producer.beginFinish();
  let drained;
  while ((drained = producer.drainPending()) !== null) payloads.push(drained);
  payloads.push(producer.terminal());
  return { producer, payloads };
}

test("rotation: >=3 main messages with real start/end lifecycle, unique ids, consecutive seqs", () => {
  const { producer, payloads } = collectRotation({ deltasPerMessage: 3, totalNext: 14 });
  // Global seqs consecutive from 1 through terminal.
  payloads.forEach((p, i) => assert.equal(p.seq, i + 1, `seq ${p.seq} at index ${i}`));
  const expected = producer.expectedFinalState();
  assert.equal(expected.rotation.enabled, true);
  assert.ok(expected.mainMessages.length >= 3, `segments=${expected.mainMessages.length}`);
  // Every segment completed by drain (final boundary not lost).
  for (const seg of expected.mainMessages) assert.equal(seg.completed, true, seg.id);
  assert.equal(expected.rotation.boundaries, expected.mainMessages.length);
  assert.equal(expected.rotation.generation, expected.mainMessages.length);

  const byKind = (kind) => payloads.filter((p) => p.kind === kind);
  // message-start count = segments - 1 (fixture tail is segment 1).
  assert.equal(byKind("message-start").length, expected.mainMessages.length - 1);
  assert.equal(byKind("message-end").length, expected.mainMessages.length);
  assert.equal(byKind("turn-start").length, expected.mainMessages.length - 1);
  assert.equal(byKind("turn-end").length, expected.mainMessages.length);
  assert.equal(byKind("user-followup").length, expected.mainMessages.length - 1);

  // Unique message ids and turn ids; ids follow generation order.
  const ids = expected.mainMessages.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], "s-tail");
  ids.slice(1).forEach((id, i) => assert.equal(id, `s-hs-main-${i + 2}`));
  const turns = expected.mainMessages.map((s) => s.turnId);
  turns.forEach((t, i) => assert.equal(t, `heavy-turn-${i + 1}`));

  // Boundary ordering per rotation: message_end -> turn_end -> user -> turn_start -> message_start.
  const boundaryKinds = ["message-end", "turn-end", "user-followup", "turn-start", "message-start"];
  for (let i = 0; i < payloads.length; i += 1) {
    if (payloads[i].kind !== "message-end") continue;
    const slice = payloads.slice(i, i + 5).map((p) => p.kind);
    const isFinal = i + 5 > payloads.length - 1 || payloads[i + 2]?.kind === "terminal";
    if (!isFinal) assert.deepEqual(slice, boundaryKinds, `boundary at seq ${payloads[i].seq}`);
  }

  // Envelope turn ids: message-end/turn-end of segment k carry heavy-turn-k;
  // next message-start carries heavy-turn-(k+1).
  for (const seg of expected.mainMessages) {
    const end = byKind("message-end").find((p) => p.rowId === seg.id);
    assert.ok(end, `message-end for ${seg.id}`);
    assert.equal(end.envelope.turnId, seg.turnId);
    assert.equal(end.envelope.event.type, "message_end");
    assert.equal(end.envelope.event.message.status, "complete");
    const start = byKind("message-start").find((p) => p.rowId === seg.id);
    if (start) {
      assert.equal(start.envelope.turnId, seg.turnId);
      assert.equal(start.envelope.event.type, "message_start");
    }
  }
});

test("rotation: per-segment full content hash/length recomputed from wire deltas", () => {
  const { producer, payloads } = collectRotation({ deltasPerMessage: 4, totalNext: 30 });
  const expected = producer.expectedFinalState();
  for (const seg of expected.mainMessages) {
    // Rebuild segment body from its delta payloads only.
    const body = payloads
      .filter((p) => p.kind === "delta" && p.rowId === seg.id)
      .map((p) => p.envelope.event.deltaText)
      .join("");
    assert.equal(body.length, seg.bytes, seg.id);
    assert.equal(fnv1a(body, 0x811c9dc5), seg.hash, seg.id);
    assert.equal(seg.deltaCount, body === "" ? 0 : payloads.filter((p) => p.kind === "delta" && p.rowId === seg.id).length);
    // Bounded body: never exceeds limit * deltaBytes.
    assert.ok(seg.bytes <= expected.rotation.segmentBodyCapBytes, `${seg.id} bytes=${seg.bytes}`);
    // Wire message_end carries exactly the rebuilt body + ledger usage.
    const end = payloads.find((p) => p.kind === "message-end" && p.rowId === seg.id);
    assert.ok(end, seg.id);
    assert.equal(end.envelope.event.message.content, body);
    assert.deepEqual(end.envelope.event.message.usage, seg.usage);
  }
  assert.equal(expected.rotation.maxSegmentBytes, Math.max(...expected.mainMessages.map((s) => s.bytes)));
  // Global tail accumulators still equal the sum over segments.
  assert.equal(expected.tailLength, expected.mainMessages.reduce((n, s) => n + s.bytes, 0));
  assert.equal(expected.deltaCount, expected.mainMessages.reduce((n, s) => n + s.deltaCount, 0));
});

test("rotation: lifecycle mix keeps Task/child streams beside boundaries", () => {
  const { producer, payloads } = collectRotation({
    deltasPerMessage: 5,
    totalNext: 120,
    mix: { delta: 60, taskStart: 0, taskSnapshot: 20, childEnd: 20 },
    seed: 20260901,
    deltaBytes: 128,
  });
  payloads.forEach((p, i) => assert.equal(p.seq, i + 1));
  const expected = producer.expectedFinalState();
  assert.ok(expected.mainMessages.length >= 3);
  assert.ok((expected.counts["child-end"] ?? 0) > 0, "child ends still generated");
  assert.ok((expected.counts["task-snapshot"] ?? 0) > 0, "snapshots still generated");
  assert.equal(expected.childEnds.length, expected.counts["child-end"] ?? 0);
  // Every child end still carries its wire content/usage in the ledger.
  for (const child of expected.childEnds) {
    const wire = payloads.find((p) => p.kind === "child-end" && p.rowId === child.childId);
    assert.ok(wire, child.childId);
    assert.equal(wire.envelope.event.message.content, child.content);
  }
});

test("rotation: stop/drain with zero further deltas still completes final boundary exactly once", () => {
  const producer = createProducer(
    { seed: 11, deltaBytes: 16, mix: { delta: 100, taskStart: 0, taskSnapshot: 0, childEnd: 0 }, concurrency: 1, mainMessageDeltas: 2 },
    { sessionId: "s", tailId: "s-tail", chains: CHAINS },
  );
  const first = producer.next(); // 1 delta, segment open
  assert.equal(first.kind, "delta");
  producer.beginFinish();
  producer.beginFinish(); // idempotent
  const drained = [];
  let p;
  while ((p = producer.drainPending()) !== null) drained.push(p);
  assert.deepEqual(drained.map((x) => x.kind), ["message-end", "turn-end"]);
  assert.equal(producer.drainPending(), null);
  const term = producer.terminal();
  assert.equal(term.seq, 4);
  const expected = producer.expectedFinalState();
  assert.equal(expected.mainMessages.length, 1);
  assert.equal(expected.mainMessages[0].completed, true);
  assert.equal(expected.events, 3); // all non-terminal payloads
});

test("rotation: boundary enqueued exactly at the limit delta, next() serves queue first", () => {
  const producer = createProducer(
    { seed: 5, deltaBytes: 16, mix: { delta: 100, taskStart: 0, taskSnapshot: 0, childEnd: 0 }, concurrency: 1, mainMessageDeltas: 2 },
    { sessionId: "s", tailId: "s-tail", chains: CHAINS },
  );
  assert.equal(producer.next().kind, "delta");
  assert.equal(producer.next().kind, "delta"); // hits limit -> boundary queued
  const kinds = [];
  for (let i = 0; i < 5; i += 1) kinds.push(producer.next().kind);
  assert.deepEqual(kinds, ["message-end", "turn-end", "user-followup", "turn-start", "message-start"]);
  const after = producer.next();
  assert.equal(after.kind, "delta");
  assert.equal(after.rowId, "s-hs-main-2");
  assert.equal(after.envelope.turnId, "heavy-turn-2");
});

// ---- Fixed target pool (--target-dispatches) + Turns format differential ----
//
// C (target pool size, opt-in) must not be conflated with D (total history
// dispatches = fixtureMeta.chains.length). Default target=0 keeps every
// frozen oracle above byte-identical.

const POOL_CHAINS = [0, 1, 2, 3, 4].map((i) => ({
  root: `pool-r${i}`,
  latestCallId: `pool-c${i}`,
  latestDelegation: `pool-d${i}`,
  latestDescription: `pool desc${i}`,
  title: `Pool Chain ${i}`,
  segments: [
    { callId: `pool-c${i}-s0`, turns: 7, toolCalls: 9 },
    { callId: `pool-c${i}-s1`, turns: 8, toolCalls: 10 },
    { callId: `pool-c${i}-s2`, turns: 9, toolCalls: 11 },
  ],
}));
function poolProducer(extra = {}, chains = POOL_CHAINS) {
  return createProducer(
    {
      seed: 20260901,
      deltaBytes: 128,
      mix: { delta: 60, taskStart: 0, taskSnapshot: 20, childEnd: 20 },
      concurrency: 12,
      ...extra,
    },
    { sessionId: "s", tailId: "s-tail", chains },
  );
}
const callToRoot = new Map(POOL_CHAINS.map((c) => [c.latestCallId, c.root]));

test("target pool: snapshot/child-end touches stay in first N cached scopes, ledger exact", () => {
  const producer = poolProducer({ targetDispatches: 2, cachedTabs: 3 });
  const payloads = [];
  for (let i = 0; i < 600; i += 1) payloads.push(producer.next());
  const allowed = new Set(["pool-r0", "pool-r1"]);
  const touches = {};
  for (const p of payloads) {
    if (p.kind !== "task-snapshot" && p.kind !== "child-end") continue;
    const root = p.kind === "task-snapshot" ? p.entityId : callToRoot.get(p.callId);
    assert.ok(root, `unmapped ${p.kind} rowId=${p.rowId} callId=${p.callId}`);
    assert.ok(allowed.has(root), `${p.kind} escaped fixed pool to ${root} (seq ${p.seq})`);
    touches[root] ??= { snapshots: 0, childEnds: 0 };
    if (p.kind === "task-snapshot") touches[root].snapshots += 1;
    else touches[root].childEnds += 1;
  }
  const expected = producer.expectedFinalState();
  assert.equal(expected.targetPool.enabled, true);
  assert.equal(expected.targetPool.requested, 2);
  assert.deepEqual(expected.targetPool.scopeIds, ["pool-r0", "pool-r1"]);
  assert.deepEqual(expected.targetPool.cachedScopeIds, ["pool-r0", "pool-r1", "pool-r2"]);
  assert.deepEqual(new Set(expected.targetPool.touchedScopeIds), new Set(Object.keys(touches)));
  for (const [root, t] of Object.entries(touches)) {
    const ledger = expected.targetPool.touchesByScope[root];
    assert.equal(ledger.callId, `pool-c${root.slice(-1)}`);
    assert.equal(ledger.snapshots, t.snapshots, root);
    assert.equal(ledger.childEnds, t.childEnds, root);
    assert.equal(ledger.total, t.snapshots + t.childEnds, root);
  }
  // Cache-hit80: all touches are to cached scopes (first cachedTabs).
  assert.equal(expected.targetPool.cacheHitRatio, 1);
  assert.ok(Object.values(touches).reduce((n, t) => n + t.snapshots + t.childEnds, 0) > 0);
});

test("target pool: default (0/unset) reports disabled and touches the legacy live set", () => {
  const producer = poolProducer();
  for (let i = 0; i < 200; i += 1) producer.next();
  const expected = producer.expectedFinalState();
  assert.equal(expected.targetPool.enabled, false);
  assert.equal(expected.targetPool.requested, 0);
  assert.deepEqual(expected.targetPool.scopeIds, []);
});

test("target pool: incompatible / out-of-range requests fail closed (producer + config)", () => {
  assert.throws(
    () => poolProducer({ targetDispatches: 2, mix: { delta: 50, taskStart: 10, taskSnapshot: 20, childEnd: 20 } }),
    /task-start.*0|taskStart/,
  );
  assert.throws(() => poolProducer({ targetDispatches: 99 }), /targetDispatches.*chains|exceeds/);
  assert.throws(() => poolProducer({ targetDispatches: -1 }), /targetDispatches/);
  assert.throws(
    () => resolveConfig(["--mode", "l3-lifecycle", "--target-dispatches", "10", "--mix", "delta=60,task-start=10,task-snapshot=20,child-end=10"]),
    /task-start/,
  );
  assert.throws(
    () => resolveConfig(["--mode", "quick", "--target-dispatches", "999"]),
    /target-dispatches/,
  );
  const ok = resolveConfig(["--mode", "l3-lifecycle", "--target-dispatches", "10", "--cached-tabs", "12"]);
  assert.equal(ok.targetDispatches, 10);
  assert.equal(ok.dispatches, 166);
  assert.equal(ok.mix.taskStart, 0);
  const legacy = resolveConfig(["--mode", "l3-lifecycle"]);
  assert.equal(legacy.targetDispatches, 0);
});

// Independent grouping oracle (manual, no Intl reuse of the producer's
// formatter path) vs a fresh Intl en formatter: the public English card
// contract pinned by production tests is comma grouping, no compact form.
function manualGroup(n) {
  const s = String(n);
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ",";
    out += s[i];
  }
  return out;
}

test("turns format differential: producer expectText matches independent grouping at boundaries", () => {
  const boundaries = [999, 1000, 1049, 1050, 9999, 10000, 10500, 999999, 1000000];
  for (const base of boundaries) {
    // Synthetic fixture chain whose three segment baselines + one snapshot
    // replacement (100 + counter%800) land exactly on `base`: sibling
    // baselines sum to base-100, snapshot seq replaces segment 2.
    const chains = [{
      root: "fmt-r",
      latestCallId: "fmt-c2",
      latestDelegation: "fmt-d2",
      latestDescription: "fmt desc",
      title: "Fmt Chain",
      segments: [
        { callId: "fmt-c0", turns: Math.max(0, base - 1001), toolCalls: 1 },
        { callId: "fmt-c1", turns: base - 100 - Math.max(0, base - 1001), toolCalls: 1 },
        { callId: "fmt-c2", turns: 9, toolCalls: 1 },
      ],
    }];
    const producer = createProducer(
      { seed: 1, deltaBytes: 128, mix: { delta: 0, taskStart: 0, taskSnapshot: 100, childEnd: 0 }, concurrency: 1 },
      { sessionId: "s", tailId: "s-tail", chains },
    );
    const first = producer.next(); // snapshot counter 0 -> turns 100, replacing 9
    assert.equal(first.kind, "task-snapshot");
    assert.equal(first.expectText, `Turns ${manualGroup(base)}`, `base=${base}`);
    assert.equal(first.expectText, `Turns ${new Intl.NumberFormat("en").format(base)}`, `base=${base} en`);
    assert.equal(first.expectText, `Turns ${new Intl.NumberFormat("en-US").format(base)}`, `base=${base} en-US`);
  }
});

test("turns format: real fixture baselines (7+8+replacement) never cross 1000 in the long arm", () => {
  // Documented arithmetic bound: chain = 7 + 8 + (100 + counter%800) <= 914.
  // The >1000 differential above is synthetic-only; the real-UI precheck must
  // report this actual maximum, not claim a crossing that cannot happen.
  const producer = poolProducer();
  let max = 0;
  for (let i = 0; i < 400; i += 1) {
    const p = producer.next();
    if (p.kind === "task-snapshot") {
      const n = Number(p.expectText.replace("Turns ", "").replaceAll(",", ""));
      assert.ok(Number.isFinite(n));
      if (n > max) max = n;
    }
  }
  assert.ok(max <= 914, `max chain turns ${max} must stay <= 914 under real baselines`);
  assert.ok(max >= 100, "snapshots were generated");
});

// ---- Stable per-segment delegation identity (runtime mint-once contract) ----
//
// Authoritative runtime contract: a delegationId is minted ONCE per admitted
// Task execution segment (runtime.ts randomUUID at admission, stored on the
// record) and every later snapshot of that segment re-serializes the SAME
// delegationId + startedAt (subagent-progress delegationSummary), plus
// resumedFrom naming the predecessor segment when this segment resumed one.
// A new segment (new Task call) mints a new id and names its predecessor; a
// repeated snapshot on the same call must NEVER mint. The pre-fix producer
// minted `${root}-hs${seq}` on every snapshot, so each snapshot looked like a
// brand-new segment to the renderer index and forced a structural rebuild --
// a load axis no real running delegate produces.
//
// Fixture chain used below: root seg d0 -> resumed seg d1 -> resumed seg d2
// (latest, running). Historical snapshots target only the latest segment
// (d2) and must carry d2/its startedAt/its resumedFrom=d1 on every repeat.

const IDENTITY_CHAIN = {
  root: "id-r",
  latestCallId: "id-c2",
  latestDelegation: "id-d2",
  latestDescription: "Continuation 9.2",
  title: "Identity Chain",
  latestStartedAt: 3000,
  latestResumedFrom: "id-d1",
  segments: [
    { callId: "id-c0", turns: 7, toolCalls: 9, delegationId: "id-d0", startedAt: 1000 },
    { callId: "id-c1", turns: 8, toolCalls: 10, delegationId: "id-d1", startedAt: 2000, resumedFrom: "id-d0" },
    { callId: "id-c2", turns: 9, toolCalls: 11, delegationId: "id-d2", startedAt: 3000, resumedFrom: "id-d1" },
  ],
};
function identityProducer(extra = {}, chains = [IDENTITY_CHAIN]) {
  return createProducer(
    {
      seed: 20260901,
      deltaBytes: 128,
      mix: { delta: 0, taskStart: 0, taskSnapshot: 100, childEnd: 0 },
      concurrency: 1,
      ...extra,
    },
    { sessionId: "s", tailId: "s-tail", chains },
  );
}
const snapshotDetailsOf = (p) => p.envelope.event.result.details;

test("identity: repeated snapshots on one historical call keep one delegationId/startedAt/resumedFrom", () => {
  const producer = identityProducer();
  const payloads = [];
  for (let i = 0; i < 12; i += 1) payloads.push(producer.next());
  for (const p of payloads) {
    assert.equal(p.kind, "task-snapshot");
    assert.equal(p.rowId, "id-c2");
    const d = snapshotDetailsOf(p);
    assert.equal(d.delegationId, "id-d2", `seq ${p.seq} must not re-mint a delegationId`);
    assert.equal(d.startedAt, 3000, `seq ${p.seq} startedAt is segment-fixed`);
    assert.equal(d.resumedFrom, "id-d1", `seq ${p.seq} names its predecessor segment`);
    assert.equal(d.status, "running");
  }
  assert.equal(snapshotDetailsOf(payloads[0]).turns, 100);
  assert.equal(snapshotDetailsOf(payloads[1]).turns, 101);
  assert.equal(payloads[0].expectText, "Turns 115");
  assert.equal(payloads[1].expectText, "Turns 116");
  const expected = producer.expectedFinalState();
  const last = payloads[payloads.length - 1];
  assert.deepEqual(expected.snapshots["id-c2"], {
    turns: snapshotDetailsOf(last).turns,
    toolCalls: snapshotDetailsOf(last).toolCalls,
    seq: last.seq,
    delegationId: "id-d2",
    startedAt: 3000,
    resumedFrom: "id-d1",
  });
});

test("identity: a new task-start segment mints once, resumes its predecessor, and repeats stably", () => {
  const producer = identityProducer(
    { mix: { delta: 0, taskStart: 50, taskSnapshot: 50, childEnd: 0 } },
  );
  const payloads = [];
  for (let i = 0; i < 400; i += 1) {
    payloads.push(producer.next());
    const startsSoFar = payloads.filter((p) => p.kind === "task-start");
    if (
      startsSoFar.length >= 2 &&
      startsSoFar.every((st) => payloads.some((p) => p.kind === "task-snapshot" && p.rowId === st.rowId))
    ) break;
  }
  const starts = payloads.filter((p) => p.kind === "task-start").slice(0, 2);
  assert.equal(starts.length, 2, "two hs segments minted on the one chain");
  const [firstStart, secondStart] = starts;
  assert.equal(firstStart.envelope.event.args.resume, "id-d2");
  const firstDelegation = `id-r-hs${firstStart.seq}`;
  assert.equal(secondStart.envelope.event.args.resume, firstDelegation);
  for (const [start, predecessor] of [[firstStart, "id-d2"], [secondStart, firstDelegation]]) {
    const snaps = payloads.filter((p) => p.kind === "task-snapshot" && p.rowId === start.rowId);
    assert.ok(snaps.length >= 1, `snapshots exist for ${start.rowId}`);
    const ids = new Set(snaps.map((p) => snapshotDetailsOf(p).delegationId));
    assert.deepEqual([...ids], [`id-r-hs${start.seq}`], `${start.rowId} mints exactly once`);
    for (const p of snaps) {
      const d = snapshotDetailsOf(p);
      assert.equal(d.startedAt, snapshotDetailsOf(snaps[0]).startedAt, "startedAt stable per segment");
      assert.equal(d.resumedFrom, predecessor, `${start.rowId} resumedFrom`);
    }
  }
  const firstSnap = payloads.find((p) => p.kind === "task-snapshot" && p.rowId === firstStart.rowId);
  const secondSnap = payloads.find((p) => p.kind === "task-snapshot" && p.rowId === secondStart.rowId);
  assert.ok(firstSnap && secondSnap);
  assert.notEqual(snapshotDetailsOf(firstSnap).delegationId, snapshotDetailsOf(secondSnap).delegationId);
  assert.notEqual(snapshotDetailsOf(firstSnap).startedAt, snapshotDetailsOf(secondSnap).startedAt);
});

test("identity: final state + supersession counters stay compatible with historical segment baselines", () => {
  const producer = identityProducer(
    { mix: { delta: 20, taskStart: 20, taskSnapshot: 40, childEnd: 20 } },
  );
  const payloads = [];
  for (let i = 0; i < 600; i += 1) payloads.push(producer.next());
  const expected = producer.expectedFinalState();
  const reported = new Map(IDENTITY_CHAIN.segments.map((s) => [s.callId, s.turns]));
  const chainSum = () => [...reported.values()].reduce((n, v) => n + v, 0);
  const lastWireByCall = new Map();
  for (const p of payloads) {
    if (p.kind !== "task-snapshot") continue;
    const d = snapshotDetailsOf(p);
    reported.set(p.rowId, d.turns);
    lastWireByCall.set(p.rowId, d);
    assert.equal(p.expectText, `Turns ${new Intl.NumberFormat("en-US").format(chainSum())}`, `seq ${p.seq}`);
    assert.equal(p.entityId, "id-r", "supersession entity remains the chain root");
  }
  assert.ok(lastWireByCall.size >= 2, "historical + hs segments both reported");
  for (const [callId, d] of lastWireByCall) {
    const snap = expected.snapshots[callId];
    assert.ok(snap, `final snapshot recorded for ${callId}`);
    assert.equal(snap.turns, d.turns, callId);
    assert.equal(snap.toolCalls, d.toolCalls, callId);
    assert.equal(snap.delegationId, d.delegationId, callId);
    assert.equal(snap.startedAt, d.startedAt, callId);
    assert.equal(snap.resumedFrom ?? null, d.resumedFrom ?? null, callId);
  }
  assert.ok(expected.lastTask, "an hs task was started");
  const lastStart = payloads.filter((p) => p.kind === "task-start").at(-1);
  assert.equal(expected.lastTask.callId, lastStart.rowId);
  assert.equal(expected.lastTask.chainTurns, chainSum());
  assert.equal(expected.lastTask.chainTitle, "Identity Chain");
  assert.equal(expected.lastTask.delegationId, `id-r-hs${lastStart.seq}`);
  const lastWire = lastWireByCall.get(expected.lastTask.callId);
  if (lastWire) {
    assert.equal(expected.lastTask.startedAt, lastWire.startedAt);
    assert.equal(expected.lastTask.resumedFrom ?? null, lastWire.resumedFrom ?? null);
  }
});
