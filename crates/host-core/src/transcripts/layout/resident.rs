//! The process-resident layout cache: slot/token/epoch publication, the
//! 128-entry / 64 MiB estimated-byte budget with LRU eviction, and the
//! captured-prefix (delta) charging an append publish reuses.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use anyhow::Result;

use super::super::transcript_path;
use super::{FileIdentity, TaskCallIndex, TranscriptLayout};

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
pub(super) const LAYOUT_CACHE_MAX_ENTRIES: usize = 128;
pub(super) const LAYOUT_CACHE_MAX_ESTIMATED_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub(super) struct LayoutKey {
    pub(super) data_dir: PathBuf,
    pub(super) session_id: String,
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
pub(super) struct CachedLayout {
    pub(super) token: u64,
    pub(super) layout: Option<Arc<TranscriptLayout>>,
    pub(super) estimated_bytes: usize,
    pub(super) last_used: u64,
    pub(super) evicted: bool,
    pub(super) append_base: Option<AppendEstimateBase>,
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
pub(super) struct AppendEstimateBase {
    pub(super) identity: FileIdentity,
    pub(super) file_len: u64,
    pub(super) message_offsets_len: usize,
    pub(super) compaction_offsets_len: usize,
    pub(super) parent_call_ids_len: usize,
    pub(super) task_calls_len: usize,
    pub(super) prefix_heap_bytes: usize,
}

impl AppendEstimateBase {
    pub(super) fn capture(layout: &TranscriptLayout, estimated_bytes: usize) -> Self {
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
pub(super) struct LayoutCacheState {
    pub(super) slots: HashMap<LayoutKey, CachedLayout>,
    pub(super) next_token: u64,
    /// Bumped by every `invalidate`, even when the slot was already
    /// vacant. A publisher must present the epoch it observed together
    /// with its slot expectation, so a cold reader delayed across an
    /// invalidation cannot refill (or block) a slot that `invalidate`
    /// had nothing to remove. One global counter: O(1) per invalidate,
    /// no per-key tombstones.
    pub(super) invalidate_epoch: u64,
    /// Monotonic LRU tick, issued on every claim and publish. Hot hits
    /// only stamp one slot (O(1) under the cache lock, no scan), and
    /// eviction runs only on insert, so a hot read never pays for the
    /// entries it did not touch.
    pub(super) tick: u64,
    /// Running sum of resident slot estimates, maintained on every
    /// insert/replace/remove so eviction never re-estimates (rescans)
    /// resident layouts to decide what to drop.
    pub(super) resident_bytes: usize,
}

/// What a publisher observed when its refresh started: the slot state
/// plus the invalidate epoch, captured atomically under the cache lock.
/// Tokens are monotonically issued integers, never addresses, so a dropped
/// snapshot's allocation cannot be impersonated by a later one (no ABA),
/// and the epoch fences off publishers that started before an
/// invalidation -- including the vacant-slot case, where there is no
/// token to compare against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PublishExpectation {
    Vacant { epoch: u64 },
    Token { token: u64, epoch: u64 },
}

impl PublishExpectation {
    pub(super) fn epoch(self) -> u64 {
        match self {
            PublishExpectation::Vacant { epoch } => epoch,
            PublishExpectation::Token { epoch, .. } => epoch,
        }
    }
}

static TRANSCRIPT_LAYOUTS: OnceLock<Mutex<LayoutCacheState>> = OnceLock::new();

pub(super) fn layout_cache() -> &'static Mutex<LayoutCacheState> {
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

pub(super) fn fresh_token(state: &mut LayoutCacheState) -> u64 {
    let token = state.next_token;
    state.next_token = token.wrapping_add(1);
    token
}

pub(super) fn fresh_tick(state: &mut LayoutCacheState) -> u64 {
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
pub(super) fn estimated_resident_bytes(layout: &TranscriptLayout) -> usize {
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
pub(super) fn estimated_bytes_after_append_from_base(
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
pub(super) fn release_resident_charge(state: &mut LayoutCacheState, slot: &CachedLayout) {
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
pub(super) fn evict_lru(state: &mut LayoutCacheState, pinned: &LayoutKey) {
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

pub(super) fn layout_key(data_dir: &Path, session_id: &str) -> LayoutKey {
    LayoutKey {
        data_dir: data_dir.to_path_buf(),
        session_id: session_id.to_string(),
    }
}

pub(super) fn layout_cache_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    Ok(transcript_path(data_dir, session_id)?.with_extension("jsonl.layout"))
}

/// Observe the slot state and invalidate epoch for one refresh,
/// atomically under the cache lock. No lock is held across any I/O.
pub(super) fn observe_layout_claim(key: &LayoutKey) -> (Arc<TranscriptLayout>, PublishExpectation) {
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

pub(super) fn current_invalidate_epoch() -> u64 {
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
pub(super) fn publish_layout(
    key: &LayoutKey,
    expected: PublishExpectation,
    layout: &Arc<TranscriptLayout>,
) {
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
pub(super) fn publish_into(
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
pub(super) fn cached_expectation(key: &LayoutKey) -> PublishExpectation {
    observe_layout_claim(key).1
}

#[cfg(test)]
pub(super) fn seed_cached_layout(key: &LayoutKey, layout: Arc<TranscriptLayout>) {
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
