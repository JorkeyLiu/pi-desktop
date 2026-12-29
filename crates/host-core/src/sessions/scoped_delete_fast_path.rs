//! Validated fast path for ordinary scoped turn/after transcript deletes.
//!
//! A scoped delete only drops one contiguous range of rows. When every
//! surviving index row already matches the projection of the surviving
//! transcript records, the survivors never need to leave the `messages`
//! table: deleting and reinserting them would only re-tokenize unchanged
//! text into the trigram FTS index (the dominant cost on a large session).
//! This module proves that match inside the delete transaction, deletes
//! just the obsolete rows (their AFTER DELETE trigger removes their FTS
//! rows), and resequences the suffix after the gap with seq-only updates
//! (never `UPDATE OF text`, so the FTS update trigger never fires for a
//! survivor). Any doubt — a missing, extra, reordered, or drifted row —
//! reports `NotEligible` and the caller falls back to the existing full
//! reseat, which repairs the index from the transcript file.
//!
//! FTS shadow-table integrity is not scanned: a global integrity
//! check is deliberately out of scope. The guarantee used here is
//! the trigger invariant — a survivor whose `messages` columns
//! (text included) are untouched keeps the FTS row its INSERT
//! trigger created. Direct writes to the FTS shadow tables bypass
//! every trigger and are outside the supported mutation paths;
//! ordinary deletes neither detect nor repair them (no integrity
//! check, no rebuild), exactly as before the scoped-delete intent
//! work. The transaction commits at `synchronous = FULL` (scoped
//! durability for the caller's intent) and restores the prior mode.

use anyhow::Result;
use rusqlite::{params, Connection};
use std::collections::HashSet;

use crate::db::ts_to_ms;
use crate::transcripts::MessageRecord;

use super::record_is_streaming;

/// Whether the fast path applied the index mutation. `Applied` carries
/// the settled certificate counter token captured inseparably with
/// the transaction's COMMIT — the exact token a certificate plant
/// must match without resampling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FastDeleteOutcome {
    Applied(Option<crate::db::CertCounters>),
    /// Validation could not prove the fast path safe; nothing was mutated
    /// and the caller must run the full reseat.
    NotEligible,
}

/// One survivor's projected `messages` columns, exactly as
/// `insert_index_row` would write them for the rewritten transcript.
struct ProjectedRow<'a> {
    id: &'a str,
    role: &'a str,
    tool_name: Option<&'a str>,
    is_error: i64,
    text: Option<&'a str>,
    created_at: i64,
    streaming: i64,
}

fn projected<'a>(
    records: &'a [MessageRecord],
    texts: &'a [Option<String>],
) -> Vec<ProjectedRow<'a>> {
    records
        .iter()
        .zip(texts.iter())
        .map(|(record, text)| ProjectedRow {
            id: &record.id,
            role: &record.role,
            tool_name: record.tool_name.as_deref(),
            is_error: i64::from(record.is_error),
            text: text.as_deref(),
            created_at: ts_to_ms(&record.created_at),
            streaming: i64::from(record_is_streaming(record)),
        })
        .collect()
}

/// A validated mutation: the obsolete seq range to delete and the
/// suffix resequences (message id, target seq) in ascending seq order.
struct Plan {
    obsolete_range: Option<(i64, i64)>,
    resequences: Vec<(String, i64)>,
}

/// Stored columns of one `messages` row, in seq order.
struct StoredRow {
    seq: i64,
    id: String,
    role: String,
    tool_name: Option<String>,
    is_error: i64,
    text: Option<String>,
    created_at: i64,
    streaming: Option<i64>,
}

fn stored_rows(conn: &Connection, session_id: &str) -> Result<Vec<StoredRow>> {
    let mut stmt = conn.prepare_cached(
        "SELECT seq, id, role, tool_name, is_error, text, created_at, streaming
         FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok(StoredRow {
            seq: row.get(0)?,
            id: row.get(1)?,
            role: row.get(2)?,
            tool_name: row.get(3)?,
            is_error: row.get(4)?,
            text: row.get(5)?,
            created_at: row.get(6)?,
            streaming: row.get(7)?,
        })
    })?;
    let mut stored = Vec::new();
    for row in rows {
        stored.push(row?);
    }
    Ok(stored)
}

fn columns_match(stored: &StoredRow, projected: &ProjectedRow<'_>) -> bool {
    stored.role == projected.role
        && stored.tool_name.as_deref() == projected.tool_name
        && stored.is_error == projected.is_error
        && stored.text.as_deref() == projected.text
        && stored.created_at == projected.created_at
        && stored.streaming == Some(projected.streaming)
}

/// Prove the stored rows are exactly the survivors plus the discarded ids,
/// in transcript order, with every survivor column matching its projection
/// and seqs forming the contiguous range 0..n. Returns the mutation plan
/// only when the shift each survivor needs (`seq - survivor_index`) is
/// monotonic non-decreasing — the fingerprint of deleting one contiguous
/// range — so resequencing the suffix in ascending order can never collide
/// with a not-yet-moved row under `UNIQUE (session_id, seq)`.
fn validate(
    conn: &Connection,
    session_id: &str,
    survivors: &[ProjectedRow<'_>],
    discarded_ids: &[String],
) -> Option<Plan> {
    // Duplicate or overlapping ids cannot be proven safe; the full reseat
    // keeps its existing behavior for such transcripts.
    let mut seen: HashSet<&str> = HashSet::with_capacity(survivors.len() + discarded_ids.len());
    for row in survivors {
        if !seen.insert(row.id) {
            return None;
        }
    }
    for id in discarded_ids {
        if !seen.insert(id.as_str()) {
            return None;
        }
    }

    let stored = stored_rows(conn, session_id).ok()?;
    if stored.len() != survivors.len() + discarded_ids.len() {
        return None;
    }

    let mut survivor_idx = 0usize;
    let mut discarded_idx = 0usize;
    let mut prev_shift: i64 = 0;
    let mut resequences: Vec<(String, i64)> = Vec::new();
    let mut obsolete_first: Option<i64> = None;
    let mut obsolete_last: Option<i64> = None;
    let mut obsolete_count: i64 = 0;

    for (pos, row) in stored.iter().enumerate() {
        // Seqs must be the contiguous 0..n range in order; a gap or a
        // reordering means seq order no longer proves file order.
        if row.seq != pos as i64 {
            return None;
        }
        if survivor_idx < survivors.len() && row.id == survivors[survivor_idx].id {
            if !columns_match(row, &survivors[survivor_idx]) {
                return None;
            }
            let shift = row.seq - survivor_idx as i64;
            if shift < prev_shift {
                return None;
            }
            prev_shift = shift;
            if shift > 0 {
                resequences.push((row.id.clone(), survivor_idx as i64));
            }
            survivor_idx += 1;
        } else if discarded_idx < discarded_ids.len() && row.id == discarded_ids[discarded_idx] {
            obsolete_first.get_or_insert(row.seq);
            obsolete_last = Some(row.seq);
            obsolete_count += 1;
            discarded_idx += 1;
        } else {
            return None;
        }
    }

    if survivor_idx != survivors.len() || discarded_idx != discarded_ids.len() {
        return None;
    }
    // The discarded ids form one contiguous range (turn/after deletes a
    // single segment); anything else is not a shape this path proves.
    let obsolete_range = match (obsolete_first, obsolete_last) {
        (Some(first), Some(last)) => {
            if last - first + 1 != obsolete_count {
                return None;
            }
            Some((first, last))
        }
        (None, None) => None,
        _ => return None,
    };

    Some(Plan {
        obsolete_range,
        resequences,
    })
}

/// Apply the scoped-delete index mutation in place when it can be proven
/// safe, retiring `retired_roots` and stamping `last_seq` in the same
/// transaction. The transcript file must already have been rewritten by
/// the caller. `NotEligible` means validation failed before any mutation;
/// the caller then runs the full reseat against the file it just wrote.
pub(super) fn apply(
    conn: &Connection,
    session_id: &str,
    records: &[MessageRecord],
    texts: &[Option<String>],
    discarded_ids: &[String],
    retired_roots: &[String],
    updated_at_ms: i64,
) -> Result<FastDeleteOutcome> {
    let survivors = projected(records, texts);
    // IMMEDIATE so validation and mutation are atomic against other
    // writers: no external commit can land between the survivor
    // compare and the delete/resequence this transaction commits.
    // FULL sync makes this commit the durable barrier for the
    // caller's scoped-delete intent; the prior mode is restored on
    // every path out of the guard.
    let tx = super::ImmediateGuard::begin_full_sync(conn)?;
    let Some(plan) = validate(&tx, session_id, &survivors, discarded_ids) else {
        // Roll back the read-only validation transaction untouched.
        tx.rollback()?;
        return Ok(FastDeleteOutcome::NotEligible);
    };
    if let Some((first, last)) = plan.obsolete_range {
        tx.prepare_cached(
            "DELETE FROM messages WHERE session_id = ?1 AND seq >= ?2 AND seq <= ?3",
        )?
        .execute(params![session_id, first, last])?;
    }
    // Seq-only updates in ascending target order: each target was either
    // vacated by the obsolete-range delete or by the previous resequence,
    // so the UNIQUE (session_id, seq) constraint never sees a collision.
    // `text` is never assigned, so no survivor is re-tokenized into FTS.
    {
        let mut resequence =
            tx.prepare_cached("UPDATE messages SET seq = ?1 WHERE session_id = ?2 AND id = ?3")?;
        for (id, target_seq) in &plan.resequences {
            resequence.execute(params![target_seq, session_id, id])?;
        }
    }
    if !retired_roots.is_empty() {
        let mut retire = tx.prepare_cached(
            "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
        )?;
        for root in retired_roots {
            retire.execute(params![session_id, root])?;
        }
    }
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![survivors.len() as i64, updated_at_ms, session_id])?;
    // In-transaction fence sample after this transaction's own
    // mutations, still holding the write lock. The plant token is
    // the settled sample `commit` captures inseparably with COMMIT
    // (already including this commit's own FTS flush), admitted
    // only when the external fences did not move in between — see
    // `settle_cert_token` in the parent module. A refused plant
    // costs one strict revalidation next time, never correctness.
    let in_tx = crate::db::Database::cert_counters_on(&tx);
    let settled = tx.commit()?;
    Ok(FastDeleteOutcome::Applied(super::settle_cert_token(
        in_tx, settled,
    )))
}
