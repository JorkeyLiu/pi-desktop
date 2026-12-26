//! The effective-coordinate derivation: raw announce stamps mapped to the
//! one canonical coordinate every read path shares (see
//! `effective_coords_of`). Pure stamped and pure legacy lines derive the
//! identity; a stamped run that fails to clear an earlier barrier is
//! remapped as a whole through its sorted-distinct floor table.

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
    pub(super) floor_table: Vec<(i64, i64)>,
    /// Stamp → effective coord of the current run's distinct stamps
    /// (raw identity while the run is not floored).
    pub(super) run_coords: Vec<(i64, i64)>,
    /// Physical index where the current run starts (for tail rework).
    run_start: usize,
}

impl CoordWalk {
    /// Effective coord for one physical row.
    pub(super) fn step(&mut self, index: usize, raw: i64) -> i64 {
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
pub(super) fn rework_current_run(
    walk: &CoordWalk,
    announce: &[i64],
    coords: &mut [i64],
    index: usize,
) {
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
