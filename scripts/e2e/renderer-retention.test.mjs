#!/usr/bin/env node
// Dedicated tests for scripts/e2e-renderer-retention.mjs: CLI parsing,
// fixture builders, large-journey planning, working-set summarizers,
// and byte-eviction accounting. Pure only — no Electron, no host, no
// network. The retention caps asserted here (20 cache entries, 3
// retained panes) are the original sweep's contract and must not move.
// Run: node --test scripts/e2e/renderer-retention.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BOUNDED_READ,
  CACHE_ENTRY_CAP,
  HEAVY_FRAMING_ROWS,
  HELP,
  LARGE_CACHE_SOFT_CAP_BYTES,
  LARGE_TOOL_BYTES,
  LARGE_TOOL_ROW_MAX_BYTES,
  LARGE_TOTAL_MAX_STRING_BYTES,
  RETAINED_PANE_CAP,
  SMALL_TOOL_BYTES,
  assertByteEvictionAccounting,
  assertRequestedSessionAbsent,
  assertRequestedSessionResident,
  assertSubtleDigestAvailable,
  assertToolDigestsMatch,
  assertWorkingSetCaps,
  collectToolResultText,
  estimateStringBytes,
  expectedCacheAfterVisits,
  heavySessionRows,
  heavyToolText,
  parseArgs,
  planLargeJourney,
  retentionRows,
  sha256Text,
  summarizeCandidateWorkingSet,
  summarizeToolPayload,
  summarizeWorkingSet,
  toolSessionRows,
} from "../e2e-renderer-retention.mjs";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "..", "e2e-renderer-retention.mjs");
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

test("original retention contract constants are unchanged", () => {
  assert.equal(CACHE_ENTRY_CAP, 20);
  assert.equal(RETAINED_PANE_CAP, 3);
  assert.equal(SMALL_TOOL_BYTES, 1024);
  assert.equal(LARGE_TOOL_BYTES, 1024 * 1024);
  assert.deepEqual(BOUNDED_READ, { messageLimit: 100, contentLimit: 64 * 1024, historyScope: { kind: "main" } });
});

test("CLI defaults keep the original 24-session sweep and include the large journey", () => {
  const opts = parseArgs([]);
  assert.equal(opts.sessions, 24);
  assert.equal(opts.rowsPerSession, 12);
  assert.equal(opts.keep, false);
  assert.equal(opts.skipLarge, false);
  assert.equal(opts.largeSessions, 8);
  assert.equal(opts.largeToolRows, 84);
  assert.equal(opts.largeToolBytes, 61440);
});

test("CLI help is a pure parse result and documents every flag", () => {
  assert.deepEqual(parseArgs(["--help"]), { help: true });
  assert.deepEqual(parseArgs(["-h"]), { help: true });
  for (const flag of ["--sessions", "--rows-per-session", "--keep", "--large-sessions", "--large-tool-rows", "--large-tool-bytes", "--skip-large"]) {
    assert.ok(HELP.includes(flag), `help mentions ${flag}`);
  }
});

test("CLI subprocess --help launches nothing and exits 0", () => {
  const out = execFileSync(process.execPath, [scriptPath, "--help"], { encoding: "utf8" });
  assert.match(out, /--large-sessions/);
  assert.match(out, /--skip-large/);
});

test("CLI rejects the original sub-threshold sweep and unknown flags", () => {
  assert.throws(() => parseArgs(["--sessions", "21"]), /--sessions must be >= 22/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument: --bogus/);
  assert.throws(() => parseArgs(["--sessions", "0"]), /needs a positive integer/);
  assert.throws(() => parseArgs(["--sessions", "2.5"]), /needs a positive integer/);
  assert.throws(() => parseArgs(["--sessions"]), /needs a positive integer/);
});

test("CLI validates large-journey bounds conservatively", () => {
  assert.throws(() => parseArgs(["--large-sessions", "1"]), /--large-sessions must be 2\.\.19/);
  assert.throws(() => parseArgs(["--large-sessions", "20"]), /--large-sessions must be 2\.\.19/);
  // 96 tool rows + framing would exceed the 100-row bounded switch read.
  assert.throws(() => parseArgs(["--large-tool-rows", "96"]), /exceeds the 100-row bounded switch read/);
  // The cap is 61440, not 65536: the tool text shares one per-result
  // preview budget under the 64 KiB display limit, so a full 65536-char
  // text would be clipped by the bounded read.
  assert.equal(LARGE_TOOL_ROW_MAX_BYTES, 61440);
  assert.throws(() => parseArgs(["--large-tool-bytes", "61441"]), /shares one per-result preview budget/);
  assert.throws(() => parseArgs(["--large-tool-bytes", "65536"]), /shares one per-result preview budget/);
  assert.throws(() => parseArgs(["--large-tool-bytes", "65537"]), /shares one per-result preview budget/);
  assert.throws(() => parseArgs(["--large-tool-bytes", "512"]), /shares one per-result preview budget/);
  assert.equal(parseArgs(["--large-tool-bytes", "61440"]).largeToolBytes, 61440);
});

test("CLI rejects undersized and oversized large plans, and --skip-large is the only opt-out", () => {
  assert.throws(() => parseArgs(["--large-sessions", "2"]), /too small to prove byte eviction/);
  assert.throws(
    () => parseArgs(["--large-sessions", "19", "--large-tool-rows", "95", "--large-tool-bytes", "61440"]),
    /resource ceiling/,
  );
  const skipped = parseArgs(["--skip-large", "--large-sessions", "2"]);
  assert.equal(skipped.skipLarge, true);
});

test("default large plan exceeds the soft cap by more than one heavy session, under every bound", () => {
  const plan = planLargeJourney(parseArgs([]));
  assert.equal(plan.rowsPerSession, plan.toolRowsPerSession + HEAVY_FRAMING_ROWS);
  assert.ok(plan.rowsPerSession <= BOUNDED_READ.messageLimit);
  assert.ok(plan.sessions < CACHE_ENTRY_CAP, "heavy count stays under the 20-entry cap");
  assert.ok(plan.toolBytesPerRow <= LARGE_TOOL_ROW_MAX_BYTES);
  assert.ok(plan.totalStringBytes > LARGE_CACHE_SOFT_CAP_BYTES + plan.perSessionStringBytes);
  assert.ok(plan.totalStringBytes <= LARGE_TOTAL_MAX_STRING_BYTES);
  assert.equal(LARGE_CACHE_SOFT_CAP_BYTES, 64 * 1024 * 1024);
});

test("retentionRows fixture: marker in the last row, stable ids, exact count", () => {
  const { rows, marker } = retentionRows(3, 12);
  assert.equal(rows.length, 12);
  assert.equal(marker, "RETENTION_MARKER_3_SYNTHETIC");
  assert.ok(rows[11].content.startsWith(marker));
  assert.equal(rows[0].id, "ret-3-row-0");
});

test("toolSessionRows fixture: exact target text lengths for small and large", () => {
  for (const [kind, bytes] of [["small", SMALL_TOOL_BYTES], ["large", LARGE_TOOL_BYTES]]) {
    const { rows, marker, toolId } = toolSessionRows(kind, bytes);
    assert.equal(rows.length, 6);
    const tool = rows.find((r) => r.id === `tool-${kind}-2`);
    assert.equal(tool.toolCallId, toolId);
    const text = tool.toolResult.content[0].text;
    assert.equal(text.length, bytes);
    assert.ok(text.startsWith(marker.trimEnd()));
  }
});

test("heavySessionRows fixture: <=64KiB structured tool texts, framing, digests", () => {
  const built = heavySessionRows(2, { toolRows: 5, toolBytes: 4096 });
  assert.equal(built.rows.length, 5 + HEAVY_FRAMING_ROWS);
  assert.equal(built.rows.length, 10);
  assert.equal(built.lastToolRowId, "heavy-2-tool-4");
  assert.equal(built.expectedToolDigests.length, 5);
  for (const [i, digest] of built.expectedToolDigests.entries()) {
    const toolRow = built.rows.find((r) => r.id === digest.rowId);
    const text = toolRow.toolResult.content[0].text;
    assert.equal(text.length, 4096);
    assert.ok(text.length <= LARGE_TOOL_ROW_MAX_BYTES);
    assert.equal(digest.textLength, 4096);
    assert.equal(digest.sha256, sha256(text));
    assert.equal(digest.sha256, sha256Text(text));
    assert.ok(text.includes(digest.marker));
    assert.equal(toolRow.toolResult.content[0].type, "text");
    assert.ok(text.includes(`"row":${i}`), "payload is structured, not bare filler");
  }
  // Session marker rides in the closing rows the visible-pane check reads.
  assert.ok(built.rows.at(-1).content.includes(built.marker));
  assert.ok(built.rows.at(-3).content.includes(built.marker));
  // Every tool text is distinct (per-row marker), so no estimator can
  // legitimately collapse the payloads into one interned string.
  const texts = built.expectedToolDigests.map((d) => built.rows.find((r) => r.id === d.rowId).toolResult.content[0].text);
  assert.equal(new Set(texts).size, texts.length);
});

test("heavyToolText is exactly toolBytes long", () => {
  assert.equal(heavyToolText(0, 0, 61440).length, 61440);
  assert.equal(heavyToolText(7, 83, 1024).length, 1024);
});

test("estimateStringBytes counts UTF-16 string bytes recursively, ignoring non-strings", () => {
  assert.equal(estimateStringBytes("abcd"), 8);
  assert.equal(estimateStringBytes({ a: ["xy", 3, null] }), 2 + 4);
  assert.equal(estimateStringBytes(42), 0);
  const toolRow = heavySessionRows(0, { toolRows: 1, toolBytes: 2048 }).rows.find((r) => r.role === "tool");
  assert.ok(estimateStringBytes(toolRow) >= 2048 * 2);
});

test("expectedCacheAfterVisits simulates the count-cap-only LRU", () => {
  const visits = Array.from({ length: 24 }, (_, i) => ({ sessionId: `s${i}`, rows: 12 }));
  const after24 = expectedCacheAfterVisits(visits);
  assert.equal(after24.entries, 20);
  assert.equal(after24.rows, 20 * 12);
  assert.equal(after24.sessionIds[0], "s4");
  // Revisit refreshes recency without growing the entry count.
  const afterRevisit = expectedCacheAfterVisits([...visits, { sessionId: "s0", rows: 12 }]);
  assert.equal(afterRevisit.entries, 20);
  assert.equal(afterRevisit.rows, 240);
  assert.equal(afterRevisit.sessionIds.at(-1), "s0");
  assert.ok(!afterRevisit.sessionIds.includes("s4"));
});

function rawWorkingSet(overrides = {}) {
  return {
    activeSessionMatches: true,
    activeMessages: 12,
    retainedPanes: 3,
    retainedTranscriptRows: 36,
    retainedTranscriptRowsExcludingActive: 24,
    subagentHistory: { entries: 0 },
    sessionTranscriptCache: { entries: 20, rows: 240, includesActiveSession: true },
    ...overrides,
  };
}

test("summarizeWorkingSet maps the original sample fields exactly", () => {
  const sample = summarizeWorkingSet(rawWorkingSet());
  assert.deepEqual(
    Object.keys(sample).sort(),
    ["activeMessages", "activeSessionMatches", "cacheEntries", "cacheEstimatedBytes", "cacheEstimatedBytesField",
      "cacheIncludesActive", "cacheRows", "requestedSessionEstimatedBytes", "requestedSessionIncludes",
      "retainedPanes", "retainedRows", "retainedRowsExcludingActive", "subagentHistoryEntries"].sort(),
  );
  assert.equal(sample.cacheEntries, 20);
  assert.equal(sample.cacheRows, 240);
  assert.equal(sample.cacheIncludesActive, true);
  assert.equal(sample.cacheEstimatedBytes, null);
  assert.equal(sample.cacheEstimatedBytesField, null);
  // No probe was given in this fixture: requested-session fields default null.
  assert.equal(sample.requestedSessionIncludes, null);
  assert.equal(sample.requestedSessionEstimatedBytes, null);
});

test("summarizeWorkingSet passes a future cache byte scalar through without requiring it", () => {
  const nested = summarizeWorkingSet(rawWorkingSet({
    sessionTranscriptCache: { entries: 5, rows: 50, includesActiveSession: true, estimatedBytes: 12345 },
  }));
  assert.equal(nested.cacheEstimatedBytes, 12345);
  assert.equal(nested.cacheEstimatedBytesField, "sessionTranscriptCache.estimatedBytes");
  const topLevel = summarizeWorkingSet(rawWorkingSet({ cacheEstimatedBytes: 678 }));
  assert.equal(topLevel.cacheEstimatedBytes, 678);
});

test("summarizeCandidateWorkingSet never presents includesActiveSession as candidate proof", () => {
  const view = summarizeCandidateWorkingSet(rawWorkingSet({ activeSessionMatches: false }), "heavy-candidate");
  assert.equal(view.sampleRole, "candidate");
  assert.equal(view.requestedSessionId, "heavy-candidate");
  assert.equal(view.activeSessionMatches, false);
  // Fixture predates the seam (no requested fields): candidateResident
  // is null even though the ACTIVE session is cached.
  assert.equal(view.cacheIncludesActive, true);
  assert.equal(view.requestedSessionIncludes, null);
  assert.equal(view.requestedSessionEstimatedBytes, null);
  assert.equal(view.candidateResident, null);
  assert.match(view.cacheIncludesActiveMeaning, /not the requested candidate/);
});

function rawCandidateRequested(includes, bytes) {
  return rawWorkingSet({
    activeSessionMatches: false,
    sessionTranscriptCache: {
      entries: 12, rows: 900, includesActiveSession: true,
      requestedSessionIncludes: includes, requestedSessionEstimatedBytes: bytes,
    },
  });
}

test("requested-session seam: absent candidate is exact identity proof (F1 pre-revisit)", () => {
  const view = summarizeCandidateWorkingSet(rawCandidateRequested(false, null), "heavy-0");
  assert.equal(view.cacheIncludesActive, true);
  assert.equal(view.candidateResident, false);
  assert.equal(view.requestedSessionIncludes, false);
  assert.equal(view.requestedSessionEstimatedBytes, null);
  // Aggregates still within the count cap while h0 is specifically absent.
  assert.ok(view.cacheEntries <= CACHE_ENTRY_CAP);
  assert.equal(assertRequestedSessionAbsent(view, "large eviction first-heavy"), view);
  assert.throws(() => assertRequestedSessionResident(view), /must be resident/);
});

test("requested-session seam: present candidate is resident again (F1 post-revisit)", () => {
  const view = summarizeCandidateWorkingSet(rawCandidateRequested(true, 10485760), "heavy-0");
  assert.equal(view.candidateResident, true);
  assert.equal(view.requestedSessionEstimatedBytes, 10485760);
  assert.equal(assertRequestedSessionResident(view, "large revisit first-heavy"), view);
  assert.throws(() => assertRequestedSessionAbsent(view), /must be absent/);
});

test("requested-session assertions fail closed on wrong-session membership and missing seam", () => {
  // Wrong-session membership: probe answers for a resident session must
  // not satisfy the pre-revisit absence proof.
  const resident = summarizeWorkingSet(rawCandidateRequested(true, 999));
  assert.throws(() => assertRequestedSessionAbsent(resident), /must be absent/);
  // Absent flag with a stray byte estimate is contradictory: fail.
  const stray = summarizeWorkingSet(rawCandidateRequested(false, 999));
  assert.throws(() => assertRequestedSessionAbsent(stray), /null estimated bytes/);
  // Missing seam (null) satisfies neither direction.
  const noSeam = summarizeWorkingSet(rawWorkingSet());
  assert.throws(() => assertRequestedSessionAbsent(noSeam), /must be absent/);
  assert.throws(() => assertRequestedSessionResident(noSeam), /must be resident/);
  // Resident flag with null / negative / fractional bytes is not proof.
  for (const bytes of [null, -1, 1.5, "123"]) {
    const bad = summarizeWorkingSet(rawCandidateRequested(true, bytes));
    assert.throws(() => assertRequestedSessionResident(bad), /estimated bytes/);
  }
  // Absent flag with a numeric estimate is not proof either.
  assert.throws(() => assertRequestedSessionAbsent(stray), /null estimated bytes/);
});

test("assertWorkingSetCaps enforces the original caps (20 entries, 3 panes)", () => {
  const ok = summarizeWorkingSet(rawWorkingSet());
  assert.equal(assertWorkingSetCaps(ok), ok);
  assert.throws(
    () => assertWorkingSetCaps({ ...ok, cacheEntries: 21 }),
    /cache entries 21 outside 1\.\.20/,
  );
  assert.throws(
    () => assertWorkingSetCaps({ ...ok, retainedPanes: 4 }),
    /retained panes 4 outside 1\.\.3/,
  );
  assert.throws(() => assertWorkingSetCaps({ ...ok, cacheRows: 0 }), /cache rows must be a positive count/);
});

test("assertByteEvictionAccounting proves first-heavy eviction and active protection", () => {
  // Count-cap-only expectation: 20 resident entries. Byte eviction
  // must remove at least the first heavy session's rows from that.
  assertByteEvictionAccounting({
    observedCacheRows: 900,
    expectedCacheRowsCountCapOnly: 1000,
    firstHeavyRows: 89,
    activeHeavyRows: 89,
  });
  // No byte eviction (observed == count-cap-only) must fail.
  assert.throws(() => assertByteEvictionAccounting({
    observedCacheRows: 1000,
    expectedCacheRowsCountCapOnly: 1000,
    firstHeavyRows: 89,
    activeHeavyRows: 89,
  }), /at least one whole heavy entry must be byte-evicted/);
  // Evicting the protected active session must fail too.
  assert.throws(() => assertByteEvictionAccounting({
    observedCacheRows: 50,
    expectedCacheRowsCountCapOnly: 1000,
    firstHeavyRows: 89,
    activeHeavyRows: 89,
  }), /active heavy session must stay resident/);
});

test("assertToolDigestsMatch verifies host-read lengths, hashes, and markers", () => {
  const built = heavySessionRows(1, { toolRows: 3, toolBytes: 2048 });
  const actual = built.expectedToolDigests.map((d) => ({
    rowId: d.rowId,
    textLength: d.textLength,
    sha256: d.sha256,
    markerPresent: true,
  }));
  assert.equal(assertToolDigestsMatch(built.expectedToolDigests, actual), true);
  const tamperedHash = actual.map((a) => ({ ...a }));
  tamperedHash[1] = { ...tamperedHash[1], sha256: "0".repeat(64) };
  assert.throws(() => assertToolDigestsMatch(built.expectedToolDigests, tamperedHash), /sha256/);
  assert.throws(() => assertToolDigestsMatch(built.expectedToolDigests, actual.slice(1)), /missing tool row/);
  const tamperedLength = actual.map((a) => ({ ...a }));
  tamperedLength[0] = { ...tamperedLength[0], textLength: 1 };
  assert.throws(() => assertToolDigestsMatch(built.expectedToolDigests, tamperedLength), /text length/);
});

test("collectToolResultText handles the normalization shape variants", () => {
  const text = "payload-text";
  // Seeded/host envelope (camelCase and snake_case keys).
  assert.equal(collectToolResultText({ toolResult: { content: [{ type: "text", text }] } }), text);
  assert.equal(collectToolResultText({ tool_result: { content: [{ type: "text", text }] } }), text);
  // Raw string result.
  assert.equal(collectToolResultText({ toolResult: text }), text);
  // Bare block array as the result itself.
  assert.equal(collectToolResultText({ toolResult: [{ type: "text", text }] }), text);
  // Multi-block envelopes join with "\n" (envelopeText semantics); non-text blocks skipped.
  assert.equal(
    collectToolResultText({ toolResult: { content: [{ type: "text", text: "a" }, { type: "image", text: "ignored" }, { type: "text", text: "b" }] } }),
    "a\nb",
  );
  // Envelope with details: content blocks still win (details is not the payload here).
  assert.equal(
    collectToolResultText({ toolResult: { content: [{ type: "text", text }], details: { text: "details-text" } } }),
    text,
  );
  // Nested text leaves as a last resort.
  assert.equal(collectToolResultText({ toolResult: { result: { text } } }), text);
  // Absent/empty result falls back to the message's own string content.
  assert.equal(collectToolResultText({ content: text }), text);
  assert.equal(collectToolResultText({ toolResult: "", content: text }), text);
  assert.equal(collectToolResultText({}), "");
  assert.equal(collectToolResultText(null), "");
});

test("summarizeToolPayload: wrong-session and corrupted bounded payloads fail digest verification", () => {
  const expected = heavySessionRows(0, { toolRows: 2, toolBytes: 2048 });
  const wanted = expected.expectedToolDigests;
  // Correct bounded-read messages (snake_case shape, as the host returns) pass.
  const good = expected.rows.map((r) => r.role === "tool"
    ? { id: r.id, tool_result: { content: [{ type: "text", text: r.toolResult.content[0].text }] } }
    : r);
  const summary = summarizeToolPayload(good, wanted);
  assert.equal(assertToolDigestsMatch(wanted, summary.toolRows), true);

  // Wrong session: another heavy session's rows share no ids/text with the expectation.
  const wrongSession = heavySessionRows(1, { toolRows: 2, toolBytes: 2048 }).rows;
  const wrongSummary = summarizeToolPayload(wrongSession, wanted);
  assert.throws(() => assertToolDigestsMatch(wanted, wrongSummary.toolRows), /missing tool row/);

  // Corrupted payload: same ids, one character flipped inside a tool text.
  const corrupted = good.map((r) => {
    if (!r.tool_result) return r;
    const original = r.tool_result.content[0].text;
    const flipped = `${original.slice(0, 10)}${original[10] === "x" ? "y" : "x"}${original.slice(11)}`;
    return { ...r, tool_result: { content: [{ type: "text", text: flipped }] } };
  });
  const corruptedSummary = summarizeToolPayload(corrupted, wanted);
  assert.throws(() => assertToolDigestsMatch(wanted, corruptedSummary.toolRows), /sha256/);

  // Truncated bounded payload (preview clipping) also fails on length.
  const truncated = good.map((r) => r.tool_result
    ? { ...r, tool_result: { content: [{ type: "text", text: `${r.tool_result.content[0].text.slice(0, 100)}\n\n[truncated for display; the full content remains in the transcript]` }] } }
    : r);
  assert.throws(() => assertToolDigestsMatch(wanted, summarizeToolPayload(truncated, wanted).toolRows), /text length/);
});

test("assertSubtleDigestAvailable preflight: clear failure without SubtleCrypto", () => {
  assert.equal(assertSubtleDigestAvailable({ subtle: { digest: async () => null } }), true);
  assert.throws(() => assertSubtleDigestAvailable(null), /crypto\.subtle\.digest is unavailable/);
  assert.throws(() => assertSubtleDigestAvailable({}), /crypto\.subtle\.digest is unavailable/);
  assert.throws(() => assertSubtleDigestAvailable({ subtle: {} }), /needs SubtleCrypto/);
});
