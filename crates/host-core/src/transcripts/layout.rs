//! The derived physical index for a session transcript.
//!
//! Layout offsets are disposable. They are reused only while the transcript's
//! file identity still matches, and every cache failure falls back to a scan.
//!
//! The layout also carries the facts a scoped history read needs without
//! decoding message bodies: which physical row owns which Task call, and the
//! Task calls themselves with their delegation identity and resume argument.
//! Those facts are rebuilt by the same append-only scan that produces offsets.

mod coord;
mod disk_cache;
mod identity;
mod index;
mod refresh;
mod resident;
mod scan;

use std::{
    collections::HashMap,
    fs::{self},
    path::Path,
    sync::{Arc, Mutex, OnceLock},
};

use anyhow::Result;

pub(crate) use coord::{effective_coords_of, CoordWalk};
#[cfg(test)]
use disk_cache::{LAYOUT_CACHE_MAGIC, LAYOUT_CACHE_MIN_LEN, LAYOUT_CACHE_VERSION};
pub(crate) use identity::file_identity;
pub use identity::FileIdentity;
use refresh::cache_rebuilt_layout;
#[cfg(test)]
pub use refresh::refresh_layout;
use refresh::refresh_layout_shared;
#[cfg(test)]
use refresh::refresh_with_identity;
#[cfg(test)]
use resident::{
    cached_expectation, estimated_bytes_after_append_from_base, estimated_resident_bytes,
    evict_lru, fresh_tick, publish_into, seed_cached_layout, AppendEstimateBase, CachedLayout,
    LayoutCacheState, LayoutKey, LAYOUT_CACHE_MAX_ENTRIES, LAYOUT_CACHE_MAX_ESTIMATED_BYTES,
};
use resident::{
    current_invalidate_epoch, layout_cache, layout_cache_path, layout_key, observe_layout_claim,
    publish_layout, release_resident_charge, PublishExpectation,
};
use scan::scan_current_file;

/// Bounds for the lazily proven last-line cache on a layout: at most this
/// many message ids, and only ids up to this many bytes are remembered.
/// An over-long key is simply never proven; its lookups keep scanning.
const PROVEN_LAST_MAX_ENTRIES: usize = 64;
const PROVEN_LAST_MAX_KEY_BYTES: usize = 256;

/// One Task tool row in physical order, with the identities a scoped read
/// needs. `resume` is the raw `args.resume` value, not a resolved call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TaskCallIndex {
    pub(crate) message_index: usize,
    pub(crate) call_id: String,
    pub(crate) delegation_id: Option<String>,
    pub(crate) resume: Option<String>,
    /// Whether this Task row's record meta carries a
    /// `nestedParentToolCallId` (the row descends from a nested lineage).
    /// A bounded facts read needs this for exact-Task rows it may keep;
    /// for inline rows it is probed from the meta at scan time.
    pub(crate) nested_parent: bool,
}

/// Physical layout of one transcript file: the byte offset of every message
/// and compaction line, plus the file prefix those offsets describe.
#[derive(Debug, Default)]
pub struct TranscriptLayout {
    /// Byte offset of each message line, in file order.
    pub message_offsets: Vec<u64>,
    /// Byte offset of each compaction line, in file order.
    pub compaction_offsets: Vec<u64>,
    /// Byte length of the file prefix this layout describes.
    pub file_len: u64,
    pub(crate) identity: FileIdentity,
    /// For each message line, the pool index of its `meta.parentToolCallId`.
    /// `None` is a top-level row.
    pub(crate) message_parent: Vec<Option<u32>>,
    /// Deduplicated parent tool-call ids referenced by `message_parent`.
    pub(crate) parent_call_ids: Vec<String>,
    /// Every Task tool row, in physical order.
    pub(crate) task_calls: Vec<TaskCallIndex>,
    /// Per message-line first-announcement coordinate (`announceOrder`).
    /// `0` means the record carries none (legacy); canonical reads fall back
    /// to the physical position for those rows. Parallel to
    /// `message_offsets`. Stored values are never rewritten.
    pub(crate) message_announce: Vec<i64>,
    /// Per message-line causal anchor (`contextAnchor`): raw stamp of the
    /// consumed input the row's generation answered; `0` when absent.
    /// Parallel to `message_offsets`.
    pub(crate) message_anchor: Vec<i64>,
    /// Effective canonical coordinate per physical row, derived from
    /// `message_announce` by `derive_effective_coords` on scan/load and
    /// extended on tail appends (`extend_effective_coords`). Parallel to
    /// `message_offsets`; empty only on hand-built layouts, which fall
    /// back to the raw rule in `effective_coord`.
    pub(crate) effective_coords: Vec<i64>,
    /// Largest entry of `effective_coords` (`0` when empty): the seed /
    /// fallback currency — the next new coordinate is always this + 1.
    pub(crate) max_effective: i64,
    /// Walk state after the last derived row, so a tail append continues
    /// the derivation exactly where the cached prefix left off.
    pub(crate) coord_walk: CoordWalk,
    /// Physical indexes of top-level messages, in file order.
    pub(crate) top_level: Vec<usize>,
    /// Per message-line packed-child identity (`None` for inline rows).
    /// Parallel to `message_offsets`; empty on hand-built layouts, which
    /// readers treat as all-inline.
    pub(crate) message_child: Vec<Option<super::child_pack::ChildRefMeta>>,
    /// Lazily derived global canonical ranks, filled only on the first
    /// canonical read of this snapshot and reused until a layout
    /// mutation invalidates it. Deliberately excluded from `Clone`:
    /// a cloned layout starts with an empty cache, so a copy-on-write
    /// append never deep-copies a filled ranking.
    pub(crate) canonical_ranks_cache: OnceLock<Vec<usize>>,
    /// Last physical line per message id, proven lazily by a backwards
    /// window scan on this exact layout snapshot. Reuse is only ever on
    /// the snapshot that proved it: `Clone` starts an empty map (so a
    /// copy-on-write append never inherits a proof), an in-place scan
    /// clears the map before it extends this layout, and invalidation
    /// or rewrite starts from a fresh layout. Stores positions only,
    /// never message bodies; nothing here is persisted.
    pub(crate) proven_last: Mutex<HashMap<String, usize>>,
}

impl Clone for TranscriptLayout {
    fn clone(&self) -> Self {
        Self {
            message_offsets: self.message_offsets.clone(),
            compaction_offsets: self.compaction_offsets.clone(),
            file_len: self.file_len,
            identity: self.identity.clone(),
            message_parent: self.message_parent.clone(),
            parent_call_ids: self.parent_call_ids.clone(),
            task_calls: self.task_calls.clone(),
            message_announce: self.message_announce.clone(),
            message_anchor: self.message_anchor.clone(),
            effective_coords: self.effective_coords.clone(),
            max_effective: self.max_effective,
            coord_walk: self.coord_walk.clone(),
            top_level: self.top_level.clone(),
            message_child: self.message_child.clone(),
            canonical_ranks_cache: OnceLock::new(),
            proven_last: Mutex::new(HashMap::new()),
        }
    }
}

/// Return an up-to-date layout, reusing the process cache or a validated disk
/// cache and scanning only the appended tail.
pub(crate) fn session_layout(data_dir: &Path, session_id: &str) -> Result<Arc<TranscriptLayout>> {
    let key = layout_key(data_dir, session_id);
    let (cached, expected) = observe_layout_claim(&key);
    // No lock is held across the metadata/scan I/O in refresh.
    let layout = refresh_layout_shared(data_dir, session_id, cached)?;
    // Always offer the claim: `publish_layout` no-ops when the slot
    // already holds this snapshot. Comparing raw `Arc` addresses here
    // would be unsound -- a uniquely owned append drops the old
    // allocation (`try_unwrap`) and the refreshed `Arc::new` may land
    // at the same address, which must not skip publishing over the
    // placeholder the append left behind.
    publish_layout(&key, expected, &layout);
    Ok(layout)
}

/// Remove both derived cache layers after a rewrite or session deletion.
/// Cleanup failure is diagnostic only; file identity still prevents the stale
/// disk cache from being trusted on the next read.
pub(crate) fn invalidate(data_dir: &Path, session_id: &str) {
    if let Ok(mut state) = layout_cache().lock() {
        state.invalidate_epoch = state.invalidate_epoch.wrapping_add(1);
        if let Some(slot) = state.slots.remove(&layout_key(data_dir, session_id)) {
            release_resident_charge(&mut state, &slot);
        }
    }
    let mut paths = Vec::new();
    if let Ok(cache) = layout_cache_path(data_dir, session_id) {
        paths.push(cache.with_extension("layout.tmp"));
        paths.push(cache);
    }
    for path in paths {
        if let Err(error) = fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(%error, "failed to invalidate transcript layout cache");
            }
        }
    }
}

/// A boundary failure means an indexed offset does not point at the expected
/// JSONL line. It is distinct from transcript I/O or decoding failures so the
/// common read path can rebuild once and retry.
#[derive(Debug, thiserror::Error)]
#[error("transcript layout boundary is invalid")]
pub(crate) struct InvalidLayoutBoundary;

pub(crate) fn invalid_boundary() -> anyhow::Error {
    InvalidLayoutBoundary.into()
}

/// Rebuild once after an indexed read detects a stale/corrupt boundary. The
/// retry always bypasses the disk cache and callers recompute their selection
/// from the rebuilt message count.
pub(crate) fn with_layout_recovery<T>(
    data_dir: &Path,
    session_id: &str,
    mut operation: impl FnMut(&TranscriptLayout) -> Result<T>,
) -> Result<T> {
    let first = session_layout(data_dir, session_id)?;
    match operation(&first) {
        Ok(value) => Ok(value),
        Err(error) if error.is::<InvalidLayoutBoundary>() => {
            invalidate(data_dir, session_id);
            let claim = PublishExpectation::Vacant {
                epoch: current_invalidate_epoch(),
            };
            let rebuilt = Arc::new(scan_current_file(data_dir, session_id)?);
            cache_rebuilt_layout(data_dir, session_id, claim, &rebuilt);
            match operation(&rebuilt) {
                Err(error) if error.is::<InvalidLayoutBoundary>() => {
                    Err(error.context("transcript layout remained invalid after one full rebuild"))
                }
                result => result,
            }
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
#[path = "../transcripts_layout_tests.rs"]
mod tests;
