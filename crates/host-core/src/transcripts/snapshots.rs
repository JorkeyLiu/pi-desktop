//! Append-only Task snapshots, kept beside the immutable transcript.
//!
//! A `Task` row becomes durable while the delegated work is still running; the
//! runtime later re-snapshots it per child turn and once at settlement. Those
//! updates used to splice the original transcript line, which rewrote the
//! whole file and invalidated every physical coordinate derived from it.
//!
//! The sidecar records only the accepted overlays, in append order. The
//! transcript prefix stays byte-identical, and a reader applies the newest
//! accepted snapshot for the `(callId, delegationId)` pair it names.
//!
//! The sidecar is derived state, so it must never be the only copy of a
//! settled report — with one deliberate, narrow exception. An ordinary
//! scoped discard (turn/after) is a pure discard: it copies every
//! retained launch verbatim and neither folds its overlay into the
//! owner nor prunes the entry, so for a retained running launch the
//! sidecar entry is the sole copy of the settlement, by ownership
//! design. That discard runs no rewrite at all, so nothing can be lost
//! on that path; loss could only arise if a later rewrite dropped the
//! overlay without folding it first, which is exactly what the rule
//! below forbids. Any rewrite therefore folds the accepted overlay of
//! every `Task` row it keeps into the file it writes — decided against
//! the launch row it replaces, so an explicitly edited row keeps the
//! caller's content and its entry is dropped instead of resurrecting
//! over the edit — and prunes that entry only after the new transcript
//! is durable. Recovery for the sole-copy window is therefore not a
//! sidecar rescue: it is the rewrite funnel itself. The next rewrite
//! that keeps the launch folds the entry into the owner before
//! pruning it; a rewrite that drops the launch keeps the entry
//! untouched for a revision copy that brings the same call back; an
//! explicit edit forgets exactly its key. Until one of those happens,
//! the transcript still names the launch and every ordinary read
//! re-applies the entry, so the settlement stays visible. A line this
//! build cannot interpret —
//! a torn tail, another session, or a newer `schema` — is copied back verbatim
//! instead of deleted, so a newer build still finds its data.
//! Superseded schema-1 lines for a key are dead bytes once a newer accepted
//! line for the same key exists. Their volume is one scalar derived from
//! the reader's latest spans (complete accepted bytes minus live span
//! bytes), so accounting is O(1) per update at any file size. When the
//! scalar reaches 8 MiB and at least half the live bytes, a background
//! maintenance worker (never the append itself) stages a folded copy
//! outside every lock, drops complete schema-1 lines of this session
//! that are not the latest range for their key, copies every other byte
//! (foreign, malformed, newer-schema, invalid UTF-8, torn tail) verbatim,
//! and publishes under the write guard with source-stamp revalidation —
//! a bounded appended tail is grafted verbatim, any other change restages
//! with a fresh plan. Appends queue coalesced maintenance and return; a
//! finite burst converges even after its final append returned. Crash-
//! orphaned stage temps carry a locked ownership marker and are reaped
//! only when that lock is provably free. All sidecar writes — append, fold, rewrite,
//! forget, discard — are serialized across processes by one shared,
//! persistent lock file in the sessions directory (see
//! [`snapshot_write_guard`]); a writer that cannot take it waits, and a
//! mandatory write that cannot take it fails loudly instead of skipping.
//! The lock file is never renamed, replaced, or unlinked, so its inode is
//! stable across sidecar atomic renames.
//!
//! The in-process overlay cache is bounded (slots + estimated resident
//! bytes, LRU by last use — the same budgets the layout cache uses): an
//! entry's charge is updated incrementally when a newly parsed line
//! replaces a key, never by re-walking resident entries on a read. A
//! single entry larger than the byte budget is admitted alone rather
//! than never cached, so one hot oversize session keeps incremental
//! tail reads instead of re-parsing its whole sidecar per append/read;
//! alternating between several oversize sessions still re-parses per
//! switch, but never holds more than one oversize entry. Eviction drops
//! only the derived in-memory copy — the sidecar is untouched and the
//! next access re-parses appended complete lines. Fold-failure backoff
//! lives in a separate bounded registry keyed by session and file
//! identity, so evicting/reloading an overlay entry cannot lose the
//! backoff and loop failed folds; it is cleared only when the sidecar
//! itself is invalidated (discard, rewrite, successful fold, replaced
//! or vanished file).

use std::path::Path;

use anyhow::{Context, Result};
use serde_json::Value;

use super::MessageRecord;

mod append;
mod cache;
mod fold;
mod lock;
mod record;
mod rewrite;

#[cfg(test)]
pub(crate) use cache::reset_cache_for_tests;
pub(crate) use lock::discard;
pub use record::SNAPSHOT_SCHEMA;
#[allow(unused_imports)]
pub(crate) use rewrite::{forget, plan_rewrite, prune_after_rewrite, RewriteOverlays};

use append::append_snapshot_line;
use cache::{with_cache, with_resident_cache, ResidentCacheAccess};
pub(crate) use fold::drain_snapshot_maintenance;
use fold::maybe_fold_after_append;
pub(crate) use lock::snapshot_write_guard;
use record::{
    checkpoint_generation, index_key, record_key, snapshot_equivalent, task_block, task_identity,
    SnapshotLine,
};
pub(crate) use record::{record_status, snapshot_path};

// Test builds reach the child modules' helpers through this module, exactly
// as they reached them when everything lived in one file.
#[cfg(test)]
use append::TORN_TAIL_FENCE;
#[cfg(test)]
use cache::clear_cache;
#[cfg(test)]
use cache::{
    cache_key, fold_retry_floor_for_tests, snapshot_cache, snapshot_cache_contains,
    snapshot_cache_entry_count, snapshot_cache_full_scans_for_tests, snapshot_cache_resident_bytes,
    snapshot_file_len, snapshot_line_count, FoldRetryState, ScopedTestCache,
    SNAPSHOT_CACHE_MAX_ENTRIES, SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
};
#[cfg(test)]
use fold::{
    create_stage, drain_maintenance_for_tests, fold_now_for_tests, fold_plan, install_fold_hooks,
    isolated_worker_for_tests, reap_scan_count_for_tests, reap_stale_stages, stage_and_publish,
    FoldHooksForTests, FoldOutcome, FoldPlan, COMPACT_MAX_SCAN_BYTES, COMPACT_MIN_OBSOLETE_BYTES,
    COMPACT_RETRY_INCREMENT_BYTES,
};
#[cfg(test)]
use std::collections::HashSet;
#[cfg(test)]
use std::fs;
#[cfg(test)]
use std::path::PathBuf;
#[cfg(test)]
thread_local! {
    static OVERLAY_SNAPSHOT_CLONES_FOR_TESTS: std::cell::Cell<u64> =
        const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn overlay_snapshot_clones_for_tests() -> u64 {
    OVERLAY_SNAPSHOT_CLONES_FOR_TESTS.with(|count| count.get())
}

#[cfg(test)]
fn note_overlay_snapshot_clone() {
    OVERLAY_SNAPSHOT_CLONES_FOR_TESTS.with(|count| count.set(count.get().saturating_add(1)));
}

/// Replace records with the newest accepted Task snapshot for their call.
pub(crate) fn overlay(
    data_dir: &Path,
    session_id: &str,
    records: &mut [MessageRecord],
) -> Result<()> {
    if records.is_empty() {
        return Ok(());
    }
    with_cache(data_dir, session_id, |cache| {
        for record in records {
            // A settled base row means some writer already replaced the launch
            // line in place (an older build splices Task updates). That row is
            // newer evidence than a sidecar written before it, so a stale
            // snapshot must not reopen the delegation.
            if record_status(record) != Some("running") {
                continue;
            }
            if let Some(key) = record_key(record) {
                if let Some(snapshot) = cache.by_key.get(&key) {
                    #[cfg(test)]
                    note_overlay_snapshot_clone();
                    *record = snapshot.clone();
                }
            }
        }
    })
}

/// Outcome of [`overlay_bounded_resident`]. `OverBudget` and
/// `ResidentUnavailable` are the graceful-omission signals for an
/// optional caller: nothing was cloned, and the records were left
/// untouched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BoundedOverlayOutcome {
    /// Every applicable snapshot was cloned in, or none applied at all
    /// (no running keyed record, or no sidecar exists).
    Applied,
    /// The exact live-line span bytes for the snapshots that would be
    /// cloned exceed the caller's remaining budget. Checked from the
    /// resident cache's span map before any clone, so no snapshot body
    /// is materialized beyond budget.
    OverBudget,
    /// A sidecar exists but no current resident entry proves it (the
    /// entry was evicted/reset, or the file moved past the parsed
    /// length). The bounded path never reloads or rescans to recover —
    /// the ordinary page read that ran before it already had that
    /// opportunity under its own (existing, unbounded-by-this-API)
    /// overlay; this optional work simply omits.
    ResidentUnavailable,
}

/// [`overlay`] under a pre-clone byte budget and a resident-only cache
/// rule, for optional derivations (chain titles) that must stay inside
/// a per-read budget and must not trigger cache reloads.
///
/// `max_snapshot_bytes` is the caller's *remaining* budget: the caller
/// charges its owner frames first and passes what is left. For every
/// running record whose exact pair has a resident snapshot, the full
/// live sidecar line bytes (`cache.spans`, the exact newest line for
/// the key — zero-body metadata, no allocation proportional to the
/// body) are summed before any record is cloned; if the total exceeds
/// the budget the outcome is [`BoundedOverlayOutcome::OverBudget`]
/// and nothing is cloned. Counting full line bytes is conservative:
/// a snapshot whose live line is under budget still clones its whole
/// parsed record, never more than its line produced. A missing span
/// for a resident key (an invariant break) refuses as
/// `ResidentUnavailable` rather than cloning uncharged.
///
/// Resident-only means [`cache::with_resident_cache`]: no sidecar
/// scan, no reload on eviction. With no sidecar file at all the
/// outcome is `Applied` with the records untouched — there is
/// provably no snapshot to apply, so the cold no-sidecar shape needs
/// no cache entry. Only a present-but-unprovable sidecar omits.
pub(crate) fn overlay_bounded_resident(
    data_dir: &Path,
    session_id: &str,
    records: &mut [MessageRecord],
    max_snapshot_bytes: u64,
) -> Result<BoundedOverlayOutcome> {
    let keys: Vec<Option<String>> = records
        .iter()
        .map(|record| {
            if record_status(record) != Some("running") {
                None
            } else {
                record_key(record)
            }
        })
        .collect();
    if keys.iter().all(|key| key.is_none()) {
        return Ok(BoundedOverlayOutcome::Applied);
    }
    let access = with_resident_cache(data_dir, session_id, |cache| {
        // Pre-clone budget pass over span metadata only: no body is
        // cloned or serialized before the total is known to fit.
        let mut total: u64 = 0;
        for key in keys.iter().flatten() {
            if !cache.by_key.contains_key(key) {
                continue;
            }
            let Some((_, _, live_bytes, _)) = cache.spans.get(key) else {
                return BoundedOverlayOutcome::ResidentUnavailable;
            };
            total = total.saturating_add(*live_bytes);
            if total > max_snapshot_bytes {
                return BoundedOverlayOutcome::OverBudget;
            }
        }
        for (record, key) in records.iter_mut().zip(keys.iter()) {
            let Some(key) = key else { continue };
            if let Some(snapshot) = cache.by_key.get(key) {
                #[cfg(test)]
                note_overlay_snapshot_clone();
                *record = snapshot.clone();
            }
        }
        BoundedOverlayOutcome::Applied
    })?;
    Ok(match access {
        ResidentCacheAccess::NoSidecar => BoundedOverlayOutcome::Applied,
        ResidentCacheAccess::ResidentUnavailable => BoundedOverlayOutcome::ResidentUnavailable,
        ResidentCacheAccess::Resident(outcome) => outcome,
    })
}

/// Whether the live overlay would change `record`: its exact pair is
/// running and carries an accepted snapshot that is not already
/// equivalent to the row. A settled row or a non-Task row never counts
/// (the overlay skips both), and an equivalent snapshot changes
/// nothing. This is the one-row form of [`overlay`]'s comparison,
/// answered from the cache by pair lookup and one equivalence walk of
/// the row at hand — no clone of the row, no serialization of either
/// side for the comparison.
pub(crate) fn snapshot_overlay_changed(
    data_dir: &Path,
    session_id: &str,
    record: &MessageRecord,
) -> Result<bool> {
    if record_status(record) != Some("running") {
        return Ok(false);
    }
    let Some(key) = record_key(record) else {
        return Ok(false);
    };
    with_cache(data_dir, session_id, |cache| {
        cache
            .by_key
            .get(&key)
            .is_some_and(|snapshot| !snapshot_equivalent(record, snapshot))
    })
}

/// Whether a settled (non-running) row still carries a differing accepted
/// snapshot for its exact pair. The live overlay skips settled rows, but
/// a full rewrite's plan folds a snapshot that matches the launch row —
/// so a splice that copies the row verbatim must fall back for exactly
/// this shape rather than diverge from the rewrite. An error means the
/// caller must treat the snapshot as present (fall back).
pub(crate) fn stale_snapshot_over_settled(
    data_dir: &Path,
    session_id: &str,
    record: &MessageRecord,
) -> Result<bool> {
    if record_status(record) == Some("running") {
        return Ok(false);
    }
    let Some(key) = record_key(record) else {
        return Ok(false);
    };
    with_cache(data_dir, session_id, |cache| {
        cache
            .by_key
            .get(&key)
            .is_some_and(|snapshot| !snapshot_equivalent(record, snapshot))
    })
}

/// Whether the accepted overlay cache holds an entry for each exact
/// `(callId, delegationId)` pair, in candidate order.
///
/// Exact-pair membership only (the overlay itself fires on exact pairs;
/// callers with weaker pair provenance must not rely on exact-pair
/// absence alone).
/// Computed inside one `with_cache` call by pair-key lookup; the
/// resident key set is never copied out. An error means the caller must
/// treat every pair as present.
pub(crate) fn overlay_candidates_present(
    data_dir: &Path,
    session_id: &str,
    candidates: &[(String, String)],
) -> Result<Vec<bool>> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    with_cache(data_dir, session_id, |cache| {
        candidates
            .iter()
            .map(|(call_id, delegation_id)| {
                cache
                    .by_key
                    .contains_key(&index_key(call_id, delegation_id))
            })
            .collect()
    })
}

/// Test-only RAII handle owning an isolated snapshot-cache store for
/// the installing thread (see the cache module's scoped test cache).
/// Wrapped here so callers outside this module can prove warm-cache
/// reuse without the cache module widening its own visibility.
#[cfg(test)]
pub(crate) struct ScopedTestOverlayCache {
    // Held for its Drop side effect (restores the previous store).
    #[allow(dead_code)]
    inner: ScopedTestCache,
}

#[cfg(test)]
impl ScopedTestOverlayCache {
    pub(crate) fn install() -> Self {
        Self {
            inner: ScopedTestCache::install(),
        }
    }
}

#[cfg(test)]
pub(crate) fn overlay_full_scans_for_tests(data_dir: &Path, session_id: &str) -> u64 {
    snapshot_cache_full_scans_for_tests(data_dir, session_id)
}

/// Whether this incoming Task snapshot may overlay `existing`. Mirrors the
/// runtime's ordering contract: same row, same call and delegation, base row
/// still running, and an installed handoff checkpoint never goes backwards.
pub(crate) fn accept(
    data_dir: &Path,
    session_id: &str,
    existing: &MessageRecord,
    incoming: &MessageRecord,
    saved_at: &str,
) -> Result<()> {
    if existing.id != incoming.id {
        return Ok(());
    }
    let Some((call_id, delegation_id)) = task_identity(incoming) else {
        return Ok(());
    };
    if task_identity(existing) != Some((call_id.clone(), delegation_id.clone())) {
        return Ok(());
    }
    if !matches!(
        record_status(incoming),
        Some("running" | "completed" | "stopped" | "aborted" | "failed" | "timed_out")
    ) {
        return Ok(());
    }
    // A late progress snapshot must not reopen a settled delegation.
    if record_status(existing) != Some("running") {
        return Ok(());
    }
    let stored_checkpoint = task_block(existing)
        .map(|block| block["result"]["details"]["handoffCheckpoint"].clone())
        .unwrap_or(Value::Null);
    let stored_generation = checkpoint_generation(&stored_checkpoint);
    let incoming_checkpoint = task_block(incoming)
        .map(|block| block["result"]["details"]["handoffCheckpoint"].clone())
        .unwrap_or(Value::Null);
    let incoming_generation = checkpoint_generation(&incoming_checkpoint);
    let keep_stored = match stored_generation {
        Some(stored) => !matches!(incoming_generation, Some(incoming) if incoming > stored),
        None => false,
    };
    let Some(next) = task_block(incoming) else {
        return Ok(());
    };
    // The accepted snapshot carries the runtime context and the tool text; the
    // launch row keeps everything else (args in particular are the authority of
    // the row that started the delegation).
    let mut candidate = existing.clone();
    // The launch row's announcement coordinate is the sticky one; only a
    // coordinate-less base row inherits the snapshot's.
    if candidate.announce_order.is_none() {
        candidate.announce_order = incoming.announce_order;
    }
    if candidate.context_anchor.is_none() {
        candidate.context_anchor = incoming.context_anchor;
    }
    let Some(block) = candidate
        .blocks
        .as_array_mut()
        .and_then(|blocks| blocks.iter_mut().find(|block| block["type"] == "tool_call"))
    else {
        return Ok(());
    };
    let mut result = next["result"].clone();
    if keep_stored {
        result["details"]["handoffCheckpoint"] = stored_checkpoint;
    }
    block["result"] = result;
    block["text"] = next["text"].clone();
    if snapshot_equivalent(&candidate, existing) {
        return Ok(());
    }
    let line = super::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: session_id.to_string(),
            saved_at: saved_at.to_string(),
            call_id: call_id.clone(),
            delegation_id: delegation_id.clone(),
            message: candidate,
        },
    )?;
    // Serialize the append against every other sidecar writer (fold,
    // rewrite, forget, discard) in any process, and hold the same guard
    // through the cache refresh and the optional fold below: an append
    // that landed unprotected could be swallowed when a concurrent fold
    // or rewrite swapped its snapshot of the file into place. Acquired
    // before the append and never re-acquired; a lock failure is an
    // explicit error, not an unprotected append.
    let _guard = snapshot_write_guard(data_dir)?;
    // `existing` was read before the lock (single-writer contract: the
    // caller passes the latest overlay it observed). Under the lock,
    // refresh the cache and refuse to reopen a delegation that a
    // settlement arriving while we waited has already closed — cheap
    // insurance, not a multi-instance promise.
    let (settled, complete_len, fence_tail) = with_cache(data_dir, session_id, |cache| {
        (
            cache
                .by_key
                .get(&index_key(&call_id, &delegation_id))
                .and_then(record_status)
                .map(|status| status != "running")
                .unwrap_or(false),
            cache.file_len,
            cache.torn_tail_accepted,
        )
    })?;
    if settled {
        return Ok(());
    }
    append_snapshot_line(
        &snapshot_path(data_dir, session_id)?,
        fence_tail,
        complete_len,
        line,
    )
    .with_context(|| "append delegation snapshot")?;
    // Settlement/progress snapshot appends write nothing to the
    // delegation-run snapshot: it is rebuilt once on the next opted-in
    // read whose wanted calls this settlement covers (the snapshot
    // overlay is part of that fold). No per-settlement fsync here.
    // Fold this append into the cache so the next read parses only its line.
    with_cache(data_dir, session_id, |_| ())?;
    // The append above is durable. Release the write guard before
    // queueing maintenance: the fold stages and publishes on the worker,
    // outside this lock, so the append never pays for — or blocks on —
    // a whole-file rewrite, and a failure there changes nothing the
    // caller can observe (it is recorded as backoff on the worker).
    drop(_guard);
    maybe_fold_after_append(data_dir, session_id);
    Ok(())
}

#[cfg(test)]
#[path = "../transcripts_snapshots_tests.rs"]
mod tests;
