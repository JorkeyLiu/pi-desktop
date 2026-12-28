// Pure model for the task-snapshot group-cross Host RPC regression scenario
// (task-snapshot-groupcross.mjs): the converged-residue bound derived from
// the host writer's own fold trigger, sidecar-line classification, exact
// effective-state checks, latency stats, and the deliberately tiny CLI.
// No host, no filesystem, no I/O.

export const MIB = 1024 * 1024;
// Historical scale reference only: the former per-append fold stopped
// reclaiming once the sidecar's per-range tracking set passed this size
// (32 MiB). Current maintenance has no scan ceiling (fold.rs: "There is
// no scan ceiling"), so this constant names no live gate — it is the
// size the preserved baseline defect was reproduced at, and the scenario
// still seeds its live set past it so both the historical and current
// hosts exercise the same cold-start shape.
export const HISTORICAL_SCAN_CEILING_BYTES = 32 * MIB;
// Shared persistent sidecar write lock (snapshots/lock.rs
// shared_lock_path): created once beside every sidecar, never unlinked
// or renamed, carries no per-session residue. It is expected to exist
// after shutdown and is never counted as a leftover.
export const GLOBAL_SNAPSHOT_LOCK_NAME = ".snapshots.lock";
// Worker stage temps/markers (snapshots/fold/stage.rs): the preferred
// temp is `<sid>.snapshots.tmp`, made unique as
// `<sid>.snapshots.tmp.tmp<pid>-<counter>-<nanos>` (child_pack
// unique_tmp_path appends `.tmp<pid>-<counter>-<nanos>`), and each stage
// owns a marker `<temp>.stage-lock` held locked for the stage's life.
// Publish renames the temp onto the sidecar and removes the marker; a
// live worker's files exist only mid-stage.
export const STAGE_TEMP_PREFIX = ".snapshots.tmp.tmp";
export const STAGE_MARKER_SUFFIX = ".stage-lock";
// Worker-specific stage residue for one session, from a sessions-dir
// name listing: the plain preferred temp (`<sid>.snapshots.tmp`), unique
// temps (`<sid>.snapshots.tmp.tmp<pid>-<counter>-<nanos>`), and their
// `<temp>.stage-lock` markers (covered by the same unique prefix).
// The persistent global lock (GLOBAL_SNAPSHOT_LOCK_NAME) and every
// other session's files never match. Callers must only treat a
// non-empty result as a failure when no worker is live: mid-stage, a
// live worker legitimately owns its temp and marker.
export function workerStageLeftovers(names, sid) {
  if (!sid) return [];
  const plainTemp = `${sid}.snapshots.tmp`;
  const uniquePrefix = `${sid}${STAGE_TEMP_PREFIX}`;
  return (names ?? [])
    .filter((name) => name !== GLOBAL_SNAPSHOT_LOCK_NAME && (name === plainTemp || name.startsWith(uniquePrefix)))
    .sort();
}
// The writer folds only when obsolete (dead) bytes clear this floor AND
// reach half the live bytes (fold.rs: dead >= 8 MiB && dead * 2 >= live).
export const FOLD_FLOOR_BYTES = 8 * MIB;
// Durable snapshot line schema (snapshots/record.rs SNAPSHOT_SCHEMA).
export const SNAPSHOT_SCHEMA = 1;

// Converged-residue bound, derived by negating the writer trigger: after
// productive writes stop, a healthy writer is at a fixed point where its
// trigger does NOT fire, i.e. residue satisfies
//   dead < FOLD_FLOOR_BYTES  OR  dead * 2 < live.
// That is the meaningful residue for this scenario's large (~38 MiB) live set: at
// ~38 MiB live it permits just under ~19 MiB of dead bytes (the largest
// residue the writer's own hysteresis can legitimately leave), while the
// unfixed path leaves ~131 MiB. It scales with the measured live set
// instead of naming an absolute slack.
export function writerTriggerFires(liveBytes, deadBytes) {
  return deadBytes >= FOLD_FLOOR_BYTES && deadBytes * 2 >= liveBytes;
}

// Largest dead-byte count still satisfying the negated trigger.
export function maxResidueDeadBytes(liveBytes) {
  return Math.max(FOLD_FLOOR_BYTES - 1, Math.floor((liveBytes - 1) / 2));
}

// Verdict for one authoritative sidecar measurement
// ({ bytes, liveBytesTotal, deadBytesTotal, parseErrors, schemaErrors,
//    distinctPairs, expectedPairs }).
// Bounded requires: trigger residue condition, zero parse/schema errors,
// and every expected (callId, delegationId) pair still present live.
export function evaluateBound(measurement) {
  const {
    bytes, liveBytesTotal, deadBytesTotal,
    parseErrors = 0, schemaErrors = [], distinctPairs = 0, expectedPairs = 0,
  } = measurement;
  const triggerWouldFire = writerTriggerFires(liveBytesTotal, deadBytesTotal);
  const clean = parseErrors === 0 && schemaErrors.length === 0;
  const completeKeys = distinctPairs === expectedPairs;
  return {
    bounded: !triggerWouldFire && clean && completeKeys,
    sidecarBytes: bytes,
    liveBytes: liveBytesTotal,
    deadBytes: deadBytesTotal,
    maxResidueDeadBytes: maxResidueDeadBytes(liveBytesTotal),
    triggerWouldFire,
    parseErrors,
    schemaErrors,
    distinctPairs,
    expectedPairs,
    checks: { residueWithinWriterHysteresis: !triggerWouldFire, clean, completeKeys },
  };
}

// Classify one parsed sidecar line against the complete schema-1,
// single-session, known-pair contract. Returns { key } for a valid line or
// { error } describing the first contract violation. `key` is the pair
// identity the host itself indexes by: callId + delegationId.
export function classifyLine(record, sessionId, expectedPairs) {
  if (record?.schema !== SNAPSHOT_SCHEMA) return { error: `schema=${record?.schema}` };
  if (record?.sessionId !== sessionId) return { error: `sessionId=${record?.sessionId}` };
  const block = (record?.message?.blocks ?? []).find((b) => b.type === "tool_call");
  const callId = block?.callId;
  const delegationId = block?.result?.details?.delegationId;
  if (!callId || !delegationId) return { error: "missing pair identity" };
  if (record.callId !== callId || record.delegationId !== delegationId) return { error: "top-level pair mismatch" };
  const key = `${callId}\u0000${delegationId}`;
  if (expectedPairs && !expectedPairs.has(key)) return { error: `unknown pair ${callId}/${delegationId}` };
  return { key, callId, delegationId, status: block?.result?.details?.status ?? null };
}

export function pairKey(callId, delegationId) {
  return `${callId}\u0000${delegationId}`;
}

export function latencyStats(values) {
  if (!values?.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    n: sorted.length,
    min: sorted[0],
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
    mean: Math.round(values.reduce((sum, v) => sum + v, 0) / values.length),
  };
}

// Exact effective-state check over a session.get payload (or its `.session`
// wrapper). `tasks` entries must match on row id, toolCallId, and
// delegationId (exact identity), then latest status, result,
// handoffCheckpoint generation+summary, and text length+SHA-256 (16 hex of
// SHA-256). `ordinary` entries must match id, role, and exact text.
// Duplicate row ids anywhere in the presented session are a failure.
export function checkEffective(detail, { tasks = [], ordinary = [], textOf, sha16 }) {
  const session = detail?.session ?? detail ?? {};
  const rows = session.messages ?? [];
  const failures = [];
  const counts = new Map();
  for (const row of rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  for (const [id, n] of counts) if (n > 1) failures.push(`duplicate-row-id:${id}x${n}`);

  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const exp of tasks) {
    const row = byId.get(exp.id);
    if (!row) { failures.push(`${exp.id}:absent`); continue; }
    const det = row.toolResult?.details ?? {};
    if (row.toolCallId !== exp.callId) failures.push(`${exp.id}:toolCallId ${row.toolCallId}!=${exp.callId}`);
    if ((det.delegationId ?? null) !== exp.delegationId) failures.push(`${exp.id}:delegationId mismatch`);
    if ((det.status ?? null) !== exp.status) failures.push(`${exp.id}:status ${det.status}!=${exp.status}`);
    if ((det.handoffCheckpoint?.generation ?? null) !== exp.gen) failures.push(`${exp.id}:checkpointGen mismatch`);
    if ((det.handoffCheckpoint?.summary ?? null) !== exp.checkpointSummary) failures.push(`${exp.id}:checkpointSummary mismatch`);
    if ((det.result ?? null) !== exp.resultField) failures.push(`${exp.id}:resultField mismatch`);
    const text = textOf(row);
    if (text.length !== exp.textLen || sha16(text) !== exp.textSha16) failures.push(`${exp.id}:text sha/len mismatch`);
    if (exp.marker && !text.includes(exp.marker)) failures.push(`${exp.id}:marker absent`);
  }
  for (const exp of ordinary) {
    const row = byId.get(exp.id);
    if (!row) { failures.push(`${exp.id}:absent`); continue; }
    if (row.role !== exp.role) failures.push(`${exp.id}:role ${row.role}!=${exp.role}`);
    if (textOf(row) !== exp.text) failures.push(`${exp.id}:text mismatch`);
  }
  return { pass: failures.length === 0, failures, presentedRows: rows.length };
}

export const USAGE =
  "Usage: node scripts/e2e/task-snapshot-groupcross.mjs [--host-bin=<path>] [--out=<result.json>] [--keep]\n" +
  "Host binary: --host-bin, else PI_DESKTOP_HOST_BIN, else target/debug/pi-desktop-host-core (host.mjs).";

// Deliberately minimal CLI: three flags, no positionals, nothing else.
// The scenario shape is fixed; A/B comparison is done externally over the
// result JSON, so there is no --compare mode or tuning surface here.
export function parseArgs(argv) {
  const config = { hostBin: null, out: null, keep: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { config.help = true; continue; }
    if (arg === "--keep") { config.keep = true; continue; }
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (flag !== "--host-bin" && flag !== "--out") {
      throw new Error(`unsupported argument ${arg}\n${USAGE}`);
    }
    let value = eq >= 0 ? arg.slice(eq + 1) : null;
    if (value === null) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`flag ${flag} needs a value\n${USAGE}`);
      value = argv[++i];
    }
    if (!value) throw new Error(`flag ${flag} needs a non-empty value\n${USAGE}`);
    config[flag === "--host-bin" ? "hostBin" : "out"] = value;
  }
  return config;
}
