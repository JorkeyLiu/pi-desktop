//! The layout index itself: physical offsets plus the per-row facts a
//! scoped or canonical read needs (ownership, announce stamps, anchors,
//! effective coords, Task rows, lazy canonical ranks, proven-last cache),
//! and every accessor/mutation over them.

use super::super::CanonicalPosition;
use super::{
    coord::{rework_current_run, CoordWalk},
    FileIdentity, TaskCallIndex, TranscriptLayout, PROVEN_LAST_MAX_ENTRIES,
    PROVEN_LAST_MAX_KEY_BYTES,
};

impl TranscriptLayout {
    /// Physical message-line count. Window offsets use this coordinate space,
    /// not the deduplicated message positions.
    pub fn message_count(&self) -> usize {
        self.message_offsets.len()
    }

    pub(super) fn empty(identity: FileIdentity) -> Self {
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

    /// Packed-child identity of a physical row, when its owner line is a
    /// `child_ref`. Hand-built/short layouts answer `None` (inline).
    pub(crate) fn child_ref(
        &self,
        index: usize,
    ) -> Option<&super::super::child_pack::ChildRefMeta> {
        self.message_child.get(index).and_then(Option::as_ref)
    }

    /// The indexed call id of a packed child row, when it carries one.
    pub(crate) fn child_call_id(&self, index: usize) -> Option<&str> {
        self.child_ref(index)
            .and_then(|meta| meta.call_id.as_deref())
    }

    /// Whether any row is a packed child.
    pub(crate) fn has_child_rows(&self) -> bool {
        self.message_child.iter().any(Option::is_some)
    }

    /// The deduplicated parent call ids referenced by packed/inline rows.
    pub(crate) fn parent_call_pool(&self) -> &[String] {
        &self.parent_call_ids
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
        super::super::canonical_position_of(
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
    pub(super) fn invalidate_canonical_ranks(&mut self) {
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

    pub(super) fn extend_parent_call_id(&mut self, call_id: Option<&str>) -> Option<u32> {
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
