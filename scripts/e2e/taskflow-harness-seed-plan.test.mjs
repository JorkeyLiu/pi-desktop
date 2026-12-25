#!/usr/bin/env node
// Light Node unit tests for the bounded seed plan in session-seed.mjs.
// No Host, no Electron: only the pure request planner + seed append driver
// with a fake host call. Run:
//   node --test scripts/e2e/taskflow-harness-seed-plan.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  SEED_IMPORT_BUDGET_BYTES,
  SEED_IMPORT_OVERHEAD_ALLOWANCE_BYTES,
  planSeedRequest,
  seedSessionRows,
} from "./session-seed.mjs";

const row = (id, content = "x") => ({ id, role: "user", content, createdAt: "2026-01-01T00:00:00.000Z", status: "complete" });

test("budget constants: 32 MiB test budget stays below the 64 MiB host line", () => {
  assert.equal(SEED_IMPORT_BUDGET_BYTES, 32 * 1024 * 1024);
  assert.ok(SEED_IMPORT_BUDGET_BYTES < 64 * 1024 * 1024);
  assert.ok(SEED_IMPORT_OVERHEAD_ALLOWANCE_BYTES > 0);
});

test("small payload stays on the original single import (plan: no appends)", () => {
  const rows = [row("a", "hello"), row("b", "world")];
  const session = { id: "s-1", title: "T", messageCount: 0, projectPath: "/p", modelId: "taskflow-fixture", providerId: "pr-1", agentId: "agent", mode: "agent", thinkingLevel: "off", permissionMode: "auto", updatedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", scheduledRun: false };
  const plan = planSeedRequest({ session, rows });
  assert.equal(plan.strategy, "import-only");
  assert.equal(plan.prefixCount, 2);
  assert.equal(plan.appendCount, 0);
  assert.equal(plan.appendStartIndex, 2);
  assert.ok(plan.importRequestBytes > 0);
  assert.ok(plan.importRequestBytes <= SEED_IMPORT_BUDGET_BYTES);
  // No data loss: every row is in the plan.
  assert.equal(plan.totalRows, 2);
});

test("large payload splits by whole rows only: prefix fills budget, remainder appends in order", () => {
  const big = "y".repeat(1024);
  const rows = Array.from({ length: 10 }, (_, i) => row(`r${i}`, big));
  const session = { id: "s-1" };
  // Tiny budget via the explicit test seam so the test stays light.
  const plan = planSeedRequest({ session, rows, budgetBytes: 4096 });
  assert.equal(plan.strategy, "import-prefix-append");
  assert.ok(plan.prefixCount >= 1 && plan.prefixCount < 10);
  assert.equal(plan.appendStartIndex, plan.prefixCount);
  assert.equal(plan.appendCount, 10 - plan.prefixCount);
  assert.equal(plan.prefixCount + plan.appendCount, 10);
  assert.ok(plan.importRequestBytes <= 4096, `import ${plan.importRequestBytes} <= budget`);
  // informa ordering: row bytes are non-decreasing prefix.
  assert.equal(plan.rowBytes.length, 10);
  assert.ok(plan.rowBytes.every((n) => n > 0));
});

test("a single row larger than the budget fails setup instead of splitting/truncating data", () => {
  const rows = [row("huge", "z".repeat(8192))];
  assert.throws(
    () => planSeedRequest({ session: { id: "s" }, rows, budgetBytes: 1024 }),
    /single row|exceeds.*budget|setup/i,
  );
});

test("a first row that alone exceeds the budget fails even when later rows are small", () => {
  const rows = [row("huge", "z".repeat(8192)), row("small", "ok")];
  assert.throws(() => planSeedRequest({ session: { id: "s" }, rows, budgetBytes: 1024 }), /single row|exceeds.*budget/i);
});

test("empty rows: import-only plan with zero counts (original behaviour preserved)", () => {
  const plan = planSeedRequest({ session: { id: "s" }, rows: [] });
  assert.equal(plan.strategy, "import-only");
  assert.equal(plan.prefixCount, 0);
  assert.equal(plan.appendCount, 0);
  assert.equal(plan.totalRows, 0);
});

test("plan is deterministic and does not mutate the input rows", () => {
  const rows = [row("a", "one"), row("b", "two")];
  const before = JSON.stringify(rows);
  const p1 = planSeedRequest({ session: { id: "s" }, rows });
  const p2 = planSeedRequest({ session: { id: "s" }, rows });
  assert.deepEqual({ ...p1, rowBytes: p1.rowBytes }, { ...p2, rowBytes: p2.rowBytes });
  assert.equal(JSON.stringify(rows), before);
});

test("driver: small payload issues exactly one import and zero appends, preserving original call shape", async () => {
  const calls = [];
  const rows = [row("a", "hello"), row("b", "world")];
  const result = await seedSessionRows({
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.import") return { imported: true };
      return { ok: true };
    },
    sessionId: "sess-1",
    session: { id: "sess-1", title: "T" },
    rows,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "session.import");
  // Original shape: { session, messages } with the full rows array untouched.
  assert.deepEqual(Object.keys(calls[0].params).sort(), ["messages", "session"]);
  assert.equal(calls[0].params.messages, rows);
  assert.equal(result.strategy, "import-only");
  assert.equal(result.appendedCount, 0);
  assert.equal(result.maxRequestBytes, result.importRequestBytes);
});

test("driver: large payload imports a whole-row prefix then appends the remainder sequentially, no turnId", async () => {
  const calls = [];
  const big = "y".repeat(1024);
  const rows = Array.from({ length: 8 }, (_, i) => row(`r${i}`, big));
  const result = await seedSessionRows({
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.import") return { imported: true };
      return { ok: true };
    },
    sessionId: "sess-1",
    session: { id: "sess-1", title: "T" },
    rows,
    budgetBytes: 3072,
  });
  assert.equal(result.strategy, "import-prefix-append");
  assert.equal(calls[0].method, "session.import");
  const prefix = calls[0].params.messages;
  assert.ok(prefix.length >= 1 && prefix.length < rows.length);
  // Prefix is a strict whole-row prefix, in order, no row mutated or dropped.
  assert.deepEqual(prefix.map((r) => r.id), rows.slice(0, prefix.length).map((r) => r.id));
  const appends = calls.filter((c) => c.method === "session.appendMessage");
  assert.equal(appends.length, rows.length - prefix.length);
  assert.equal(result.appendedCount, appends.length);
  assert.deepEqual(
    appends.map((c) => c.params.message.id),
    rows.slice(prefix.length).map((r) => r.id),
  );
  for (const c of appends) {
    assert.equal(c.params.sessionId, "sess-1");
    assert.equal("turnId" in c.params, false, "append must not carry turnId (same as import None)");
  }
  // Import request bytes within budget; max covers appends too.
  assert.ok(result.importRequestBytes <= 3072);
  assert.equal(result.maxRequestBytes >= result.importRequestBytes, true);
});

test("driver: append failure aborts with sessionId + row index diagnostics and stops the sequence", async () => {
  const calls = [];
  const rows = [row("a", "x".repeat(600)), row("b", "x".repeat(600)), row("c", "x".repeat(600)), row("d", "x".repeat(600))];
  let appendSeen = 0;
  await assert.rejects(
    seedSessionRows({
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === "session.import") return { imported: true };
        appendSeen += 1;
        if (appendSeen === 2) throw new Error("boom append");
        return { ok: true };
      },
      sessionId: "sess-diag",
      session: { id: "sess-diag" },
      rows,
      budgetBytes: 2048,
    }),
    (error) => {
      assert.match(error.message, /sess-diag/);
      assert.match(error.message, /row index|append.*\b\d+\b/i);
      assert.equal(error.seedDiagnostic?.sessionId, "sess-diag");
      assert.equal(typeof error.seedDiagnostic?.rowIndex, "number");
      assert.equal(error.seedDiagnostic?.rowId, rows[error.seedDiagnostic.rowIndex]?.id);
      return true;
    },
  );
  // Sequence stopped at the failing append: no later append was attempted.
  const appends = calls.filter((c) => c.method === "session.appendMessage");
  assert.equal(appends.length, 2);
});

test("session-seed source: seed seam uses session.appendMessage and never re-implements the Rust row mapping", () => {
  const seedSource = readFileSync(new URL("./session-seed.mjs", import.meta.url), "utf8");
  assert.match(seedSource, /session\.appendMessage/);
  assert.match(seedSource, /session\.import/);
  // No JS copy of the Rust mapping; native files are only stat'ed for size
  // evidence, never written by the seeding module.
  assert.doesNotMatch(seedSource, /ui_to_record|record_to_ui/);
  assert.doesNotMatch(seedSource, /writeFileSync|appendFileSync|createWriteStream/);
});

test("module boundary: taskflow-harness keeps only seedSession wiring and delegates to session-seed", () => {
  const harness = readFileSync(new URL("./taskflow-harness.mjs", import.meta.url), "utf8");
  assert.match(harness, /from "\.\/session-seed\.mjs"/);
  assert.match(harness, /export async function seedSession/);
  assert.match(harness, /seedSessionRows\(\{/);
  assert.match(harness, /verifySeededSession\(\{/);
  // Planner/driver/verification implementation lives in session-seed.mjs,
  // not as a second copy (and no re-export shim) in the shared harness.
  assert.doesNotMatch(harness, /export function planSeedRequest|export const SEED_IMPORT_BUDGET_BYTES/);
  assert.doesNotMatch(harness, /export \{[^}]*seedSessionRows[^}]*\} from/);
});

test("verifySeededSession is bounded: messageLimit=1 summary count only, native sizes tolerated when absent", async () => {
  const { verifySeededSession } = await import("./session-seed.mjs");
  const calls = [];
  const verified = await verifySeededSession({
    call: async (method, params) => {
      calls.push({ method, params });
      return { session: { id: "sess-1", messageCount: 42 } };
    },
    sessionId: "sess-1",
    expectedRows: 42,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "session.get");
  assert.deepEqual(calls[0].params, { id: "sess-1", messageLimit: 1 });
  assert.equal(verified.messageCount, 42);
  assert.equal(verified.countMatches, true);
  assert.equal(verified.nativeTranscriptBytes, null);
  assert.equal(verified.nativeLayoutBytes, null);
});

test("product runner records seed request/verification stats and seed failure diagnostics", () => {
  const product = readFileSync(new URL("../e2e-heavy-session-product.mjs", import.meta.url), "utf8");
  assert.match(product, /request: seeded\.seed/);
  assert.match(product, /verification: seeded\.verified/);
  assert.match(product, /seedFailureDiagnostic/);
  assert.match(product, /seedError\?\.seedDiagnostic/);
});
