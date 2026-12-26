#!/usr/bin/env node
/**
 * Renderer retention + tool-payload probe (standalone, reusable).
 *
 * Measures, in a real isolated AppShell (built Electron + Release host,
 * synthetic data only):
 *  1. Many-session retention: seed N>=22 sessions through the public host
 *     (`seedSession`), visit each via `driver.selectSession`, verify the
 *     selected session renders in the *visible* transcript pane, and
 *     sample the gated `window.__PI_WORKING_SET__` scalars
 *     (session-transcript cache entries/rows, retained panes/rows, active
 *     rows) after every visit, then revisit the first session.
 *  2. Tool payload cost: two sessions with identical row counts whose only
 *     difference is one main-scope tool result (default 1 KiB vs 1 MiB).
 *     For each, measure renderer-side serialized sizes of the full
 *     `sessionGet` result vs the bounded main-window read the switch path
 *     uses (`BOUNDED_READ` below), and verify the tool row renders in the
 *     visible pane.
 *  3. Large-payload byte eviction (default on; `--skip-large` opts out):
 *     seed a small number (<20) of heavy sessions whose tool rows each
 *     carry at most 61,440 bytes of real structured tool-result text
 *     (a conservative allowance under the 64 KiB per-row budget; the
 *     bounded switch read's per-result preview budget is shared across
 *     result strings, so a full 65,536-byte text alone would clip).
 *     The seeded payloads are sized (by a local UTF-16 string-byte
 *     estimate, a lower bound of the cache's own estimate) so their
 *     total exceeds the 64 MiB soft cap by more than one whole heavy
 *     session, so LRU byte eviction must have dropped at least one
 *     whole heavy entry while the entry count stays under the
 *     20-entry cap. Exact identity is proven with the
 *     requested-session seam: probing the first heavy session via
 *     `getRendererWorkingSet(firstHeavyId)` before the revisit must
 *     report `requestedSessionIncludes === false` and
 *     `requestedSessionEstimatedBytes === null` while the aggregate
 *     entries/rows still sit within the count cap — that names the
 *     first heavy session specifically, not merely some equal-size
 *     entry. Aggregate row accounting against a count-only LRU
 *     simulation of the exact visit order corroborates. The first
 *     heavy session is then revisited through the bounded switch
 *     read: its last tool row (not just a framing marker) must render
 *     in the visible pane, the post-revisit probe must report the
 *     requested session resident again (`true` + numeric estimated
 *     bytes), and only then are its tool payloads verified under the
 *     same BOUNDED_READ parameters against the host transcript
 *     (per-row length + SHA-256 computed in the renderer). That
 *     bounded host check proves switch-parameter fidelity of the
 *     durable payloads; it does not inspect the renderer's cached
 *     array directly (no such diagnostic exists).
 *
 * Candidate vs active diagnostics: `getRendererWorkingSet(id)`'s
 * `sessionTranscriptCache.includesActiveSession` always refers to the
 * *active* session, never to `id`, and is never used as candidate
 * evidence. The requested-session pair
 * (`requestedSessionIncludes` / `requestedSessionEstimatedBytes`)
 * refers to the probed session itself and IS the per-candidate
 * identity evidence: samples taken for a non-active candidate are
 * labelled `sampleRole: "candidate"` and their requested-session
 * fields are asserted exactly (absent before the revisit, resident
 * after it), alongside the aggregate entries/rows and
 * `activeSessionMatches:false`.
 *
 * Byte figures are `JSON.stringify(sessionGet result data)` lengths
 * measured inside the renderer — serialized result sizes, never claimed
 * as IPC/wire transfer bytes, and never inferred from row counts. The
 * large-journey plan estimate is a script-local UTF-16 string-byte
 * lower bound used only to size fixtures conservatively; if the
 * renderer reports a cache estimated-bytes scalar it is passed through
 * in the report (`cacheEstimatedBytes`) but never asserted on.
 *
 * Heap figures come from `performance.memory` (the taskflow driver does
 * not expose raw CDP `send`, so `Runtime.getHeapUsage` is unavailable);
 * treat them as GC-noisy directional evidence, never exact bytes.
 *
 * Lifecycle: one `HarnessLifecycle` owns the temp tree — signal handlers
 * are installed, stop steps (clear gate, stop driver, close model
 * fixture) are awaited before the owned directory is removed, cleanup
 * failures are reported and retain the directory, and the launch gate
 * closes synchronously once cleanup begins so nothing relaunches.
 *
 * Usage: node scripts/e2e-renderer-retention.mjs [--help]
 *        [--sessions N] [--rows-per-session N] [--keep]
 *        [--large-sessions N] [--large-tool-rows N]
 *        [--large-tool-bytes N] [--skip-large]
 * All mutable state lives in one temp tree removed on every exit path
 * unless `--keep` is passed. No network beyond 127.0.0.1, no user data.
 *
 * This module is import-safe: pure helpers (CLI parsing, fixture row
 * builders, journey planning, working-set summarizers, eviction
 * accounting) are exported for `scripts/e2e/renderer-retention.test.mjs`
 * and the Electron journey runs only when executed as the main module.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { HarnessLifecycle, noteCleanupOutcome } from "./e2e/harness-lifecycle.mjs";
import { row, toolRow } from "./e2e/taskflow-harness.mjs";
import { waitFor } from "./e2e/wait.mjs";

export const HELP = `Usage: node scripts/e2e-renderer-retention.mjs [options]
  --help                 Print this help and exit (launches nothing).
  --sessions N           Retention sessions to seed+visit (default 24, min 22).
  --rows-per-session N   Rows per retention session (default 12).
  --keep                 Keep the isolated temp tree (for debugging only).
  --large-sessions N     Heavy-payload sessions for byte-eviction (default 8, 2..19).
  --large-tool-rows N    Tool rows per heavy session (default 84; total rows incl.
                         framing must stay <=100, the bounded switch-read page).
  --large-tool-bytes N   Tool-result text bytes per tool row (default 61440,
                         1024..61440; capped below the 64 KiB display limit
                         because the text shares one per-result preview budget).
  --skip-large           Skip the large-payload journey (original sweep only).
The large journey sizes its fixtures so the summed UTF-16 string bytes of
the real seeded tool payloads exceed the 64 MiB cache soft cap by more
than one whole heavy session; undersized or oversized plans fail CLI
validation instead of running. Measures renderer session retention
across many visited sessions, bounded-vs-full serialized result sizes
for a large vs small main tool result, and byte-eviction + durable
revisit for heavy sessions, in a real isolated AppShell with synthetic
data only.`;

export const CACHE_ENTRY_CAP = 20;
export const RETAINED_PANE_CAP = 3;
export const SMALL_TOOL_BYTES = 1024;
export const LARGE_TOOL_BYTES = 1024 * 1024;
export const BOUNDED_READ = { messageLimit: 100, contentLimit: 64 * 1024, historyScope: { kind: "main" } };
/** Session-transcript cache soft byte cap the large journey proves against. */
export const LARGE_CACHE_SOFT_CAP_BYTES = 64 * 1024 * 1024;
/**
 * Per-row tool-text cap: 61440, deliberately below the 64 KiB (65536)
 * display limit. The bounded read's per-result preview budget is shared
 * across every string in the result value, so a 65536-char text alone
 * would exceed it and be clipped; 61440 leaves room for the envelope's
 * other strings and the truncation marker.
 */
export const LARGE_TOOL_ROW_MAX_BYTES = 61440;
/** Rows framing the tool rows in a heavy session (intro, kickoff, closing, thanks, last). */
export const HEAVY_FRAMING_ROWS = 5;
/** Conservative resource ceiling on summed heavy tool-text string bytes. */
export const LARGE_TOTAL_MAX_STRING_BYTES = 192 * 1024 * 1024;
// Allowance for session-envelope/metadata differences between the two
// tool sessions when comparing serialized-size deltas.
const ENVELOPE_TOLERANCE_BYTES = 8192;

const LARGE_INT_FLAGS = new Map([
  ["--sessions", "sessions"],
  ["--rows-per-session", "rowsPerSession"],
  ["--large-sessions", "largeSessions"],
  ["--large-tool-rows", "largeToolRows"],
  ["--large-tool-bytes", "largeToolBytes"],
]);

export function parseArgs(argv) {
  const opts = {
    sessions: 24,
    rowsPerSession: 12,
    keep: false,
    largeSessions: 8,
    largeToolRows: 84,
    largeToolBytes: 61440,
    skipLarge: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--keep") { opts.keep = true; continue; }
    if (arg === "--skip-large") { opts.skipLarge = true; continue; }
    const key = LARGE_INT_FLAGS.get(arg);
    if (key) {
      const value = Number(argv[i += 1]);
      if (!Number.isInteger(value) || value <= 0) throw new Error(`${arg} needs a positive integer`);
      opts[key] = value;
      continue;
    }
    throw new Error(`unknown argument: ${arg} (see --help)`);
  }
  if (opts.sessions < 22) throw new Error(`--sessions must be >= 22 (got ${opts.sessions}); retention thresholds need the full sweep`);
  if (opts.largeSessions < 2 || opts.largeSessions > 19) {
    throw new Error(`--large-sessions must be 2..19 (got ${opts.largeSessions}); byte eviction needs several heavy sessions under the 20-entry count cap`);
  }
  if (opts.largeToolRows + HEAVY_FRAMING_ROWS > BOUNDED_READ.messageLimit) {
    throw new Error(
      `--large-tool-rows ${opts.largeToolRows} + ${HEAVY_FRAMING_ROWS} framing rows exceeds the ` +
      `${BOUNDED_READ.messageLimit}-row bounded switch read; active-row assertions need the whole session in one page`,
    );
  }
  if (opts.largeToolBytes < 1024 || opts.largeToolBytes > LARGE_TOOL_ROW_MAX_BYTES) {
    throw new Error(`--large-tool-bytes must be 1024..${LARGE_TOOL_ROW_MAX_BYTES} (got ${opts.largeToolBytes}); the tool text shares one per-result preview budget under the 64 KiB display limit, so the cap stays conservative at ${LARGE_TOOL_ROW_MAX_BYTES}`);
  }
  // Conservative sizing: the plan must be able to prove eviction at all.
  // Skipping the journey is the explicit opt-out; a non-skipped but
  // undersized/oversized plan fails here rather than passing vacuously.
  if (!opts.skipLarge) planLargeJourney(opts);
  return opts;
}

/**
 * Pure large-journey plan over the seeded tool texts only (a UTF-16
 * string-byte lower bound: 2 bytes per char, ignoring all object
 * overhead and every framing string). The cache's own estimate adds
 * overhead on top, so planning against this bound is conservative.
 * Throws unless the summed heavy payloads exceed the soft cap by more
 * than the largest single heavy session — the condition that forces
 * LRU byte eviction to drop at least one whole heavy entry even
 * while the newest sessions stay resident — and unless the total
 * stays under the resource ceiling. (Which equal-size entry was
 * dropped is proven in the journey via the requested-session probe.)
 */
export function planLargeJourney(opts) {
  const sessions = opts.largeSessions;
  const toolRowsPerSession = opts.largeToolRows;
  const toolBytesPerRow = opts.largeToolBytes;
  const rowsPerSession = toolRowsPerSession + HEAVY_FRAMING_ROWS;
  const perSessionStringBytes = toolRowsPerSession * toolBytesPerRow * 2;
  const totalStringBytes = perSessionStringBytes * sessions;
  const plan = {
    sessions,
    toolRowsPerSession,
    toolBytesPerRow,
    rowsPerSession,
    perSessionStringBytes,
    totalStringBytes,
    softCapBytes: LARGE_CACHE_SOFT_CAP_BYTES,
    exceedsCapByBytes: totalStringBytes - LARGE_CACHE_SOFT_CAP_BYTES,
  };
  if (totalStringBytes > LARGE_TOTAL_MAX_STRING_BYTES) {
    throw new Error(
      `large journey would seed ${totalStringBytes} tool-text string bytes, over the ` +
      `${LARGE_TOTAL_MAX_STRING_BYTES}-byte resource ceiling; reduce --large-sessions/--large-tool-rows/--large-tool-bytes`,
    );
  }
  if (totalStringBytes <= LARGE_CACHE_SOFT_CAP_BYTES + perSessionStringBytes) {
    throw new Error(
      `large journey too small to prove byte eviction: ${totalStringBytes} tool-text string bytes must exceed ` +
      `the ${LARGE_CACHE_SOFT_CAP_BYTES}-byte soft cap plus one whole heavy session (${perSessionStringBytes} bytes); ` +
      `increase --large-sessions, --large-tool-rows, or --large-tool-bytes (per-row max ${LARGE_TOOL_ROW_MAX_BYTES})`,
    );
  }
  return plan;
}

/** UTF-16 string-byte estimate of a value: 2 bytes per char, recursing over containers. */
export function estimateStringBytes(value) {
  if (typeof value === "string") return value.length * 2;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + estimateStringBytes(item), 0);
  if (value && typeof value === "object") {
    let sum = 0;
    for (const [key, item] of Object.entries(value)) sum += key.length * 2 + estimateStringBytes(item);
    return sum;
  }
  return 0;
}

export function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function filler(marker, bytes) {
  assert.ok(bytes >= marker.length, "marker longer than target payload");
  return marker + "x".repeat(bytes - marker.length);
}

export function retentionRows(index, count) {
  const marker = `RETENTION_MARKER_${index}_SYNTHETIC`;
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const last = i === count - 1;
    rows.push(row(
      `ret-${index}-row-${i}`, i % 2 === 0 ? "user" : "assistant",
      last ? `${marker} ${"synthetic retention filler ".repeat(4)}` : `synthetic retention row ${index}/${i} ${"filler ".repeat(16)}`,
    ));
  }
  return { rows, marker };
}

export function toolSessionRows(kind, targetBytes) {
  const marker = kind === "large" ? "TOOLARGE_MARKER_SYNTHETIC " : "TOOSMALL_MARKER_SYNTHETIC ";
  const toolId = `tool-${kind}-call`;
  const rows = [
    row(`tool-${kind}-0`, "user", `synthetic tool session (${kind})`),
    row(`tool-${kind}-1`, "assistant", "running the synthetic tool now"),
    toolRow(`tool-${kind}-2`, "Read", toolId, { path: "synthetic.txt" },
      { content: [{ type: "text", text: filler(marker, targetBytes) }] }),
    row(`tool-${kind}-3`, "assistant", "synthetic tool finished"),
    row(`tool-${kind}-4`, "user", "thanks, synthetic follow-up"),
    row(`tool-${kind}-5`, "assistant", "synthetic closing row"),
  ];
  return { rows, marker, toolId };
}

/** One heavy tool row's result text: a marker-prefixed JSON record padded to exactly `toolBytes` chars. */
export function heavyToolText(index, toolIndex, toolBytes) {
  const prefix = `HEAVY_TOOL_${index}_${toolIndex}_SYNTHETIC {"session":${index},"row":${toolIndex},"kind":"heavy-tool","padding":"`;
  const suffix = `"}`;
  assert.ok(toolBytes >= prefix.length + suffix.length, "toolBytes too small for the structured heavy payload");
  return prefix + "x".repeat(toolBytes - prefix.length - suffix.length) + suffix;
}

/**
 * One heavy session: framing rows plus `toolRows` real structured tool
 * results, each carrying exactly `toolBytes` of tool-result text
 * (<=64 KiB, so the bounded switch read returns it uncapped). The
 * session marker sits in the last row and in the closing row after the
 * tools, so both a direct visible-text check and the tool-row+nearby
 * fallback can verify the revisit. `expectedToolDigests` pins every
 * tool row's id, text length, marker, and SHA-256 for host verification.
 */
export function heavySessionRows(index, { toolRows: toolRowCount, toolBytes }) {
  const marker = `HEAVY_MARKER_${index}_SYNTHETIC`;
  const rows = [];
  const expectedToolDigests = [];
  rows.push(row(`heavy-${index}-intro`, "user", `synthetic heavy session ${index}`));
  rows.push(row(`heavy-${index}-kickoff`, "assistant", "running the synthetic heavy tools now"));
  for (let i = 0; i < toolRowCount; i += 1) {
    const rowId = `heavy-${index}-tool-${i}`;
    const text = heavyToolText(index, i, toolBytes);
    rows.push(toolRow(rowId, "Read", `heavy-${index}-call-${i}`,
      { path: `synthetic-heavy-${index}-${i}.txt` },
      { content: [{ type: "text", text }] }));
    expectedToolDigests.push({
      rowId,
      marker: `HEAVY_TOOL_${index}_${i}_SYNTHETIC`,
      textLength: text.length,
      sha256: sha256Text(text),
    });
  }
  rows.push(row(`heavy-${index}-done`, "assistant", `${marker} synthetic heavy tools finished`));
  rows.push(row(`heavy-${index}-thanks`, "user", "thanks, synthetic heavy follow-up"));
  rows.push(row(`heavy-${index}-last`, "assistant", `${marker} synthetic heavy closing row`));
  return {
    rows,
    marker,
    nearbyText: "synthetic heavy tools finished",
    lastToolRowId: `heavy-${index}-tool-${toolRowCount - 1}`,
    expectedToolDigests,
    estimatedStringBytes: rows.reduce((sum, r) => sum + estimateStringBytes(r), 0),
  };
}

/**
 * Map a raw `getRendererWorkingSet` result to the report sample shape.
 * Pure. The requested-session membership scalars
 * (`requestedSessionIncludes` / `requestedSessionEstimatedBytes`, the
 * cache entry for the session passed as the probe id) are mapped
 * verbatim — `null` when no probe was given or an older renderer does
 * not expose them — and are asserted by the large journey. Any other
 * cache estimated-bytes scalar is passed through as
 * `cacheEstimatedBytes` for evidence only.
 */
export function summarizeWorkingSet(value) {
  assert.ok(value && typeof value === "object", "working-set probe returned null (gate not effective)");
  const cache = value.sessionTranscriptCache ?? null;
  const estimatedKeys = ["estimatedBytes", "sessionEstimatedBytes", "estimatedByteSize", "cacheEstimatedBytes", "estimatedSizeBytes", "bytes"];
  let cacheEstimatedBytes = null;
  let cacheEstimatedBytesField = null;
  if (cache && typeof cache === "object") {
    for (const key of estimatedKeys) {
      const candidate = cache[key];
      if (Number.isInteger(candidate) && candidate >= 0) {
        cacheEstimatedBytes = candidate;
        cacheEstimatedBytesField = `sessionTranscriptCache.${key}`;
        break;
      }
    }
  }
  if (cacheEstimatedBytes === null) {
    for (const key of ["sessionTranscriptCacheEstimatedBytes", "cacheEstimatedBytes"]) {
      const candidate = value[key];
      if (Number.isInteger(candidate) && candidate >= 0) {
        cacheEstimatedBytes = candidate;
        cacheEstimatedBytesField = key;
        break;
      }
    }
  }
  return {
    activeSessionMatches: value.activeSessionMatches ?? null,
    activeMessages: value.activeMessages,
    cacheEntries: cache?.entries ?? null,
    cacheRows: cache?.rows ?? null,
    cacheIncludesActive: cache?.includesActiveSession ?? null,
    requestedSessionIncludes: cache?.requestedSessionIncludes ?? null,
    requestedSessionEstimatedBytes: cache?.requestedSessionEstimatedBytes ?? null,
    cacheEstimatedBytes,
    cacheEstimatedBytesField,
    retainedPanes: value.retainedPanes,
    retainedRows: value.retainedTranscriptRows,
    retainedRowsExcludingActive: value.retainedTranscriptRowsExcludingActive,
    subagentHistoryEntries: value.subagentHistory?.entries ?? null,
  };
}

/**
 * Label a sample taken with a candidate probe id. Exactly two
 * membership facts exist and are never conflated:
 * `cacheIncludesActive` refers to the ACTIVE session, while
 * `requestedSessionIncludes` / `requestedSessionEstimatedBytes`
 * refer to the probed candidate itself — that pair is the exact
 * per-candidate identity proof. `candidateResident` mirrors the
 * requested-session scalar (`null` only when no probe was given or
 * the renderer predates the seam).
 */
export function summarizeCandidateWorkingSet(value, candidateSessionId) {
  const sample = summarizeWorkingSet(value);
  return {
    ...sample,
    requestedSessionId: candidateSessionId,
    sampleRole: "candidate",
    cacheIncludesActiveMeaning: "refers to the active session, not the requested candidate",
    candidateResident: sample.requestedSessionIncludes,
  };
}

/**
 * Exact identity proof (pre-revisit): the probed session is absent
 * from the transcript cache — `requestedSessionIncludes === false`
 * and no estimated bytes reported for it. Fails closed: a missing
 * seam (`null`) does not satisfy either check.
 */
export function assertRequestedSessionAbsent(sample, label = "candidate") {
  assert.equal(sample.requestedSessionIncludes, false,
    `${label}: requested session must be absent from the transcript cache (requestedSessionIncludes)`);
  assert.equal(sample.requestedSessionEstimatedBytes, null,
    `${label}: absent requested session must report null estimated bytes (requestedSessionEstimatedBytes)`);
  return sample;
}

/** Exact identity proof (post-revisit): the probed session is resident again with a numeric estimate. */
export function assertRequestedSessionResident(sample, label = "revisit") {
  assert.equal(sample.requestedSessionIncludes, true,
    `${label}: requested session must be resident in the transcript cache (requestedSessionIncludes)`);
  assert.ok(Number.isInteger(sample.requestedSessionEstimatedBytes) && sample.requestedSessionEstimatedBytes >= 0,
    `${label}: resident requested session must report non-negative estimated bytes (got ${sample.requestedSessionEstimatedBytes})`);
  return sample;
}

/** Caps and meaningful-nonzero invariants for every stable sample. */
export function assertWorkingSetCaps(sample) {
  // The active session is loaded, cached, and retained, within caps.
  assert.ok(Number.isInteger(sample.cacheEntries), "cache entries must be an integer count");
  assert.ok(sample.cacheEntries >= 1 && sample.cacheEntries <= CACHE_ENTRY_CAP,
    `cache entries ${sample.cacheEntries} outside 1..${CACHE_ENTRY_CAP}`);
  assert.ok(Number.isInteger(sample.cacheRows) && sample.cacheRows >= 1, "cache rows must be a positive count");
  assert.ok(Number.isInteger(sample.retainedPanes), "retained panes must be an integer count");
  assert.ok(sample.retainedPanes >= 1 && sample.retainedPanes <= RETAINED_PANE_CAP,
    `retained panes ${sample.retainedPanes} outside 1..${RETAINED_PANE_CAP}`);
  assert.ok(Number.isInteger(sample.retainedRows) && sample.retainedRows >= 1, "retained rows must be a positive count");
  assert.ok(Number.isInteger(sample.activeMessages) && sample.activeMessages >= 1, "active messages must be a positive count");
  return sample;
}

/**
 * Count-cap-only LRU simulation over an exact visit order
 * (`[{sessionId, rows}]`): the cache holds the most recent `cap`
 * entries. Comparing observed cache rows against this prediction is
 * how byte eviction (which removes entries the count cap would keep)
 * becomes observable through the existing aggregate scalars.
 */
export function expectedCacheAfterVisits(visits, cap = CACHE_ENTRY_CAP) {
  const entries = new Map();
  for (const visit of visits) {
    entries.delete(visit.sessionId);
    entries.set(visit.sessionId, visit.rows);
    while (entries.size > cap) {
      entries.delete(entries.keys().next().value);
    }
  }
  return {
    entries: entries.size,
    rows: [...entries.values()].reduce((sum, n) => sum + n, 0),
    sessionIds: [...entries.keys()],
  };
}

/**
 * Byte-eviction accounting for the end of the heavy sweep. The plan
 * guarantees total heavy bytes > cap + one whole heavy session (see
 * `planLargeJourney`), so after the last heavy visit at least one
 * whole heavy entry must be absent: observed cache rows must be at
 * most the count-cap-only prediction minus one heavy session's rows.
 * This aggregate check proves at least one whole heavy entry is gone;
 * WHICH entry (the first heavy session) is proven exactly in the
 * journey via the requested-session probe
 * (`requestedSessionIncludes` / `requestedSessionEstimatedBytes`).
 * The active (last) heavy session is protected, so observed rows
 * still cover it.
 */
export function assertByteEvictionAccounting({ observedCacheRows, expectedCacheRowsCountCapOnly, firstHeavyRows, activeHeavyRows }) {
  for (const [name, n] of Object.entries({ observedCacheRows, expectedCacheRowsCountCapOnly, firstHeavyRows, activeHeavyRows })) {
    assert.ok(Number.isInteger(n) && n >= 0, `${name} must be a non-negative integer (got ${n})`);
  }
  assert.ok(observedCacheRows >= activeHeavyRows,
    `active heavy session must stay resident: observed cache rows ${observedCacheRows} < active rows ${activeHeavyRows}`);
  assert.ok(observedCacheRows <= expectedCacheRowsCountCapOnly - firstHeavyRows,
    `at least one whole heavy entry must be byte-evicted: observed cache rows ${observedCacheRows} exceeds ` +
    `count-cap-only expectation ${expectedCacheRowsCountCapOnly} minus one heavy session's rows ${firstHeavyRows} (aggregate corroboration; exact identity is proven via the requested-session probe)`);
  return { observedCacheRows, expectedCacheRowsCountCapOnly, firstHeavyRows, activeHeavyRows };
}

/**
 * Pure tool-payload text collector for one UiMessage. Self-contained
 * (no module-scope references) so the renderer evaluate in
 * `verifyToolPayloadViaHost` can inject this exact source and Node-side
 * tests exercise the identical code. Normalization shapes handled, in
 * precedence order: a raw string result; an envelope's `content` text
 * blocks (joined with "\n", mirroring `envelopeText` in
 * tool-presentation; `details` is deliberately NOT preferred here —
 * the seeded payload lives in the content blocks); a bare block array;
 * nested `text` leaves as a last resort; and finally the message's own
 * string `content` when the result is absent/empty (mirroring
 * `toolResultPayload`). Both `toolResult` and `tool_result` keys work.
 */
export function collectToolResultText(message) {
  const textsOfBlocks = (blocks) => {
    const parts = [];
    for (const block of blocks) {
      if (block && typeof block === "object" && !Array.isArray(block) && block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return parts.length > 0 ? parts.join("\n") : null;
  };
  const collectTextLeaves = (value, out) => {
    if (Array.isArray(value)) { for (const item of value) collectTextLeaves(item, out); return; }
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "text" && typeof item === "string") out.push(item);
        else collectTextLeaves(item, out);
      }
    }
  };
  if (!message || typeof message !== "object") return "";
  const raw = message.toolResult ?? message.tool_result;
  if (typeof raw === "string" && raw !== "") return raw;
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw)) {
      const fromBlocks = textsOfBlocks(raw);
      if (fromBlocks !== null) return fromBlocks;
    } else {
      if (Array.isArray(raw.content)) {
        const fromContent = textsOfBlocks(raw.content);
        if (fromContent !== null) return fromContent;
      }
      const leaves = [];
      collectTextLeaves(raw, leaves);
      if (leaves.length > 0) return leaves.join("\n");
    }
  }
  return typeof message.content === "string" ? message.content : "";
}

/**
 * Pure bounded-read summarizer: per expected tool row, collect the
 * returned message's tool text and report length + SHA-256 + marker
 * presence. Wrong-session or corrupted payloads surface here as digest
 * mismatches under `assertToolDigestsMatch`.
 */
export function summarizeToolPayload(messages, expectedDigests) {
  const list = Array.isArray(messages) ? messages : [];
  const byId = new Map(list.map((m) => [m?.id, m]));
  return {
    rows: list.length,
    toolRows: expectedDigests.map((want) => {
      const message = byId.get(want.rowId) ?? null;
      const text = message ? collectToolResultText(message) : "";
      return {
        rowId: want.rowId,
        present: message !== null,
        textLength: text.length,
        sha256: sha256Text(text),
        markerPresent: text.includes(want.marker),
      };
    }),
  };
}

/**
 * Preflight for the renderer-side digest: `crypto.subtle.digest` must
 * exist (secure context). Fails with a named, actionable message
 * instead of an opaque TypeError deep inside the evaluate. The
 * renderer evaluate performs the same check inline before digesting.
 */
export function assertSubtleDigestAvailable(candidate) {
  assert.equal(
    typeof candidate?.subtle?.digest,
    "function",
    "crypto.subtle.digest is unavailable; bounded tool-payload digest verification needs SubtleCrypto (secure context) in the renderer",
  );
  return true;
}

/** Compare renderer-computed host-read digests against the seeded expectations. */
export function assertToolDigestsMatch(expected, actual) {
  const byRowId = new Map((actual ?? []).map((entry) => [entry.rowId, entry]));
  for (const want of expected) {
    const got = byRowId.get(want.rowId);
    assert.ok(got && got.present !== false, `host read missing tool row ${want.rowId}`);
    assert.equal(got.textLength, want.textLength, `${want.rowId}: host tool text length`);
    assert.equal(got.sha256, want.sha256, `${want.rowId}: host tool text sha256`);
    assert.equal(got.markerPresent, true, `${want.rowId}: host tool text marker`);
  }
  return true;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }

  const { assertDesktopBuild, repositoryRoot } = await import("./e2e/boot.mjs");
  const root = repositoryRoot();
  const hostBinaryName = process.platform === "win32" ? "pi-desktop-host-core.exe" : "pi-desktop-host-core";
  const releaseHost = join(root, "target", "release", hostBinaryName);
  // Fail early: this probe measures the Release host, never a stale debug one.
  if (!existsSync(releaseHost)) {
    console.error(`BLOCKER: Release host missing at ${releaseHost}; refusing to substitute another binary.`);
    process.exit(2);
  }
  process.env.PI_DESKTOP_HOST_BIN = releaseHost;

  const {
    createDesktopDriver, createTaskflowWorkspace,
    requireRunnableTree, seedSession, startModelFixture,
  } = await import("./e2e/taskflow-harness.mjs");

  const tree = requireRunnableTree(root);
  const build = assertDesktopBuild(root);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const mtimeIso = (path) => statSync(path).mtime.toISOString();

  const paths = createTaskflowWorkspace("renderer-retention", false);
  const lifecycle = new HarnessLifecycle({
    ownedDir: paths.tempRoot,
    keep: opts.keep,
    label: "renderer-retention",
  });
  lifecycle.installSignalHandlers();

  let model = null;
  let driver = null;
  const largePlan = opts.skipLarge ? null : planLargeJourney(opts);
  const report = {
    head,
    build: {
      mainPath: build.mainPath,
      mainMtime: mtimeIso(build.mainPath),
      rendererPath: build.rendererPath,
      rendererMtime: mtimeIso(build.rendererPath),
      hostBinary: tree.hostBinary,
      hostMtime: mtimeIso(tree.hostBinary),
      electronBinary: tree.electronBinary,
      electronMtime: mtimeIso(tree.electronBinary),
    },
    sessions: opts.sessions,
    rowsPerSession: opts.rowsPerSession,
    caps: { cacheEntries: CACHE_ENTRY_CAP, retainedPanes: RETAINED_PANE_CAP },
    retention: [],
    toolPayload: {},
    largePayload: largePlan
      ? { plan: largePlan, sessions: [], visits: [] }
      : { skipped: true },
    serializedBytesNote:
      "JSON.stringify(sessionGet result data) byte length measured in the renderer; serialized result sizes, not IPC/wire transfer bytes",
    heapNote: "performance.memory.usedJSHeapSize via renderer evaluate (driver exposes no raw CDP send); GC-noisy, directional only",
    heap: {},
  };
  let gateSet = false;

  async function heapSample(label) {
    report.heap[label] = await driver.evaluate(
      `(() => performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null)()`,
    );
  }

  async function workingSetRaw(sessionId) {
    if (!gateSet) { await driver.evaluate(`(() => { window.__PI_WORKING_SET__ = 1; return true; })()`); gateSet = true; }
    return driver.evaluate(`window.__PI_DESKTOP__.getRendererWorkingSet(${JSON.stringify(sessionId)})`);
  }

  async function workingSetSample(sessionId) {
    const sample = assertWorkingSetCaps(summarizeWorkingSet(await workingSetRaw(sessionId)));
    return sample;
  }

  /**
   * Diagnostics for a non-active candidate: aggregate entries/rows are
   * meaningful (and cap-checked), `activeSessionMatches` must be false,
   * `cacheIncludesActive` keeps referring to the active session and is
   * never candidate evidence, while the requested-session fields ARE
   * candidate evidence and are asserted exactly by callers (see the
   * module header).
   */
  async function candidateWorkingSetSample(candidateSessionId) {
    const sample = assertWorkingSetCaps(summarizeCandidateWorkingSet(await workingSetRaw(candidateSessionId), candidateSessionId));
    assert.equal(sample.activeSessionMatches, false, "candidate sample: requested session is not the active one");
    assert.equal(sample.cacheIncludesActive, true, "candidate sample: active session is cached (not candidate evidence)");
    return sample;
  }

  async function visitAndVerify(sessionId, marker, label, { rowId = null, nearbyText = null, expectedActiveRows } = {}) {
    await driver.selectSession(sessionId);
    // Scope every rendered check to the *visible* transcript pane: retained
    // panes from earlier sessions stay mounted hidden, so a document-wide
    // or first-match query could answer for the wrong session.
    const probe = () => driver.evaluate(`(() => {
    const panes = [...document.querySelectorAll('[data-scroll-owner="transcript"]')];
    const visible = panes.find((el) => el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) ?? null;
    const text = visible?.textContent ?? "";
    return {
      visiblePaneFound: visible !== null,
      visiblePaneCount: panes.length,
      markerInTranscript: visible !== null && text.includes(${JSON.stringify(marker)}),
      rowPresent: visible !== null && ${JSON.stringify(rowId)} ? visible.querySelector('[data-message-id="${rowId ?? ""}"]') !== null : false,
      nearbyPresent: visible !== null && ${JSON.stringify(nearbyText)} ? text.includes(${JSON.stringify(nearbyText ?? "")}) : false,
    };
  })()`);
    // A collapsed tool card need not mount its result body text, so tool
    // sessions verify via the rendered tool row + its neighbouring row text
    // inside the visible pane; `markerInTranscript` is still reported
    // honestly either way.
    await waitFor(async () => {
      const seen = await probe();
      return seen.visiblePaneFound && (seen.markerInTranscript || (seen.rowPresent && seen.nearbyPresent));
    }, 30_000, `${label}: marker/row rendered in visible pane after selectSession`);
    const seen = await probe();
    const sample = await workingSetSample(sessionId);
    assert.equal(sample.activeSessionMatches, true, `${label}: active session is the selected one`);
    assert.equal(sample.activeMessages, expectedActiveRows, `${label}: active rows are the seeded rows`);
    assert.equal(sample.cacheIncludesActive, true, `${label}: cache includes the active session`);
    assert.ok(sample.cacheRows >= expectedActiveRows, `${label}: cache rows cover the active rows`);
    assert.ok(sample.retainedRows >= expectedActiveRows, `${label}: retained rows cover the active rows`);
    return { ...sample, visiblePaneFound: seen.visiblePaneFound, markerInTranscript: seen.markerInTranscript, toolRowPresent: seen.rowPresent };
  }

  /** Serialized sizes computed inside the renderer; only scalars cross CDP back. */
  async function measureSerialized(sessionId) {
    return driver.evaluate(`(async () => {
    const measure = async (params) => {
      const r = await window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionGet, params);
      if (!r.ok) throw new Error(r.error.message);
      const session = r.data?.session ?? null;
      return {
        bytes: new TextEncoder().encode(JSON.stringify(r.data)).length,
        rows: Array.isArray(session?.messages) ? session.messages.length : null,
      };
    };
    return {
      full: await measure({ id: ${JSON.stringify(sessionId)} }),
      bounded: await measure({ id: ${JSON.stringify(sessionId)}, ...${JSON.stringify(BOUNDED_READ)} }),
    };
  })()`);
  }

  /**
   * Bounded host read of one heavy session (the exact BOUNDED_READ
   * parameters the switch path uses), verified inside the renderer:
   * for each expected tool row, collect the returned tool text with
   * the shared pure `collectToolResultText` and return only length +
   * SHA-256 + marker presence scalars (never the payload over CDP).
   * Runs AFTER the revisit, so it cannot warm anything the revisit
   * depended on. Fidelity limitation: this proves the host serves the
   * exact seeded texts under the switch parameters and that the
   * revisited session rendered its last tool row; it does not inspect
   * the renderer's cached UiMessage array directly (no such scalar
   * diagnostic exists).
   */
  async function verifyToolPayloadViaHost(sessionId, expectedDigests) {
    return driver.evaluate(`(async () => {
    if (typeof crypto === "undefined" || !crypto.subtle || typeof crypto.subtle.digest !== "function") {
      throw new Error("crypto.subtle.digest is unavailable in the renderer; bounded tool-payload digest verification needs SubtleCrypto (secure context)");
    }
    const collectToolResultText = ${collectToolResultText.toString()};
    const expected = ${JSON.stringify(expectedDigests)};
    const boundedRead = ${JSON.stringify(BOUNDED_READ)};
    const r = await window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionGet, { id: ${JSON.stringify(sessionId)}, ...boundedRead });
    if (!r.ok) throw new Error(r.error.message);
    const messages = Array.isArray(r.data?.session?.messages) ? r.data.session.messages : [];
    const byId = new Map(messages.map((m) => [m.id, m]));
    const toolRows = [];
    for (const want of expected) {
      const message = byId.get(want.rowId) ?? null;
      const text = message ? collectToolResultText(message) : "";
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      toolRows.push({
        rowId: want.rowId,
        present: message !== null,
        textLength: text.length,
        sha256: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
        markerPresent: text.includes(want.marker),
      });
    }
    return {
      rows: messages.length,
      boundedSerializedBytes: new TextEncoder().encode(JSON.stringify(r.data)).length,
      readParams: boundedRead,
      toolRows,
    };
  })()`);
  }

  // Bound for awaiting one in-flight seed during lifecycle cleanup. A
  // seed that outlives it fails the step, so the lifecycle retains the
  // directory instead of deleting it under a possibly-live seed host.
  const SEED_CLEANUP_TIMEOUT_MS = 60_000;

  /**
   * Seed one session while tracking the in-flight promise in the shared
   * lifecycle: a signal landing mid-seed makes cleanup await this seed
   * (whose own finally stops its host) before the owned tree is removed.
   * The assert and the `seedSession` call happen in the same synchronous
   * turn — the host child spawns synchronously inside `host.start()` —
   * and the step is registered before the first `await`, so cleanup can
   * never begin between launch and registration.
   */
  async function seedTracked(args) {
    lifecycle.assertCanLaunch("seed host");
    const pendingSeed = seedSession(args);
    const abort = new AbortController();
    const unregister = lifecycle.addStep(async () => {
      try {
        const settled = await Promise.race([
          pendingSeed.then(() => "settled", () => "settled"),
          delay(SEED_CLEANUP_TIMEOUT_MS, undefined, { signal: abort.signal }).then(() => "timeout", () => "aborted"),
        ]);
        if (settled === "timeout") {
          throw new Error(
            `seed host did not finish within ${SEED_CLEANUP_TIMEOUT_MS}ms; retaining the directory rather than deleting it under a live host`,
          );
        }
      } finally {
        abort.abort();
      }
    }, "seed host");
    try {
      return await pendingSeed;
    } finally {
      unregister();
    }
  }

  let primaryFailed = false;
  try {
    model = await startModelFixture({ answer: "synthetic fixture reply" });
    lifecycle.addStep(async () => { await model.close(); }, "model fixture");
    const responses = [];
    // Exact visit order for the count-cap-only cache simulation. Every
    // `visitAndVerify` below appends here in the same order it visits.
    const visitOrder = [];

    for (let i = 0; i < opts.sessions; i += 1) {
      const { rows } = retentionRows(i, opts.rowsPerSession);
      const seeded = await seedTracked({
        hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
        modelBaseUrl: model.baseUrl, title: `Retention synthetic ${i}`, rows,
      });
      responses.push({ index: i, sessionId: seeded.sessionId });
    }
    const toolIds = {};
    for (const kind of ["small", "large"]) {
      const target = kind === "large" ? LARGE_TOOL_BYTES : SMALL_TOOL_BYTES;
      const { rows, marker } = toolSessionRows(kind, target);
      const seeded = await seedTracked({
        hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
        modelBaseUrl: model.baseUrl, title: `Tool payload synthetic ${kind}`, rows,
      });
      toolIds[kind] = { sessionId: seeded.sessionId, marker, seededRows: rows.length, targetBytes: target };
    }

    const heavyIds = [];
    if (largePlan) {
      for (let i = 0; i < largePlan.sessions; i += 1) {
        const built = heavySessionRows(i, { toolRows: opts.largeToolRows, toolBytes: opts.largeToolBytes });
        const seeded = await seedTracked({
          hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
          modelBaseUrl: model.baseUrl, title: `Heavy payload synthetic ${i}`, rows: built.rows,
        });
        heavyIds.push({
          index: i,
          sessionId: seeded.sessionId,
          seededRows: built.rows.length,
          marker: built.marker,
          nearbyText: built.nearbyText,
          lastToolRowId: built.lastToolRowId,
          expectedToolDigests: built.expectedToolDigests,
          estimatedStringBytes: built.estimatedStringBytes,
          nativeTranscriptBytes: seeded.verified?.nativeTranscriptBytes ?? null,
        });
      }
    }

    driver = await createDesktopDriver({ tree, paths, windowKey: "RETENTION" });
    // LIFO: the gate-clear step (registered last) runs before driver stop,
    // and both are awaited before the lifecycle removes the owned tree.
    lifecycle.addStep(async () => { await driver.stop(); }, "desktop driver");
    lifecycle.addStep(async () => {
      if (gateSet) await driver.evaluate(`(() => { delete window.__PI_WORKING_SET__; return true; })()`);
    }, "clear working-set gate");
    lifecycle.assertCanLaunch("desktop");
    await driver.launch();
    await heapSample("afterLaunch");

    for (const { index, sessionId } of responses) {
      const { marker } = retentionRows(index, opts.rowsPerSession);
      const sample = await visitAndVerify(sessionId, marker, `retention[${index}]`, { expectedActiveRows: opts.rowsPerSession });
      assert.equal(sample.cacheEntries, Math.min(index + 1, CACHE_ENTRY_CAP),
        `retention[${index}]: cache entries track visits up to the cap`);
      report.retention.push({ visited: index + 1, sessionIndex: index, ...sample });
      visitOrder.push({ sessionId, rows: opts.rowsPerSession });
    }
    // The default sweep (min 22 visits) must actually reach both caps.
    assert.equal(Math.max(...report.retention.map((entry) => entry.cacheEntries)), CACHE_ENTRY_CAP,
      "sweep must reach the cache-entry cap");
    assert.equal(Math.max(...report.retention.map((entry) => entry.retainedPanes)), RETAINED_PANE_CAP,
      "sweep must reach the retained-pane cap");
    await heapSample("afterRetentionSweep");

    // Revisit the first session: is it still cached, re-rendered, active?
    const revisit = await visitAndVerify(responses[0].sessionId, retentionRows(0, opts.rowsPerSession).marker, "retention revisit", { expectedActiveRows: opts.rowsPerSession });
    report.revisit = { sessionIndex: 0, ...revisit };
    visitOrder.push({ sessionId: responses[0].sessionId, rows: opts.rowsPerSession });
    await heapSample("afterRevisit");

    for (const kind of ["small", "large"]) {
      const info = toolIds[kind];
      assert.equal(info.seededRows, 6);
      const sample = await visitAndVerify(info.sessionId, info.marker, `tool-${kind}`, { rowId: `tool-${kind}-2`, nearbyText: "synthetic tool finished", expectedActiveRows: info.seededRows });
      assert.ok(sample.toolRowPresent || sample.markerInTranscript, `tool-${kind}: tool row rendered in visible pane`);
      const measured = await measureSerialized(info.sessionId);
      report.toolPayload[kind] = {
        sessionId: info.sessionId, seededRows: info.seededRows, targetToolResultBytes: info.targetBytes,
        renderedMarker: sample.markerInTranscript, ...sample, ...measured,
      };
      visitOrder.push({ sessionId: info.sessionId, rows: info.seededRows });
    }
    await heapSample("afterToolSessions");

    const small = report.toolPayload.small;
    const large = report.toolPayload.large;
    assert.equal(large.full.rows, small.full.rows, "tool sessions must have identical row counts");
    const payloadDiff = LARGE_TOOL_BYTES - SMALL_TOOL_BYTES;
    const fullDelta = large.full.bytes - small.full.bytes;
    assert.ok(Math.abs(fullDelta - payloadDiff) <= ENVELOPE_TOLERANCE_BYTES,
      `full serialized delta ${fullDelta} must match the payload difference ${payloadDiff} within envelope tolerance`);
    assert.ok(large.bounded.bytes < large.full.bytes, "bounded main read must serialize fewer bytes than the full read for the large session");
    const boundedDelta = large.bounded.bytes - small.bounded.bytes;
    assert.ok(large.bounded.bytes <= BOUNDED_READ.contentLimit + ENVELOPE_TOLERANCE_BYTES,
      `bounded large serialized size ${large.bounded.bytes} must stay within contentLimit + envelope tolerance`);
    assert.ok(boundedDelta >= 0 && boundedDelta <= BOUNDED_READ.contentLimit + ENVELOPE_TOLERANCE_BYTES,
      `bounded serialized delta ${boundedDelta} must stay within contentLimit + envelope tolerance`);
    assert.ok(boundedDelta >= BOUNDED_READ.contentLimit - SMALL_TOOL_BYTES - ENVELOPE_TOLERANCE_BYTES,
      `bounded serialized delta ${boundedDelta} must still carry roughly the contentLimit-capped payload`);
    assert.equal(report.revisit.activeSessionMatches, true);

    if (largePlan) {
      for (const heavy of heavyIds) {
        report.largePayload.sessions.push({
          index: heavy.index,
          sessionId: heavy.sessionId,
          seededRows: heavy.seededRows,
          estimatedStringBytes: heavy.estimatedStringBytes,
          nativeTranscriptBytes: heavy.nativeTranscriptBytes,
        });
        const sample = await visitAndVerify(heavy.sessionId, heavy.marker, `large[${heavy.index}]`, {
          rowId: heavy.lastToolRowId, nearbyText: heavy.nearbyText, expectedActiveRows: heavy.seededRows,
        });
        report.largePayload.visits.push({ visited: heavy.index + 1, sessionIndex: heavy.index, ...sample });
        visitOrder.push({ sessionId: heavy.sessionId, rows: heavy.seededRows });
      }
      await heapSample("afterLargeSweep");

      const firstHeavy = heavyIds[0];
      const lastHeavy = heavyIds[heavyIds.length - 1];
      // Exact identity evidence: with the last heavy active, probe the
      // first heavy by id. `requestedSessionIncludes === false` (and
      // null requested bytes) proves THIS session is absent — not just
      // some equal-size entry. Corroboration: aggregate entries/rows
      // still sit within the count cap, and observed rows fall short of
      // the count-cap-only simulation by at least one heavy session.
      const candidate = await candidateWorkingSetSample(firstHeavy.sessionId);
      const expectedCountCapOnly = expectedCacheAfterVisits(visitOrder, CACHE_ENTRY_CAP);
      assert.ok(candidate.cacheEntries <= expectedCountCapOnly.entries,
        `large eviction: cache entries ${candidate.cacheEntries} must not exceed count-cap-only entries ${expectedCountCapOnly.entries}`);
      const accounting = assertByteEvictionAccounting({
        observedCacheRows: candidate.cacheRows,
        expectedCacheRowsCountCapOnly: expectedCountCapOnly.rows,
        firstHeavyRows: firstHeavy.seededRows,
        activeHeavyRows: lastHeavy.seededRows,
      });
      assertRequestedSessionAbsent(candidate, "large eviction first-heavy");
      report.largePayload.eviction = {
        candidateSample: candidate,
        expectedCountCapOnly,
        accounting,
        note: "exact identity via requestedSessionIncludes/requestedSessionEstimatedBytes for the probed first heavy session; includesActiveSession remains active-scoped and is not used as candidate evidence; aggregate row accounting corroborates",
      };

      // Revisit first: switch back to the first heavy session through
      // the real bounded switch read. The target tool row itself must
      // render in the visible pane — a framing-marker match alone is
      // not accepted as proof the payload row came back.
      const heavyRevisit = await visitAndVerify(firstHeavy.sessionId, firstHeavy.marker, "large revisit", {
        rowId: firstHeavy.lastToolRowId, nearbyText: firstHeavy.nearbyText, expectedActiveRows: firstHeavy.seededRows,
      });
      assert.equal(heavyRevisit.toolRowPresent, true,
        "large revisit: last tool row rendered in visible pane after switch (framing marker alone is insufficient)");
      assertRequestedSessionResident(heavyRevisit, "large revisit first-heavy");
      visitOrder.push({ sessionId: firstHeavy.sessionId, rows: firstHeavy.seededRows });
      report.largePayload.revisit = { sessionIndex: firstHeavy.index, ...heavyRevisit };

      // Only now, after the revisit, verify the durable payloads under
      // the exact BOUNDED_READ parameters the switch used. Running this
      // earlier (or as a full read) would not prove the bounded reload
      // and could warm host-side state the revisit relied on.
      const boundedFirstHeavy = await verifyToolPayloadViaHost(firstHeavy.sessionId, firstHeavy.expectedToolDigests);
      assert.deepEqual(boundedFirstHeavy.readParams, BOUNDED_READ, "large revisit: bounded read used the switch parameters");
      assert.equal(boundedFirstHeavy.rows, firstHeavy.seededRows, "large revisit: bounded read returns every seeded row (within one page)");
      assertToolDigestsMatch(firstHeavy.expectedToolDigests, boundedFirstHeavy.toolRows);
      report.largePayload.boundedHostFirstHeavy = boundedFirstHeavy;
      await heapSample("afterLargeRevisit");
    }

    console.log(JSON.stringify(report, null, 2));
    console.log(`PASS renderer retention: sweep rendered+sampled, caps reached, revisit active, tool serialized sizes measured${largePlan ? ", large-payload byte eviction + durable revisit verified" : " (large journey skipped)"}`);
  } catch (error) {
    primaryFailed = true;
    console.error(`FAIL renderer retention: ${error?.stack ?? error}`);
    console.error(JSON.stringify({ partialReport: report }, null, 2));
    process.exitCode = 1;
  }

  // Normal and failure paths both funnel through the shared lifecycle:
  // registered steps are awaited (child closed) before the owned tree is
  // removed; failures are printed, retain the tree, and set exit 1 via
  // noteCleanupOutcome without masking a primary failure.
  const outcome = await lifecycle.cleanup(primaryFailed ? "failure" : "normal exit");
  lifecycle.removeSignalHandlers();
  noteCleanupOutcome(outcome, { label: "renderer-retention" });
}

const isMainModule = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && pathToFileURL(resolve(entry)).href === import.meta.url;
})();

if (isMainModule) {
  await main();
}
