//! The derived physical index for a session transcript.
//!
//! Layout offsets are disposable. They are reused only while the transcript's
//! file identity still matches, and every cache failure falls back to a scan.
//!
//! The layout also carries the facts a scoped history read needs without
//! decoding message bodies: which physical row owns which Task call, and the
//! Task calls themselves with their delegation identity and resume argument.
//! Those facts are rebuilt by the same append-only scan that produces offsets.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use anyhow::{Context, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{sniff_line_kind, swap_into_place, transcript_path, CanonicalPosition};

const LAYOUT_CACHE_MIN_LEN: u64 = 2 * 1024 * 1024;
const LAYOUT_CACHE_MAX_LAG: u64 = 4 * 1024 * 1024;
const LAYOUT_CACHE_MAGIC: &str = "PI-DESKTOP-TRANSCRIPT-LAYOUT";
const LAYOUT_CACHE_VERSION: &str = "5";
/// Ownership token for a message whose `parentToolCallId` is absent.
const TOP_LEVEL_OWNERSHIP: u32 = u32::MAX;
/// Bounds for the lazily proven last-line cache on a layout: at most this
/// many message ids, and only ids up to this many bytes are remembered.
/// An over-long key is simply never proven; its lookups keep scanning.
const PROVEN_LAST_MAX_ENTRIES: usize = 64;
const PROVEN_LAST_MAX_KEY_BYTES: usize = 256;
/// Resident (in-memory) bounds for the process layout cache: at most this
/// many session slots, and at most this many *estimated* resident bytes
/// across them (see `estimated_resident_bytes`, which reserves the lazy
/// canonical-ranks allocation each layout may grow on first canonical
/// read). Eviction is LRU by last claim/publish tick, runs only when a
/// publish inserts, and never removes the just-published entry: an
/// entry whose own estimate exceeds the byte budget is admitted alone
/// (all other resident entries evicted) rather than never cached, so a
/// single hot oversize session keeps hot hits instead of rescanning on
/// every read; alternating between several oversize sessions still
/// rescans per read, exactly as an unbounded cache that kept evicting
/// would, but never holds more than one oversize entry at a time.
/// Eviction drops only the cache's hold on a snapshot: held readers
/// keep their `Arc`, and the disk layout cache is untouched, so the
/// next read of an evicted session revalidates from disk/tail scan.
const LAYOUT_CACHE_MAX_ENTRIES: usize = 128;
const LAYOUT_CACHE_MAX_ESTIMATED_BYTES: usize = 64 * 1024 * 1024;

/// A stable identity available on filesystems that expose one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum FileIdentity {
    Available {
        platform: &'static str,
        volume_id: u64,
        file_id: [u8; 16],
    },
    #[default]
    Unavailable,
}

impl FileIdentity {
    pub(crate) fn is_available(&self) -> bool {
        matches!(self, Self::Available { .. })
    }

    fn write_tokens(&self, writer: &mut impl Write) -> std::io::Result<()> {
        match self {
            Self::Available {
                platform,
                volume_id,
                file_id,
            } => writeln!(writer, "{platform} {volume_id:x} {}", hex::encode(file_id)),
            Self::Unavailable => Err(std::io::Error::other("file identity is unavailable")),
        }
    }

    fn from_tokens(platform: &str, volume_id: &str, file_id: &str) -> Option<Self> {
        let expected_platform = if cfg!(unix) {
            "unix"
        } else if cfg!(windows) {
            "windows"
        } else {
            return None;
        };
        if platform != expected_platform {
            return None;
        }
        let volume_id = u64::from_str_radix(volume_id, 16).ok()?;
        let bytes = hex::decode(file_id).ok()?;
        let file_id: [u8; 16] = bytes.try_into().ok()?;
        Some(Self::Available {
            platform: expected_platform,
            volume_id,
            file_id,
        })
    }
}

/// One Task tool row in physical order, with the identities a scoped read
/// needs. `resume` is the raw `args.resume` value, not a resolved call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TaskCallIndex {
    pub(crate) message_index: usize,
    pub(crate) call_id: String,
    pub(crate) delegation_id: Option<String>,
    pub(crate) resume: Option<String>,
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
            canonical_ranks_cache: OnceLock::new(),
            proven_last: Mutex::new(HashMap::new()),
        }
    }
}

/// State of the effective-coordinate derivation (`effective_coords_of`)
/// after the rows seen so far. Kept on the layout so a tail append can
/// continue the derivation from the cached prefix instead of redoing the
/// whole file.
///
/// A *run* is a maximal sequence of stamped rows between barriers
/// (unnumbered rows, or the start of the line). The walk tracks the
/// running maximum over run *minima* so far: a fresh run is floored when
/// the smallest stamp seen in it so far fails to clear every earlier
/// barrier maximum. Once floored, every distinct stamp of the run maps
/// through the run's sorted-distinct table (`floor_table`: raw →
/// effective, chained as `max(raw, previous distinct effective + 1)`
/// from the barrier maximum), so raw stamp order and ties survive the
/// remap even when the run is physically inverted, and large stamps
/// keep their magnitude. A run that never floors keeps raw stamps
/// verbatim (pure stamped lines, including completion-order inversions).
///
/// Tail extension: when an append lands in a floored run, inserting its
/// stamp into the sorted table can renumber *later* distinct stamps of
/// that run, so `extend_effective_coords` re-derives only that run's
/// tail segment (from the run's first row) instead of the whole file.
/// Appends in a non-floored run, and barrier appends, stay O(1) per row
/// from the cached state.
#[derive(Debug, Clone, Default)]
pub(crate) struct CoordWalk {
    /// Effective coord of the most recent row (`0` before the first row).
    /// Pure stamped inversions can lower this; it is not a maximum.
    prev: i64,
    /// Running maximum of barrier coords and floored-run maxima: a new
    /// run floors when the smallest stamp of the run so far does not
    /// clear this. `0` until the first barrier or floored run.
    floor_max: i64,
    /// Smallest stamp of the current run so far (`None` between runs).
    run_min: Option<i64>,
    /// Whether the current run is floored at `floor_max` (its threshold).
    run_floored: bool,
    /// Barrier maximum the current floored run is remapped against
    /// (captured when the run floors; `floor_max` advances with the run's
    /// own coords, so insertions must chain from this threshold).
    run_threshold: i64,
    /// Sorted distinct raw stamps of a floored run → effective coords,
    /// ascending by raw. Empty unless the current run is floored.
    floor_table: Vec<(i64, i64)>,
    /// Stamp → effective coord of the current run's distinct stamps
    /// (raw identity while the run is not floored).
    run_coords: Vec<(i64, i64)>,
    /// Physical index where the current run starts (for tail rework).
    run_start: usize,
}

impl CoordWalk {
    /// Effective coord for one physical row.
    fn step(&mut self, index: usize, raw: i64) -> i64 {
        if raw <= 0 {
            // Barrier: unnumbered rows keep physical position past
            // everything before them, close the current run, and raise
            // the floor for later runs.
            let coord = (index as i64 + 1)
                .max(self.prev + 1)
                .max(self.floor_max + 1);
            self.prev = coord;
            self.floor_max = self.floor_max.max(coord);
            self.run_min = None;
            self.run_floored = false;
            self.floor_table.clear();
            self.run_coords.clear();
            self.run_start = index + 1;
            return coord;
        }
        if self.run_min.is_none() {
            self.run_start = index;
        }
        let coord = if self.run_floored {
            self.floored_coord(raw)
        } else if raw <= self.floor_max
            || self
                .run_min
                .is_some_and(|min| raw < min && min <= self.floor_max)
        {
            // The run overlaps an earlier barrier: floor the whole run
            // at the barrier maximum and remap every distinct stamp of
            // the run (seen so far and to come) through the sorted
            // table. Rows already emitted for this run are reworked by
            // the caller (`derive_effective_coords` buffers the run;
            // tail extension re-derives its segment).
            self.run_threshold = self.floor_max;
            self.run_floored = true;
            self.floor_table = sorted_floor_table(&self.run_coords, self.run_threshold);
            self.floored_coord(raw)
        } else {
            raw
        };
        self.run_min = Some(self.run_min.map_or(raw, |min| min.min(raw)));
        upsert_run_coord(&mut self.run_coords, raw, coord);
        if self.run_floored {
            self.floor_max = self.floor_max.max(coord);
        }
        self.prev = coord;
        coord
    }

    /// Effective coord of `raw` in a floored run, inserting it into the
    /// sorted table when unseen (renumbering later distinct stamps past
    /// the insertion point, which the tail-extension path reworks).
    fn floored_coord(&mut self, raw: i64) -> i64 {
        if let Ok(at) = self
            .floor_table
            .binary_search_by_key(&raw, |(stamp, _)| *stamp)
        {
            return self.floor_table[at].1;
        }
        let at = self.floor_table.partition_point(|(stamp, _)| *stamp < raw);
        let mut coord = raw.max(self.run_threshold + 1);
        if at > 0 {
            coord = coord.max(self.floor_table[at - 1].1 + 1);
        }
        self.floor_table.insert(at, (raw, coord));
        // Later distinct stamps must chain past the inserted coord.
        for entry in self.floor_table.iter_mut().skip(at + 1) {
            entry.1 = entry.1.max(coord + 1);
            coord = entry.1;
        }
        self.floor_table[at].1
    }
}

/// Insert or replace `(raw, coord)` keeping ascending raw order.
fn upsert_run_coord(table: &mut Vec<(i64, i64)>, raw: i64, coord: i64) {
    match table.binary_search_by_key(&raw, |(stamp, _)| *stamp) {
        Ok(at) => table[at].1 = coord,
        Err(at) => table.insert(at, (raw, coord)),
    }
}

/// The floored-run table for the distinct stamps seen so far: ascending
/// raw, each chained `max(raw, previous effective + 1)` starting from
/// `threshold + 1`.
fn sorted_floor_table(seen: &[(i64, i64)], threshold: i64) -> Vec<(i64, i64)> {
    let mut table: Vec<(i64, i64)> = seen.iter().map(|(raw, _)| (*raw, *raw)).collect();
    table.sort_unstable_by_key(|(raw, _)| *raw);
    table.dedup_by_key(|(raw, _)| *raw);
    let mut prev = threshold;
    for entry in &mut table {
        entry.1 = entry.0.max(prev + 1);
        prev = entry.1;
    }
    table
}

/// After stepping row `index`, rewrite the earlier rows of the current
/// run through the floored table when the run is floored: flooring
/// (possibly mid-run) and later stamp insertions renumber them. No-op
/// for barriers and non-floored runs — the fast pure path. `coords`
/// holds the rows before `index`.
fn rework_current_run(walk: &CoordWalk, announce: &[i64], coords: &mut [i64], index: usize) {
    if !walk.run_floored || announce[index] <= 0 {
        return;
    }
    for slot in walk.run_start..index.min(coords.len()) {
        let earlier = announce[slot];
        if earlier > 0 {
            if let Ok(at) = walk
                .floor_table
                .binary_search_by_key(&earlier, |(stamp, _)| *stamp)
            {
                coords[slot] = walk.floor_table[at].1;
            }
        }
    }
}

/// Effective canonical coordinates for one physical enumeration of stored
/// announce stamps (`0` = unnumbered): the shared derivation behind
/// `TranscriptLayout::effective_coord` and every sessions read path, so
/// the layout, full reads, scoped reads and compaction stamps can never
/// disagree. Stored stamps are never rewritten; this is in-memory only.
pub(crate) fn effective_coords_of(announce: &[i64]) -> Vec<i64> {
    let mut walk = CoordWalk::default();
    let mut coords = Vec::with_capacity(announce.len());
    for (index, &raw) in announce.iter().enumerate() {
        let coord = walk.step(index, raw);
        rework_current_run(&walk, announce, &mut coords, index);
        coords.push(coord);
    }
    coords
}

impl TranscriptLayout {
    /// Physical message-line count. Window offsets use this coordinate space,
    /// not the deduplicated message positions.
    pub fn message_count(&self) -> usize {
        self.message_offsets.len()
    }

    fn empty(identity: FileIdentity) -> Self {
        Self {
            identity,
            ..Self::default()
        }
    }

    /// Owning Task call for a physical row, if the row is nested.
    pub(crate) fn parent_call_id(&self, index: usize) -> Option<&str> {
        self.message_parent
            .get(index)
            .copied()
            .flatten()
            .and_then(|pool| self.parent_call_ids.get(pool as usize))
            .map(String::as_str)
    }

    /// Physical indexes of messages that no Task call owns.
    pub(crate) fn top_level_indices(&self) -> &[usize] {
        &self.top_level
    }

    /// First-announcement coordinate stored on a physical row (`0` = absent).
    pub(crate) fn announce_order(&self, index: usize) -> i64 {
        self.message_announce.get(index).copied().unwrap_or(0)
    }
    /// Causal anchor stored on a physical row (`0` = absent).
    pub(crate) fn context_anchor(&self, index: usize) -> i64 {
        self.message_anchor.get(index).copied().unwrap_or(0)
    }

    /// Structured canonical position of physical row `index`: the one
    /// tuple every canonical read ranks by. An anchored row sorts at
    /// `(contextAnchor, announceOrder)`; an unanchored stamped or legacy
    /// row at `(effectiveCoord, 0)` from the floored CoordWalk scalar.
    /// Hand-built layouts without a derived vec fall back to the raw rule
    /// inside `effective_coord`.
    pub(crate) fn canonical_position(&self, index: usize) -> CanonicalPosition {
        super::canonical_position_of(
            (self.announce_order(index) > 0).then(|| self.announce_order(index)),
            (self.context_anchor(index) > 0).then(|| self.context_anchor(index)),
            self.effective_coord(index),
        )
    }
    /// The one effective-coordinate derivation, shared by the layout and
    /// the sessions read paths (`effective_coords_of`): walk physical rows
    /// in order (see `CoordWalk::step`). Pure stamped and pure legacy
    /// lines derive the identity; a stamp sequence that already clears
    /// every earlier barrier coord is never moved.
    pub(crate) fn derive_effective_coords(&mut self) {
        self.invalidate_canonical_ranks();
        let mut walk = CoordWalk::default();
        let mut coords = Vec::with_capacity(self.message_announce.len());
        for (index, &raw) in self.message_announce.iter().enumerate() {
            let coord = walk.step(index, raw);
            rework_current_run(&walk, &self.message_announce, &mut coords, index);
            coords.push(coord);
        }
        self.max_effective = coords.iter().copied().max().unwrap_or(0);
        self.coord_walk = walk;
        self.effective_coords = coords;
    }

    /// Extend the derived coords for rows appended past the cached prefix
    /// (`start..` of `message_announce`), continuing the same walk from
    /// the cached tail state instead of re-deriving the whole file. Falls
    /// back to a full derivation when the cached prefix does not line up.
    pub(crate) fn extend_effective_coords(&mut self, start: usize) {
        self.invalidate_canonical_ranks();
        if self.effective_coords.len() != start || start > self.message_announce.len() {
            self.derive_effective_coords();
            return;
        }
        let mut walk = self.coord_walk.clone();
        for index in start..self.message_announce.len() {
            let raw = self.message_announce[index];
            let coord = walk.step(index, raw);
            rework_current_run(
                &walk,
                &self.message_announce,
                &mut self.effective_coords,
                index,
            );
            self.max_effective = self.max_effective.max(coord);
            self.effective_coords.push(coord);
        }
        self.coord_walk = walk;
        self.max_effective = self.effective_coords.iter().copied().max().unwrap_or(0);
    }
    /// Drop any derived canonical ranks. Every layout mutation must
    /// call this before changing rows, stamps, anchors or effective
    /// coords (including coord rework in `extend_effective_coords` and
    /// the in-place append scan): ranks are recomputed lazily on the
    /// next canonical read instead of being carried across a mutation.
    fn invalidate_canonical_ranks(&mut self) {
        self.canonical_ranks_cache.take();
    }

    /// Global canonical rank of every physical row: rows sorted by
    /// `(canonicalPosition, physicalPosition)` (see `canonical_position`).
    /// Legacy rows keep physical order among themselves. `ranks[i]` is the
    /// canonical position of physical row `i`. Computed once per
    /// snapshot on first request and reused until the next mutation.
    pub(crate) fn canonical_ranks(&self) -> &[usize] {
        self.canonical_ranks_cache.get_or_init(|| {
            let total = self.message_offsets.len();
            let mut order: Vec<usize> = (0..total).collect();
            order.sort_by_key(|&index| (self.canonical_position(index), index));
            let mut ranks = vec![0usize; total];
            for (rank, index) in order.into_iter().enumerate() {
                ranks[index] = rank;
            }
            ranks
        })
    }

    /// Effective canonical coordinate of physical row `index` (see
    /// `effective_coords_of`). Hand-built layouts without a derived vec
    /// fall back to the raw rule (stamp, else physical index + 1).
    pub(crate) fn effective_coord(&self, index: usize) -> i64 {
        match self.effective_coords.get(index) {
            Some(coord) => *coord,
            None => {
                let coord = self.announce_order(index);
                if coord > 0 {
                    coord
                } else {
                    index as i64 + 1
                }
            }
        }
    }

    /// Largest stored announcement coordinate (`0` when none carry one).
    pub(crate) fn max_announce(&self) -> i64 {
        self.message_announce.iter().copied().max().unwrap_or(0)
    }

    /// Largest effective canonical coordinate (`0` for an empty layout).
    /// This is the seed/fallback currency — the next new coordinate is
    /// always this value + 1, on every reopen. Hand-built layouts without
    /// a derived vec fall back to the raw maximum.
    pub(crate) fn max_effective_coord(&self) -> i64 {
        if self.effective_coords.is_empty() {
            let legacy_extent = self
                .message_announce
                .iter()
                .enumerate()
                .filter(|(_, coord)| **coord <= 0)
                .map(|(index, _)| index as i64 + 1)
                .max()
                .unwrap_or(0);
            return legacy_extent.max(self.max_announce());
        }
        self.max_effective
    }
    /// Whether any row's effective coord differs from the raw rule
    /// (stamp, else physical index + 1): `false` for every pure stamped,
    /// pure legacy, and non-overlapping layout, so read paths can skip
    /// reprojection work on the normal path. O(n) over the derived vec.
    pub(crate) fn coords_overlap(&self) -> bool {
        self.effective_coords
            .iter()
            .enumerate()
            .any(|(index, coord)| {
                let raw_rule = match self.message_announce.get(index) {
                    Some(stamp) if *stamp > 0 => *stamp,
                    _ => index as i64 + 1,
                };
                *coord != raw_rule
            })
    }

    /// The proven last physical line of `message_id` on this layout, if
    /// a backwards scan proved one and this snapshot has not been
    /// extended since. The lock is released before any file I/O;
    /// callers re-read and re-verify the line's identity themselves.
    pub(crate) fn proven_last_index(&self, message_id: &str) -> Option<usize> {
        if message_id.is_empty() || message_id.len() > PROVEN_LAST_MAX_KEY_BYTES {
            return None;
        }
        let guard = self.proven_last.lock().ok()?;
        let index = guard.get(message_id).copied()?;
        (index < self.message_count()).then_some(index)
    }

    /// Remember the last physical line a backwards scan just proved for
    /// `message_id` on this layout. Bounded: an over-long key is ignored,
    /// and a full map drops its older proofs rather than growing past
    /// the limit.
    pub(crate) fn remember_last_index(&self, message_id: &str, index: usize) {
        if message_id.is_empty()
            || message_id.len() > PROVEN_LAST_MAX_KEY_BYTES
            || index >= self.message_count()
        {
            return;
        }
        if let Ok(mut guard) = self.proven_last.lock() {
            if !guard.contains_key(message_id) && guard.len() >= PROVEN_LAST_MAX_ENTRIES {
                guard.clear();
            }
            guard.insert(message_id.to_string(), index);
        }
    }

    /// Drop one proof (a direct read found a different line there).
    pub(crate) fn forget_proven_last(&self, message_id: &str) {
        if let Ok(mut guard) = self.proven_last.lock() {
            guard.remove(message_id);
        }
    }

    /// Drop every proof. Called before an in-place scan extends this
    /// layout: after the extension the next lookup on each id re-proves
    /// its last line by scan. A shared snapshot is never mutated here --
    /// copy-on-write clones it first, and the clone starts empty.
    pub(crate) fn clear_proven_last(&self) {
        if let Ok(mut guard) = self.proven_last.lock() {
            guard.clear();
        }
    }

    pub(crate) fn task_calls(&self) -> &[TaskCallIndex] {
        &self.task_calls
    }

    /// Last physical Task row for `call_id`; duplicates are retries of one call.
    pub(crate) fn last_task_for_call(&self, call_id: &str) -> Option<&TaskCallIndex> {
        self.task_calls
            .iter()
            .rev()
            .find(|task| task.call_id == call_id)
    }

    pub(crate) fn rebuild_top_level(&mut self) {
        self.invalidate_canonical_ranks();
        self.top_level = self
            .message_parent
            .iter()
            .enumerate()
            .filter_map(|(index, parent)| parent.is_none().then_some(index))
            .collect();
    }

    fn extend_parent_call_id(&mut self, call_id: Option<&str>) -> Option<u32> {
        self.invalidate_canonical_ranks();
        let call_id = call_id?;
        if let Some(index) = self
            .parent_call_ids
            .iter()
            .position(|existing| existing == call_id)
        {
            return Some(index as u32);
        }
        let index = u32::try_from(self.parent_call_ids.len()).ok()?;
        self.parent_call_ids.push(call_id.to_string());
        Some(index)
    }
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct LayoutKey {
    data_dir: PathBuf,
    session_id: String,
}

/// One cache slot. `layout: None` is a transient placeholder left while the
/// append path holds the snapshot's `Arc` for a possible in-place scan; it
/// retains the slot token so that scan's publish can still claim the slot,
/// and it is replaced on publish or removed on error/invalidate. It never
/// accumulates: invalidate drops the whole slot and no tombstone remains.
/// `estimated_bytes` is the resident estimate charged for this slot (0
/// for a placeholder or tombstone); `last_used` is the eviction tick.
/// Placeholders are pinned: eviction never removes a slot an append is
/// refreshing, because that append must still be able to publish into it.
/// An evicted resident instead becomes a tombstone (`evicted: true`,
/// fresh token, no layout): a publisher that observed the slot vacant
/// before the fresher insert can then no longer refill it after the
/// eviction (its Vacant expectation cannot claim an occupied slot, and
/// pre-eviction Token holders were fenced by the fresh token), while a
/// token. Tombstones
/// occupy ordinary slots, so their number is bounded by the entry
/// budget and the oldest are reclaimed under entry pressure -- the
/// eviction loop rechecks the budgets after every victim, so entry
/// pressure may delete a tombstone created earlier in the very same
/// eviction pass; a stale
/// vacant publisher delayed past that reclamation can refill, which is
/// safe (the refill's identity/file-length still gate every read) and
/// avoids unbounded per-key tombstone state. A placeholder left by
/// the append demotion additionally carries `append_base`: O(1)
/// accounting metadata captured from the snapshot it took (charge,
/// identity, prefix lengths, implied prefix heap), so the append's
/// publish can reuse the previous charge without re-walking every
/// pooled id -- and without cloning the `Arc`, which would pin the
/// allocation the demotion exists to reuse in place. Resident and
/// tombstone slots carry no base: a resident's base is captured O(1)
/// from the layout itself at publish/demotion time, and a tombstone
/// must not lend its predecessor's charge to a refiller.
struct CachedLayout {
    token: u64,
    layout: Option<Arc<TranscriptLayout>>,
    estimated_bytes: usize,
    last_used: u64,
    evicted: bool,
    append_base: Option<AppendEstimateBase>,
}

/// O(1) accounting snapshot of a resident layout, captured at demotion
/// (or at publish, from the resident slot) for delta-charging the next
/// append: reading capacities/lengths of a constant number of vectors
/// plus subtracting their charge from the slot's recorded estimate
/// yields the implied prefix heap bytes, with no walk over pooled ids
/// or Task rows. The next publish recomputes every Vec/rank charge
/// from the *new* layout's actual capacities, so copy-on-write clone
/// shrinkage is reflected immediately and cannot accumulate; only the
/// prefix heap sum is carried, exactly once, which bounds any
/// copy-on-write slack overcharge to the slack present when it was
/// first carried rather than growing per append.
#[derive(Debug, Clone)]
struct AppendEstimateBase {
    identity: FileIdentity,
    file_len: u64,
    message_offsets_len: usize,
    compaction_offsets_len: usize,
    parent_call_ids_len: usize,
    task_calls_len: usize,
    prefix_heap_bytes: usize,
}

impl AppendEstimateBase {
    fn capture(layout: &TranscriptLayout, estimated_bytes: usize) -> Self {
        Self {
            identity: layout.identity.clone(),
            file_len: layout.file_len,
            message_offsets_len: layout.message_offsets.len(),
            compaction_offsets_len: layout.compaction_offsets.len(),
            parent_call_ids_len: layout.parent_call_ids.len(),
            task_calls_len: layout.task_calls.len(),
            prefix_heap_bytes: estimated_bytes.saturating_sub(non_heap_estimated_bytes(layout)),
        }
    }
}
struct LayoutCacheState {
    slots: HashMap<LayoutKey, CachedLayout>,
    next_token: u64,
    /// Bumped by every `invalidate`, even when the slot was already
    /// vacant. A publisher must present the epoch it observed together
    /// with its slot expectation, so a cold reader delayed across an
    /// invalidation cannot refill (or block) a slot that `invalidate`
    /// had nothing to remove. One global counter: O(1) per invalidate,
    /// no per-key tombstones.
    invalidate_epoch: u64,
    /// Monotonic LRU tick, issued on every claim and publish. Hot hits
    /// only stamp one slot (O(1) under the cache lock, no scan), and
    /// eviction runs only on insert, so a hot read never pays for the
    /// entries it did not touch.
    tick: u64,
    /// Running sum of resident slot estimates, maintained on every
    /// insert/replace/remove so eviction never re-estimates (rescans)
    /// resident layouts to decide what to drop.
    resident_bytes: usize,
}

/// What a publisher observed when its refresh started: the slot state
/// plus the invalidate epoch, captured atomically under the cache lock.
/// Tokens are monotonically issued integers, never addresses, so a dropped
/// snapshot's allocation cannot be impersonated by a later one (no ABA),
/// and the epoch fences off publishers that started before an
/// invalidation -- including the vacant-slot case, where there is no
/// token to compare against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PublishExpectation {
    Vacant { epoch: u64 },
    Token { token: u64, epoch: u64 },
}

impl PublishExpectation {
    fn epoch(self) -> u64 {
        match self {
            PublishExpectation::Vacant { epoch } => epoch,
            PublishExpectation::Token { epoch, .. } => epoch,
        }
    }
}

static TRANSCRIPT_LAYOUTS: OnceLock<Mutex<LayoutCacheState>> = OnceLock::new();

fn layout_cache() -> &'static Mutex<LayoutCacheState> {
    TRANSCRIPT_LAYOUTS.get_or_init(|| {
        Mutex::new(LayoutCacheState {
            slots: HashMap::new(),
            next_token: 1,
            invalidate_epoch: 0,
            tick: 0,
            resident_bytes: 0,
        })
    })
}

fn fresh_token(state: &mut LayoutCacheState) -> u64 {
    let token = state.next_token;
    state.next_token = token.wrapping_add(1);
    token
}

fn fresh_tick(state: &mut LayoutCacheState) -> u64 {
    state.tick = state.tick.wrapping_add(1);
    if state.tick == 0 {
        state.tick = 1;
    }
    state.tick
}

/// Estimated resident bytes charged for one layout: every owned
/// allocation's capacity (not just its length, so slack reserved for
/// appends counts), the string bodies behind the pooled ids, the
/// coord-walk tables, and a reserve for the lazy canonical ranks
/// (`message_count` usizes) that a canonical read may still grow on
/// this snapshot -- charging the allocation only after it exists
/// would let a wave of first canonical reads blow the budget after
/// admission. `proven_last` is bounded separately (at most 64 short
/// keys) and excluded. This is an estimate for eviction accounting,
/// never a correctness input: saturating arithmetic keeps a corrupt
/// or hand-built layout chargeable but panic-free.
fn estimated_resident_bytes(layout: &TranscriptLayout) -> usize {
    let mut bytes = non_heap_estimated_bytes(layout);
    for call_id in &layout.parent_call_ids {
        bytes = bytes.saturating_add(call_id.capacity());
    }
    for task in &layout.task_calls {
        bytes = bytes.saturating_add(task.call_id.capacity());
        if let Some(id) = &task.delegation_id {
            bytes = bytes.saturating_add(id.capacity());
        }
        if let Some(resume) = &task.resume {
            bytes = bytes.saturating_add(resume.capacity());
        }
    }
    bytes
}

/// Every capacity-based charge except pooled/Task string heaps: the
/// struct itself, all parallel Vec capacities, both coord-walk tables,
/// and the lazy canonical-ranks component (filled capacity, or a
/// reserve of one `usize` per row before the first canonical read).
/// O(1) in the number of pooled ids and Task rows -- it reads vector
/// capacities only, never their contents.
fn non_heap_estimated_bytes(layout: &TranscriptLayout) -> usize {
    let rows = layout.message_offsets.len();
    let mut bytes = std::mem::size_of::<TranscriptLayout>();
    let mut charge = |capacity: usize, elem: usize| {
        bytes = bytes.saturating_add(capacity.saturating_mul(elem));
    };
    charge(
        layout.message_offsets.capacity(),
        std::mem::size_of::<u64>(),
    );
    charge(
        layout.compaction_offsets.capacity(),
        std::mem::size_of::<u64>(),
    );
    charge(
        layout.message_parent.capacity(),
        std::mem::size_of::<Option<u32>>(),
    );
    charge(
        layout.message_announce.capacity(),
        std::mem::size_of::<i64>(),
    );
    charge(layout.message_anchor.capacity(), std::mem::size_of::<i64>());
    charge(
        layout.effective_coords.capacity(),
        std::mem::size_of::<i64>(),
    );
    charge(layout.top_level.capacity(), std::mem::size_of::<usize>());
    charge(
        layout.coord_walk.floor_table.capacity(),
        std::mem::size_of::<(i64, i64)>(),
    );
    charge(
        layout.coord_walk.run_coords.capacity(),
        std::mem::size_of::<(i64, i64)>(),
    );
    // Vec storage for the pooled ids and Task rows themselves: the
    // element charge covers every inline field (each `String` header
    // and each `Option<String>` discriminant/payload in a
    // `TaskCallIndex`); heap bodies are charged separately by the
    // caller, so nothing is double-counted.
    charge(
        layout.parent_call_ids.capacity(),
        std::mem::size_of::<String>(),
    );
    charge(
        layout.task_calls.capacity(),
        std::mem::size_of::<TaskCallIndex>(),
    );
    // Reserve for the lazy canonical ranks (see above); charged here
    // so the closure's borrow ends before the heap additions by callers.
    let ranks = if let Some(ranks) = layout.canonical_ranks_cache.get() {
        ranks.capacity()
    } else {
        rows
    };
    charge(ranks, std::mem::size_of::<usize>());
    bytes
}

/// Delta estimate against a captured `AppendEstimateBase`: Vec/rank
/// charges are recomputed from the new layout's actual capacities
/// (O(1) capacity reads), the carried prefix heap is added once, and
/// only strings appended past the captured prefix lengths are walked.
/// This keeps an append publish from re-walking every pooled id on
/// the hot append path -- the pre-budget publish was O(1), a naive
/// full re-estimate is O(parent ids + Task rows), and this is
/// O(appended ids) on the append path (full estimate only for cold,
/// rebuilt, or non-append publications). Prefix string slack lost by
/// a copy-on-write clone is not credited back, so the result may
/// modestly overstate -- the safe direction for a budget; Vec charges
/// are always recomputed from the new layout's actual capacities, so
/// that overcharge is bounded by the slack carried once and never
/// accumulates across appends.
/// Returns `None` when `layout` is not a monotonic append of the
/// captured snapshot (different identity, shorter file or prefix
/// vectors), letting the caller fall back to the full estimate --
/// replacements and truncations therefore always re-charge fully.
fn estimated_bytes_after_append_from_base(
    base: &AppendEstimateBase,
    layout: &TranscriptLayout,
) -> Option<usize> {
    if layout.identity != base.identity
        || layout.file_len < base.file_len
        || layout.message_offsets.len() < base.message_offsets_len
        || layout.compaction_offsets.len() < base.compaction_offsets_len
        || layout.parent_call_ids.len() < base.parent_call_ids_len
        || layout.task_calls.len() < base.task_calls_len
    {
        return None;
    }
    let mut bytes = non_heap_estimated_bytes(layout).saturating_add(base.prefix_heap_bytes);
    for call_id in &layout.parent_call_ids[base.parent_call_ids_len..] {
        bytes = bytes.saturating_add(call_id.capacity());
    }
    for task in &layout.task_calls[base.task_calls_len..] {
        bytes = bytes.saturating_add(task.call_id.capacity());
        if let Some(id) = &task.delegation_id {
            bytes = bytes.saturating_add(id.capacity());
        }
        if let Some(resume) = &task.resume {
            bytes = bytes.saturating_add(resume.capacity());
        }
    }
    Some(bytes)
}

/// Drop the resident-byte charge of a removed/replaced slot.
fn release_resident_charge(state: &mut LayoutCacheState, slot: &CachedLayout) {
    state.resident_bytes = state.resident_bytes.saturating_sub(slot.estimated_bytes);
}

/// Evict least-recently-used resident entries (smallest `last_used`)
/// until both budgets hold again, sparing `pinned` (the just-published
/// key) and every placeholder slot, whose in-flight append still has
/// to publish into it. Runs only under the cache lock on insert; the
/// scan is over slots (bounded by the entry budget), never over
/// layout contents. Evicting a resident converts its slot to a
/// tombstone (see `CachedLayout`): the byte charge is released and a
/// fresh token fences pre-eviction publishers, but the slot stays so
/// a stale Vacant publisher cannot refill it. Under entry pressure
/// the oldest tombstones are reclaimed outright (the loop rechecks
/// after every victim, so a tombstone made earlier in this same pass
/// may itself be deleted outright later in the pass) -- that is the
/// bounded window in which a very delayed vacant publisher could
/// refill, accepted to keep tombstone state bounded by the same
/// entry budget. Terminates with the pinned entry alone when it is
/// itself oversize -- the sole-admission rule in the budget consts.
fn evict_lru(state: &mut LayoutCacheState, pinned: &LayoutKey) {
    loop {
        let over_entries = state.slots.len() > LAYOUT_CACHE_MAX_ENTRIES;
        let over_bytes = state.resident_bytes > LAYOUT_CACHE_MAX_ESTIMATED_BYTES;
        if !over_entries && !over_bytes {
            return;
        }
        if over_entries {
            let oldest_tombstone = state
                .slots
                .iter()
                .filter(|(_, slot)| slot.evicted)
                .min_by_key(|(_, slot)| slot.last_used)
                .map(|(candidate, _)| candidate.clone());
            if let Some(victim) = oldest_tombstone {
                state.slots.remove(&victim);
                continue;
            }
        }
        let victim = state
            .slots
            .iter()
            .filter(|(candidate, slot)| *candidate != pinned && slot.layout.is_some())
            .min_by_key(|(_, slot)| slot.last_used)
            .map(|(candidate, _)| candidate.clone());
        let Some(victim) = victim else {
            return;
        };
        let charged = state
            .slots
            .get(&victim)
            .map(|slot| slot.estimated_bytes)
            .unwrap_or(0);
        let token = fresh_token(state);
        state.resident_bytes = state.resident_bytes.saturating_sub(charged);
        if let Some(slot) = state.slots.get_mut(&victim) {
            slot.token = token;
            slot.layout = None;
            slot.estimated_bytes = 0;
            slot.evicted = true;
            slot.append_base = None;
        }
    }
}

fn layout_key(data_dir: &Path, session_id: &str) -> LayoutKey {
    LayoutKey {
        data_dir: data_dir.to_path_buf(),
        session_id: session_id.to_string(),
    }
}

fn layout_cache_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    Ok(transcript_path(data_dir, session_id)?.with_extension("jsonl.layout"))
}

/// Observe the slot state and invalidate epoch for one refresh,
/// atomically under the cache lock. No lock is held across any I/O.
fn observe_layout_claim(key: &LayoutKey) -> (Arc<TranscriptLayout>, PublishExpectation) {
    match layout_cache().lock() {
        Ok(mut state) => {
            // A claim is a use: stamp LRU recency on the claimed slot
            // (occupied or placeholder) so a hot read protects its
            // entry from eviction. O(1): one slot, no scan.
            let tick = fresh_tick(&mut state);
            if let Some(slot) = state.slots.get_mut(key) {
                slot.last_used = tick;
            }
            match state.slots.get(key) {
                Some(slot) => (
                    slot.layout.clone().unwrap_or_default(),
                    PublishExpectation::Token {
                        token: slot.token,
                        epoch: state.invalidate_epoch,
                    },
                ),
                None => (
                    Arc::default(),
                    PublishExpectation::Vacant {
                        epoch: state.invalidate_epoch,
                    },
                ),
            }
        }
        // A poisoned lock publishes nothing either way; claim epoch 0.
        Err(_) => (Arc::default(), PublishExpectation::Vacant { epoch: 0 }),
    }
}

fn current_invalidate_epoch() -> u64 {
    layout_cache()
        .lock()
        .map(|state| state.invalidate_epoch)
        .unwrap_or(0)
}

/// Publish a refreshed snapshot into the process cache.
///
/// Publication is compare-and-swap on the state the refresh started
/// from: the invalidate epoch must still be current, a vacant slot is
/// filled only by a publisher that observed it vacant (cold read, or
/// layout recovery claiming the epoch immediately after its own
/// invalidate), and an occupied or placeholder slot is replaced only
/// by a publisher holding that slot's token. A reader delayed between
/// refresh and publish thus cannot regress a fresher publication, and
/// a pre-invalidate refresh cannot refill a slot that invalidate
/// vacated -- including a slot that was already vacant, which the epoch
/// bump covers without any per-key tombstone -- so a stale refill also
/// cannot block recovery's own vacant publish. A slot that already
/// holds this exact snapshot is left untouched (unchanged hot return);
/// that check is by `Arc` identity against the slot's own entry, never
/// by comparing raw addresses across the refresh, whose allocation may
/// have been dropped and reallocated at the same address. The
/// refresher still returns its own validated snapshot either way; a lost
/// publish only costs the next read one refresh from the cached base.
/// No lock is held across any I/O.
fn publish_layout(key: &LayoutKey, expected: PublishExpectation, layout: &Arc<TranscriptLayout>) {
    // Hot path first: a slot already holding this exact snapshot is a
    // no-op (stamp recency only). Estimating bytes or scanning for
    // eviction here would make every unchanged hot read pay O(rows)
    // or O(slots) work; the claim in `observe_layout_claim` already
    // stamped recency on the `session_layout` path, and stamping
    // again here keeps direct publishers (recovery, tests) honest.
    // This phase also captures O(1) accounting metadata for the
    // previous resident snapshot (if any) so an append publication can
    // reuse its charge instead of re-walking every pooled id. The
    // metadata comes from the resident layout itself, or from a
    // placeholder's demotion-captured base when the append path has
    // already taken the snapshot out of its slot -- the common
    // `session_layout` append case. No `Arc` is cloned here: pinning
    // the previous snapshot across the estimate window would defeat
    // the demotion's in-place allocation reuse. The compare-and-swap
    // itself is rechecked under the second lock in `publish_into`, so
    // a publisher racing the estimate window can only win or lose
    // cleanly.
    let mut previous_base: Option<AppendEstimateBase> = None;
    if let Ok(mut state) = layout_cache().lock() {
        let already = state
            .slots
            .get(key)
            .and_then(|slot| slot.layout.as_ref())
            .is_some_and(|entry| Arc::ptr_eq(entry, layout));
        if already {
            let tick = fresh_tick(&mut state);
            if let Some(slot) = state.slots.get_mut(key) {
                slot.last_used = tick;
            }
            return;
        }
        if let Some(slot) = state.slots.get(key) {
            match &slot.layout {
                Some(previous_layout) => {
                    previous_base = Some(AppendEstimateBase::capture(
                        previous_layout,
                        slot.estimated_bytes,
                    ));
                }
                // Append-demoted placeholder: reuse the base captured
                // when the snapshot was taken. Tombstones carry none.
                None => previous_base = slot.append_base.clone(),
            }
        }
    }
    // Estimate outside the lock; charged atomically with the insert.
    let estimated_bytes = match &previous_base {
        Some(base) => estimated_bytes_after_append_from_base(base, layout)
            .unwrap_or_else(|| estimated_resident_bytes(layout)),
        None => estimated_resident_bytes(layout),
    };
    if let Ok(mut state) = layout_cache().lock() {
        publish_into(&mut state, key, expected, layout, estimated_bytes);
    }
}

/// Lock-held publication core, split from `publish_layout` so tests
/// can drive the exact claim/evict/stale logic on a local
/// `LayoutCacheState` instead of racing the process-global cache.
/// Returns whether the slot now holds `layout` because of this call
/// or already did. A slot holding this exact snapshot is a no-op
/// (recency stamp only; no charge change, no eviction sweep), checked
/// by `Arc` identity against the slot's own entry. An evicted
/// tombstone is an ordinary occupied slot here: only a publisher
/// presenting its fresh token (or the already-present snapshot) can
/// replace it, never a stale Vacant or pre-eviction Token expectation.
fn publish_into(
    state: &mut LayoutCacheState,
    key: &LayoutKey,
    expected: PublishExpectation,
    layout: &Arc<TranscriptLayout>,
    estimated_bytes: usize,
) -> bool {
    if state
        .slots
        .get(key)
        .and_then(|slot| slot.layout.as_ref())
        .is_some_and(|entry| Arc::ptr_eq(entry, layout))
    {
        let tick = fresh_tick(state);
        if let Some(slot) = state.slots.get_mut(key) {
            slot.last_used = tick;
        }
        return true;
    }
    let allowed = expected.epoch() == state.invalidate_epoch
        && match state.slots.get(key) {
            None => matches!(expected, PublishExpectation::Vacant { .. }),
            Some(slot) => matches!(
                expected,
                PublishExpectation::Token { token, .. } if token == slot.token
            ),
        };
    if !allowed {
        return false;
    }
    let token = fresh_token(state);
    let tick = fresh_tick(state);
    if let Some(previous) = state.slots.insert(
        key.clone(),
        CachedLayout {
            token,
            layout: Some(layout.clone()),
            estimated_bytes,
            last_used: tick,
            evicted: false,
            append_base: None,
        },
    ) {
        release_resident_charge(state, &previous);
    }
    state.resident_bytes = state.resident_bytes.saturating_add(estimated_bytes);
    evict_lru(state, key);
    true
}

#[cfg(test)]
fn cached_expectation(key: &LayoutKey) -> PublishExpectation {
    observe_layout_claim(key).1
}

#[cfg(test)]
fn seed_cached_layout(key: &LayoutKey, layout: Arc<TranscriptLayout>) {
    let estimated_bytes = estimated_resident_bytes(&layout);
    if let Ok(mut state) = layout_cache().lock() {
        let token = fresh_token(&mut state);
        let tick = fresh_tick(&mut state);
        if let Some(previous) = state.slots.insert(
            key.clone(),
            CachedLayout {
                token,
                layout: Some(layout),
                estimated_bytes,
                last_used: tick,
                evicted: false,
                append_base: None,
            },
        ) {
            release_resident_charge(&mut state, &previous);
        }
        state.resident_bytes = state.resident_bytes.saturating_add(estimated_bytes);
        evict_lru(&mut state, key);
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

fn cache_rebuilt_layout(
    data_dir: &Path,
    session_id: &str,
    expected: PublishExpectation,
    layout: &Arc<TranscriptLayout>,
) {
    publish_layout(&layout_key(data_dir, session_id), expected, layout);
    if let Err(error) = store_layout_cache(data_dir, session_id, layout) {
        tracing::warn!(%error, "failed to persist rebuilt transcript layout cache");
    }
}

/// Refresh the supplied layout only after validating its file identity.
/// Production reads go through `session_layout`'s shared snapshot; this
/// owned form remains for tests.
#[cfg(test)]
pub fn refresh_layout(
    data_dir: &Path,
    session_id: &str,
    base: TranscriptLayout,
) -> Result<TranscriptLayout> {
    let shared = refresh_layout_shared(data_dir, session_id, Arc::new(base))?;
    Ok(Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone()))
}

fn refresh_layout_shared(
    data_dir: &Path,
    session_id: &str,
    base: Arc<TranscriptLayout>,
) -> Result<Arc<TranscriptLayout>> {
    let path = transcript_path(data_dir, session_id)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Arc::new(TranscriptLayout::default()))
        }
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    refresh_with_identity_shared(
        data_dir,
        session_id,
        base,
        metadata.len(),
        file_identity(&path, &metadata),
    )
}

#[cfg(test)]
fn refresh_with_identity(
    data_dir: &Path,
    session_id: &str,
    base: TranscriptLayout,
    length: u64,
    identity: FileIdentity,
) -> Result<TranscriptLayout> {
    let shared =
        refresh_with_identity_shared(data_dir, session_id, Arc::new(base), length, identity)?;
    Ok(Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone()))
}

fn refresh_with_identity_shared(
    data_dir: &Path,
    session_id: &str,
    base: Arc<TranscriptLayout>,
    length: u64,
    identity: FileIdentity,
) -> Result<Arc<TranscriptLayout>> {
    let path = transcript_path(data_dir, session_id)?;
    let mut shared =
        if identity.is_available() && base.identity == identity && base.file_len <= length {
            base
        } else {
            Arc::new(TranscriptLayout::empty(identity.clone()))
        };

    if !identity.is_available() {
        // Without a reliable identity, no existing offsets can be trusted.
        shared = Arc::new(TranscriptLayout::empty(identity));
    } else if shared.file_len == 0 {
        shared = Arc::new(
            load_layout_cache(data_dir, session_id, &identity, length)?
                .unwrap_or_else(|| TranscriptLayout::empty(identity.clone())),
        );
    }

    if length == shared.file_len {
        return Ok(shared);
    }
    let base_len = shared.file_len;
    // Copy-on-write: a uniquely owned Arc is mutated in place; a shared
    // snapshot held by old readers is cloned once so it stays stable.
    // The cache's own reference does not count as a reader: on this
    // mutation path only, take the cached snapshot out of its slot --
    // leaving a placeholder that retains the slot token -- so a
    // reader-free append can reuse the allocation, while publishers that
    // observed the slot in either state can still claim it on publish.
    // The lock is released before any scan I/O below.
    let demoted = {
        let key = layout_key(data_dir, session_id);
        layout_cache().lock().ok().and_then(|mut state| {
            let charged = match state.slots.get(&key) {
                Some(slot)
                    if slot
                        .layout
                        .as_ref()
                        .is_some_and(|entry| Arc::ptr_eq(entry, &shared)) =>
                {
                    Some(slot.estimated_bytes)
                }
                _ => None,
            }?;
            // The placeholder charges nothing while the append scan
            // runs; the refreshed snapshot is charged again on publish.
            state.resident_bytes = state.resident_bytes.saturating_sub(charged);
            match state.slots.get_mut(&key) {
                Some(slot) => {
                    // Capture O(1) accounting metadata from the
                    // snapshot being taken *before* the take, while
                    // its recorded charge is still on the slot: the
                    // placeholder carries it (charged at 0 meanwhile)
                    // so the append's publish can delta-charge
                    // without an `Arc` clone or a full re-walk.
                    let base = slot
                        .layout
                        .as_ref()
                        .map(|entry| AppendEstimateBase::capture(entry, charged));
                    slot.append_base = base;
                    slot.estimated_bytes = 0;
                    slot.layout.take().map(|entry| (slot.token, entry))
                }
                _ => None,
            }
        })
    };
    let mut placeholder_token = None;
    let owned = match demoted {
        Some((token, entry)) => {
            placeholder_token = Some(token);
            drop(shared);
            Arc::try_unwrap(entry).unwrap_or_else(|entry| (*entry).clone())
        }
        None => Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone()),
    };
    let layout = match scan_layout(&path, owned) {
        Ok(layout) => layout,
        Err(error) => {
            // Do not leave the placeholder behind: the next read starts
            // cold instead of publishing over a slot nobody is refreshing.
            if let Some(token) = placeholder_token {
                let key = layout_key(data_dir, session_id);
                if let Ok(mut state) = layout_cache().lock() {
                    if matches!(
                        state.slots.get(&key),
                        Some(slot) if slot.layout.is_none() && slot.token == token
                    ) {
                        state.slots.remove(&key);
                    }
                }
            }
            return Err(error);
        }
    };
    if base_len == 0 || layout.file_len.saturating_sub(base_len) >= LAYOUT_CACHE_MAX_LAG {
        if let Err(error) = store_layout_cache(data_dir, session_id, &layout) {
            tracing::warn!(%error, "failed to persist transcript layout cache");
        }
    }
    Ok(Arc::new(layout))
}

fn scan_current_file(data_dir: &Path, session_id: &str) -> Result<TranscriptLayout> {
    let path = transcript_path(data_dir, session_id)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TranscriptLayout::default())
        }
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    let identity = file_identity(&path, &metadata);
    scan_layout(&path, TranscriptLayout::empty(identity))
}

/// What the append scan needs from one message line. Parent identity is found
/// with a bounded byte scan; only Task rows are decoded.
struct MessageProbe {
    parent_call_id: Option<String>,
    announce_order: Option<i64>,
    context_anchor: Option<i64>,
    task: Option<ProbedTask>,
}

struct ProbedTask {
    call_id: Option<String>,
    delegation_id: Option<String>,
    resume: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskLineProbe {
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    blocks: Vec<TaskBlockProbe>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskBlockProbe {
    #[serde(rename = "type", default)]
    kind: Option<String>,
    #[serde(default)]
    call_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    args: Option<Value>,
    #[serde(default)]
    result: Option<Value>,
}

/// Read the JSON string value that follows `marker` (`"role":` etc.) without
/// decoding the rest of the line.
fn probe_string(line: &str, marker: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut index = line.find(marker)? + marker.len();
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'"' {
        return None;
    }
    let (_, next) = super::scan_json_string(bytes, index)?;
    serde_json::from_slice::<String>(&bytes[index..next]).ok()
}

/// Read a top-level JSON number field without decoding the message body.
///
/// Only a key at object depth one counts: a nested `result.meta.announceOrder`
/// must never shadow the record's own field. Quoted text is skipped, so a
/// marker inside message content cannot impersonate a field either.
fn probe_top_level_number(line: &str, marker: &str) -> Option<i64> {
    let bytes = line.as_bytes();
    let needle = marker.as_bytes();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut found = None;
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if depth == 1 && bytes[index..].starts_with(needle) {
            let mut cursor = index + needle.len();
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            let mut end = cursor;
            if end < bytes.len() && bytes[end] == b'-' {
                end += 1;
            }
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end > cursor && !(end == cursor + 1 && bytes[cursor] == b'-') {
                found = line[cursor..end].parse::<i64>().ok();
            }
            index = end.max(index + needle.len());
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
        index += 1;
    }
    found
}

fn probe_message(line: &str) -> MessageProbe {
    let parent_call_id = probe_string(line, "\"parentToolCallId\":");
    let task = line
        .contains("\"toolName\":\"Task\"")
        .then(|| {
            serde_json::from_str::<TaskLineProbe>(line)
                .ok()
                .and_then(|probe| {
                    if probe.tool_name.as_deref() != Some("Task") {
                        return None;
                    }
                    let block = probe
                        .blocks
                        .iter()
                        .find(|block| block.kind.as_deref() == Some("tool_call"))?;
                    if block.name.as_deref() != Some("Task") {
                        return None;
                    }
                    Some(ProbedTask {
                        call_id: block.call_id.clone().filter(|id| !id.is_empty()),
                        delegation_id: block
                            .result
                            .as_ref()
                            .and_then(|result| result.get("details"))
                            .and_then(|details| details.get("delegationId"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned),
                        resume: block
                            .args
                            .as_ref()
                            .and_then(|args| args.get("resume"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned),
                    })
                })
        })
        .flatten();
    MessageProbe {
        parent_call_id,
        announce_order: probe_top_level_number(line, "\"announceOrder\":")
            .filter(|order| *order > 0),
        context_anchor: probe_top_level_number(line, "\"contextAnchor\":")
            .filter(|anchor| *anchor > 0),
        task,
    }
}

/// Scan from the known complete-line prefix to EOF, extending the offsets and
/// the ownership / Task index.
fn scan_layout(path: &Path, mut layout: TranscriptLayout) -> Result<TranscriptLayout> {
    layout.invalidate_canonical_ranks();
    // This scan is about to extend the layout in place (or refresh a
    // copy-on-write clone, which already starts with no proofs): any
    // proven last line from before the extension may no longer be the
    // last copy, so clear before changing anything. Old readers keep
    // their own snapshot and its proofs untouched.
    layout.clear_proven_last();
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TranscriptLayout::default())
        }
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let mut offset = layout.file_len;
    let announce_start = layout.message_announce.len();
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .with_context(|| format!("seek {}", path.display()))?;
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        // A torn append is excluded until its newline arrives.
        if !line.ends_with('\n') {
            break;
        }
        let trimmed = line.trim_end();
        match sniff_line_kind(trimmed) {
            Some("message") => {
                let message_index = layout.message_offsets.len();
                let probe = probe_message(trimmed);
                let ownership = layout.extend_parent_call_id(probe.parent_call_id.as_deref());
                layout.message_offsets.push(offset);
                layout.message_parent.push(ownership);
                layout
                    .message_announce
                    .push(probe.announce_order.unwrap_or(0));
                layout
                    .message_anchor
                    .push(probe.context_anchor.unwrap_or(0));
                if let Some(task) = probe.task {
                    if let Some(call_id) = task.call_id {
                        layout.task_calls.push(TaskCallIndex {
                            message_index,
                            call_id,
                            delegation_id: task.delegation_id,
                            resume: task.resume,
                        });
                    }
                }
                if ownership.is_none() {
                    layout.top_level.push(message_index);
                }
            }
            Some("compaction") => layout.compaction_offsets.push(offset),
            _ => {}
        }
        offset += read as u64;
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    layout.file_len = offset;
    layout.rebuild_top_level();
    layout.extend_effective_coords(announce_start);
    Ok(layout)
}

macro_rules! cache_next {
    ($lines:expr) => {
        match $lines.next() {
            Some(line) => line,
            None => return Ok(None),
        }
    };
}

fn load_layout_cache(
    data_dir: &Path,
    session_id: &str,
    identity: &FileIdentity,
    current_len: u64,
) -> Result<Option<TranscriptLayout>> {
    if current_len < LAYOUT_CACHE_MIN_LEN {
        return Ok(None);
    }
    let cache_path = layout_cache_path(data_dir, session_id)?;
    let raw = match fs::read_to_string(&cache_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            tracing::warn!(%error, "failed to read transcript layout cache");
            return Ok(None);
        }
    };
    let mut lines = raw.lines();
    let mut tokens = lines.next().unwrap_or_default().split_ascii_whitespace();
    if tokens.next() != Some(LAYOUT_CACHE_MAGIC) || tokens.next() != Some(LAYOUT_CACHE_VERSION) {
        return Ok(None);
    }
    let (Some(platform), Some(volume), Some(file_id)) =
        (tokens.next(), tokens.next(), tokens.next())
    else {
        return Ok(None);
    };
    let Some(cached_identity) = FileIdentity::from_tokens(platform, volume, file_id) else {
        return Ok(None);
    };
    if &cached_identity != identity {
        return Ok(None);
    }
    let Some(file_len) = cache_next!(lines).trim().parse::<u64>().ok() else {
        return Ok(None);
    };
    if file_len < LAYOUT_CACHE_MIN_LEN || file_len > current_len {
        return Ok(None);
    }
    let mut counts = cache_next!(lines).split_ascii_whitespace();
    let (Some(message_count), Some(compaction_count)) = (
        counts.next().and_then(|token| token.parse::<usize>().ok()),
        counts.next().and_then(|token| token.parse::<usize>().ok()),
    ) else {
        return Ok(None);
    };
    let Some(offset_count) = message_count.checked_add(compaction_count) else {
        return Ok(None);
    };
    let Ok(file_len_usize) = usize::try_from(file_len) else {
        return Ok(None);
    };
    // A classified JSONL record needs at least `{"type":"message"}\n`;
    // reject impossible counts before reserving memory from cache input.
    if offset_count > file_len_usize / 19 {
        return Ok(None);
    }
    let mut offsets = Vec::with_capacity(offset_count);
    while offsets.len() < offset_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(offset) = token.parse::<u64>().ok() else {
                return Ok(None);
            };
            offsets.push(offset);
        }
        if offsets.len() > offset_count {
            return Ok(None);
        }
    }
    let mut ownership_head = cache_next!(lines).split_ascii_whitespace();
    if ownership_head.next() != Some("ownership") {
        return Ok(None);
    }
    let Some(declared_ownership) = ownership_head.next().and_then(|n| n.parse::<usize>().ok())
    else {
        return Ok(None);
    };
    if declared_ownership != message_count {
        return Ok(None);
    }
    let mut ownership_tokens = Vec::with_capacity(message_count);
    while ownership_tokens.len() < message_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(ownership) = token.parse::<u32>().ok() else {
                return Ok(None);
            };
            ownership_tokens.push(ownership);
        }
        if ownership_tokens.len() > message_count {
            return Ok(None);
        }
    }
    let mut announce_head = cache_next!(lines).split_ascii_whitespace();
    if announce_head.next() != Some("announce") {
        return Ok(None);
    }
    let Some(declared_announce) = announce_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if declared_announce != message_count {
        return Ok(None);
    }
    let mut message_announce = Vec::with_capacity(message_count);
    while message_announce.len() < message_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(order) = token.parse::<i64>().ok() else {
                return Ok(None);
            };
            message_announce.push(order);
        }
        if message_announce.len() > message_count {
            return Ok(None);
        }
    }
    let mut anchor_head = cache_next!(lines).split_ascii_whitespace();
    if anchor_head.next() != Some("anchor") {
        return Ok(None);
    }
    let Some(declared_anchor) = anchor_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if declared_anchor != message_count {
        return Ok(None);
    }
    let mut message_anchor = Vec::with_capacity(message_count);
    while message_anchor.len() < message_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(anchor) = token.parse::<i64>().ok() else {
                return Ok(None);
            };
            message_anchor.push(anchor);
        }
        if message_anchor.len() > message_count {
            return Ok(None);
        }
    }
    let mut pool_head = cache_next!(lines).split_ascii_whitespace();
    if pool_head.next() != Some("pool") {
        return Ok(None);
    }
    let Some(pool_count) = pool_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if pool_count > message_count {
        return Ok(None);
    }
    let mut parent_call_ids = Vec::with_capacity(pool_count);
    for _ in 0..pool_count {
        let Some(bytes) = hex::decode(cache_next!(lines).trim()).ok() else {
            return Ok(None);
        };
        let Some(call_id) = String::from_utf8(bytes).ok() else {
            return Ok(None);
        };
        parent_call_ids.push(call_id);
    }
    let mut tasks_head = cache_next!(lines).split_ascii_whitespace();
    if tasks_head.next() != Some("tasks") {
        return Ok(None);
    }
    let Some(task_count) = tasks_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if task_count > message_count {
        return Ok(None);
    }
    let mut task_calls = Vec::with_capacity(task_count);
    for _ in 0..task_count {
        let Some(value) = serde_json::from_str::<Value>(cache_next!(lines)).ok() else {
            return Ok(None);
        };
        let Some(message_index) = value
            .get("messageIndex")
            .and_then(Value::as_u64)
            .and_then(|index| usize::try_from(index).ok())
        else {
            return Ok(None);
        };
        let Some(call_id) = value.get("callId").and_then(Value::as_str) else {
            return Ok(None);
        };
        if message_index >= message_count || call_id.is_empty() {
            return Ok(None);
        }
        task_calls.push(TaskCallIndex {
            message_index,
            call_id: call_id.to_string(),
            delegation_id: value
                .get("delegationId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            resume: value
                .get("resume")
                .and_then(Value::as_str)
                .map(str::to_owned),
        });
    }
    let mut checksum = cache_next!(lines).split_ascii_whitespace();
    if checksum.next() != Some("checksum") {
        return Ok(None);
    }
    let Some(checksum) = checksum.next() else {
        return Ok(None);
    };
    if lines.next().is_some() {
        return Ok(None);
    }
    let mut message_offsets = Vec::with_capacity(message_count);
    let mut compaction_offsets = Vec::with_capacity(compaction_count);
    for (index, offset) in offsets.into_iter().enumerate() {
        if index < message_count {
            message_offsets.push(offset);
        } else {
            compaction_offsets.push(offset);
        }
    }
    let message_parent = ownership_tokens
        .into_iter()
        .map(|token| (token != TOP_LEVEL_OWNERSHIP).then_some(token))
        .collect();
    let mut layout = TranscriptLayout {
        message_offsets,
        compaction_offsets,
        file_len,
        identity: cached_identity,
        message_parent,
        message_announce,
        message_anchor,
        parent_call_ids,
        effective_coords: Vec::new(),
        max_effective: 0,
        coord_walk: CoordWalk::default(),
        task_calls,
        top_level: Vec::new(),
        canonical_ranks_cache: OnceLock::new(),
        proven_last: Mutex::new(HashMap::new()),
    };
    if layout
        .message_parent
        .iter()
        .flatten()
        .any(|index| *index as usize >= layout.parent_call_ids.len())
    {
        return Ok(None);
    }
    let transcript = transcript_path(data_dir, session_id)?;
    if checksum != layout_cache_digest(&layout)
        || !offsets_are_valid(&layout)
        || !prefix_ends_on_line_boundary(&transcript, file_len)?
        || !offsets_look_like_scan(&transcript, &layout)?
    {
        return Ok(None);
    }
    layout.rebuild_top_level();
    layout.derive_effective_coords();
    Ok(Some(layout))
}

fn offsets_are_valid(layout: &TranscriptLayout) -> bool {
    if layout
        .message_offsets
        .windows(2)
        .any(|pair| pair[0] >= pair[1])
        || layout
            .compaction_offsets
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
        || layout.message_parent.len() != layout.message_offsets.len()
        || layout.message_announce.len() != layout.message_offsets.len()
        || layout.message_anchor.len() != layout.message_offsets.len()
    {
        return false;
    }
    let mut messages = layout.message_offsets.iter().copied().peekable();
    let mut compactions = layout.compaction_offsets.iter().copied().peekable();
    let mut previous = None;
    loop {
        let next_message = messages.peek().copied();
        let next_compaction = compactions.peek().copied();
        let next = match (next_message, next_compaction) {
            (None, None) => break,
            (Some(message), Some(compaction)) if message == compaction => return false,
            (Some(message), Some(compaction)) if message < compaction => {
                messages.next();
                message
            }
            (Some(_), Some(compaction)) => {
                compactions.next();
                compaction
            }
            (Some(message), None) => {
                messages.next();
                message
            }
            (None, Some(compaction)) => {
                compactions.next();
                compaction
            }
        };
        if next >= layout.file_len || previous.is_some_and(|offset| offset >= next) {
            return false;
        }
        previous = Some(next);
    }
    true
}

fn prefix_ends_on_line_boundary(path: &Path, file_len: u64) -> Result<bool> {
    if file_len == 0 {
        return Ok(true);
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(file_len - 1))?;
    let mut byte = [0u8; 1];
    Ok(file.read_exact(&mut byte).is_ok() && byte[0] == b'\n')
}

fn offsets_look_like_scan(path: &Path, layout: &TranscriptLayout) -> Result<bool> {
    let head = layout
        .message_offsets
        .first()
        .map(|offset| (*offset, "message"))
        .into_iter()
        .chain(
            layout
                .compaction_offsets
                .first()
                .map(|offset| (*offset, "compaction")),
        );
    for (offset, kind) in head {
        if offset >= layout.file_len {
            return Ok(false);
        }
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut prefix = [0u8; 4096];
        let read = BufReader::new(file).read(&mut prefix)?;
        let text = String::from_utf8_lossy(&prefix[..read]);
        if sniff_line_kind(text.trim_end()) != Some(kind) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn hash_text(digest: &mut Sha256, text: &str) {
    digest.update((text.len() as u64).to_le_bytes());
    digest.update(text.as_bytes());
}

fn layout_cache_digest(layout: &TranscriptLayout) -> String {
    let mut digest = Sha256::new();
    digest.update(LAYOUT_CACHE_MAGIC.as_bytes());
    digest.update(LAYOUT_CACHE_VERSION.as_bytes());
    match &layout.identity {
        FileIdentity::Available {
            platform,
            volume_id,
            file_id,
        } => {
            digest.update(platform.as_bytes());
            digest.update(volume_id.to_le_bytes());
            digest.update(file_id);
        }
        FileIdentity::Unavailable => digest.update(b"unavailable"),
    }
    digest.update(layout.file_len.to_le_bytes());
    digest.update((layout.message_offsets.len() as u64).to_le_bytes());
    digest.update((layout.compaction_offsets.len() as u64).to_le_bytes());
    for offset in layout
        .message_offsets
        .iter()
        .chain(&layout.compaction_offsets)
    {
        digest.update(offset.to_le_bytes());
    }
    digest.update((layout.message_parent.len() as u64).to_le_bytes());
    for parent in &layout.message_parent {
        digest.update(parent.map_or(u32::MAX, |index| index).to_le_bytes());
    }
    digest.update((layout.message_announce.len() as u64).to_le_bytes());
    for order in &layout.message_announce {
        digest.update(order.to_le_bytes());
    }
    digest.update((layout.message_anchor.len() as u64).to_le_bytes());
    for anchor in &layout.message_anchor {
        digest.update(anchor.to_le_bytes());
    }
    digest.update((layout.parent_call_ids.len() as u64).to_le_bytes());
    for call_id in &layout.parent_call_ids {
        hash_text(&mut digest, call_id);
    }
    digest.update((layout.task_calls.len() as u64).to_le_bytes());
    for task in &layout.task_calls {
        digest.update((task.message_index as u64).to_le_bytes());
        hash_text(&mut digest, &task.call_id);
        match &task.delegation_id {
            Some(id) => {
                digest.update([1u8]);
                hash_text(&mut digest, id);
            }
            None => digest.update([0u8]),
        }
        match &task.resume {
            Some(id) => {
                digest.update([1u8]);
                hash_text(&mut digest, id);
            }
            None => digest.update([0u8]),
        }
    }
    hex::encode(digest.finalize())
}

fn store_layout_cache(data_dir: &Path, session_id: &str, layout: &TranscriptLayout) -> Result<()> {
    if layout.file_len < LAYOUT_CACHE_MIN_LEN || !layout.identity.is_available() {
        return Ok(());
    }
    let path = transcript_path(data_dir, session_id)?;
    let metadata = fs::metadata(&path)?;
    if metadata.len() != layout.file_len || file_identity(&path, &metadata) != layout.identity {
        return Ok(());
    }
    let cache = layout_cache_path(data_dir, session_id)?;
    let tmp = cache.with_extension("layout.tmp");
    {
        let mut writer = BufWriter::new(File::create(&tmp)?);
        writeln!(writer, "{LAYOUT_CACHE_MAGIC} {LAYOUT_CACHE_VERSION}")?;
        layout.identity.write_tokens(&mut writer)?;
        writeln!(writer, "{}", layout.file_len)?;
        writeln!(
            writer,
            "{} {}",
            layout.message_offsets.len(),
            layout.compaction_offsets.len()
        )?;
        for offsets in [&layout.message_offsets, &layout.compaction_offsets] {
            for (index, offset) in offsets.iter().enumerate() {
                if index % 8 == 7 {
                    writeln!(writer, "{offset}")?;
                } else {
                    write!(writer, "{offset} ")?;
                }
            }
            if !offsets.is_empty() && offsets.len() % 8 != 0 {
                writeln!(writer)?;
            }
        }
        writeln!(writer, "ownership {}", layout.message_parent.len())?;
        for (index, parent) in layout.message_parent.iter().enumerate() {
            if index % 16 == 15 {
                writeln!(writer, "{}", parent.map_or(u32::MAX, |index| index))?;
            } else {
                write!(writer, "{} ", parent.map_or(u32::MAX, |index| index))?;
            }
        }
        if !layout.message_parent.is_empty() && !layout.message_parent.len().is_multiple_of(16) {
            writeln!(writer)?;
        }
        writeln!(writer, "announce {}", layout.message_announce.len())?;
        for (index, order) in layout.message_announce.iter().enumerate() {
            if index % 16 == 15 {
                writeln!(writer, "{order}")?;
            } else {
                write!(writer, "{order} ")?;
            }
        }
        if !layout.message_announce.is_empty() && !layout.message_announce.len().is_multiple_of(16)
        {
            writeln!(writer)?;
        }
        writeln!(writer, "anchor {}", layout.message_anchor.len())?;
        for (index, anchor) in layout.message_anchor.iter().enumerate() {
            if index % 16 == 15 {
                writeln!(writer, "{anchor}")?;
            } else {
                write!(writer, "{anchor} ")?;
            }
        }
        if !layout.message_anchor.is_empty() && !layout.message_anchor.len().is_multiple_of(16) {
            writeln!(writer)?;
        }
        writeln!(writer, "pool {}", layout.parent_call_ids.len())?;
        for call_id in &layout.parent_call_ids {
            writeln!(writer, "{}", hex::encode(call_id.as_bytes()))?;
        }
        writeln!(writer, "tasks {}", layout.task_calls.len())?;
        for task in &layout.task_calls {
            writeln!(
                writer,
                "{}",
                serde_json::json!({
                    "messageIndex": task.message_index,
                    "callId": task.call_id,
                    "delegationId": task.delegation_id,
                    "resume": task.resume,
                })
            )?;
        }
        writeln!(writer, "checksum {}", layout_cache_digest(layout))?;
        writer.flush()?;
        writer.get_ref().sync_data()?;
    }
    swap_into_place(&tmp, &cache)
}

#[cfg(unix)]
pub(crate) fn file_identity(_path: &Path, metadata: &fs::Metadata) -> FileIdentity {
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
pub(crate) fn file_identity(path: &Path, _metadata: &fs::Metadata) -> FileIdentity {
    use std::{mem::size_of, os::windows::io::AsRawHandle};
    use windows_sys::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO},
    };

    let Ok(file) = File::open(path) else {
        return FileIdentity::Unavailable;
    };
    let mut info = FILE_ID_INFO::default();
    let result = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as HANDLE,
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if result == 0 {
        return FileIdentity::Unavailable;
    }
    FileIdentity::Available {
        platform: "windows",
        volume_id: info.VolumeSerialNumber,
        file_id: info.FileId.Identifier,
    }
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn file_identity(_path: &Path, _metadata: &fs::Metadata) -> FileIdentity {
    FileIdentity::Unavailable
}

#[cfg(test)]
#[path = "../transcripts_layout_tests.rs"]
mod tests;
