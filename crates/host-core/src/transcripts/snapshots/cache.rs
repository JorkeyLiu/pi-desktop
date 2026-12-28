//! In-process overlay cache: bounded entries, incremental LRU accounting,
//! and the decoupled fold-failure retry registry.

use anyhow::{Context, Result};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use serde_json::Value;

use super::super::layout::{file_identity, FileIdentity};
use super::record::{index_key, snapshot_path, SnapshotLine, SNAPSHOT_SCHEMA};
use super::MessageRecord;

/// Resident bounds for the process overlay cache, mirroring the layout
/// cache's budgets: at most this many session slots and at most this
/// many *estimated* resident bytes across them. Charges are estimates
/// for eviction accounting only (see `message_estimated_bytes`), never
/// a correctness input. An entry whose own estimate exceeds the byte
/// budget is admitted alone (every other resident entry evicted)
/// rather than never cached — see the module doc.
pub(super) const SNAPSHOT_CACHE_MAX_ENTRIES: usize = 128;
pub(super) const SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES: u64 = 64 * 1024 * 1024;
/// Bound for the decoupled fold-failure registry, in entries. Each
/// entry is one session key, one file identity, and two scalars — no
/// message bodies — so a slot bound (LRU) is its whole budget.
pub(super) const FOLD_RETRY_MAX_ENTRIES: usize = 128;
/// Estimated aside from string capacities for one accepted key: the
/// two index-map slots (`by_key`, `spans`), their hash overhead, and
/// the span tuple / `MessageRecord` headers the capacities don't cover.
const ESTIMATED_PER_ACCEPTED_KEY: u64 = 128;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct CacheKey {
    pub(super) data_dir: PathBuf,
    pub(super) session_id: String,
}
#[derive(Debug, Clone, Default)]
pub(super) struct SnapshotCache {
    pub(super) identity: FileIdentity,
    pub(super) file_len: u64,
    /// `(callId, delegationId)` -> newest accepted Task record.
    pub(super) by_key: HashMap<String, MessageRecord>,
    /// key -> (newest line start, newest line end, live line bytes,
    /// estimated resident charge), for schema-1 lines this session
    /// actually reads. The live bytes are the sum of the third
    /// component and the charges of the fourth; foreign/malformed/
    /// newer lines never enter either map.
    pub(super) spans: HashMap<String, (u64, u64, u64, u64)>,
    /// Bytes of accepted lines a newer accepted line for the same key
    /// superseded, a scalar derived from the latest spans alone:
    /// complete accepted bytes minus live span bytes. Tracking is this
    /// one counter — never a per-update range set — so updates past any
    /// file size cost O(1) memory each. A fold decides keep/drop from
    /// the latest ranges it stages against, never from this scalar.
    pub(super) obsolete_bytes_total: u64,
    /// Fold backoff floor loaded from the decoupled retry registry
    /// (see `FoldRetryState`) at cache-entry load: after a failed
    /// fold, do not retry until `obsolete_bytes_total` reaches this
    /// value. The registry is the source of truth; this copy is
    /// refreshed on every `with_cache` entry so eviction/reload of
    /// this entry cannot lose the backoff.
    pub(super) next_fold_obsolete: u64,
    /// Estimated resident bytes charged for this entry: owned heap in
    /// the key, every `by_key` message, and the span map, plus a fixed
    /// per-entry aside. Updated incrementally at accepted-line
    /// insert/replace in the tail scan, so a cache hit never re-walks
    /// resident messages to re-charge them.
    pub(super) estimated_bytes: u64,
    /// LRU tick of last `with_cache` use (see `SnapshotCacheState`).
    pub(super) last_used: u64,
    /// True when the bytes past `file_len` form an unterminated tail that
    /// fully parses as this session's schema-1 line. Classified during the
    /// tail scan that already buffers that line — at any size, with no
    /// scan-ceiling exception — so the append path can fence exactly this
    /// shape without re-reading or re-allocating the tail to decide. The
    /// tail is still never accepted as an overlay.
    pub(super) torn_tail_accepted: bool,
}

/// Fold-failure backoff for one session, decoupled from its overlay
/// entry so capacity eviction (which drops the entry) cannot erase the
/// backoff floor and make the next reload retry a failing fold
/// immediately. Keyed additionally by file identity: a replaced or
/// shrunken sidecar recomputes its obsolete accounting from scratch,
/// so a floor recorded against the old file must not gate (or, after
/// reload, be lost into) the new one. Cleared on sidecar invalidation
/// (`clear_cache`: discard, rewrite, successful fold) and when the
/// file vanishes or its identity changes.
#[derive(Debug, Clone)]
pub(super) struct FoldRetryState {
    pub(super) identity: FileIdentity,
    pub(super) next_fold_obsolete: u64,
    pub(super) last_used: u64,
}

/// The whole process snapshot-cache state behind one mutex: resident
/// overlay entries, the decoupled fold-retry registry, their summed
/// estimated charge, and the monotonic LRU tick issued on every
/// `with_cache` publish. The tick stamp on publish is the only
/// hot-path bookkeeping (O(1)); the LRU victim scan runs only when a
/// publish lands over budget and scans at most `entries` (itself
/// bounded by the slot budget + 1), never entry contents.
#[derive(Debug, Default)]
pub(super) struct SnapshotCacheState {
    pub(super) entries: HashMap<CacheKey, SnapshotCache>,
    pub(super) retry: HashMap<CacheKey, FoldRetryState>,
    pub(super) resident_bytes: u64,
    pub(super) next_tick: u64,
    /// Test evidence for "no whole-file reparse on the hot path":
    /// per-key count of `with_cache` scans starting from offset 0
    /// over a non-empty sidecar (cold load or reload after eviction).
    /// Per-key so concurrent tests' cold loads don't pollute it.
    #[cfg(test)]
    pub(super) full_scans: HashMap<CacheKey, u64>,
}

/// Process-global store. Always an `Arc` so maintenance jobs can
/// carry the store they were queued against (and test thread-local
/// scoped stores share the accessor's return type); call sites lock
/// immediately, so the clone is hidden by deref.
static SNAPSHOT_CACHE: OnceLock<Arc<Mutex<SnapshotCacheState>>> = OnceLock::new();

// Test-only override slot for `snapshot_cache`: when a test installs
// a `ScopedTestCache`, this thread's cache lookups use that isolated
// store instead of the process-global one. Production threads (and
// every thread that has not installed one) always see the global.
#[cfg(test)]
thread_local! {
    static SCOPED_SNAPSHOT_CACHE: std::cell::RefCell<Option<Arc<Mutex<SnapshotCacheState>>>> =
        const { std::cell::RefCell::new(None) };
}

/// RAII handle installing a fresh, isolated `SnapshotCacheState` for
/// the current thread until dropped (previous override, if any, is
/// restored). Tests that assert on budgets, eviction, scan counts, or
/// the retry registry install one at entry: they then exercise the
/// exact production `with_cache`/`accept`/`overlay` logic against
/// state no other concurrently running test can evict, reset, or
/// charge — unlike the shared global, whose `reset_cache_for_tests`
/// other tests call freely. The store is a plain owned `Arc` held by
/// the thread-local slot (cloned out by `snapshot_cache` for the
/// duration of one lock acquisition) and freed when the guard drops
/// and the last clone goes away — no leak, no unsafe. Nesting works
/// because the previous slot value is restored verbatim on drop.
#[cfg(test)]
pub(super) struct ScopedTestCache {
    previous: Option<Arc<Mutex<SnapshotCacheState>>>,
}

#[cfg(test)]
impl ScopedTestCache {
    pub(super) fn install() -> Self {
        let store = Arc::new(Mutex::new(SnapshotCacheState::default()));
        let previous = SCOPED_SNAPSHOT_CACHE.with(|slot| slot.borrow_mut().replace(store));
        Self { previous }
    }
}

#[cfg(test)]
impl Drop for ScopedTestCache {
    fn drop(&mut self) {
        SCOPED_SNAPSHOT_CACHE.with(|slot| *slot.borrow_mut() = self.previous.take());
    }
}

/// Production accessor: the process-global store. Maintenance jobs
/// capture this at queue time so a job always runs against the store
/// its append refreshed.
#[cfg(not(test))]
pub(super) fn snapshot_cache() -> Arc<Mutex<SnapshotCacheState>> {
    SNAPSHOT_CACHE
        .get_or_init(|| Arc::new(Mutex::new(SnapshotCacheState::default())))
        .clone()
}

/// Test-build accessor: the scoped thread-local store when one is
/// installed, otherwise the process-global `Arc` store.
#[cfg(test)]
pub(super) fn snapshot_cache() -> Arc<Mutex<SnapshotCacheState>> {
    if let Some(scoped) = SCOPED_SNAPSHOT_CACHE.with(|slot| slot.borrow().clone()) {
        return scoped;
    }
    SNAPSHOT_CACHE
        .get_or_init(|| Arc::new(Mutex::new(SnapshotCacheState::default())))
        .clone()
}

/// Estimated resident bytes for one owned JSON value: every string's
/// capacity (slack counts, as in the layout cache), array storage, and
/// a per-node aside for the `Value`/map-entry headers capacities don't
/// cover. Saturating throughout. Runs once per newly parsed accepted
/// line — the same order of work as the parse that produced the value,
/// and never on a cache hit.
fn value_estimated_bytes(value: &Value) -> u64 {
    const PER_NODE: u64 = 32;
    let mut bytes = PER_NODE;
    match value {
        Value::String(text) => bytes = bytes.saturating_add(text.capacity() as u64),
        Value::Array(items) => {
            bytes = bytes.saturating_add(
                (items.capacity() as u64).saturating_mul(std::mem::size_of::<Value>() as u64),
            );
            for item in items {
                bytes = bytes.saturating_add(value_estimated_bytes(item));
            }
        }
        Value::Object(map) => {
            bytes = bytes.saturating_add(
                (map.len() as u64).saturating_mul(std::mem::size_of::<String>() as u64 + PER_NODE),
            );
            for (key, item) in map {
                bytes = bytes.saturating_add(key.capacity() as u64);
                bytes = bytes.saturating_add(value_estimated_bytes(item));
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
    bytes
}

/// Estimated resident bytes for one cached Task message: every owned
/// string's capacity, both JSON bodies (`blocks`, `meta`) walked once,
/// and the record struct itself. Positions (`announce_order`,
/// `context_anchor`) are inline scalars already covered by the struct.
fn message_estimated_bytes(message: &MessageRecord) -> u64 {
    let mut bytes = std::mem::size_of::<MessageRecord>() as u64;
    bytes = bytes.saturating_add(message.id.capacity() as u64);
    bytes = bytes.saturating_add(message.role.capacity() as u64);
    if let Some(tool_name) = &message.tool_name {
        bytes = bytes.saturating_add(tool_name.capacity() as u64);
    }
    bytes = bytes.saturating_add(message.created_at.capacity() as u64);
    bytes = bytes.saturating_add(value_estimated_bytes(&message.blocks));
    if let Some(meta) = &message.meta {
        bytes = bytes.saturating_add(value_estimated_bytes(meta));
    }
    bytes
}

/// Estimated aside for one cache slot's key and entry shell: the
/// `CacheKey` path/session bodies, the `SnapshotCache` struct, and the
/// three maps' own initial storage. Charged once when an entry is
/// created or reset, released with the entry.
fn cache_slot_estimated_bytes(key: &CacheKey) -> u64 {
    ((std::mem::size_of::<SnapshotCache>() + std::mem::size_of::<CacheKey>()) as u64)
        .saturating_add(key.data_dir.as_os_str().len() as u64)
        .saturating_add(key.session_id.capacity() as u64)
        .saturating_add(3 * 64)
}

/// Evict least-recently-used resident entries (smallest `last_used`)
/// until both budgets hold, sparing `pinned` (the just-published key).
/// Terminates with the pinned entry alone when it is itself oversize:
/// holding that one entry is the deliberate sole-admission rule — the
/// alternative (never caching it) would re-parse the whole sidecar on
/// every append/read of the one hot session. Runs only under the
/// cache lock at publish time; dropping a victim releases its maps
/// here, exactly as `clear_cache` already did under this lock.
fn evict_snapshot_lru(state: &mut SnapshotCacheState, pinned: &CacheKey) {
    loop {
        let over_entries = state.entries.len() > SNAPSHOT_CACHE_MAX_ENTRIES;
        let over_bytes = state.resident_bytes > SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES;
        if !over_entries && !over_bytes {
            return;
        }
        let victim = state
            .entries
            .iter()
            .filter(|(candidate, _)| *candidate != pinned)
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(candidate, _)| candidate.clone());
        let Some(victim) = victim else {
            return;
        };
        if let Some(evicted) = state.entries.remove(&victim) {
            state.resident_bytes = state.resident_bytes.saturating_sub(evicted.estimated_bytes);
        }
    }
}

/// Stamp, charge, insert, and budget-trim one entry at the end of a
/// `with_cache` call. The caller held the cache lock for the whole
/// call, so removing the entry at load and publishing it here is
/// invisible to other threads; `pinned` eviction spares this entry.
fn publish_entry(state: &mut SnapshotCacheState, key: &CacheKey, mut entry: SnapshotCache) {
    state.next_tick = state.next_tick.saturating_add(1);
    entry.last_used = state.next_tick;
    state.resident_bytes = state.resident_bytes.saturating_add(entry.estimated_bytes);
    state.entries.insert(key.clone(), entry);
    evict_snapshot_lru(state, key);
}

pub(super) fn cache_key(data_dir: &Path, session_id: &str) -> CacheKey {
    CacheKey {
        data_dir: data_dir.to_path_buf(),
        session_id: session_id.to_string(),
    }
}

/// Read the sidecar's complete-line tail into the shared cache, then run `f`
/// with the up-to-date cache. Only appended lines are parsed; a torn tail is
/// left for the next call.
///
/// The entry is removed from the map for the duration of the call
/// (the cache lock is held throughout, so the removal is invisible)
/// and published back — tick-stamped as most-recently-used — before
/// `f`'s result is returned; publishing runs the LRU eviction that
/// keeps the slot/byte budgets. The entry currently being refreshed
/// is the pinned one eviction spares, so a single oversize session
/// stays resident across its own appends (no whole-file reparse per
/// append) while other sessions' entries yield. Charges move only
/// with newly parsed lines (see `SnapshotCache::estimated_bytes`), so
/// this hot path never re-walks resident messages. On a scan error
/// the partially advanced entry (complete lines only) is still
/// published before the error propagates, exactly as the maps were
/// restored into the resident entry before.
pub(super) fn with_cache<R>(
    data_dir: &Path,
    session_id: &str,
    f: impl FnOnce(&SnapshotCache) -> R,
) -> Result<R> {
    with_cache_in(&snapshot_cache(), data_dir, session_id, f)
}

/// [`with_cache`] against an explicit store (maintenance worker).
pub(super) fn with_cache_in<R>(
    cache_store: &Arc<Mutex<SnapshotCacheState>>,
    data_dir: &Path,
    session_id: &str,
    f: impl FnOnce(&SnapshotCache) -> R,
) -> Result<R> {
    let path = snapshot_path(data_dir, session_id)?;
    let mut guard = cache_store
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let key = cache_key(data_dir, session_id);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    let Some(metadata) = metadata else {
        // File gone: entry and its decoupled backoff both die with it.
        if let Some(evicted) = guard.entries.remove(&key) {
            guard.resident_bytes = guard.resident_bytes.saturating_sub(evicted.estimated_bytes);
        }
        guard.retry.remove(&key);
        let empty = SnapshotCache::default();
        return Ok(f(&empty));
    };
    let identity = file_identity(&path, &metadata);
    let mut entry = match guard.entries.remove(&key) {
        Some(existing) => {
            guard.resident_bytes = guard
                .resident_bytes
                .saturating_sub(existing.estimated_bytes);
            existing
        }
        None => SnapshotCache::default(),
    };
    let existed = entry.identity.is_available() || entry.file_len > 0 || entry.estimated_bytes > 0;
    // A reset describes a *resident* entry whose file changed under
    // it (identity replaced, file shrunk) — or, with no usable file
    // identity, every load. An absent entry (cold load or capacity
    // eviction) is not a reset: its default identity mismatch must
    // not erase the decoupled retry floor, or the reload-after-
    // eviction this registry exists for would lose the backoff.
    let reset = existed
        && (entry.identity != identity
            || entry.file_len > metadata.len()
            || !identity.is_available());
    if !existed {
        entry.estimated_bytes = cache_slot_estimated_bytes(&key);
    } else if reset {
        entry = SnapshotCache {
            identity: identity.clone(),
            ..SnapshotCache::default()
        };
        entry.estimated_bytes = cache_slot_estimated_bytes(&key);
        // A reset file (replaced identity or shrunken length) starts
        // its obsolete accounting over; a backoff floor recorded
        // against the old file must not gate the new one. With no
        // usable identity the reset happens on every load, and the
        // floor is the only loop protection there is, so it is kept
        // (matched by the equally unavailable identity below).
        if identity.is_available() {
            guard.retry.remove(&key);
        }
    }
    // Load the decoupled backoff floor. The registry is the only
    // writer; the resident copy is re-derived here on every load, so
    // it can never go stale: a floor recorded for a different file
    // identity (replaced sidecar) is dropped together with its
    // registry entry instead of gating the new file, and a missing
    // entry (cold load, eviction, invalidation) loads as 0.
    entry.next_fold_obsolete = match guard.retry.get(&key) {
        Some(retry) if retry.identity == identity => retry.next_fold_obsolete,
        _ => {
            guard.retry.remove(&key);
            0
        }
    };
    let mut by_key = std::mem::take(&mut entry.by_key);
    let mut spans = std::mem::take(&mut entry.spans);
    let mut obsolete_bytes_total = entry.obsolete_bytes_total;
    let mut torn_tail_accepted = entry.torn_tail_accepted;
    let mut file_len = entry.file_len;
    let mut scan_error: Option<anyhow::Error> = None;
    if file_len < metadata.len() {
        #[cfg(test)]
        if file_len == 0 && metadata.len() > 0 {
            *guard.full_scans.entry(key.clone()).or_default() += 1;
        }
        // Byte-based tail read, mirroring the writers: a complete line
        // with invalid UTF-8 is skipped (never accepted, never fatal), so
        // one garbage line cannot poison every later read the way
        // `read_line`'s UTF-8 error did. The maps taken out of the entry
        // are always restored below — open/seek/read failure included —
        // with `file_len` advanced only over complete lines actually
        // consumed, so an I/O error cannot corrupt the cache.
        // Reclassified from scratch by this scan: a tail only counts when
        // this pass actually encounters it unterminated.
        torn_tail_accepted = false;
        let scan: Result<()> = (|| {
            let file = File::open(&path)?;
            let mut reader = BufReader::new(file);
            if file_len > 0 {
                reader
                    .seek(SeekFrom::Start(file_len))
                    .with_context(|| format!("seek {}", path.display()))?;
            }
            let mut line: Vec<u8> = Vec::new();
            loop {
                line.clear();
                let read = reader.read_until(b'\n', &mut line)?;
                if read == 0 {
                    break;
                }
                // A torn tail is not a line yet, and a line this build cannot
                // interpret (another session, a newer `schema`, a partial write) is
                // not an overlay it may apply: it is skipped here and preserved by
                // [`super::rewrite::rewrite_sidecar`], so a newer build still finds it.
                if line.last() != Some(&b'\n') {
                    // Classify the tail this scan already buffered: a
                    // tail fully parsing as this session's schema-1 line
                    // must be fenced at the next append, or the bare
                    // newline that append writes ahead of its record
                    // would promote it into an accepted overlay. It is
                    // never accepted here.
                    if let Ok(text) = std::str::from_utf8(&line).map(|t| t.trim()) {
                        if let Ok(record) = serde_json::from_str::<SnapshotLine>(text) {
                            torn_tail_accepted =
                                record.schema == SNAPSHOT_SCHEMA && record.session_id == session_id;
                        }
                    }
                    break;
                }
                let line_start = file_len;
                file_len += read as u64;
                if let Ok(text) = std::str::from_utf8(&line).map(|t| t.trim()) {
                    if let Ok(record) = serde_json::from_str::<SnapshotLine>(text) {
                        if record.schema == SNAPSHOT_SCHEMA && record.session_id == session_id {
                            let key = index_key(&record.call_id, &record.delegation_id);
                            let charge = ESTIMATED_PER_ACCEPTED_KEY
                                .saturating_add(2 * key.capacity() as u64)
                                .saturating_add(message_estimated_bytes(&record.message));
                            // Only a fully accepted line (this parse,
                            // schema 1, this session) counts: accepting
                            // it supersedes the key's previous live
                            // line, by scalar.
                            if let Some((_, _, prev_len, prev_charge)) = spans
                                .insert(key.clone(), (line_start, file_len, read as u64, charge))
                            {
                                entry.estimated_bytes =
                                    entry.estimated_bytes.saturating_sub(prev_charge);
                                obsolete_bytes_total =
                                    obsolete_bytes_total.saturating_add(prev_len);
                            }
                            entry.estimated_bytes = entry.estimated_bytes.saturating_add(charge);
                            by_key.insert(key, record.message);
                        }
                    }
                }
            }
            Ok(())
        })();
        if let Err(error) = scan {
            scan_error = Some(error);
        }
    }
    entry.by_key = by_key;
    entry.spans = spans;
    entry.obsolete_bytes_total = obsolete_bytes_total;
    entry.torn_tail_accepted = torn_tail_accepted;
    entry.file_len = file_len;
    entry.identity = identity;
    if let Some(error) = scan_error {
        publish_entry(&mut guard, &key, entry);
        return Err(error);
    }
    let result = f(&entry);
    publish_entry(&mut guard, &key, entry);
    Ok(result)
}

/// Outcome of a resident-only cache access (see [`with_resident_cache`]).
pub(super) enum ResidentCacheAccess<R> {
    /// No sidecar file exists: no accepted snapshot can exist either.
    NoSidecar,
    /// A sidecar exists but no current resident entry proves its
    /// complete contents; the caller must not guess from partial state.
    ResidentUnavailable,
    /// The resident entry is current against the sidecar's metadata.
    Resident(R),
}

/// Run `f` against the resident cache entry only — never loading,
/// refreshing, or scanning the sidecar. This is the bounded-optional
/// access path: a caller that may gracefully omit its fact (chain
/// titles) must not trigger a cold reload or full sidecar scan when
/// the entry was evicted or reset since the ordinary page read loaded
/// it. Currentness is validated cheaply against sidecar metadata:
/// the file identity must match the entry's and the entry's parsed
/// complete-line length must equal the file length (a torn tail or
/// an appended-but-unparsed line therefore refuses, conservatively).
/// A missing sidecar is distinguished from an absent/stale entry so
/// the cold no-sidecar shape stays decidable without any cache entry.
pub(super) fn with_resident_cache<R>(
    data_dir: &Path,
    session_id: &str,
    f: impl FnOnce(&SnapshotCache) -> R,
) -> Result<ResidentCacheAccess<R>> {
    let path = snapshot_path(data_dir, session_id)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ResidentCacheAccess::NoSidecar);
        }
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    let identity = file_identity(&path, &metadata);
    let store = snapshot_cache();
    let guard = store.lock().unwrap_or_else(|poison| poison.into_inner());
    let Some(entry) = guard.entries.get(&cache_key(data_dir, session_id)) else {
        return Ok(ResidentCacheAccess::ResidentUnavailable);
    };
    if entry.identity != identity || entry.file_len != metadata.len() {
        return Ok(ResidentCacheAccess::ResidentUnavailable);
    }
    Ok(ResidentCacheAccess::Resident(f(entry)))
}

/// Invalidate one session's derived in-memory state: resident overlay
/// entry (charge released) and its decoupled fold-retry floor. This is
/// the *file-changed/gone* path (successful fold, rewrite/prune,
/// forget, discard) — distinct from capacity eviction inside
/// `publish_entry`, which drops only the overlay entry and leaves the
/// retry registry intact so a reload cannot loop a failing fold.
pub(super) fn clear_cache(data_dir: &Path, session_id: &str) {
    clear_cache_in(&snapshot_cache(), data_dir, session_id);
}

/// [`clear_cache`] against an explicit store (maintenance worker).
pub(super) fn clear_cache_in(
    store: &Arc<Mutex<SnapshotCacheState>>,
    data_dir: &Path,
    session_id: &str,
) {
    if let Ok(mut guard) = store.lock() {
        let key = cache_key(data_dir, session_id);
        if let Some(evicted) = guard.entries.remove(&key) {
            guard.resident_bytes = guard.resident_bytes.saturating_sub(evicted.estimated_bytes);
        }
        guard.retry.remove(&key);
    }
}

/// Old live range -> new range for every kept line of a staged fold
/// (see `rebase_cache_in`).
pub(super) type LiveRangeRemap = std::collections::HashMap<(u64, u64), (u64, u64)>;

/// Rebase one resident entry onto the file a no-growth fold just
/// published, in place, under the cache lock — O(keys), no file I/O.
///
/// `remap` maps every old live range `(start, end)` to its range in
/// the new file, produced during staging from the plan the fold
/// staged against. The rebase is accepted only when it is provably
/// exact: the resident entry still describes the staged source
/// (`identity` + `file_len` + every span's length matches the plan
/// territory), and every span remaps through `remap` with its length
/// preserved. All spans are proven before any is mutated; on any
/// mismatch the entry is left untouched and the caller falls back
/// to invalidation (the next access cold-reloads). `by_key`, charges
/// and the torn-tail classification are content-derived and survive
/// a fold verbatim, so they are preserved as-is; obsolete accounting
/// is zero in the new file (every staged superseded line was
/// dropped, and no bytes were appended during staging). The entry's
/// identity becomes the published file's (`new_identity`, stamped
/// from the stage temp before the swap renamed it into place).
#[allow(clippy::too_many_arguments)]
pub(super) fn rebase_cache_in(
    store: &Arc<Mutex<SnapshotCacheState>>,
    data_dir: &Path,
    session_id: &str,
    identity: &FileIdentity,
    new_identity: &FileIdentity,
    source_len: u64,
    new_len: u64,
    remap: &LiveRangeRemap,
) -> bool {
    let Ok(mut guard) = store.lock() else {
        return false;
    };
    let key = cache_key(data_dir, session_id);
    let Some(entry) = guard.entries.get_mut(&key) else {
        return false;
    };
    // The resident entry must still describe exactly the staged
    // source: same file, same complete length the fold staged over.
    // An append-refresh during staging would have advanced file_len
    // past source_len (or the fold's plan identity would differ).
    if entry.identity != *identity || entry.file_len != source_len {
        return false;
    }
    // Prove every span before mutating any: each span must be an
    // exact plan latest range, remapped length-preservingly.
    for &(start, end, len, _) in entry.spans.values() {
        let Some(&(new_start, new_end)) = remap.get(&(start, end)) else {
            return false;
        };
        if new_end.saturating_sub(new_start) != len || end.saturating_sub(start) != len {
            return false;
        }
    }
    for span in entry.spans.values_mut() {
        let (new_start, new_end) = remap[&(span.0, span.1)];
        span.0 = new_start;
        span.1 = new_end;
    }
    entry.identity = new_identity.clone();
    entry.file_len = new_len;
    entry.obsolete_bytes_total = 0;
    // A successful fold clears the decoupled backoff floor exactly
    // as invalidation did: the floor was recorded against the old
    // file, which this publish replaced.
    guard.retry.remove(&key);
    true
}
#[cfg(test)]
pub(crate) fn reset_cache_for_tests() {
    if let Ok(mut guard) = snapshot_cache().lock() {
        *guard = SnapshotCacheState::default();
    }
}

#[cfg(test)]
pub(super) fn snapshot_cache_resident_bytes() -> u64 {
    snapshot_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .resident_bytes
}

#[cfg(test)]
pub(super) fn snapshot_cache_entry_count() -> usize {
    snapshot_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .entries
        .len()
}

#[cfg(test)]
pub(super) fn snapshot_cache_contains(data_dir: &Path, session_id: &str) -> bool {
    snapshot_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .entries
        .contains_key(&cache_key(data_dir, session_id))
}

#[cfg(test)]
pub(super) fn fold_retry_floor_for_tests(data_dir: &Path, session_id: &str) -> Option<u64> {
    snapshot_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .retry
        .get(&cache_key(data_dir, session_id))
        .map(|retry| retry.next_fold_obsolete)
}

#[cfg(test)]
pub(super) fn snapshot_cache_full_scans_for_tests(data_dir: &Path, session_id: &str) -> u64 {
    snapshot_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .full_scans
        .get(&cache_key(data_dir, session_id))
        .copied()
        .unwrap_or(0)
}

#[cfg(test)]
pub(super) fn snapshot_file_len(data_dir: &Path, session_id: &str) -> u64 {
    fs::metadata(snapshot_path(data_dir, session_id).unwrap())
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

#[cfg(test)]
pub(super) fn snapshot_line_count(data_dir: &Path, session_id: &str) -> usize {
    fs::read_to_string(snapshot_path(data_dir, session_id).unwrap())
        .map(|raw| raw.lines().count())
        .unwrap_or(0)
}
