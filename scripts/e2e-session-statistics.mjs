#!/usr/bin/env node
/**
 * E2E-SESSION-STATISTICS — the dedicated `session.getStatistics` read over the
 * real Host boundary: physical-prefix projection, own-row filtering, and the
 * stale-anchor / bad-params refusals, without transferring message bodies.
 *
 * What is real here: the built `pi-desktop-host-core` binary, its NDJSON RPC,
 * and the on-disk transcript, seeded only through the public Host entries
 * (`session.create` / `session.appendMessage`). What is synthetic: one
 * temporary data directory, removed on exit. No Desktop window, no Electron,
 * no provider, no network.
 *
 * Seeding note: the cross-owner duplicate-id verdict
 * (`unsupportedReason: "ambiguousMessageIdentity"`) cannot be built through
 * the public entries — `session.appendMessage` dedupes by id and
 * `session.replaceMessages` rejects the duplicate index row — so it stays
 * covered by the host-core unit tests; this script covers the conflict
 * surface reachable through the public boundary (child/nested rows sharing
 * the prefix, anchors landing on them).
 *
 * Usage:
 *   PI_DESKTOP_HOST_BIN=target/release/pi-desktop-host-core \
 *     node scripts/e2e-session-statistics.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const stamp = (s) => `2026-10-11T00:00:${String(s).padStart(2, "0")}.000Z`;

// Distinctive body markers: none may cross the statistics boundary.
const BODY_MARKERS = [
  "SECRET_BODY_U1",
  "SECRET_BODY_A1",
  "SECRET_TOOL_RESULT",
  "SECRET_CHILD",
  "SECRET_NESTED",
  "SECRET_CHILD_FIRST",
];
const FORBIDDEN_ROW_KEYS = ["content", "thinking", "toolResult", "toolArgs", "providerWaitMs"];

const checks = [];
function check(name) {
  checks.push(name);
}

function assertNoBodyMaterialised(value, label) {
  const wire = JSON.stringify(value);
  for (const marker of BODY_MARKERS) {
    assert.ok(!wire.includes(marker), `${label}: statistics leaked transcript body ${marker}: ${wire}`);
  }
  const rows = Array.isArray(value?.rows) ? value.rows : [];
  for (const row of rows) {
    for (const key of FORBIDDEN_ROW_KEYS) {
      assert.ok(!(key in row), `${label}: row ${row.id} carried forbidden field ${key}: ${wire}`);
      assert.equal(row[key], undefined, `${label}: row ${row.id} carried ${key}`);
    }
  }
}

const root = await mkdtemp(join(tmpdir(), "pi-session-statistics-e2e-"));
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });

const host = new Host(resolveHostBinary(), dataDir, { quiet: true });
await host.start();
try {
  const stats = async (params) => {
    const value = await host.call("session.getStatistics", params);
    assertNoBodyMaterialised(value, `getStatistics ${JSON.stringify(params)}`);
    return value;
  };
  const refusal = async (params, errorCode) => {
    let error = null;
    try {
      await host.call("session.getStatistics", params);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, `expected ${errorCode} for ${JSON.stringify(params)}, got success`);
    assert.equal(error.errorCode, errorCode, `wrong refusal for ${JSON.stringify(params)}: ${error.message}`);
    return error;
  };
  const append = async (sessionId, message) => {
    await host.call("session.appendMessage", { sessionId, message });
  };

  // --- Main session: physical rows
  //   0 u1 (own user) · 1 a1 (own assistant) · 2 t1 (own tool)
  //   3 c1 (child)    · 4 c2 (nested child)  · 5 a-own (empty parent ⇒ own)
  const { session } = await host.call("session.create", { title: "Statistics contract", mode: "agent" });
  const id = session.id;
  await append(id, { id: "u1", role: "user", content: "SECRET_BODY_U1", createdAt: stamp(0) });
  await append(id, {
    id: "a1",
    role: "assistant",
    content: "SECRET_BODY_A1",
    createdAt: stamp(1),
    status: "done",
    usage: {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 10,
      totalTokens: 150,
      operations: [{ id: "op-1" }],
    },
    responseDurationMs: 2500,
    modelStreamDurationMs: 2000,
    throughput: { tokens: 190, durationMs: 1900, samples: 1, basis: "request" },
  });
  await append(id, {
    id: "t1",
    role: "tool",
    content: "",
    createdAt: stamp(2),
    toolName: "Bash",
    toolCallId: "call-1",
    toolStatus: "success",
    toolCompletedAt: stamp(3),
    toolDurationMs: 700,
    toolResult: { text: "SECRET_TOOL_RESULT" },
  });
  await append(id, {
    id: "c1",
    role: "assistant",
    content: "SECRET_CHILD",
    createdAt: stamp(4),
    parentToolCallId: "call-1",
    responseDurationMs: 999,
  });
  await append(id, {
    id: "c2",
    role: "assistant",
    content: "SECRET_NESTED",
    createdAt: stamp(5),
    nestedParentToolCallId: "call-0",
    responseDurationMs: 777,
  });
  await append(id, {
    id: "a-own",
    role: "assistant",
    content: "own after children",
    createdAt: stamp(6),
    parentToolCallId: "",
    responseDurationMs: 50,
  });

  // Early windows: zero prefix, and a prefix ending at the boundary row.
  const zero = await stats({ id, messageBefore: 0 });
  assert.deepEqual(zero, { rows: [], startsWithBoundary: false }, "zero prefix is empty");
  check("zero-prefix");

  const head = await stats({ id, messageBefore: 1 });
  assert.deepEqual(head.rows.map((r) => r.id), ["u1"], "window [0,1) holds only the first row");
  assert.equal(head.startsWithBoundary, true, "own user first row is a boundary");
  check("early-window-boundary");

  // Assistant statistics project field-for-field, bodies never included.
  const two = await stats({ id, messageBefore: 2 });
  assert.deepEqual(two.rows.map((r) => r.id), ["u1", "a1"]);
  const a1 = two.rows[1];
  assert.equal(a1.status, "done");
  assert.equal(a1.responseDurationMs, 2500);
  assert.equal(a1.modelStreamDurationMs, 2000);
  assert.deepEqual(a1.throughput, { tokens: 190, durationMs: 1900, samples: 1, basis: "request" });
  assert.equal(a1.usage.inputTokens, 100);
  assert.equal(a1.usage.outputTokens, 40);
  assert.equal(a1.usage.cacheReadTokens, 10);
  assert.equal(a1.usage.totalTokens, 150);
  assert.deepEqual(a1.usage.operations, [{ id: "op-1" }], "extra usage keys ride verbatim");
  assert.equal(two.startsWithBoundary, true);
  check("assistant-fields");

  // A valid anchor names the physical row at messageBefore (t1 at index 2)
  // and serves exactly the prefix before it.
  const anchored = await stats({ id, messageBefore: 2, boundaryMessageId: "t1" });
  assert.deepEqual(anchored, two, "valid anchor serves the same prefix without the anchor");
  check("valid-anchor");

  // Tool statistics come from the first tool_call block only.
  const three = await stats({ id, messageBefore: 3 });
  assert.deepEqual(three.rows.map((r) => r.id), ["u1", "a1", "t1"]);
  const t1 = three.rows[2];
  assert.equal(t1.toolStatus, "success");
  assert.equal(t1.toolCompletedAt, stamp(3));
  assert.equal(t1.toolDurationMs, 700);
  check("tool-fields");

  // Full window: clamped past the end, child + nested rows filtered out,
  // the empty-parent row kept as own.
  const full = await stats({ id, messageBefore: 99 });
  assert.deepEqual(
    full.rows.map((r) => r.id),
    ["u1", "a1", "t1", "a-own"],
    "clamped window keeps own rows only, in physical order",
  );
  assert.equal(full.rows[3].responseDurationMs, 50, "empty-string parent mirrors absent ⇒ own");
  assert.equal(full.startsWithBoundary, true);
  assert.equal(full.unsupportedReason, undefined, "no unsupported verdict on a clean transcript");
  check("clamp-and-child-filter");

  // Stale anchors: mismatch, out-of-range, and anchors landing on child rows.
  const stale = await refusal({ id, messageBefore: 2, boundaryMessageId: "nope" }, "STALE_BOUNDARY");
  assert.equal(stale.rpc?.code, 1008, "stale anchor carries the typed stale code");
  await refusal({ id, messageBefore: 99, boundaryMessageId: "u1" }, "STALE_BOUNDARY");
  await refusal({ id, messageBefore: 3, boundaryMessageId: "c1" }, "STALE_BOUNDARY");
  await refusal({ id, messageBefore: 4, boundaryMessageId: "c2" }, "STALE_BOUNDARY");
  check("stale-anchors");

  // A null anchor behaves as absent.
  const nullAnchor = await stats({ id, messageBefore: 1, boundaryMessageId: null });
  assert.deepEqual(nullAnchor, head, "null boundaryMessageId is no anchor");
  check("null-anchor");

  // Unknown session mirrors session.get's null answer.
  const unknown = await stats({ id: "no-such-session", messageBefore: 5 });
  assert.deepEqual(unknown, { rows: null, startsWithBoundary: false }, "unknown session rows are null");
  check("unknown-session");

  // Shape problems are INVALID_PARAMS, never INTERNAL or a silent clamp.
  await refusal({ messageBefore: 1 }, "INVALID_PARAMS");
  await refusal({ id }, "INVALID_PARAMS");
  await refusal({ id, messageBefore: -1 }, "INVALID_PARAMS");
  await refusal({ id, messageBefore: 1.5 }, "INVALID_PARAMS");
  await refusal({ id, messageBefore: "3" }, "INVALID_PARAMS");
  await refusal({ id, messageBefore: 1, boundaryMessageId: 7 }, "INVALID_PARAMS");
  check("invalid-params");

  // --- Child-first session: physical row 0 is a child row, so there is no
  // boundary even though the first own row is a user row.
  const second = (await host.call("session.create", { title: "Statistics child first", mode: "agent" })).session;
  await append(second.id, {
    id: "c0",
    role: "user",
    content: "SECRET_CHILD_FIRST",
    createdAt: stamp(0),
    parentToolCallId: "call-1",
  });
  await append(second.id, { id: "u9", role: "user", content: "own user", createdAt: stamp(1) });

  const childFirst = await stats({ id: second.id, messageBefore: 99 });
  assert.deepEqual(childFirst.rows.map((r) => r.id), ["u9"], "child first row is filtered, own row kept");
  assert.equal(childFirst.startsWithBoundary, false, "a child first line means no boundary");
  const childOnly = await stats({ id: second.id, messageBefore: 1 });
  assert.deepEqual(childOnly, { rows: [], startsWithBoundary: false }, "prefix of only a child row is empty");
  await refusal({ id: second.id, messageBefore: 0, boundaryMessageId: "c0" }, "STALE_BOUNDARY");
  const beforeOwn = await stats({ id: second.id, messageBefore: 1, boundaryMessageId: "u9" });
  assert.deepEqual(beforeOwn, { rows: [], startsWithBoundary: false }, "anchor on the own row serves the child-only prefix");
  check("child-first-no-boundary");

  console.log(
    JSON.stringify({
      result: "PASS",
      scenario: "E2E-SESSION-STATISTICS",
      host: resolveHostBinary(),
      checks,
      rows: full.rows.map((r) => r.id),
    }),
  );
} finally {
  await host.stop().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
