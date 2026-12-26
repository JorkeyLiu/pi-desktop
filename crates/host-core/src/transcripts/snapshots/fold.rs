//! Append-triggered compaction: fold superseded lines away with backoff.

use std::{
    collections::HashSet,
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, Write},
    path::Path,
};

use anyhow::Result;

use super::super::layout::FileIdentity;
use super::cache::{
    cache_key, clear_cache, snapshot_cache, with_cache, FoldRetryState, SnapshotCache,
    FOLD_RETRY_MAX_ENTRIES,
};
use super::record::snapshot_path;

/// Dead-byte budget for one append-triggered fold, and the minimum obsolete
/// bytes before a fold is worth its rewrite at all. The fold also requires
/// obsolete bytes to be at least half of the live bytes it leaves behind, so
/// a rewrite always reclaims at least as much as it rewrites. Absolute floor:
/// a small file never pays a full rewrite for a handful of stale lines.
pub(super) const COMPACT_MIN_OBSOLETE_BYTES: u64 = 8 * 1024 * 1024;
/// Ceiling on the total sidecar bytes one append-triggered fold will scan
/// (copied or dropped) while holding the write lock. A file past this is
/// left append-only rather than charging one append a whole-file pass;
/// pre-existing oversized files are skipped, not truncated, and a later
/// transcript rewrite still prunes through the existing path. Bounds the
/// synchronous spike an append can be charged with — no wall-clock budget.
pub(super) const COMPACT_MAX_SCAN_BYTES: u64 = 32 * 1024 * 1024;
/// After a failed fold, retry only once obsolete bytes have grown by at
/// least this much past the amount recorded at the failure. Bounds repeated
/// full scans against a persistently failing fold (e.g. an occupied temp
/// path) while keeping the parsed cache instead of rebuilding it per append.
pub(super) const COMPACT_RETRY_INCREMENT_BYTES: u64 = COMPACT_MIN_OBSOLETE_BYTES;

/// Live bytes the reader accepts for this session.
fn live_bytes(cache: &SnapshotCache) -> u64 {
    cache.spans.values().map(|&(_, _, len, _)| len).sum()
}

/// Record a fold failure's backoff floor in the decoupled retry
/// registry, without touching the resident overlay entry's maps.
///
/// Called with the cache mutex only (never while holding the file lock
/// acquisition path): sets the session's floor to the obsolete total
/// at failure plus [`COMPACT_RETRY_INCREMENT_BYTES`] (never below the
/// resident entry's current obsolete total), so later appends keep the
/// parsed cache and only a further increment of dead bytes retries.
/// The registry — not the overlay entry — is the source of truth, so
/// the floor survives capacity eviction and the reload that follows:
/// an evicted-then-reloaded entry re-derives the same obsolete total
/// from disk and would otherwise retry the failing fold on the very
/// next append, forever. The registry is slot-bounded (LRU by last
/// failure) and is the only writer of the floor: a resident entry's
/// copy is re-derived from it on every `with_cache` load, never
/// written here, so the two cannot disagree. `identity` is the file
/// the failed fold ran against, captured at plan time — that capture
/// is what protects the record when the overlay entry is evicted
/// while the fold is in flight (the entry may be absent here), and
/// the identity match at load is what keeps a floor recorded for a
/// since-replaced file from gating the new one.
pub(super) fn note_fold_failure(
    data_dir: &Path,
    session_id: &str,
    identity: &FileIdentity,
    obsolete_at_failure: u64,
) {
    if let Ok(mut guard) = snapshot_cache().lock() {
        let key = cache_key(data_dir, session_id);
        let mut floor = obsolete_at_failure.saturating_add(COMPACT_RETRY_INCREMENT_BYTES);
        if let Some(entry) = guard.entries.get(&key) {
            floor = floor.max(entry.obsolete_bytes_total);
        }
        guard.next_tick = guard.next_tick.saturating_add(1);
        let tick = guard.next_tick;
        guard.retry.insert(
            key,
            FoldRetryState {
                identity: identity.clone(),
                next_fold_obsolete: floor,
                last_used: tick,
            },
        );
        while guard.retry.len() > FOLD_RETRY_MAX_ENTRIES {
            let victim = guard
                .retry
                .iter()
                .min_by_key(|(_, retry)| retry.last_used)
                .map(|(candidate, _)| candidate.clone());
            let Some(victim) = victim else { break };
            guard.retry.remove(&victim);
        }
    }
}

/// Snapshot of the superseded ranges to fold, when the trigger fires.
///
/// Trigger: exact obsolete bytes (accepted superseded lines only) clear the
/// floor and the backoff threshold (the entry's loaded copy of the
/// decoupled retry registry), obsolete is at least half the live
/// bytes, and the whole file stays within the scan ceiling. A file past
/// the ceiling is safely skipped: it stays append-only and a later
/// transcript rewrite still prunes it — at the cost of not reclaiming
/// dead bytes on the append path for very large pre-existing sidecars.
pub(super) fn fold_plan(cache: &SnapshotCache) -> Option<HashSet<(u64, u64)>> {
    if cache.spans.is_empty() || cache.superseded.is_empty() {
        return None;
    }
    let obsolete = cache.obsolete_bytes_total;
    let live = live_bytes(cache);
    if obsolete >= COMPACT_MIN_OBSOLETE_BYTES
        && obsolete >= cache.next_fold_obsolete
        && obsolete * 2 >= live
        && cache.file_len <= COMPACT_MAX_SCAN_BYTES
    {
        Some(cache.superseded.clone())
    } else {
        None
    }
}

/// Fold superseded lines away in one streaming pass, dropping exactly the
/// `(start, end)` ranges recorded at read time; every other byte — live,
/// foreign, malformed, newer-schema, torn tail — is copied verbatim. No
/// line is re-parsed here, so a line the full parser never accepted cannot
/// be dropped by an envelope-only probe. Caller holds
/// [`super::lock::snapshot_write_guard`] and refreshed the cache under it.
///
/// On success the caller clears the cache (offsets moved). On failure the
/// sidecar is untouched, the temp file is removed, and the cache is kept
/// with backoff recorded (see [`note_fold_failure`]) so later appends do
/// not re-scan or re-parse from scratch on every append.
pub(super) fn fold_superseded(
    data_dir: &Path,
    session_id: &str,
    superseded: &HashSet<(u64, u64)>,
    identity: &FileIdentity,
    obsolete_at_skip: u64,
) -> Result<()> {
    let path = snapshot_path(data_dir, session_id)?;
    let tmp = path.with_extension("snapshots.tmp");
    // Only a temp this call actually created is ours to remove on failure
    // (swap failure included, via the closure's `?`): if creating it failed,
    // whatever sits at that path is not ours to delete.
    let mut created_tmp = false;
    let outcome: Result<()> = (|| {
        let input = File::open(&path)?;
        let mut reader = BufReader::new(input);
        let mut writer = BufWriter::new(File::create(&tmp)?);
        created_tmp = true;
        let mut offset: u64 = 0;
        let mut buf: Vec<u8> = Vec::new();
        loop {
            buf.clear();
            let read = reader.read_until(b'\n', &mut buf)?;
            if read == 0 {
                break;
            }
            let start = offset;
            let end = offset + read as u64;
            offset = end;
            if !superseded.contains(&(start, end)) {
                writer.write_all(&buf)?;
            }
        }
        writer.flush()?;
        writer.get_ref().sync_data()?;
        drop(writer);
        super::super::swap_into_place(&tmp, &path)?;
        Ok(())
    })();
    match outcome {
        Ok(()) => {
            clear_cache(data_dir, session_id);
            Ok(())
        }
        Err(error) => {
            if created_tmp {
                let _ = fs::remove_file(&tmp);
            }
            note_fold_failure(data_dir, session_id, identity, obsolete_at_skip);
            Err(error)
        }
    }
}

/// Maybe fold after an append, under the caller's already-held guard.
///
/// The append is durable before this runs, so a fold failure (I/O, scan
/// ceiling, backoff) is warn-only and leaves the appended line as the
/// newest overlay; it never writes unprotected and never re-acquires the
/// lock. Any failure is already backoff-recorded by the fold; bail-outs
/// before the fold (cache read, ceiling) record the same backoff by
/// returning through the caller's warn path after noting the floor here.
pub(super) fn maybe_fold_after_append(data_dir: &Path, session_id: &str) {
    let run = || -> Result<()> {
        let plan = with_cache(data_dir, session_id, |cache| {
            fold_plan(cache)
                .map(|ranges| (ranges, cache.identity.clone(), cache.obsolete_bytes_total))
        })?;
        if let Some((ranges, identity, obsolete)) = plan {
            fold_superseded(data_dir, session_id, &ranges, &identity, obsolete)?;
        }
        Ok(())
    };
    if let Err(error) = run() {
        tracing::warn!(%error, "snapshot fold after append failed; sidecar left append-only");
    }
}
