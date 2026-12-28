//! Fold planning: source stamps, the maintenance trigger, and the
//! decoupled fold-failure backoff registry. Pure decisions only —
//! no staging, publishing, or worker lifecycle lives here.
//!
//! Trigger accounting is one scalar per resident entry
//! (`obsolete_bytes_total`, derived from the latest spans the reader
//! already maintains — see the cache module), so updates past any file
//! size cost O(1) memory each and a cold oversized sidecar converges on
//! its first update exactly like a hot one. There is no scan ceiling:
//! the former 32 MiB ceiling only ever gated the per-range tracking set
//! this module no longer keeps.
//!
//! Scheduling is a single process-wide maintenance worker: appends
//! queue (coalesced per session) and return; the worker stages the
//! folded copy outside every lock, then publishes under the shared
//! write guard with an optimistic source-stamp revalidation. A tail
//! that only grew during staging is grafted byte-for-byte onto the
//! staged copy (bounded; larger growth restages); any other source
//! change aborts and restages outside the guard, and a queued entry
//! survives stale aborts so a finite burst always converges — even
//! when its final append has already returned. Readers never mutate.

use std::collections::HashSet;
use std::fs::{self, File};
use std::path::Path;
use std::sync::{Arc, Mutex};

use super::super::super::layout::{file_identity, FileIdentity};
use super::super::cache::{
    CacheKey, FoldRetryState, SnapshotCache, SnapshotCacheState, FOLD_RETRY_MAX_ENTRIES,
};

/// Dead-byte floor before a fold is worth its rewrite, and the growth
/// in obsolete bytes required before a failed fold retries. The fold
/// also requires obsolete bytes to be at least half the live bytes it
/// leaves behind, so a rewrite always reclaims at least as much as it
/// rewrites. Absolute floor: a small file never pays a full rewrite
/// for a handful of stale lines.
pub(crate) const COMPACT_MIN_OBSOLETE_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const COMPACT_RETRY_INCREMENT_BYTES: u64 = COMPACT_MIN_OBSOLETE_BYTES;
/// Former scan ceiling, retained only as the seed threshold existing
/// fixtures size their oversized files against. Production tracking
/// and folding no longer stop at it (see the module doc).
#[cfg(test)]
pub(crate) const COMPACT_MAX_SCAN_BYTES: u64 = 32 * 1024 * 1024;
/// Bound on the tail grown during staging that one publish may graft
/// under the write guard; larger growth restages outside the guard.
pub(crate) const MAX_GRAFT_BYTES: u64 = 8 * 1024 * 1024;
/// Bounded restages per maintenance run before the worker re-queues
/// the job and moves on (a finite burst still converges: the
/// re-queued run stages against the settled source).
pub(crate) const MAX_STAGE_ATTEMPTS: usize = 3;
/// Bounded restages per maintenance run before the worker re-queues
/// the job and moves on (a finite burst still converges: the
/// re-queued run stages against the settled source).

// ---------------------------------------------------------------------------
// Source stamp: sidecar identity + length + mtime/ctime, plus the
// complete-line length the plan was taken against. Equal identity and
// length prove the staged source unchanged for the equal-length case;
// for grown files the writer contract applies (every sidecar writer
// appends in place or atomically renames, so under the write guard a
// kept identity with a longer length has a byte-identical prefix).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceStamp {
    pub(crate) identity: FileIdentity,
    pub(crate) len: u64,
    pub(crate) mtime_ns: i64,
    pub(crate) ctime_ns: i64,
}

pub(crate) fn stamp_times(metadata: &fs::Metadata) -> (i64, i64) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (metadata.mtime_nsec(), metadata.ctime_nsec())
    }
    #[cfg(not(unix))]
    {
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
            .unwrap_or(0);
        (mtime_ns, 0)
    }
}

/// Identity derived from metadata that came from the *pinned* source
/// handle (`File::metadata`), never from reopening `path`: on unix the
/// metadata itself carries dev/ino of the opened inode; on windows the
/// handle overload below queries the handle directly.
pub(crate) fn identity_of_handle(metadata: &fs::Metadata) -> FileIdentity {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mut file_id = [0u8; 16];
        file_id[..8].copy_from_slice(&metadata.ino().to_be_bytes());
        FileIdentity::Available {
            platform: "unix",
            volume_id: metadata.dev(),
            file_id,
        }
    }
    #[cfg(windows)]
    {
        windows_identity_of_handle(metadata)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = metadata;
        FileIdentity::Unavailable
    }
}

#[cfg(windows)]
pub(crate) fn windows_identity_of_handle(_metadata: &fs::Metadata) -> FileIdentity {
    // Reached only via `identity_of_file` below, which supplies the
    // handle; this metadata-only entry cannot exist on windows.
    FileIdentity::Unavailable
}

/// Stamp of an opened file handle: identity and times both come from
/// the pinned inode, so a delete+recreate cannot alias through a
/// recycled inode number or a reopened path.
pub(crate) fn stamp_of_file(_file: &File, metadata: &fs::Metadata) -> SourceStamp {
    let (mtime_ns, ctime_ns) = stamp_times(metadata);
    let identity = {
        #[cfg(windows)]
        {
            use std::{mem::size_of, os::windows::io::AsRawHandle};
            use windows_sys::Win32::{
                Foundation::HANDLE,
                Storage::FileSystem::{FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO},
            };
            let mut info = FILE_ID_INFO::default();
            let result = unsafe {
                GetFileInformationByHandleEx(
                    _file.as_raw_handle() as HANDLE,
                    FileIdInfo,
                    (&mut info as *mut FILE_ID_INFO).cast(),
                    size_of::<FILE_ID_INFO>() as u32,
                )
            };
            if result == 0 {
                FileIdentity::Unavailable
            } else {
                FileIdentity::Available {
                    platform: "windows",
                    volume_id: info.VolumeSerialNumber,
                    file_id: info.FileId.Identifier,
                }
            }
        }
        #[cfg(not(windows))]
        {
            identity_of_handle(metadata)
        }
    };
    SourceStamp {
        identity,
        len: metadata.len(),
        mtime_ns,
        ctime_ns,
    }
}

/// Stamp of the file currently at `path` (publish-time revalidation
/// only). On unix the identity comes from the fresh metadata; on
/// windows it opens the path — a replaced file yields a different
/// identity there, which is exactly the mismatch being detected.
/// An `Unavailable` result is never treated as equal to anything:
/// callers must reject it (see `stage_and_publish`).
pub(crate) fn stamp_of_path(path: &Path, metadata: &fs::Metadata) -> SourceStamp {
    let (mtime_ns, ctime_ns) = stamp_times(metadata);
    SourceStamp {
        identity: file_identity(path, metadata),
        len: metadata.len(),
        mtime_ns,
        ctime_ns,
    }
}

// ---------------------------------------------------------------------------
// Fold plan: trigger + latest ranges, cloned under the cache mutex in
// O(keys) — bounded by distinct delegations, not by update count.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct FoldPlan {
    /// Newest `(start, end)` range per accepted key at plan time.
    pub(crate) latest_ranges: HashSet<(u64, u64)>,
    pub(crate) identity: FileIdentity,
    pub(crate) obsolete: u64,
    /// Reader's complete-line length at plan time. Lines after this
    /// offset were appended after planning and are always kept
    /// verbatim by the staged pass; lines at or before it drop iff
    /// they are not latest ranges. Prefix bytes are immutable under
    /// appends, so plan ranges stay exact for that territory.
    pub(crate) complete_len: u64,
}

fn live_bytes(cache: &SnapshotCache) -> u64 {
    cache.spans.values().map(|&(_, _, len, _)| len).sum()
}

fn trigger_fires(obsolete: u64, live: u64, next_fold_obsolete: u64) -> bool {
    obsolete >= COMPACT_MIN_OBSOLETE_BYTES
        && obsolete >= next_fold_obsolete
        && obsolete.saturating_mul(2) >= live
}

/// Snapshot of the maintenance trigger for one resident entry, when it
/// fires: exact obsolete scalar clears the floor and the backoff
/// threshold, and is at least half the live bytes. No file-size terms.
pub(crate) fn fold_plan(cache: &SnapshotCache) -> Option<FoldPlan> {
    if cache.spans.is_empty() || !cache.identity.is_available() {
        // Without a usable file identity no publish can be made safe
        // (delete+recreate could alias), so the sidecar stays
        // append-only on such filesystems instead of folding blind.
        return None;
    }
    let obsolete = cache.obsolete_bytes_total;
    if !trigger_fires(obsolete, live_bytes(cache), cache.next_fold_obsolete) {
        return None;
    }
    Some(FoldPlan {
        latest_ranges: cache
            .spans
            .values()
            .map(|&(start, end, _, _)| (start, end))
            .collect(),
        identity: cache.identity.clone(),
        obsolete,
        complete_len: cache.file_len,
    })
}

// ---------------------------------------------------------------------------
// Fold-failure backoff registry (unchanged semantics): decoupled from
// the overlay entry so eviction cannot erase the floor.
// ---------------------------------------------------------------------------

/// Record a fold failure's backoff floor in the decoupled retry
/// registry, without touching the resident overlay entry's maps. The
/// registry is the source of truth; a resident entry's copy is
/// re-derived from it on every load. `identity` is the file the failed
/// fold ran against, captured at plan time.
pub(crate) fn note_fold_failure_in(
    store: &Arc<Mutex<SnapshotCacheState>>,
    key: &CacheKey,
    identity: &FileIdentity,
    obsolete_at_failure: u64,
) {
    if let Ok(mut guard) = store.lock() {
        let mut floor = obsolete_at_failure.saturating_add(COMPACT_RETRY_INCREMENT_BYTES);
        if let Some(entry) = guard.entries.get(key) {
            floor = floor.max(entry.obsolete_bytes_total);
        }
        guard.next_tick = guard.next_tick.saturating_add(1);
        let tick = guard.next_tick;
        guard.retry.insert(
            key.clone(),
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
