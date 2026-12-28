// Persisted-byte accounting for one session's on-disk transcript layout
// (test harness only; no production code, no RPC).
//
// Since transcript format v2 (schema 28), a delegated child row's body no
// longer lives in the owner `.jsonl`: the owner carries a compact
// `{"type":"child_ref",...}` line (gen/off/len/pay + shell facts) and the
// body frame lives in a sibling pack file
// `<id>.children.gen<N>.pack`. Older harness accounting read only the
// owner file, so after v2 the owner shrank while the delegated bytes
// moved sideways into packs that nothing measured — fixture sizes and
// host sizes silently diverged and a "total" built from the owner alone
// was really just the owner.
//
// This module is the ONE accounting rule for those bytes. Field meanings
// (compatibility: existing harness fields keep their exact old meaning):
//   - `nativeTranscriptBytes` / owner bytes: `<id>.jsonl` ONLY. This is
//     the pre-v2 field name and it still means exactly that file; do not
//     read it as a session total on v2 layouts.
//   - `nativeSnapshotsBytes`: `<id>.snapshots.jsonl` only (append-only late
//     Task snapshots overlay). `null` when the companion is absent (the
//     normal pre-first-snapshot state); never folded into the owner field.
//   - `nativeChildPackBytes`: sizes of pack generations the CURRENT owner
//     actually references through child_ref lines ("relevant" packs). A
//     generation is relevant iff at least one child_ref in the owner names
//     it. Pack file size (not the sum of frame `len`s) is charged: the
//     file is what is on disk, and frames are sequential in it. `null`
//     when a referenced generation's pack file is missing — the relevant
//     bytes are then not all on disk, so no honest value exists.
//   - `nativeStaleChildPackBytes`: pack generations present on disk that
//     no current child_ref references (superseded generations not yet
//     reclaimed, or orphans), with their gens in `staleChildPackGens`.
//     Reported separately and NEVER included in any total: including them
//     would charge bytes the host no longer serves as content.
//   - `nativePersistedBytes`: owner + snapshots (0 when absent) +
//     relevant packs; the complete served-bytes total. `null` unless
//     every referenced pack is present. The layout index
//     (`<id>.jsonl.layout`) is deliberately excluded: it is a derived
//     cache the host rebuilds, reported only via `nativeLayoutBytes`.
//   - `nativePersistedKnownBytes`: the same sum over components known
//     present (owner + present snapshots + present relevant packs).
//     Equals `nativePersistedBytes` when complete; strictly less when a
//     referenced pack is missing. Only `nativePersistedBytes` may be
//     quoted as a total.
//   - Missing data is explicit, never fabricated zeros: absent owner ->
//     every size null, `ownerPresent: false`, `missing: ["owner"]`.
//     Referenced-but-absent packs are listed in `missingChildPackGens`
//     and `missing` as `child-pack-gen<N>`.
//
// Concurrency: every read is a fresh stat/scan at call time; nothing is
// cached between calls. The owner scan streams in bounded chunks (only
// child_ref lines are parsed; bodies are never retained), so polling a
// large owner does not materialize it. The stable-fingerprint caller
// (heavy-session-product-operations.mjs `sessionEvidenceReader`) must NOT
// re-scan the owner in a second pass: it feeds the very chunks it hashes
// through `createChildRefCollector` below, so the generation set is
// derived from exactly the bytes that were hashed (one owner read, no
// torn-generation window, no synchronous scan on the async poll path).
// `measureSessionPersistedBytes`/`scanOwnerChildRefs` remain the
// synchronous form for the low-cadence sustained/seed polls.

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const SCAN_CHUNK_BYTES = 256 * 1024;

/** Pack generations named `<id>.children.gen<N>.pack` in a file-name list. */
export function childPackGenerationsFromNames(names, sessionId) {
  const prefix = `${sessionId}.children.gen`;
  const generations = [];
  for (const name of names ?? []) {
    if (typeof name !== "string" || !name.startsWith(prefix) || !name.endsWith(".pack")) continue;
    const genText = name.slice(prefix.length, -".pack".length);
    if (!/^\d+$/.test(genText)) continue;
    generations.push({ gen: Number(genText), name });
  }
  generations.sort((a, b) => a.gen - b.gen);
  return generations;
}

/**
 * Parse one owner line's child_ref generation, or null. A line counts
 * only when the WHOLE line parses as a JSON object whose top-level
 * `type` is "child_ref" — a message row whose content merely mentions
 * (or embeds JSON text resembling) a child_ref is rejected by its outer
 * `type`, never by substring luck. `gen` must be a non-negative safe
 * integer (the host writes u64 generations); string/float/negative or
 * precision-losing values are malformed and yield null, never a coerced
 * generation.
 */
export function childRefGenerationOfLine(line) {
  if (typeof line !== "string" || !line.includes('"child_ref"')) return null;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed?.type !== "child_ref") return null;
  return Number.isSafeInteger(parsed.gen) && parsed.gen >= 0 ? parsed.gen : null;
}

/**
 * Incremental child_ref collector over streamed owner chunks — the ONE
 * derivation shared by the synchronous scan and the async evidence
 * reader. Feed Buffer or string chunks in order (`push`), then `finish`
 * once. Line splits across chunk boundaries and multi-byte UTF-8 splits
 * are handled (StringDecoder + line carry); retained state is only the
 * generation set, the ref count, and one partial line. Feeding after
 * `finish` throws: a second finish/feed cycle would silently fork the
 * generation set.
 */
export function createChildRefCollector() {
  const decoder = new StringDecoder("utf8");
  const gens = new Set();
  let refCount = 0;
  let carry = "";
  let finished = false;
  const consumeLine = (line) => {
    const gen = childRefGenerationOfLine(line);
    if (gen !== null) { gens.add(gen); refCount += 1; }
  };
  const consumeText = (text) => {
    if (!text) return;
    const lines = (carry + text).split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) consumeLine(line);
  };
  return {
    push(chunk) {
      if (finished) throw new Error("createChildRefCollector: push after finish");
      consumeText(Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk));
    },
    finish() {
      if (finished) throw new Error("createChildRefCollector: finish called twice");
      finished = true;
      consumeText(decoder.end());
      if (carry) { consumeLine(carry); carry = ""; }
      return { gens: [...gens].sort((a, b) => a - b), refCount };
    },
  };
}

/**
 * Generations referenced by child_ref lines in owner text: sorted unique
 * gens plus the ref count. Malformed/torn lines are skipped — the host
 * owns torn-tail recovery and served-row correctness; accounting only
 * needs generation reachability, and a torn trailing ref is not yet
 * served content.
 */
export function referencedChildPackGenerations(ownerText) {
  const collector = createChildRefCollector();
  collector.push(String(ownerText ?? ""));
  return collector.finish();
}

/**
 * Stream-scan an owner file for child_ref generations in bounded memory.
 * Returns the same shape as `referencedChildPackGenerations`; an absent
 * or unreadable file scans as `gens: [], refCount: 0`.
 */
export function scanOwnerChildRefs(ownerPath) {
  const collector = createChildRefCollector();
  let fd;
  try {
    fd = openSync(ownerPath, "r");
  } catch {
    return { gens: [], refCount: 0 };
  }
  try {
    const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      collector.push(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return collector.finish();
}

function sizeOrNull(path, statFn) {
  try {
    const size = statFn(path)?.size;
    return Number.isSafeInteger(size) && size >= 0 ? size : null;
  } catch {
    return null;
  }
}

/**
 * Validate a scan result before it can influence any total. The real
 * scanners always produce this shape; an injected/malformed scan fails
 * loudly here instead of silently undercounting referenced packs (which
 * would present a partial sum as a complete total). Returns the deduped,
 * sorted generation list and ref count.
 */
function checkedScanResult(scan, ownerPath) {
  const gens = scan?.gens;
  const refCount = scan?.refCount;
  const valid = Array.isArray(gens)
    && gens.every((g) => Number.isSafeInteger(g) && g >= 0)
    && Number.isSafeInteger(refCount) && refCount >= 0;
  if (!valid) {
    throw new TypeError(
      `measureSessionPersistedBytes: malformed child_ref scan for ${ownerPath} `
      + `(gens=${JSON.stringify(gens) ?? String(gens)}, refCount=${JSON.stringify(refCount) ?? String(refCount)}); `
      + "refusing to estimate relevant pack bytes",
    );
  }
  return { gens: [...new Set(gens)].sort((a, b) => a - b), refCount };
}

/**
 * Full persisted-byte account for one session, sizes only. `statFn` and
 * `readDirFn` are injectable for deterministic tests; the owner scan
 * always streams the real file. Never throws for missing data.
 */
export function measureSessionPersistedBytes(dataDir, sessionId, {
  statFn = statSync,
  readDirFn = readdirSync,
  scanFn = scanOwnerChildRefs,
} = {}) {
  const unknown = {
    nativeTranscriptBytes: null,
    nativeLayoutBytes: null,
    nativeSnapshotsBytes: null,
    nativeChildPackBytes: null,
    nativeStaleChildPackBytes: null,
    nativePersistedBytes: null,
    nativePersistedKnownBytes: null,
    ownerPresent: false,
    snapshotsPresent: false,
    childRefCount: 0,
    referencedChildPackGens: [],
    presentChildPackGens: [],
    staleChildPackGens: [],
    missingChildPackGens: [],
    missing: ["owner"],
  };
  if (typeof dataDir !== "string" || !dataDir || typeof sessionId !== "string" || !sessionId) return unknown;

  const sessionsDir = join(dataDir, "sessions");
  const ownerPath = join(sessionsDir, `${sessionId}.jsonl`);
  const ownerSize = sizeOrNull(ownerPath, statFn);
  if (ownerSize === null) return unknown;
  const layoutSize = sizeOrNull(`${ownerPath}.layout`, statFn);
  const snapshotsSize = sizeOrNull(join(sessionsDir, `${sessionId}.snapshots.jsonl`), statFn);

  const { gens: referencedGens, refCount } = checkedScanResult(scanFn(ownerPath), ownerPath);

  let names = [];
  try {
    names = readDirFn(sessionsDir);
  } catch {
    names = [];
  }
  const present = childPackGenerationsFromNames(names, sessionId);
  const presentByGen = new Map(present.map((p) => [p.gen, p.name]));
  const referencedSet = new Set(referencedGens);
  const missingGens = referencedGens.filter((gen) => !presentByGen.has(gen));
  const staleGens = present.filter((p) => !referencedSet.has(p.gen)).map((p) => p.gen);

  let relevantKnownBytes = 0;
  let relevantComplete = true;
  for (const gen of referencedGens) {
    const name = presentByGen.get(gen);
    const size = name ? sizeOrNull(join(sessionsDir, name), statFn) : null;
    if (size === null) { relevantComplete = false; continue; }
    relevantKnownBytes += size;
  }
  let staleBytes = 0;
  for (const p of present) {
    if (referencedSet.has(p.gen)) continue;
    staleBytes += sizeOrNull(join(sessionsDir, p.name), statFn) ?? 0;
  }

  const snapshotsKnown = snapshotsSize ?? 0;
  const known = ownerSize + snapshotsKnown + relevantKnownBytes;
  const complete = relevantComplete && missingGens.length === 0;
  return {
    // Compatibility: identical meaning to the pre-v2 field (owner file only).
    nativeTranscriptBytes: ownerSize,
    nativeLayoutBytes: layoutSize,
    nativeSnapshotsBytes: snapshotsSize,
    nativeChildPackBytes: complete ? relevantKnownBytes : null,
    nativeStaleChildPackBytes: staleBytes,
    nativePersistedBytes: complete ? known : null,
    nativePersistedKnownBytes: known,
    ownerPresent: true,
    snapshotsPresent: snapshotsSize !== null,
    childRefCount: refCount,
    referencedChildPackGens: referencedGens,
    presentChildPackGens: present.map((p) => p.gen),
    staleChildPackGens: staleGens,
    missingChildPackGens: missingGens,
    missing: missingGens.map((gen) => `child-pack-gen${gen}`),
  };
}
