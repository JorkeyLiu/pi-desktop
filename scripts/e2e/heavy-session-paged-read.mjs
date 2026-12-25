// Bounded paged transcript visitor over the EXISTING public sessionGet
// channel (test-only; no production code, no new RPC, no direct DB/file
// reads for RPC content).
//
// Contract, verified against crates/host-core (legacy physical read, no
// historyScope/announceOrder — see sessions.rs get_session_with_options):
//   - Pages are physical windows [start, end) via messageBefore +
//     messageLimit (host-clamped to <= 1000). The visitor sends NO
//     contentLimit (that truncates bodies via record_to_ui_for_display),
//     NO historyScope, NO announceOrder and NO projectChild* projection,
//     so every page row is the identical record_to_ui projection the old
//     unbounded full read served, byte for byte per row.
//   - Cursors are physical (messageStart/messageEnd echoed per page);
//     the visitor advances by physical start, validates contiguity, and
//     fails closed on drift, duplicate ids, dedupe-shrink, or any
//     projection echo. Bounded-window canonical coords for a duplicated
//     id may differ from the uncapped first-occurrence stamp (host
//     comment, sessions.rs) — duplicates are rejected outright here, so
//     every coordinate/digest compared downstream is within-projection.
//   - Page overlap is exactly one physical row (the previous page's last
//     row is re-served as the next page's first row and id-checked), so
//     every inter-row compaction gap is inside some page's served range.
//   - Compactions: a bounded page serves only the divider in force at
//     its window plus dividers inside it (window_compaction_offsets /
//     bounded_window_compactions), never the whole chain. The visitor
//     unions served records across pages (dedupe by id+createdAt,
//     first-seen order). RESIDUAL (explicit): the public page contract
//     cannot represent multiple legacy compactions filed before the
//     first message row — no page enumerates records preceding the
//     first message, so such records are invisible to this visitor and
//     it neither detects nor claims them. This module therefore makes
//     NO generic full-compaction-chain claim. Completeness is scoped
//     to generated fixtures whose precondition — owned by fixture/seed
//     construction, NOT detectable from this API — is that the first
//     transcript record is a message (no compaction precedes it).
//     Within that scope the visitor enforces what a page CAN show:
//     compactions served for an empty transcript, and any served
//     record whose throughMessageId names no visited row, are
//     unrepresentable by paging and the visit throws instead of
//     silently omitting them. The observed class (legacy vs
//     source-bearing/proven) is reported in stats; this module
//     fabricates no claim about a class it did not observe.
//     Note: `summaryMessageCount` is the host's durable count and may
//     differ from the physical row total after dedupe in the host; the
//     visitor's own physical counts are authoritative for the visit.
//   - Rows are transient: onRow receives one row at a time and the
//     caller must extract scalars; the visitor retains no row bodies.
//     Peak retention is one page (<= pageSize complete rows) plus light
//     metadata (id set, compaction union). A single huge row makes its
//     page large — that bound is irreducible without truncation, which
//     this contract forbids; stats record maxPageBytes honestly.
//   - Optional persisted-evidence witness (runner-supplied streamed
//     file fingerprint over the exact served files): read before the
//     first page and after the last; a change aborts the visit. Counts
//     alone never claim same-id content stability.

import { createHash } from "node:crypto";

function sessionOf(detail) {
  if (detail && typeof detail === "object" && "session" in detail) return detail.session;
  return detail ?? null;
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  } catch {
    return 0;
  }
}

function drift(message) {
  return new Error(`transcript-drift-during-paged-read: ${message}`);
}

export const MAX_PAGE_SIZE = 1000;

/**
 * Create a bounded visitor for one session. `driver.invoke` is the same
 * public channel seam the operations module already uses
 * ("window.piDesktop.channels.invoke.sessionGet").
 * `witnessFor(sessionId)` optionally returns an async evidence reader
 * (e.g. operations.sessionEvidenceReader bound to the run data dir).
 */
export function createPagedTranscriptReader({ driver, sessionId, pageSize = MAX_PAGE_SIZE, workload = null, witnessFor = null } = {}) {
  if (!driver || typeof driver.invoke !== "function") throw new Error("paged reader requires a driver with invoke()");
  if (!sessionId) throw new Error("paged reader requires a sessionId");
  if (!Number.isInteger(pageSize) || pageSize < 2 || pageSize > MAX_PAGE_SIZE) {
    throw new Error(`paged reader pageSize must be an integer in 2..${MAX_PAGE_SIZE} (one-row overlap cannot advance with pageSize 1), got ${pageSize}`);
  }
  const witnessReader = typeof witnessFor === "function" ? witnessFor(sessionId) : null;

  async function fetchPage({ before, limit }) {
    const payload = { id: sessionId, messageLimit: limit };
    if (before !== undefined) payload.messageBefore = before;
    const detail = await driver.invoke("window.piDesktop.channels.invoke.sessionGet", payload);
    const bytes = byteLength(detail);
    if (workload) workload.returnedBytes += bytes;
    const session = sessionOf(detail);
    if (!session) throw new Error(`sessionGet returned no session for ${sessionId}`);
    if (session.historyScope != null || session.order != null || session.mainDisplayProjection != null) {
      throw drift("projection echo on legacy physical read (historyScope/order/mainDisplayProjection present)");
    }
    const messages = session.messages ?? [];
    const start = session.messageStart;
    const end = session.messageEnd;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end - start > limit) {
      throw drift(`bad window echo start=${start} end=${end} limit=${limit}`);
    }
    if (messages.length !== end - start) {
      throw drift(`window length mismatch: span=${end - start} rows=${messages.length} (dedupe shrink or torn window)`);
    }
    if (session.hasMoreBefore != null && session.hasMoreBefore !== (start > 0)) {
      throw drift(`hasMoreBefore=${session.hasMoreBefore} at start=${start}`);
    }
    if (session.hasMoreAfter != null && typeof session.hasMoreAfter !== "boolean") {
      throw drift(`hasMoreAfter not boolean: ${session.hasMoreAfter}`);
    }
    return { session, messages, start, end, bytes, hasMoreAfter: session.hasMoreAfter ?? null };
  }

  /**
   * Visit every row once, in physical order. `onRow(row, index)` may be
   * async. With `collectCompactions`, returns the union of served
   * compaction records (see header for the completeness gate; violations
   * throw). Returns visit stats; no row bodies are retained.
   */
  async function visit({ onRow, collectCompactions = false } = {}) {
    if (typeof onRow !== "function") throw new Error("paged visit requires onRow(row, index)");
    const stats = {
      pages: 0,
      rows: 0,
      physicalRows: 0,
      maxPageRows: 0,
      maxPageBytes: 0,
      returnedBytes: 0,
      pageSizes: [],
      overlapRows: 0,
      summaryMessageCount: null,
      compactions: { served: 0, union: 0, provenSeen: 0, legacySeen: 0, danglingThrough: 0 },
      witnessReads: 0,
      witnessMatched: null,
      compactionClass: "none",
    };
    let witnessBefore = null;
    if (witnessReader) {
      witnessBefore = await witnessReader();
      stats.witnessReads += 1;
    }

    const probe = await fetchPage({ limit: 1 });
    const total = probe.end;
    stats.summaryMessageCount = probe.session.messageCount ?? null;
    stats.physicalRows = total;
    stats.returnedBytes += probe.bytes;
    stats.maxPageBytes = Math.max(stats.maxPageBytes, probe.bytes);

    const union = collectCompactions ? [] : null;
    const unionKeys = collectCompactions ? new Set() : null;
    const absorbCompactions = (session) => {
      if (!union) return;
      const records = session.compactions ?? (session.compaction ? [session.compaction] : []);
      if (!Array.isArray(records)) return;
      for (const record of records) {
        stats.compactions.served += 1;
        if (record?.source) stats.compactions.provenSeen += 1;
        else stats.compactions.legacySeen += 1;
        const key = `${record?.id ?? ""}\0${record?.createdAt ?? ""}`;
        if (!unionKeys.has(key)) {
          unionKeys.add(key);
          union.push(record);
        }
      }
    };

    const seenIds = new Set();
    let emitted = 0;
    let lastEmittedId = null;

    if (total === 0) {
      absorbCompactions(probe.session);
    } else {
      let start = 0;
      while (start < total) {
        const before = Math.min(start + pageSize, total);
        // Limit must be the exact window span: the host anchors the
        // window at [before-limit, before), so asking for a full page
        // at the final before would re-serve a tail window starting
        // before `start` instead of the partial overlap page.
        const page = await fetchPage({ before, limit: before - start });
        if (page.start !== start) {
          throw drift(`non-contiguous page: expected start=${start}, got ${page.start} (before=${before})`);
        }
        if (page.end !== before) {
          throw drift(`page end ${page.end} != requested before=${before}`);
        }
        if (page.hasMoreAfter === false && page.end < total) throw drift(`hasMoreAfter=false at end=${page.end} of total=${total}`);
        if (page.hasMoreAfter === true && page.end >= total) throw drift(`hasMoreAfter=true at final end=${page.end}`);
        absorbCompactions(page.session);
        stats.pages += 1;
        stats.pageSizes.push(page.messages.length);
        stats.returnedBytes += page.bytes;
        stats.maxPageRows = Math.max(stats.maxPageRows, page.messages.length);
        stats.maxPageBytes = Math.max(stats.maxPageBytes, page.bytes);
        for (let offset = 0; offset < page.messages.length; offset += 1) {
          const row = page.messages[offset];
          const index = page.start + offset;
          if (index < emitted) {
            // Exactly one overlap row per page after the first: the
            // previous page's last row, id-checked against emission.
            if (offset !== 0 || stats.overlapRows >= stats.pages || emitted - index !== 1) {
              throw drift(`unexpected re-served row at physical index ${index}`);
            }
            if ((row?.id ?? null) !== lastEmittedId) {
              throw drift(`overlap row id mismatch at physical index ${index}: ${row?.id} != ${lastEmittedId}`);
            }
            stats.overlapRows += 1;
            continue;
          }
          if (index !== emitted) throw drift(`row index gap: emitted=${emitted} next=${index}`);
          const id = row?.id ?? null;
          if (id !== null) {
            if (seenIds.has(id)) throw drift(`duplicate message id during paged read: ${id}`);
            seenIds.add(id);
          }
          emitted += 1;
          lastEmittedId = id;
          await onRow(row, index);
        }
        if (page.end >= total) break;
        start = page.end - 1; // one-row overlap into the next page
      }
    }

    stats.rows = emitted;
    if (emitted !== total) throw drift(`visit emitted ${emitted} of physical total ${total}`);
    stats.compactions.union = union ? union.length : 0;
    stats.compactions.danglingThrough = union
      ? union.filter((r) => r?.throughMessageId == null || !seenIds.has(r.throughMessageId)).length
      : 0;
    stats.compactionClass = stats.compactions.provenSeen > 0
      ? (stats.compactions.legacySeen > 0 ? "mixed" : "proven-observed")
      : (stats.compactions.legacySeen > 0 ? "legacy-only" : "none");

    if (collectCompactions && union) {
      if (total === 0 && union.length > 0) {
        throw drift("compactions served for an empty transcript: unrepresentable by paging (no first message row)");
      }
      if (stats.compactions.danglingThrough > 0) {
        throw drift(`served compaction with throughMessageId outside the visited transcript (${stats.compactions.danglingThrough}): unrepresentable by paging, refusing to silently omit`);
      }
    }

    if (witnessReader) {
      const witnessAfter = await witnessReader();
      stats.witnessReads += 1;
      stats.witnessMatched = witnessBefore?.sha256 === witnessAfter?.sha256;
      if (!stats.witnessMatched) throw drift("persisted evidence fingerprint changed during paged read");
    }
    return { stats, compactions: union, total };
  }

  return { visit, sessionId, pageSize };
}

/**
 * Incremental framer for the old whole-array digest byte framing:
 *   rowsDigest == sha256(JSON.stringify(messages))
 *   idsDigest  == sha256(JSON.stringify(messages.map(m => m.id)))
 * Feed rows via onRow; finish() returns digests. Retains no rows.
 */
export function createRowDigestFramer({ includeRows = true } = {}) {
  const rowsHash = createHash("sha256");
  const idsHash = createHash("sha256");
  if (includeRows) rowsHash.update("[");
  idsHash.update("[");
  let first = true;
  return {
    onRow(row) {
      if (includeRows) rowsHash.update(first ? "" : ",");
      idsHash.update(first ? "" : ",");
      if (includeRows) rowsHash.update(JSON.stringify(row ?? null));
      idsHash.update(JSON.stringify(row?.id ?? null));
      first = false;
    },
    finish() {
      if (includeRows) rowsHash.update("]");
      idsHash.update("]");
      return {
        rowsDigest: includeRows ? rowsHash.digest("hex") : null,
        idsDigest: idsHash.digest("hex"),
      };
    },
  };
}

/** Convenience: digestsDuringVisit = framer + one visit. */
export async function digestsDuringVisit(reader, { includeRows = true } = {}) {
  const framer = createRowDigestFramer({ includeRows });
  const result = await reader.visit({ onRow: (row) => framer.onRow(row) });
  return { ...framer.finish(), count: result.stats.rows, stats: result.stats };
}
