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
//! settled report. Any rewrite therefore folds the accepted overlay of every
//! `Task` row it keeps into the file it writes, and prunes that entry only
//! after the new transcript is durable. A line this build cannot interpret —
//! a torn tail, another session, or a newer `schema` — is copied back verbatim
//! instead of deleted, so a newer build still finds its data.
//! Superseded schema-1 lines for a key are dead bytes once a newer accepted
//! line for the same key exists. When those bytes reach a threshold, an
//! append folds them away by streaming the sidecar once and atomically
//! replacing it, dropping exactly the byte ranges recorded for superseded
//! lines at read time — never editing a line in place, never re-deciding
//! keep/drop by re-parsing, and copying every other line (including any
//! torn tail) back verbatim. All sidecar writes — append, fold, rewrite,
//! forget, discard — are serialized across processes by one shared,
//! persistent lock file in the sessions directory (see
//! [`snapshot_write_guard`]); a writer that cannot take it waits, and a
//! mandatory write that cannot take it fails loudly instead of skipping.
//! The lock file is never renamed, replaced, or unlinked, so its inode is
//! stable across sidecar atomic renames.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, BufWriter, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::layout::{file_identity, FileIdentity};
use super::MessageRecord;

/// Bumped when the sidecar line shape changes incompatibly.
pub const SNAPSHOT_SCHEMA: i64 = 1;

/// Dead-byte budget for one append-triggered fold, and the minimum obsolete
/// bytes before a fold is worth its rewrite at all. The fold also requires
/// obsolete bytes to be at least half of the live bytes it leaves behind, so
/// a rewrite always reclaims at least as much as it rewrites. Absolute floor:
/// a small file never pays a full rewrite for a handful of stale lines.
const COMPACT_MIN_OBSOLETE_BYTES: u64 = 8 * 1024 * 1024;
/// Ceiling on the total sidecar bytes one append-triggered fold will scan
/// (copied or dropped) while holding the write lock. A file past this is
/// left append-only rather than charging one append a whole-file pass;
/// pre-existing oversized files are skipped, not truncated, and a later
/// transcript rewrite still prunes through the existing path. Bounds the
/// synchronous spike an append can be charged with — no wall-clock budget.
const COMPACT_MAX_SCAN_BYTES: u64 = 32 * 1024 * 1024;
/// After a failed fold, retry only once obsolete bytes have grown by at
/// least this much past the amount recorded at the failure. Bounds repeated
/// full scans against a persistently failing fold (e.g. an occupied temp
/// path) while keeping the parsed cache instead of rebuilding it per append.
const COMPACT_RETRY_INCREMENT_BYTES: u64 = COMPACT_MIN_OBSOLETE_BYTES;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotLine {
    schema: i64,
    session_id: String,
    saved_at: String,
    call_id: String,
    delegation_id: String,
    message: MessageRecord,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    data_dir: PathBuf,
    session_id: String,
}
#[derive(Debug, Clone, Default)]
struct SnapshotCache {
    identity: FileIdentity,
    file_len: u64,
    /// `(callId, delegationId)` -> newest accepted Task record.
    by_key: HashMap<String, MessageRecord>,
    /// key -> (newest line start, newest line end, live line bytes), for
    /// schema-1 lines this session actually reads. The live bytes are the
    /// sum of the third component; foreign/malformed/newer lines never
    /// enter either map.
    spans: HashMap<String, (u64, u64, u64)>,
    /// Exact `(start, end)` ranges of accepted lines a newer accepted line
    /// for the same key superseded, recorded at read time. A fold drops
    /// precisely these ranges and copies everything else verbatim — it
    /// never re-parses to decide keep/drop. Each range is charged once.
    superseded: HashSet<(u64, u64)>,
    /// Total bytes of superseded accepted lines (sum over `superseded`).
    obsolete_bytes_total: u64,
    /// True once the sidecar exceeded the scan ceiling: superseded
    /// tracking is released and stopped (latest-per-key reads continue)
    /// until the identity/length reset rebuilds the entry for a
    /// shrunken or replaced file.
    superseded_overflowed: bool,
    /// Fold backoff floor: after a failed fold, do not retry until
    /// `obsolete_bytes_total` reaches this value.
    next_fold_obsolete: u64,
    /// True when the bytes past `file_len` form an unterminated tail that
    /// fully parses as this session's schema-1 line. Classified during the
    /// tail scan that already buffers that line — at any size, with no
    /// scan-ceiling exception — so the append path can fence exactly this
    /// shape without re-reading or re-allocating the tail to decide. The
    /// tail is still never accepted as an overlay.
    torn_tail_accepted: bool,
}

static SNAPSHOT_CACHE: OnceLock<Mutex<HashMap<CacheKey, SnapshotCache>>> = OnceLock::new();

fn snapshot_cache() -> &'static Mutex<HashMap<CacheKey, SnapshotCache>> {
    SNAPSHOT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_key(data_dir: &Path, session_id: &str) -> CacheKey {
    CacheKey {
        data_dir: data_dir.to_path_buf(),
        session_id: session_id.to_string(),
    }
}

fn snapshot_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    super::path_for(data_dir, session_id, ".snapshots.jsonl")
}

fn index_key(call_id: &str, delegation_id: &str) -> String {
    format!("{call_id}\u{0}{delegation_id}")
}

/// The Task call identity a record speaks for. Non-Task rows and Task rows
/// without both identities are not snapshot subjects.
fn task_identity(record: &MessageRecord) -> Option<(String, String)> {
    if record.role != "tool" || record.tool_name.as_deref() != Some("Task") {
        return None;
    }
    let block = record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block["type"] == "tool_call")?;
    let call_id = block["callId"].as_str().filter(|id| !id.is_empty())?;
    let delegation_id = block["result"]["details"]["delegationId"]
        .as_str()
        .filter(|id| !id.is_empty())?;
    Some((call_id.to_string(), delegation_id.to_string()))
}

fn record_key(record: &MessageRecord) -> Option<String> {
    task_identity(record).map(|(call_id, delegation_id)| index_key(&call_id, &delegation_id))
}

fn task_block(record: &MessageRecord) -> Option<&Value> {
    record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block["type"] == "tool_call")
}

fn record_status(record: &MessageRecord) -> Option<&str> {
    task_block(record)?
        .get("result")?
        .get("details")?
        .get("status")?
        .as_str()
}

/// Generation of an installed handoff checkpoint, when the value records one.
/// Absent, malformed, or non-object values are "no checkpoint".
fn checkpoint_generation(checkpoint: &Value) -> Option<i64> {
    if !checkpoint.is_object() {
        return None;
    }
    checkpoint["generation"]
        .as_i64()
        .filter(|generation| *generation >= 1)
}

fn snapshot_equivalent(left: &MessageRecord, right: &MessageRecord) -> bool {
    left.id == right.id
        && left.role == right.role
        && left.tool_name == right.tool_name
        && left.is_error == right.is_error
        && left.blocks == right.blocks
        && left.meta == right.meta
}

/// Read the sidecar's complete-line tail into the shared cache, then run `f`
/// with the up-to-date cache. Only appended lines are parsed; a torn tail is
/// left for the next call.
fn with_cache<R>(
    data_dir: &Path,
    session_id: &str,
    f: impl FnOnce(&SnapshotCache) -> R,
) -> Result<R> {
    let path = snapshot_path(data_dir, session_id)?;
    let mut guard = snapshot_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let key = cache_key(data_dir, session_id);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    let Some(metadata) = metadata else {
        guard.remove(&key);
        return Ok(f(&SnapshotCache::default()));
    };
    let identity = file_identity(&path, &metadata);
    let entry = guard.entry(key).or_default();
    if entry.identity != identity || entry.file_len > metadata.len() || !identity.is_available() {
        *entry = SnapshotCache {
            identity: identity.clone(),
            ..SnapshotCache::default()
        };
    }
    let mut by_key = std::mem::take(&mut entry.by_key);
    let mut spans = std::mem::take(&mut entry.spans);
    let mut superseded = std::mem::take(&mut entry.superseded);
    let mut obsolete_bytes_total = entry.obsolete_bytes_total;
    let mut torn_tail_accepted = entry.torn_tail_accepted;
    // A sidecar past the scan ceiling will never fold on the append path,
    // so stop paying memory to track its superseded ranges: release the
    // set (capacity included) and charge nothing further, while
    // latest-per-key reads continue. Tracking resumes when the reset
    // above rebuilds the entry (identity change or shrunken file) for a
    // file back under the ceiling.
    let mut tracking = !entry.superseded_overflowed && metadata.len() <= COMPACT_MAX_SCAN_BYTES;
    if !tracking {
        superseded = HashSet::new();
        obsolete_bytes_total = 0;
    }
    let mut file_len = entry.file_len;
    if file_len < metadata.len() {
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
                // [`rewrite_sidecar`], so a newer build still finds it.
                if line.last() != Some(&b'\n') {
                    // Classify the tail this scan already buffered (at any
                    // size — the scan ceiling bounds fold tracking below,
                    // never this correctness classification): a tail fully
                    // parsing as this session's schema-1 line must be
                    // fenced at the next append, or the bare newline that
                    // append writes ahead of its record would promote it
                    // into an accepted overlay. It is never accepted here.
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
                            // The previously accepted line for this key is now
                            // superseded: record its exact range and charge its
                            // bytes once. Only a fully accepted line (this parse,
                            // schema 1, this session) can supersede or be charged —
                            // foreign/malformed/newer lines never enter the maps.
                            if tracking && file_len > COMPACT_MAX_SCAN_BYTES {
                                // Ceiling crossed mid-pass: drop what was collected
                                // and stop tracking the rest of this pass.
                                tracking = false;
                                superseded = HashSet::new();
                                obsolete_bytes_total = 0;
                            }
                            if let Some((prev_start, prev_end, prev_len)) =
                                spans.insert(key.clone(), (line_start, file_len, read as u64))
                            {
                                if tracking && superseded.insert((prev_start, prev_end)) {
                                    obsolete_bytes_total += prev_len;
                                }
                            }
                            by_key.insert(key, record.message);
                        }
                    }
                }
            }
            Ok(())
        })();
        entry.by_key = by_key;
        entry.spans = spans;
        entry.superseded = superseded;
        entry.obsolete_bytes_total = obsolete_bytes_total;
        entry.superseded_overflowed = !tracking;
        entry.torn_tail_accepted = torn_tail_accepted;
        entry.file_len = file_len;
        entry.identity = identity;
        scan?;
        return Ok(f(&*entry));
    }
    entry.by_key = by_key;
    entry.spans = spans;
    entry.superseded = superseded;
    entry.obsolete_bytes_total = obsolete_bytes_total;
    entry.superseded_overflowed = !tracking;
    entry.torn_tail_accepted = torn_tail_accepted;
    entry.file_len = file_len;
    entry.identity = identity;
    Ok(f(&*entry))
}

/// Path of the one shared, persistent sidecar write lock.
///
/// It lives in the sessions directory (`base_dir`) beside every sidecar —
/// not per session — so it is created once, carries no per-session residue
/// to clean up, and a session's discard never unlinks/recreates it (which
/// would split old and new waiters across two inodes).
fn shared_lock_path(data_dir: &Path) -> PathBuf {
    super::base_dir(data_dir).join(".snapshots.lock")
}

/// Take the shared cross-process sidecar write lock, blocking until any
/// current writer finishes, and return the held file as the guard.
///
/// The lock file is never renamed, replaced, or unlinked, so its inode is
/// stable across sidecar atomic renames and every writer queues on the
/// same object. `File::lock` is stable since Rust 1.89 (the repo has no
/// `rust-version` pin and CI floats on current stable), so no dependency
/// is needed. Callers that must write propagate an error instead of
/// skipping; the optional fold is the only caller allowed to degrade, and
/// it degrades by keeping the already-durable append, never by writing
/// unprotected. Exactly one acquisition per top-level write: helpers that
/// run under a held guard must not re-acquire (a second fd in the same
/// process would deadlock against itself).
fn snapshot_write_guard(data_dir: &Path) -> Result<File> {
    let path = shared_lock_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .with_context(|| format!("open {}", path.display()))?;
    file.lock()
        .with_context(|| format!("lock {}", path.display()))?;
    Ok(file)
}

/// Live bytes the reader accepts for this session.
fn live_bytes(cache: &SnapshotCache) -> u64 {
    cache.spans.values().map(|&(_, _, len)| len).sum()
}

/// Record a fold failure's backoff floor without dropping the cache.
///
/// Called with the cache mutex only (never while holding the file lock
/// acquisition path): sets `next_fold_obsolete` to the obsolete total at
/// failure plus [`COMPACT_RETRY_INCREMENT_BYTES`], so the next appends keep
/// the parsed cache and only a further increment of dead bytes retries.
fn note_fold_failure(data_dir: &Path, session_id: &str, obsolete_at_failure: u64) {
    if let Ok(mut guard) = snapshot_cache().lock() {
        if let Some(entry) = guard.get_mut(&cache_key(data_dir, session_id)) {
            entry.next_fold_obsolete = obsolete_at_failure
                .saturating_add(COMPACT_RETRY_INCREMENT_BYTES)
                .max(entry.obsolete_bytes_total);
        }
    }
}

/// Snapshot of the superseded ranges to fold, when the trigger fires.
///
/// Trigger: exact obsolete bytes (accepted superseded lines only) clear the
/// floor and the backoff threshold, obsolete is at least half the live
/// bytes, and the whole file stays within the scan ceiling. A file past
/// the ceiling is safely skipped: it stays append-only and a later
/// transcript rewrite still prunes it — at the cost of not reclaiming
/// dead bytes on the append path for very large pre-existing sidecars.
fn fold_plan(cache: &SnapshotCache) -> Option<HashSet<(u64, u64)>> {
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
/// [`snapshot_write_guard`] and refreshed the cache under it.
///
/// On success the caller clears the cache (offsets moved). On failure the
/// sidecar is untouched, the temp file is removed, and the cache is kept
/// with backoff recorded (see [`note_fold_failure`]) so later appends do
/// not re-scan or re-parse from scratch on every append.
fn fold_superseded(
    data_dir: &Path,
    session_id: &str,
    superseded: &HashSet<(u64, u64)>,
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
        super::swap_into_place(&tmp, &path)?;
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
            note_fold_failure(data_dir, session_id, obsolete_at_skip);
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
fn maybe_fold_after_append(data_dir: &Path, session_id: &str) {
    let run = || -> Result<()> {
        let plan = with_cache(data_dir, session_id, |cache| {
            fold_plan(cache).map(|ranges| (ranges, cache.obsolete_bytes_total))
        })?;
        if let Some((ranges, obsolete)) = plan {
            fold_superseded(data_dir, session_id, &ranges, obsolete)?;
        }
        Ok(())
    };
    if let Err(error) = run() {
        tracing::warn!(%error, "snapshot fold after append failed; sidecar left append-only");
    }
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
                    *record = snapshot.clone();
                }
            }
        }
    })
}

/// Overlays a transcript rewrite must fold into the rows it is about to write.
#[derive(Debug, Default)]
pub(crate) struct RewriteOverlays {
    /// Index in the caller's record slice -> the accepted effective row.
    pub(crate) replacements: HashMap<usize, MessageRecord>,
    /// Keys whose original launch row is no longer in the transcript, so the
    /// rewrite alone cannot decide them and the entry has to be kept.
    pub(crate) retain: HashSet<String>,
}

/// The original Task rows still in the transcript a rewrite is about to
/// replace, keyed by `(callId, delegationId)`, latest physical row last.
fn launch_rows(data_dir: &Path, session_id: &str) -> Result<HashMap<String, MessageRecord>> {
    let mut rows = HashMap::new();
    super::layout::with_layout_recovery(data_dir, session_id, |layout| {
        let indices: Vec<usize> = layout
            .task_calls()
            .iter()
            .map(|task| task.message_index)
            .collect();
        if indices.is_empty() {
            return Ok(());
        }
        let read = super::read_transcript_indices_with_layout(
            data_dir,
            session_id,
            layout,
            &indices,
            &[],
        )?;
        for record in read.messages {
            if let Some(key) = record_key(&record) {
                rows.insert(key, record);
            }
        }
        Ok(())
    })?;
    Ok(rows)
}

/// Decide which accepted snapshots a rewrite has to carry into its rows.
///
/// `records` is the exact set about to become the transcript, and the decision
/// is made against the original launch row in the transcript being replaced. A
/// row is replaced only when it is still that launch row, byte for byte on its
/// identity and launch content. A row already holding the accepted content
/// needs nothing, and a row matching neither was intentionally edited: the
/// caller's content is the authority, and the overlay is dropped with this
/// rewrite instead of resurrecting over the edit.
///
/// `Ok(None)` means the session has no sidecar, so nothing is folded and
/// nothing is pruned.
pub(crate) fn plan_rewrite(
    data_dir: &Path,
    session_id: &str,
    records: &[MessageRecord],
) -> Result<Option<RewriteOverlays>> {
    let path = snapshot_path(data_dir, session_id)?;
    match fs::metadata(&path) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    }
    let launch = launch_rows(data_dir, session_id)?;
    let mut plan = RewriteOverlays::default();
    with_cache(data_dir, session_id, |cache| {
        // An entry is retired only when this rewrite decides it: the row it
        // names is in the new record set. A row the rewrite drops (a truncated
        // branch, a revision switch to another family) leaves its entry alone,
        // because a revision copy can bring that same `Task` call back and its
        // accepted settlement is still the truth for that call.
        plan.retain = cache.by_key.keys().cloned().collect();
        for (index, record) in records.iter().enumerate() {
            let Some(key) = record_key(record) else {
                continue;
            };
            let Some(snapshot) = cache.by_key.get(&key) else {
                continue;
            };
            plan.retain.remove(&key);
            if snapshot_equivalent(record, snapshot) {
                // The caller already holds the accepted row.
                continue;
            }
            match launch.get(&key) {
                // Still the original launch row, so the accepted overlay is the
                // effective content of this row and has to travel with it.
                Some(original) if snapshot_equivalent(record, original) => {
                    plan.replacements.insert(index, snapshot.clone());
                }
                // An explicit edit of this row: keep it, and the entry stops
                // describing anything the transcript still holds.
                Some(_) => {}
                // No launch row to compare against: this rewrite cannot judge
                // the entry, so it keeps it for a later read.
                None => {
                    plan.retain.insert(key);
                }
            }
        }
    })?;
    Ok(Some(plan))
}

/// Rewrite the sidecar through `keep` for every line this build interprets.
///
/// Everything else — a torn tail, a foreign session, or an `schema` newer than
/// [`SNAPSHOT_SCHEMA`] — is copied back verbatim. Those lines are data for a
/// newer build to recover and this build cannot judge them, so a cleanup path
/// must not delete them.
/// Mandatory rewrite entry point: takes the shared write lock (blocking)
/// and delegates to [`rewrite_sidecar_locked`]. A lock failure is an
/// explicit `Err` — never a silent `Ok` skip — so `forget` cannot report
/// success while the old entry survives to resurrect over an explicit
/// edit. `prune_after_rewrite`'s caller already treats `Err` as a warning
/// because the rewritten transcript is durable before this runs.
fn rewrite_sidecar(
    data_dir: &Path,
    session_id: &str,
    keep: impl Fn(&SnapshotLine) -> bool,
) -> Result<()> {
    let path = snapshot_path(data_dir, session_id)?;
    // No sidecar: a mandatory rewrite of nothing must not create the
    // shared lock file as a side effect (normal no-sidecar operations
    // leave no new files behind). Existence is re-checked under the lock
    // by the read below.
    match fs::metadata(&path) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            clear_cache(data_dir, session_id);
            return Ok(());
        }
        Err(error) => {
            return Err(error).with_context(|| format!("stat {}", path.display()));
        }
    }
    let _guard = snapshot_write_guard(data_dir)?;
    rewrite_sidecar_locked(data_dir, session_id, keep)
}

/// [`rewrite_sidecar`] impl; caller already holds the shared write lock.
///
/// Two streaming passes under the lock, never a whole-file string:
/// pass 1 records, per fully accepted schema-1 line for this session,
/// only the newest physical `(start,end)` range for its
/// `(callId, delegationId)` envelope key (`latest` map, one entry per
/// key — bounded by key count, not update count); pass 2 copies bytes
/// verbatim except accepted lines the predicate drops or that a newer
/// session, newline-terminated): foreign, newer-schema, and malformed
/// lines are copied byte for byte and can never supersede or be dropped.
/// The one exception is the unterminated tail: it never supersedes and is
/// written back without a newline, EXCEPT that a tail fully parsing as
/// this session's schema-1 line whose key the predicate excludes is
/// dropped like a complete excluded line — mandatory `forget` must not
/// leave it behind, or a later append terminating it would promote it
/// back over the explicit edit. A retained parseable tail stays verbatim
/// here; the append path fences it (see `append_snapshot_line`) instead
/// of promoting it by termination.
/// Output goes to the usual temp file, is synced, and swapped atomically
/// only when something was actually dropped (no-op rewrites write
/// nothing); a failure leaves the original untouched and removes the temp.
fn rewrite_sidecar_locked(
    data_dir: &Path,
    session_id: &str,
    keep: impl Fn(&SnapshotLine) -> bool,
) -> Result<()> {
    let path = snapshot_path(data_dir, session_id)?;
    // Pass 1: newest physical range per accepted key, and whether any
    // line would be dropped at all (predicate drop, empty line, or a
    // retained superseded line) so a no-op rewrite creates no temp.
    let mut latest: HashMap<String, (u64, u64, bool)> = HashMap::new();
    let mut any_drop = false;
    {
        let input = match File::open(&path) {
            Ok(f) => f,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                clear_cache(data_dir, session_id);
                return Ok(());
            }
            Err(error) => {
                return Err(error).with_context(|| format!("open {}", path.display()));
            }
        };
        let mut reader = std::io::BufReader::new(input);
        let mut offset: u64 = 0;
        let mut buf: Vec<u8> = Vec::new();
        loop {
            buf.clear();
            let read = reader.read_until(b'\n', &mut buf)?;
            if read == 0 {
                break;
            }
            let start = offset;
            offset += read as u64;
            if buf.last() != Some(&b'\n') {
                // Unterminated tail: never accepted, never supersedes —
                // but a fully parseable schema-1 own-session tail whose
                // key the predicate excludes still counts as a drop, so
                // pass 2 runs and removes it (tail-only files included).
                if let Ok(text) = std::str::from_utf8(&buf).map(|t| t.trim()) {
                    if let Ok(record) = serde_json::from_str::<SnapshotLine>(text) {
                        if record.schema == SNAPSHOT_SCHEMA
                            && record.session_id == session_id
                            && !keep(&record)
                        {
                            any_drop = true;
                        }
                    }
                }
                break;
            }
            let text = match std::str::from_utf8(&buf) {
                Ok(t) => t.trim(),
                Err(_) => continue,
            };
            if text.is_empty() {
                any_drop = true; // old string rewrite skipped empty lines
                continue;
            }
            if let Ok(record) = serde_json::from_str::<SnapshotLine>(text) {
                if record.schema == SNAPSHOT_SCHEMA && record.session_id == session_id {
                    let kept = keep(&record);
                    let key = index_key(&record.call_id, &record.delegation_id);
                    // This physical line supersedes any earlier line for the
                    // key; if that earlier line was predicate-kept, pass 2
                    // drops it as superseded. A predicate-dropped line is
                    // itself dropped in pass 2.
                    if !kept || latest.get(&key).is_some_and(|previous| previous.2) {
                        any_drop = true;
                    }
                    latest.insert(key, (start, offset, kept));
                }
            }
        }
    }
    if !any_drop {
        // Nothing would change: no temp file, no write — matching the old
        // string rewrite, which only swapped when its output differed.
        clear_cache(data_dir, session_id);
        return Ok(());
    }
    // Pass 2: copy verbatim except predicate-dropped accepted lines and
    // superseded accepted lines of retained keys. Empty lines were
    // skipped by the old string rewrite; keep that here too (they are
    // not data), while every other unaccepted line is verbatim.
    let tmp = path.with_extension("snapshots.tmp");
    let mut kept_any = false;
    // Only a temp this call actually created is ours to remove on failure:
    // if creating it failed, the path's current occupant is not ours.
    let mut created_tmp = false;
    let outcome: Result<()> = (|| {
        let input = File::open(&path)?;
        let mut reader = std::io::BufReader::new(input);
        let mut writer = std::io::BufWriter::new(File::create(&tmp)?);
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
            let complete = buf.last() == Some(&b'\n');
            let mut drop_line = false;
            if complete {
                // Non-UTF8 lines are unaccepted bytes: copied verbatim
                // below, never treated as empty/dropped.
                if let Ok(text) = std::str::from_utf8(&buf).map(|t| t.trim()) {
                    if text.is_empty() {
                        drop_line = true; // old rewrite skipped empty lines
                    } else if let Ok(record) = serde_json::from_str::<SnapshotLine>(text) {
                        if record.schema == SNAPSHOT_SCHEMA && record.session_id == session_id {
                            let key = index_key(&record.call_id, &record.delegation_id);
                            if !keep(&record) {
                                drop_line = true;
                            } else if latest.get(&key) != Some(&(start, end, true)) {
                                drop_line = true; // superseded by a newer physical line
                            }
                        }
                    }
                }
            } else if let Ok(text) = std::str::from_utf8(&buf).map(|t| t.trim()) {
                if let Ok(record) = serde_json::from_str::<SnapshotLine>(text) {
                    if record.schema == SNAPSHOT_SCHEMA
                        && record.session_id == session_id
                        && !keep(&record)
                    {
                        // Unterminated tail the predicate excludes: drop it
                        // like a complete excluded line (see pass 1 note).
                        // Retained/unparseable tails fall through verbatim,
                        // still unterminated.
                        drop_line = true;
                    }
                }
            }
            if !drop_line {
                kept_any = true;
                writer.write_all(&buf)?;
            }
        }
        writer.flush()?;
        writer.get_ref().sync_data()?;
        Ok(())
    })();
    if let Err(error) = outcome {
        if created_tmp {
            let _ = fs::remove_file(&tmp);
        }
        return Err(error);
    }
    if !kept_any {
        let _ = fs::remove_file(&tmp);
        return discard_locked(data_dir, session_id);
    }
    if let Err(error) = super::swap_into_place(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    clear_cache(data_dir, session_id);
    Ok(())
}

/// Drop the sidecar entries a completed rewrite folded in or invalidated.
///
/// Runs only after the rewritten transcript is durable: the authoritative rows
/// are already in the file, so this is cleanup and never the place the content
/// depends on. Failure here is a warning at the call site, not a lost rewrite.
pub(crate) fn prune_after_rewrite(
    data_dir: &Path,
    session_id: &str,
    retain: &HashSet<String>,
) -> Result<()> {
    rewrite_sidecar(data_dir, session_id, |record| {
        retain.contains(&index_key(&record.call_id, &record.delegation_id))
    })
}

/// Drop the entry for one Task row an explicit single-line write replaced.
///
/// `update_message` writes exactly the row the caller handed in, so that row is
/// the new authority for its call and a later overlay must not cover it.
pub(crate) fn forget(data_dir: &Path, session_id: &str, record: &MessageRecord) -> Result<()> {
    let Some((call_id, delegation_id)) = task_identity(record) else {
        return Ok(());
    };
    rewrite_sidecar(data_dir, session_id, |line| {
        !(line.call_id == call_id && line.delegation_id == delegation_id)
    })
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
    // Fold this append into the cache so the next read parses only its line.
    with_cache(data_dir, session_id, |_| ())?;
    // The append above is durable, so any fold below is cleanup only: it
    // converges superseded lines when the cache spans show enough dead
    // bytes, and its failure changes nothing the caller can observe.
    maybe_fold_after_append(data_dir, session_id);
    Ok(())
}

/// Suffix fenced onto an unterminated tail line at the snapshot append
/// boundary (see [`append_snapshot_line`]). Leading space keeps it visually
/// separate; the trailing bytes make the physical line unparseable, which
/// is the fence's whole job — no new format, the line stays one physical
/// line and is copied verbatim by every later rewrite/fold.
const TORN_TAIL_FENCE: &str = " #torn-tail-fenced";

/// Append one snapshot line; caller holds the shared write lock and has
/// just refreshed the cache, so `complete_len` is the offset just past the
/// last complete line and `fence_tail` is that scan's classification of
/// any bytes past it (see `SnapshotCache::torn_tail_accepted`). The append
/// itself never re-reads the tail: whatever its size, the decision was
/// already made from the line the scan buffered to find the tail.
///
/// The shared [`super::append_line`] terminates an unterminated tail with
/// a bare newline before the new line. For the main transcript that is
/// right; for the sidecar it would promote a tail that fully parses as
/// this session's schema-1 line into an accepted overlay — resurrecting,
/// possibly, a key a mandatory `forget` already removed from the complete
/// lines. So a classified tail instead gets the fence suffix: its raw
/// bytes stay verbatim as the prefix of the same physical line, the
/// suffix makes that line unparseable, and the new record still starts
/// on its own line. Every other tail (foreign, newer schema, malformed,
/// invalid UTF-8) keeps the plain termination — unaccepted either way.
///
/// Recovery tradeoff, stated plainly: the suffix is added bytes on a line
/// no build will ever overlay again. That is safe here only because an
/// unterminated tail is by construction a write that never completed —
/// its `sync_data` never returned success, so no caller was ever told
/// that snapshot was durable, and the transcript (the authority for
/// confirmed content) never contained it. The alternative terminations
/// are worse: a bare newline silently promotes unconfirmed content to
/// newest-overlay status, and truncating the tail destroys its bytes.
/// Confirmed-complete lines are never fenced, truncated, or altered.
fn append_snapshot_line(
    path: &Path,
    fence_tail: bool,
    complete_len: u64,
    line: String,
) -> Result<()> {
    use std::io::Write as _;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Open first, then stat the opened file: a missing sidecar is created
    // by the open (length 0, the normal first-append path below), and any
    // real metadata failure propagates instead of being masked as an
    // empty file. The length only decides whether a torn tail precedes
    // this record; `complete_len` came from the cache scan under the lock.
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let len = file.metadata()?.len();
    if len > complete_len {
        // Torn-tail path (rare): fence or plain termination, then the new
        // record — assembled and written in one write.
        let mut buf = String::with_capacity(TORN_TAIL_FENCE.len() + line.len() + 2);
        if fence_tail {
            buf.push_str(TORN_TAIL_FENCE);
        }
        buf.push('\n');
        buf.push_str(&line);
        buf.push('\n');
        file.write_all(buf.as_bytes())?;
    } else {
        // Normal path: no extra copy — the line's own buffer gains its
        // newline and goes out in the same single write.
        let mut line = line;
        line.push('\n');
        file.write_all(line.as_bytes())?;
    }
    file.flush()?;
    file.sync_data()
        .with_context(|| format!("flush {}", path.display()))
}

/// Remove every snapshot line and the cache for this session.
///
/// Only callers that take the whole sidecar with it use this: session deletion,
/// and [`rewrite_sidecar`] once nothing is left to keep. A transcript rewrite
/// does not — it folds the effective content into the rows first, then prunes
/// per entry (see [`plan_rewrite`] / [`prune_after_rewrite`]), because a
/// snapshot may be the only copy of a settled report.
pub(crate) fn discard(data_dir: &Path, session_id: &str) -> Result<()> {
    // No sidecar and no cache entry: deleting a session that never had
    // snapshots must not create the shared lock file (or its parent
    // directory) as a side effect. A leftover fold temp for this session,
    // if one exists, is session-owned residue handled under the lock in
    // [`discard_locked`]; when neither exists there is nothing to do.
    let path = snapshot_path(data_dir, session_id)?;
    let tmp = path.with_extension("snapshots.tmp");
    if !path.exists() && !tmp.exists() {
        clear_cache(data_dir, session_id);
        return Ok(());
    }
    // Mandatory write: wait for the shared lock (or fail explicitly) so a
    // concurrent fold/rewrite cannot resurrect the sidecar after removal.
    let _guard = snapshot_write_guard(data_dir)?;
    discard_locked(data_dir, session_id)
}

/// [`discard`] impl; caller already holds the shared write lock. The
/// shared lock file itself is never removed here (or anywhere): unlinking
/// it while another writer waits on the old inode would let a third
/// writer lock a fresh inode underneath them. This session's own fold
/// temp is removed here — the only place, and only under the lock, where
/// a leftover temp is disposed of.
fn discard_locked(data_dir: &Path, session_id: &str) -> Result<()> {
    clear_cache(data_dir, session_id);
    let path = snapshot_path(data_dir, session_id)?;
    let tmp = path.with_extension("snapshots.tmp");
    match fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error).with_context(|| format!("remove {}", tmp.display()));
        }
    }
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("remove {}", path.display())),
    }
}

fn clear_cache(data_dir: &Path, session_id: &str) {
    if let Ok(mut guard) = snapshot_cache().lock() {
        guard.remove(&cache_key(data_dir, session_id));
    }
}

#[cfg(test)]
pub(crate) fn reset_cache_for_tests() {
    if let Ok(mut guard) = snapshot_cache().lock() {
        guard.clear();
    }
}

#[cfg(test)]
fn snapshot_file_len(data_dir: &Path, session_id: &str) -> u64 {
    fs::metadata(snapshot_path(data_dir, session_id).unwrap())
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

#[cfg(test)]
fn snapshot_line_count(data_dir: &Path, session_id: &str) -> usize {
    fs::read_to_string(snapshot_path(data_dir, session_id).unwrap())
        .map(|raw| raw.lines().count())
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "../transcripts_snapshots_tests.rs"]
mod tests;
