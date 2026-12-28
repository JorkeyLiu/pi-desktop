// Test-only session seeding responsibility for the e2e harnesses: bounded
// import planning, prefix+append driving, and bounded post-seed verification.
// Extracted from taskflow-harness.mjs so that shared harness keeps only the
// provider/settings/workspace wiring of `seedSession` plus a thin call here.
// The raw UiMessage rows pass through untouched; metadata assembly and
// normalization remain owned by the Rust host -- this module never copies them.
import assert from "node:assert/strict";
import { measureSessionPersistedBytes } from "./heavy-session-persisted-bytes.mjs";

/**
 * Seed-request budget for `session.import` (test harness only).
 *
 * The host rejects any single NDJSON request line over 64 MiB
 * (`MAX_STDIN_LINE_BYTES`, crates/host-core/src/rpc/mod.rs), and that guard
 * is never raised here. The import request is the JSON-RPC envelope around
 * `{ session, messages }`, so the planner budgets the whole line: envelope
 * allowance + serialized session + whole rows. 32 MiB keeps the existing
 * ~22 MB product tier on the original single-import branch unchanged while
 * leaving at least half the host line as margin for envelope variance.
 *
 * A payload over budget is split by whole rows only: the largest whole-row
 * prefix that fits one import, then the raw remainder appended one row at a
 * time through the existing `session.appendMessage` (no `turnId`, exactly as
 * import carries none). A single row that cannot fit never splits or
 * truncates; setup fails loudly instead.
 */
export const SEED_IMPORT_BUDGET_BYTES = 32 * 1024 * 1024;
/** Allowance for the JSON-RPC envelope + session object + id/method framing. */
export const SEED_IMPORT_OVERHEAD_ALLOWANCE_BYTES = 64 * 1024;
const SEED_RPC_ID = "seed";

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

function seedImportRequestBytes(session, rows) {
  return utf8Bytes(
    JSON.stringify({ jsonrpc: "2.0", id: SEED_RPC_ID, method: "session.import", params: { session, messages: rows } }),
  );
}

function seedAppendRequestBytes(sessionId, message) {
  return utf8Bytes(
    JSON.stringify({ jsonrpc: "2.0", id: SEED_RPC_ID, method: "session.appendMessage", params: { sessionId, message } }),
  );
}

/**
 * Pure import planner. Returns the bounded prefix count and the append
 * remainder; `importRequestBytes` is the exact serialized line size for the
 * chosen prefix (computed once per row from per-row byte lengths — never by
 * re-stringifying the whole prefix prefix-by-prefix). Throws on a single row
 * that cannot fit the budget: split only by whole messages, never truncate.
 */
export function planSeedRequest({ session, rows, budgetBytes = SEED_IMPORT_BUDGET_BYTES }) {
  if (!Array.isArray(rows)) throw new Error("planSeedRequest: rows must be an array");
  if (!Number.isInteger(budgetBytes) || budgetBytes <= 0) {
    throw new Error(`planSeedRequest: budgetBytes must be a positive integer, got ${budgetBytes}`);
  }
  const rowBytes = rows.map((message) => utf8Bytes(JSON.stringify(message)));
  const allowance = Math.min(SEED_IMPORT_OVERHEAD_ALLOWANCE_BYTES, Math.floor(budgetBytes / 4));
  const overhead = seedImportRequestBytes(session, []) + allowance;
  // Empty import body: envelope + session + "[]" already serialized above,
  // so each additional row adds its bytes plus one array comma.
  let prefixCount = 0;
  let prefixBytes = overhead;
  const singleRowBytes = (index) => overhead + rowBytes[index];
  for (let index = 0; index < rows.length; index += 1) {
    const added = rowBytes[index] + (prefixCount > 0 ? 1 : 0);
    if (prefixBytes + added > budgetBytes) break;
    prefixCount += 1;
    prefixBytes += added;
  }
  if (prefixCount < rows.length && singleRowBytes(prefixCount) > budgetBytes) {
    throw new Error(
      `seed setup FAIL: single row at index ${prefixCount} (id ${JSON.stringify(rows[prefixCount]?.id ?? null)}) ` +
        `exceeds the ${budgetBytes} byte seed budget on its own; refusing to split or truncate a message`,
    );
  }
  // Recompute the exact line for the chosen prefix once (no O(N^2) reserialize).
  const importRequestBytes = seedImportRequestBytes(session, rows.slice(0, prefixCount));
  if (importRequestBytes > budgetBytes) {
    // The allowance-based estimate was optimistic (e.g. unusual session
    // framing); shrink by whole rows until the exact line fits.
    let count = prefixCount;
    let bytes = importRequestBytes;
    while (count > 0 && bytes > budgetBytes) {
      count -= 1;
      bytes = seedImportRequestBytes(session, rows.slice(0, count));
    }
    if (count === 0 && rows.length > 0 && seedAppendRequestBytes(session?.id, rows[0]) > budgetBytes) {
      throw new Error(
        `seed setup FAIL: single row at index 0 (id ${JSON.stringify(rows[0]?.id ?? null)}) exceeds the ${budgetBytes} byte seed budget on its own; refusing to split or truncate a message`,
      );
    }
    return {
      strategy: count === rows.length ? "import-only" : "import-prefix-append",
      totalRows: rows.length,
      prefixCount: count,
      appendCount: rows.length - count,
      appendStartIndex: count,
      importRequestBytes: bytes,
      budgetBytes,
      rowBytes,
    };
  }
  return {
    strategy: prefixCount === rows.length ? "import-only" : "import-prefix-append",
    totalRows: rows.length,
    prefixCount,
    appendCount: rows.length - prefixCount,
    appendStartIndex: prefixCount,
    importRequestBytes,
    budgetBytes,
    rowBytes,
  };
}

/**
 * Drive one session's rows through the host: one bounded `session.import`
 * for the whole-row prefix, then sequential `session.appendMessage` calls
 * (awaited, in order, no `turnId`) for the remainder. The raw UiMessage
 * objects pass through untouched — the Rust owner performs the same
 * conversion for import and append; this harness never copies that mapping.
 * On failure the thrown error carries `seedDiagnostic` { sessionId,
 * rowIndex, rowId } and the sequence stops at the failing row.
 */
export async function seedSessionRows({ call, sessionId, session, rows, budgetBytes = SEED_IMPORT_BUDGET_BYTES, onProgress }) {
  const plan = planSeedRequest({ session, rows, budgetBytes });
  const prefixRows = plan.prefixCount === rows.length ? rows : rows.slice(0, plan.prefixCount);
  const imported = await call("session.import", { session, messages: prefixRows });
  assert.equal(imported.imported, true, "fixture transcript imported");
  let maxRequestBytes = plan.importRequestBytes;
  let appendedCount = 0;
  for (let index = plan.prefixCount; index < rows.length; index += 1) {
    const message = rows[index];
    maxRequestBytes = Math.max(maxRequestBytes, seedAppendRequestBytes(sessionId, message));
    try {
      await call("session.appendMessage", { sessionId, message });
    } catch (error) {
      const seedDiagnostic = { sessionId, rowIndex: index, rowId: message?.id ?? null, phase: "append" };
      const wrapped = new Error(
        `seed append failed sessionId=${sessionId} row index ${index} id=${JSON.stringify(message?.id ?? null)}: ${error?.message ?? String(error)}`,
      );
      wrapped.seedDiagnostic = seedDiagnostic;
      wrapped.cause = error;
      throw wrapped;
    }
    appendedCount += 1;
    onProgress?.({ sessionId, rowIndex: index, appendedCount, totalRows: rows.length });
  }
  return {
    strategy: plan.strategy,
    totalRows: plan.totalRows,
    prefixCount: plan.prefixCount,
    appendStartIndex: plan.appendStartIndex,
    appendCount: plan.appendCount,
    appendedCount,
    importRequestBytes: plan.importRequestBytes,
    maxRequestBytes,
    budgetBytes: plan.budgetBytes,
  };
}

/**
 * Bounded post-seed verification (test harness only): one
 * `session.get { messageLimit: 1 }` read reports the summary `messageCount`
 * without materializing the whole transcript, plus native persisted
 * byte sizes when `dataDir` is known. Never pulls a full-size
 * request/response for verification.
 */
export async function verifySeededSession({ call, dataDir, sessionId, expectedRows }) {
  const detail = await call("session.get", { id: sessionId, messageLimit: 1 });
  const summary = detail?.session ?? detail;
  const messageCount = summary?.messageCount ?? null;
  // Native persisted sizes via the one v2-aware accounting rule
  // (heavy-session-persisted-bytes.mjs). Compatibility: nativeTranscriptBytes
  // keeps its exact pre-v2 meaning (owner `<id>.jsonl` ONLY) and
  // nativeLayoutBytes is unchanged (the derived layout index, present only
  // above the host's size threshold). Post-v2 delegated child bodies live
  // in `<id>.children.gen<N>.pack` siblings the owner references via
  // child_ref lines, so the additive fields carry that split:
  // nativeSnapshotsBytes, nativeChildPackBytes (referenced packs only,
  // null when a referenced pack is missing), nativeStaleChildPackBytes
  // (unreferenced generations, never in a total), nativePersistedBytes
  // (owner + snapshots + relevant packs; null when incomplete) and
  // nativePersistedKnownBytes (sum over known components). Absent owner
  // yields nulls, never fabricated zeros.
  const persisted = measureSessionPersistedBytes(dataDir, sessionId);
  return {
    sessionId,
    messageCount,
    expectedRows: expectedRows ?? null,
    countMatches: expectedRows == null ? null : messageCount === expectedRows,
    nativeTranscriptBytes: persisted.nativeTranscriptBytes,
    nativeLayoutBytes: persisted.nativeLayoutBytes,
    nativeSnapshotsBytes: persisted.nativeSnapshotsBytes,
    nativeChildPackBytes: persisted.nativeChildPackBytes,
    nativeStaleChildPackBytes: persisted.nativeStaleChildPackBytes,
    nativePersistedBytes: persisted.nativePersistedBytes,
    nativePersistedKnownBytes: persisted.nativePersistedKnownBytes,
    verification: "session.get messageLimit=1 summary.messageCount + native persisted bytes (owner/snapshots/relevant child packs; see heavy-session-persisted-bytes.mjs)",
  };
}
