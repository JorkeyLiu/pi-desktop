// Deterministic coverage for the v2 persisted-byte accounting rule
// (heavy-session-persisted-bytes.mjs) and its consumers
// (sessionEvidenceReader / nativeByteStats / verifySeededSession).
// Temp synthetic fixtures only: tiny owner/pack/snapshot files written
// under a fresh tmp dir per test; no host, no Electron, no real data.
// Run: node --test scripts/e2e/heavy-session-persisted-bytes.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  childPackGenerationsFromNames,
  createChildRefCollector,
  measureSessionPersistedBytes,
  referencedChildPackGenerations,
} from "./heavy-session-persisted-bytes.mjs";
import { sessionEvidenceReader } from "./heavy-session-product-operations.mjs";
import { nativeByteStats } from "./heavy-session-product-sustained.mjs";
import { verifySeededSession } from "./session-seed.mjs";

const SID = "sess-1";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "hsp-bytes-"));
  const dataDir = join(dir, "data");
  const sessions = join(dataDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const write = (name, text) => writeFileSync(join(sessions, name), text);
  const ownerLine = (id) => JSON.stringify({ type: "message", id, role: "assistant", content: "", status: "complete" });
  const childRefLine = (id, gen) =>
    JSON.stringify({ type: "child_ref", v: 1, gen, off: 0, len: 5, pay: "pay", id, role: "tool", parentToolCallId: "call-1" });
  // Owner refs gen2 only; gen1 pack on disk is stale/superseded.
  const owner = [
    JSON.stringify({ schema: 2, type: "session" }),
    ownerLine("m1"),
    childRefLine("c1", 2),
    childRefLine("c2", 2),
    ownerLine("m2"),
  ].join("\n") + "\n";
  write(`${SID}.jsonl`, owner);
  write(`${SID}.children.gen1.pack`, "STALE!"); // 6 bytes, unreferenced
  write(`${SID}.children.gen2.pack`, "PACKBYTES!"); // 10 bytes, referenced
  return { dir, dataDir, sessions, write, owner };
}

test("accounting: owner field stays owner-only; relevant packs, stale packs and total are distinct", () => {
  const fx = fixture();
  try {
    const m = measureSessionPersistedBytes(fx.dataDir, SID);
    assert.equal(m.nativeTranscriptBytes, Buffer.byteLength(fx.owner), "owner .jsonl only (pre-v2 meaning)");
    assert.equal(m.nativeSnapshotsBytes, null, "absent snapshots companion is null, not 0");
    assert.equal(m.nativeChildPackBytes, 10, "only the referenced gen2 pack counts");
    assert.equal(m.nativeStaleChildPackBytes, 6, "unreferenced gen1 reported separately");
    assert.deepEqual(m.staleChildPackGens, [1]);
    assert.deepEqual(m.referencedChildPackGens, [2]);
    assert.deepEqual(m.presentChildPackGens, [1, 2]);
    assert.deepEqual(m.missingChildPackGens, []);
    assert.equal(m.childRefCount, 2);
    assert.equal(m.nativePersistedBytes, Buffer.byteLength(fx.owner) + 10);
    assert.equal(m.nativePersistedKnownBytes, m.nativePersistedBytes);
    assert.deepEqual(m.missing, []);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("accounting: snapshots bytes join the total but never the owner field", () => {
  const fx = fixture();
  try {
    fx.write(`${SID}.snapshots.jsonl`, "SNAP\n");
    const m = measureSessionPersistedBytes(fx.dataDir, SID);
    assert.equal(m.nativeSnapshotsBytes, 5);
    assert.equal(m.nativeTranscriptBytes, Buffer.byteLength(fx.owner));
    assert.equal(m.nativePersistedBytes, Buffer.byteLength(fx.owner) + 5 + 10);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("accounting: referenced-but-missing pack nulls the total (known-bytes stays honest), stale excluded", () => {
  const fx = fixture();
  try {
    rmSync(join(fx.sessions, `${SID}.children.gen2.pack`));
    const m = measureSessionPersistedBytes(fx.dataDir, SID);
    assert.equal(m.nativeChildPackBytes, null);
    assert.equal(m.nativePersistedBytes, null, "partial sum must never be quoted as a total");
    assert.equal(m.nativePersistedKnownBytes, Buffer.byteLength(fx.owner), "known = owner only");
    assert.deepEqual(m.missingChildPackGens, [2]);
    assert.deepEqual(m.missing, ["child-pack-gen2"]);
    assert.equal(m.nativeStaleChildPackBytes, 6);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("accounting: missing owner yields nulls and missing:[owner], never fabricated zeros", () => {
  const fx = fixture();
  try {
    const m = measureSessionPersistedBytes(fx.dataDir, "nope");
    assert.equal(m.ownerPresent, false);
    assert.equal(m.nativeTranscriptBytes, null);
    assert.equal(m.nativePersistedBytes, null);
    assert.equal(m.nativePersistedKnownBytes, null);
    assert.deepEqual(m.missing, ["owner"]);
    assert.deepEqual(measureSessionPersistedBytes(null, SID).missing, ["owner"]);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("accounting: generation parsing ignores temps, other sessions and non-numeric suffixes", () => {
  assert.deepEqual(
    childPackGenerationsFromNames([
      "sess-1.children.gen2.pack", "sess-1.children.gen10.pack", "sess-1.children.gen2.pack.tmp123",
      "sess-1.children.genX.pack", "sess-2.children.gen3.pack", "sess-1.jsonl",
    ], "sess-1").map((g) => g.gen),
    [2, 10],
  );
  const { gens, refCount } = referencedChildPackGenerations([
    '{"type":"child_ref","gen":3,"id":"c1"}',
    '{"type":"message","id":"m1"}',
    '{"type":"child_ref","gen":3,"id":"c2"}',
    '{"type":"child_ref","gen":1,"id":"c3"}',
    '{"type":"child_ref","gen":"2","id":"c4"}',
    '{"type":"child_ref","id":"broken"',
  ].join("\n"));
  assert.deepEqual(gens, [1, 3]);
  assert.equal(refCount, 3);
});

test("evidence reader: relevant pack bytes hash in; stale pack presence does not change the fingerprint", async () => {
  const fx = fixture();
  try {
    const read = sessionEvidenceReader(fx.dataDir, SID);
    const before = await read();
    assert.equal(before.childPackBytes, 10);
    assert.equal(before.staleChildPackBytes, 6);
    assert.deepEqual(before.referencedChildPackGens, [2]);
    assert.deepEqual(before.staleChildPackGens, [1]);
    assert.equal(before.persistedBytes, Buffer.byteLength(fx.owner) + 10);
    assert.deepEqual(
      before.files.map((f) => f.name),
      ["transcript", "snapshots", "child-pack-gen2", "stale-child-pack-gen1"],
    );
    // Rewrite the stale pack in place (same name): served bytes unchanged.
    writeFileSync(join(fx.sessions, `${SID}.children.gen1.pack`), "OTHER!");
    const afterStale = await read();
    assert.equal(afterStale.sha256, before.sha256, "stale bytes are not served content");
    // Rewrite the relevant pack: served bytes changed, fingerprint must move.
    writeFileSync(join(fx.sessions, `${SID}.children.gen2.pack`), "PACKBYTES?");
    const afterPack = await read();
    assert.notEqual(afterPack.sha256, before.sha256);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("evidence reader: referenced pack missing fails closed (EVIDENCE_INCOMPLETE), never a partial fingerprint", async () => {
  const fx = fixture();
  try {
    rmSync(join(fx.sessions, `${SID}.children.gen2.pack`));
    await assert.rejects(sessionEvidenceReader(fx.dataDir, SID)(), /evidence incomplete: owner references child pack gen2/);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Audit coverage: single-pass derivation, streaming boundaries, spurious
// refs, and malformed-measurement guards (evidence reader + accounting).
test("collector: chunk splits (incl. mid-line and mid-UTF8) derive the same gens as one-shot", () => {
  const lines = [
    JSON.stringify({ type: "message", id: "m1", content: "snowman \u2603 and \u{1F642} text" }),
    JSON.stringify({ type: "child_ref", v: 1, gen: 2, id: "c1" }),
    JSON.stringify({ type: "child_ref", v: 1, gen: 7, id: "c2" }),
  ];
  const text = lines.join("\n") + "\n";
  const buf = Buffer.from(text, "utf8");
  const oneShot = createChildRefCollector();
  oneShot.push(buf);
  assert.deepEqual(oneShot.finish(), { gens: [2, 7], refCount: 2 });
  // Byte-at-a-time feeding crosses every possible chunk boundary,
  // including inside the multi-byte characters and inside "child_ref".
  const drip = createChildRefCollector();
  for (const byte of buf) drip.push(Buffer.from([byte]));
  assert.deepEqual(drip.finish(), { gens: [2, 7], refCount: 2 });
  // Unterminated final line still counts at finish (host rewrites own
  // torn tails; accounting sees the last complete-terminated-or-not line).
  const noTrail = createChildRefCollector();
  noTrail.push(text.slice(0, -1));
  assert.deepEqual(noTrail.finish().gens, [2, 7]);
  // Lifecycle guards: a second finish or a late push fails loudly.
  const done = createChildRefCollector();
  done.push("");
  done.finish();
  assert.throws(() => done.finish(), /finish called twice/);
  assert.throws(() => done.push("x"), /push after finish/);
});

test("refs: message content mentioning child_ref JSON is NOT a spurious reference", () => {
  const spurious = [
    // Outer type is "message": embedded look-alike must not count.
    JSON.stringify({ type: "message", id: "m1", content: '{"type":"child_ref","gen":9,"id":"fake"}' }),
    JSON.stringify({ type: "message", id: "m2", content: 'see "child_ref" gen 9 above' }),
    // Malformed gens: string, float, negative, unsafe integer.
    '{"type":"child_ref","gen":"9","id":"c1"}',
    '{"type":"child_ref","gen":9.5,"id":"c2"}',
    '{"type":"child_ref","gen":-9,"id":"c3"}',
    '{"type":"child_ref","gen":9007199254740993,"id":"c4"}',
    // Nested-only child_ref (top level parses, but type is "message").
    '{"type":"message","id":"m3","record":{"type":"child_ref","gen":9}}',
  ];
  const { gens, refCount } = referencedChildPackGenerations(spurious.join("\n"));
  assert.deepEqual(gens, []);
  assert.equal(refCount, 0);
});

test("evidence reader: spurious refs in message text neither hash packs nor fail incomplete", async () => {
  const fx = fixture();
  try {
    const owner = [
      JSON.stringify({ type: "message", id: "m1", content: '{"type":"child_ref","gen":9,"id":"fake"}' }),
      JSON.stringify({ type: "message", id: "m2", content: "talking about child_ref generations" }),
    ].join("\n") + "\n";
    writeFileSync(join(fx.sessions, `${SID}.jsonl`), owner);
    rmSync(join(fx.sessions, `${SID}.children.gen1.pack`));
    rmSync(join(fx.sessions, `${SID}.children.gen2.pack`));
    const ev = await sessionEvidenceReader(fx.dataDir, SID)();
    assert.deepEqual(ev.referencedChildPackGens, []);
    assert.equal(ev.childPackBytes, 0);
    assert.deepEqual(ev.files.map((f) => f.name), ["transcript", "snapshots"]);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("evidence reader: real streaming boundary — child_ref split across the 256 KiB hash chunk still resolves", async () => {
  const fx = fixture();
  try {
    const head = JSON.stringify({ schema: 2, type: "session" }) + "\n";
    const padRow = (fill) => JSON.stringify({ type: "message", id: "pad", content: "x".repeat(fill) }) + "\n";
    // Size the pad row so the child_ref line starts 10 bytes before the
    // reader's 256 KiB chunk boundary: the discriminator+gen split across
    // chunks and must still resolve from the hashed stream.
    const targetStart = 256 * 1024 - 10;
    const fill = targetStart - Buffer.byteLength(head) - Buffer.byteLength(padRow(0));
    assert.ok(fill > 0);
    const childRef = JSON.stringify({ type: "child_ref", v: 1, gen: 2, off: 0, len: 5, pay: "p", id: "c1", role: "tool", parentToolCallId: "task-1" });
    const owner = head + padRow(fill) + childRef + "\n";
    assert.equal(Buffer.byteLength(head + padRow(fill)), targetStart);
    writeFileSync(join(fx.sessions, `${SID}.jsonl`), owner);
    const ev = await sessionEvidenceReader(fx.dataDir, SID)();
    assert.deepEqual(ev.referencedChildPackGens, [2], "gen derived from the hashed stream across the chunk split");
    assert.equal(ev.childPackBytes, 10);
    assert.equal(ev.persistedBytes, Buffer.byteLength(owner) + 10);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("evidence reader: generations describe the hashed owner revision (no second-pass pairing)", async () => {
  const fx = fixture();
  try {
    const read = sessionEvidenceReader(fx.dataDir, SID);
    const first = await read();
    assert.deepEqual(first.referencedChildPackGens, [2]);
    // Owner rewritten to reference gen1 instead of gen2 (host republish
    // shape): the very next fingerprint must pair the NEW owner bytes
    // with gen1 packs, and gen2 joins the stale audit set unhashed.
    const owner = [
      JSON.stringify({ schema: 2, type: "session" }),
      JSON.stringify({ type: "message", id: "m1", role: "assistant", content: "", status: "complete" }),
      JSON.stringify({ type: "child_ref", v: 1, gen: 1, off: 0, len: 6, pay: "p", id: "c1", role: "tool", parentToolCallId: "task-1" }),
    ].join("\n") + "\n";
    writeFileSync(join(fx.sessions, `${SID}.jsonl`), owner);
    const second = await read();
    assert.notEqual(second.sha256, first.sha256);
    assert.deepEqual(second.referencedChildPackGens, [1]);
    assert.deepEqual(second.staleChildPackGens, [2]);
    assert.equal(second.childPackBytes, 6, "only the newly referenced gen1 pack is served bytes");
    assert.equal(second.staleChildPackBytes, 10);
    assert.equal(second.persistedBytes, Buffer.byteLength(owner) + 6);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("accounting guards: malformed injected scan/size measurements fail loudly, never partial totals", () => {
  const fx = fixture();
  try {
    const malformed = (scanFn) => () => measureSessionPersistedBytes(fx.dataDir, SID, { scanFn });
    assert.throws(malformed(() => ({ gens: ["2"], refCount: 1 })), /malformed child_ref scan/);
    assert.throws(malformed(() => ({ gens: [2], refCount: -1 })), /malformed child_ref scan/);
    assert.throws(malformed(() => null), /malformed child_ref scan/);
    assert.throws(malformed(() => ({ gens: [1.5], refCount: 1 })), /malformed child_ref scan/);
    // Duplicate gens from a scan are deduped, not double-charged.
    const deduped = measureSessionPersistedBytes(fx.dataDir, SID, { scanFn: () => ({ gens: [2, 2], refCount: 2 }) });
    assert.equal(deduped.nativeChildPackBytes, 10);
    assert.deepEqual(deduped.referencedChildPackGens, [2]);
    // A statFn returning a negative/float size reads as missing (null),
    // never as a negative contribution to a total.
    const badSize = measureSessionPersistedBytes(fx.dataDir, SID, {
      statFn: (path) => ({ size: path.endsWith(".pack") ? -4 : 100 }),
    });
    assert.equal(badSize.nativeChildPackBytes, null);
    assert.equal(badSize.nativePersistedBytes, null);
    // The pack file IS present (so not "missing"); its unmeasurable size
    // alone nulls the totals above instead of corrupting them.
    assert.deepEqual(badSize.missingChildPackGens, []);
    // Non-string identity inputs are "unknown", not coerced paths.
    assert.equal(measureSessionPersistedBytes(fx.dataDir, 42).nativeTranscriptBytes, null);
    assert.equal(measureSessionPersistedBytes(42, SID).nativeTranscriptBytes, null);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("evidence reader: gen-less layout keeps the exact pre-v2 shape and digest inputs", async () => {
  const fx = fixture();
  try {
    const owner = JSON.stringify({ type: "message", id: "m1" }) + "\n";
    writeFileSync(join(fx.sessions, `${SID}.jsonl`), owner);
    rmSync(join(fx.sessions, `${SID}.children.gen1.pack`));
    rmSync(join(fx.sessions, `${SID}.children.gen2.pack`));
    const ev = await sessionEvidenceReader(fx.dataDir, SID)();
    assert.deepEqual(ev.files.map((f) => f.name), ["transcript", "snapshots"]);
    assert.equal(ev.childPackBytes, 0);
    assert.equal(ev.persistedBytes, Buffer.byteLength(owner));
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("sustained nativeByteStats carries the v2 split with compatible legacy fields", () => {
  const fx = fixture();
  try {
    const stats = nativeByteStats(fx.dataDir, SID);
    assert.equal(stats.nativeTranscriptBytes, Buffer.byteLength(fx.owner));
    assert.equal(stats.nativeChildPackBytes, 10);
    assert.equal(stats.nativeStaleChildPackBytes, 6);
    assert.equal(stats.nativePersistedBytes, Buffer.byteLength(fx.owner) + 10);
    assert.deepEqual(stats.staleChildPackGens, [1]);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("verifySeededSession reports owner + relevant packs without changing legacy fields", async () => {
  const fx = fixture();
  try {
    const verified = await verifySeededSession({
      call: async () => ({ session: { id: SID, messageCount: 4 } }),
      dataDir: fx.dataDir,
      sessionId: SID,
      expectedRows: 4,
    });
    assert.equal(verified.nativeTranscriptBytes, Buffer.byteLength(fx.owner));
    assert.equal(verified.nativeChildPackBytes, 10);
    assert.equal(verified.nativeStaleChildPackBytes, 6);
    assert.equal(verified.nativePersistedBytes, Buffer.byteLength(fx.owner) + 10);
    assert.equal(verified.nativeLayoutBytes, null);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});
