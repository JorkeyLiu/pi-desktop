//! Bounded warm-reopen memo for the source-bearing branch of
//! `bounded_window_compactions` (in `sessions.rs`).
//!
//! The slow path re-reads and re-parses the whole durable chain, clones it
//! into the live projection, and re-verifies every source-bearing
//! checkpoint by re-serializing each prefix row — work whose result is a
//! pure function of (transcript file bytes, page span, carried dividers,
//! and the layout inputs the slow branch actually consumes) once Task
//! snapshot overlay is out of the picture. A warm reopen of the same page
//! repeats all of it. This memo caches that verified result, keyed by a
//! SHA-256 streamed over the actual transcript bytes, a hash of the
//! consumed layout inputs (`file_len` and `compaction_offsets` — the only
//! layout fields the slow branch reads, for its chain-length check and
//! divider line selection; reprojection derives from the digest-pinned
//! raw records, and coordinate/offset selection happened in the caller
//! before this branch, its effect captured by the carried digest), the
//! page span, and a hash of the carried records. Identity, mtime, or
//! length alone never produce a hit: a same-size in-place edit, an
//! append, or a replacement changes the streamed digest (or fails the
//! exact-length check) and falls back to the slow path unchanged.
//!
//! Soundness notes:
//!
//! * Overlay: the slow branch is stored only when no raw row carries
//!   a running Task status (see [`overlay_may_change_records`], a
//!   conservative superset of the rows `snapshots::overlay` can
//!   change); the fast path probes its parent slice only, which
//!   bounds what its answer was computed from. With no running row in
//!   the probed slice the overlay is a no-op for every contributing
//!   row regardless of the sidecar, and the file digest pins the raw
//!   rows, so a hit cannot observe a different overlay outcome. A
//!   running parent Task row never memoizes on either path.
//! * Layout: the key fingerprints the layout arrays, in one of two
//!   disjoint domains selected by the caller BEFORE the memo runs
//!   (see [`FingerprintMode`]). Pages whose edges are packed-child
//!   rows can never take the parent-projection fast path, so their
//!   oracle answers fingerprint only what the oracle itself consumes
//!   (`file_len`, `compaction_offsets`) - the pre-fast-path key -
//!   while pages that may take the fast path fingerprint every array
//!   its reprojection reads (offsets, coordinates, row shape), so a
//!   changed layout object misses even when the file digest matches.
//!   The mode is an explicit key field and a distinct hash domain, so
//!   an oracle-domain entry can never serve a main-domain lookup (or
//!   the reverse); the streamed-digest double-check is identical in
//!   both domains.
//! * Retention: at most [`MAX_ENTRIES`] entries process-wide, each at
//!   most [`MAX_RECORDS_PER_ENTRY`] records and about
//!   [`MAX_RESULT_BYTES`] of serialized content (estimated without
//!   allocating). Whole histories and multi-megabyte summaries are
//!   never retained; oversize results recompute through the slow path.
//!   [`invalidate_session`] drops a session's entries on deletion; the
//!   digest key makes any not-yet-invalidated entry harmless regardless.
//! * Failure behavior is unchanged: any digest/IO/budget problem is a
//!   memo miss that runs the caller's computation, whose errors
//!   propagate exactly as before. Nothing is persisted.
//! * The digest is streamed before the computation and re-streamed
//!   after a miss; the entry is stored only if it still matches, so a
//!   file that changed during the slow read cannot plant a result under
//!   the old key. This assumes the host's existing serialization of
//!   transcript access (reads and rewrites under the RPC/state lock, as
//!   `TranscriptPreimage` already assumes); the memo adds no new
//!   cross-process assumption beyond that existing read path.

use std::{
    fs::File,
    io::Read,
    path::Path,
    sync::{Mutex, OnceLock},
};

use anyhow::Result;
use sha2::{Digest, Sha256};

use crate::transcripts::{CompactionRecord, MessageRecord, TranscriptLayout};

/// Process-wide entry bound: a warm reopen repeats one page, so a small
/// LRU covering recent pages (and paging back and forth) is enough.
const MAX_ENTRIES: usize = 8;
/// Per-entry record bound.
const MAX_RECORDS_PER_ENTRY: usize = 32;
/// Per-entry retained-content bound (estimated serialized bytes).
const MAX_RESULT_BYTES: usize = 256 * 1024;
/// Carried-divider bound for keying; larger pages bypass the memo.
const MAX_CARRIED: usize = 64;
/// Page-id and session-key bounds; longer keys bypass the memo.
const MAX_ID_BYTES: usize = 256;
const MAX_KEY_BYTES: usize = 512;
const STREAM_CHUNK: usize = 64 * 1024;

/// Which layout-fingerprint domain a memo key lives in, decided by
/// the caller from the page edges before the memo runs.
///
/// * `OracleLight` - the page is bounded by packed-child rows, so
///   the parent-projection fast path is guaranteed to decline and
///   the answer always comes from the full-line oracle. The
///   fingerprint covers only what that oracle consumes from the
///   layout (`file_len`, `compaction_offsets`): the key shape the
///   memo had before the fast path existed. The oracle derives all
///   coordinates from the records it re-reads, and the caller's
///   page selection is captured by the page span and carried digest
///   already in the key, so no other layout array can shape the
///   stored answer.
/// * `MainFull` - the page may take the fast path, whose
///   reprojection reads the layout's coordinate and shape arrays.
///   The fingerprint covers every such array.
///
/// The modes are disjoint by construction (distinct key field and
/// distinct hash domain below), so neither domain can ever hit an
/// entry stored by the other; the file-digest double-check applies
/// unchanged in both.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum FingerprintMode {
    OracleLight,
    MainFull,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct MemoKey {
    data_dir: String,
    session_id: String,
    file_digest: [u8; 32],
    file_len: u64,
    fingerprint_mode: FingerprintMode,
    layout_fingerprint: [u8; 32],
    page_first: String,
    page_last: String,
    carried_digest: [u8; 32],
}

struct MemoEntry {
    key: MemoKey,
    records: Vec<CompactionRecord>,
    last_used: u64,
}

#[derive(Default)]
struct MemoState {
    entries: Vec<MemoEntry>,
    tick: u64,
}

fn memo_state() -> &'static Mutex<MemoState> {
    static STATE: OnceLock<Mutex<MemoState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(MemoState::default()))
}

/// Whether the Task snapshot overlay could change any of these records.
///
/// This mirrors the status probe in `transcripts::snapshots::record`
/// (first `tool_call` block, `result.details.status`) but is a deliberate
/// superset: it does not require the Task role/tool identity a real
/// overlay needs. A divergence therefore only costs a memo miss — a
/// running row anywhere in the raw chain (even one dedupe would drop)
/// makes the caller decline to store. Callers pass the raw physical
/// records (`preimage.records`), before dedupe and overlay.
///
/// The fast path (`bounded_checkpoint`) applies this same probe to the
/// parent slice only, and that is sound for the same reason the slice
/// itself is: the memo key pins the owner file's streamed digest but
/// never the snapshot sidecar, so an overlay outcome can change a
/// retained answer only if it can change a row the answer was computed
/// from. On the fast path those are exactly the parent rows: the gate
/// admits no packed id from the parent set, child rows are filtered
/// out of every main proof, and placement reaches only gate-checked
/// ids - so a running CHILD row's overlay cannot shape the admitted
/// answer, and the fast path may both compute and retain it. The slow
/// path, which judges the raw full line, retains neither shape. A
/// running PARENT row (the same row in the fast path's slice) blocks
/// retention on both paths but never the fresh computation. The
/// golden main-v1 shape (settled parents - running children are the
/// steady state while delegations run) therefore keeps the fast path
/// and its memo under either reading.
pub(crate) fn overlay_may_change_records(records: &[MessageRecord]) -> bool {
    records.iter().any(|record| {
        let Some(block) = record
            .blocks
            .as_array()
            .and_then(|blocks| blocks.iter().find(|b| b["type"] == "tool_call"))
        else {
            return false;
        };
        block["result"]["details"]["status"].as_str() == Some("running")
    })
}

/// Streamed SHA-256 of exactly the first `expected_len` bytes of `path`.
///
/// `None` on every deviation — missing/unreadable file, length mismatch,
/// growth during the read — so callers treat all of them as a miss and
/// let the slow path surface any real error itself.
fn streamed_digest(path: &Path, expected_len: u64) -> Option<[u8; 32]> {
    let metadata = std::fs::metadata(path).ok()?;
    if metadata.len() != expected_len {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut remaining = expected_len;
    let mut buffer = [0u8; STREAM_CHUNK];
    while remaining > 0 {
        let want = remaining.min(STREAM_CHUNK as u64) as usize;
        match file.read(&mut buffer[..want]) {
            Ok(0) => return None,
            Ok(read) => {
                hasher.update(&buffer[..read]);
                remaining -= read as u64;
            }
            Err(_) => return None,
        }
    }
    // Growth between the metadata check and EOF must not reuse a digest
    // taken over a prefix of a longer file.
    let mut extra = [0u8; 1];
    match file.read(&mut extra) {
        Ok(0) => {}
        _ => return None,
    }
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&hasher.finalize());
    Some(digest)
}

fn hash_u64s(hasher: &mut Sha256, values: &[u64]) {
    hasher.update((values.len() as u64).to_le_bytes());
    for value in values {
        hasher.update(value.to_le_bytes());
    }
}

/// Fingerprint of every layout input either bounded branch consumes.
///
/// `file_len` and `compaction_offsets` bound the indexed divider read
/// and the chain-length check. The coordinate arrays (`message_announce`,
/// `message_anchor`, `effective_coords`) and the shape arrays
/// (`top_level`, `message_parent`, `parent_call_ids`, `message_child`)
/// are included because the fast path reprojects from them and the
/// slow path's caller-side page selection reads them: a layout whose
/// coordinates or row shape differ must never hit an entry computed
/// under different coordinates, even at the same file length and
/// digest. (The streamed file digest already pins the bytes those
/// arrays were scanned from; the fingerprint additionally pins the
/// caller's layout object itself, which page selection consumed before
/// the digest was taken.) Arrays no bounded branch reads
/// (`task_calls`, `max_effective`, `coord_walk`) stay out, exactly as
/// before.
fn layout_fingerprint(layout: &TranscriptLayout, mode: FingerprintMode) -> [u8; 32] {
    let mut hasher = Sha256::new();
    // Domain separation is inside the hash as well as in the key:
    // even a (hypothetical) collision of the mode field could not
    // make the two fingerprints compare equal.
    hasher.update(match mode {
        FingerprintMode::OracleLight => b"bounded-memo/oracle-light-v1" as &[u8],
        FingerprintMode::MainFull => b"bounded-memo/main-full-v1",
    });
    hasher.update(layout.file_len.to_le_bytes());
    hash_u64s(&mut hasher, &layout.compaction_offsets);
    if mode == FingerprintMode::MainFull {
        hash_i64s(&mut hasher, &layout.message_announce);
        hash_i64s(&mut hasher, &layout.message_anchor);
        hash_i64s(&mut hasher, &layout.effective_coords);
        hash_usizes(&mut hasher, &layout.top_level);
        hash_opt_u32s(&mut hasher, &layout.message_parent);
        hash_strings(&mut hasher, &layout.parent_call_ids);
        hash_child_refs(&mut hasher, &layout.message_child);
    }
    hasher.finalize().into()
}

fn hash_i64s(hasher: &mut Sha256, values: &[i64]) {
    hasher.update((values.len() as u64).to_le_bytes());
    for value in values {
        hasher.update(value.to_le_bytes());
    }
}

fn hash_usizes(hasher: &mut Sha256, values: &[usize]) {
    hasher.update((values.len() as u64).to_le_bytes());
    for value in values {
        hasher.update((*value as u64).to_le_bytes());
    }
}

fn hash_opt_u32s(hasher: &mut Sha256, values: &[Option<u32>]) {
    hasher.update((values.len() as u64).to_le_bytes());
    for value in values {
        match value {
            None => hasher.update([0u8]),
            Some(index) => {
                hasher.update([1u8]);
                hasher.update(index.to_le_bytes());
            }
        }
    }
}

fn hash_strings(hasher: &mut Sha256, values: &[String]) {
    hasher.update((values.len() as u64).to_le_bytes());
    for value in values {
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
    }
}

fn hash_child_refs(
    hasher: &mut Sha256,
    values: &[Option<crate::transcripts::child_pack::ChildRefMeta>],
) {
    hasher.update((values.len() as u64).to_le_bytes());
    for value in values {
        match value {
            None => hasher.update([0u8]),
            Some(meta) => {
                hasher.update([1u8]);
                // The meta is the layout's record of the owner line:
                // bind every field the scan derived from it.
                let bytes = serde_json::to_vec(meta).unwrap_or_default();
                hasher.update((bytes.len() as u64).to_le_bytes());
                hasher.update(&bytes);
            }
        }
    }
}

/// Digest of the exact carried set; `None` (bypass) when it cannot be
/// keyed within bounds or fails to serialize.
fn carried_digest(carried: &[CompactionRecord]) -> Option<[u8; 32]> {
    if carried.len() > MAX_CARRIED {
        return None;
    }
    let mut hasher = Sha256::new();
    for record in carried {
        let bytes = serde_json::to_vec(record).ok()?;
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    Some(hasher.finalize().into())
}

/// Conservative serialized-size estimate that never allocates proportionally
/// to the content (no `to_vec` of an oversize summary on the store path).
fn value_bytes(value: &serde_json::Value) -> usize {
    match value {
        serde_json::Value::Null => 4,
        serde_json::Value::Bool(_) => 5,
        serde_json::Value::Number(_) => 32,
        serde_json::Value::String(text) => text.len() + 2,
        serde_json::Value::Array(items) => 2 + items.iter().map(value_bytes).sum::<usize>(),
        serde_json::Value::Object(map) => {
            2 + map
                .iter()
                .map(|(key, val)| key.len() + 3 + value_bytes(val))
                .sum::<usize>()
        }
    }
}

fn estimated_result_bytes(records: &[CompactionRecord]) -> usize {
    records
        .iter()
        .map(|record| {
            let mut bytes = record.id.len()
                + record.summary.len()
                + record.through_message_id.len()
                + record.created_at.len()
                + 512;
            for text in [
                record.first_kept_message_id.as_deref(),
                record.logical_through_message_id.as_deref(),
                record.provider_id.as_deref(),
                record.model_id.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                bytes += text.len();
            }
            if let Some(source) = &record.source {
                bytes += source.through_message_id.len() + source.prefix_digest.len() + 128;
                if let Some(base) = &source.base_checkpoint_id {
                    bytes += base.len();
                }
            }
            for value in [&record.usage, &record.retained_tail, &record.details]
                .into_iter()
                .flatten()
            {
                bytes = bytes.saturating_add(value_bytes(value));
            }
            bytes
        })
        .sum()
}

fn within_store_budget(records: &[CompactionRecord]) -> bool {
    records.len() <= MAX_RECORDS_PER_ENTRY && estimated_result_bytes(records) <= MAX_RESULT_BYTES
}

/// Serve the bounded page dividers through the memo, computing via the
/// existing slow path on any miss.
///
/// `compute` returns the slow result plus its store gate (see module
/// docs). Errors from `compute` propagate unchanged and store nothing.
pub(crate) fn bounded_window_compactions_cached(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    mode: FingerprintMode,
    page: (&str, &str),
    carried: &[CompactionRecord],
    compute: impl FnOnce() -> Result<(Vec<CompactionRecord>, bool)>,
) -> Result<Vec<CompactionRecord>> {
    bounded_window_compactions_cached_with(
        memo_state(),
        data_dir,
        session_id,
        layout,
        mode,
        page,
        carried,
        compute,
    )
}

/// Drop every memo entry for one session. Call when a session is deleted
/// (beside `remove_session_files` in `delete_session`) so verified
/// results do not linger for a removed session; entries for other
/// sessions are untouched.
pub(crate) fn invalidate_session(data_dir: &Path, session_id: &str) {
    invalidate_session_with(memo_state(), data_dir, session_id);
}

fn invalidate_session_with(state: &Mutex<MemoState>, data_dir: &Path, session_id: &str) {
    let Some(data_dir_text) = data_dir.to_str() else {
        return;
    };
    let Ok(mut state) = state.lock() else {
        return;
    };
    state.entries.retain(|entry| {
        !(entry.key.data_dir == data_dir_text && entry.key.session_id == session_id)
    });
}

#[allow(clippy::too_many_arguments)]
fn bounded_window_compactions_cached_with(
    state: &Mutex<MemoState>,
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    mode: FingerprintMode,
    page: (&str, &str),
    carried: &[CompactionRecord],
    compute: impl FnOnce() -> Result<(Vec<CompactionRecord>, bool)>,
) -> Result<Vec<CompactionRecord>> {
    let key = memo_key(data_dir, session_id, layout, mode, page, carried);
    let Some(key) = key else {
        // Unkeyable within bounds: behave exactly like the slow path.
        return compute().map(|(records, _)| records);
    };
    if let Some(hit) = memo_lookup(state, &key) {
        return Ok(hit);
    }
    let (records, store_ok) = compute()?;
    if store_ok && within_store_budget(&records) {
        // Re-verify the file still matches the key before storing: the
        // slow read may have raced a writer despite the RPC lock, and a
        // result computed from a torn read must not be planted under
        // the pre-read digest.
        let path = crate::transcripts::transcript_path(data_dir, session_id)?;
        if streamed_digest(&path, key.file_len).as_ref() == Some(&key.file_digest) {
            memo_store(state, key, records.clone());
        }
    }
    Ok(records)
}

fn memo_key(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    mode: FingerprintMode,
    page: (&str, &str),
    carried: &[CompactionRecord],
) -> Option<MemoKey> {
    if page.0.is_empty()
        || page.1.is_empty()
        || page.0.len() > MAX_ID_BYTES
        || page.1.len() > MAX_ID_BYTES
        || session_id.is_empty()
        || session_id.len() > MAX_KEY_BYTES
    {
        return None;
    }
    let data_dir_text = data_dir.to_str()?;
    if data_dir_text.len() > MAX_KEY_BYTES {
        return None;
    }
    let path = crate::transcripts::transcript_path(data_dir, session_id).ok()?;
    let file_digest = streamed_digest(&path, layout.file_len)?;
    Some(MemoKey {
        data_dir: data_dir_text.to_string(),
        session_id: session_id.to_string(),
        file_digest,
        file_len: layout.file_len,
        fingerprint_mode: mode,
        layout_fingerprint: layout_fingerprint(layout, mode),
        page_first: page.0.to_string(),
        page_last: page.1.to_string(),
        carried_digest: carried_digest(carried)?,
    })
}

fn memo_lookup(state: &Mutex<MemoState>, key: &MemoKey) -> Option<Vec<CompactionRecord>> {
    let mut state = state.lock().ok()?;
    state.tick = state.tick.wrapping_add(1);
    let tick = state.tick;
    let entry = state.entries.iter_mut().find(|entry| &entry.key == key)?;
    entry.last_used = tick;
    Some(entry.records.clone())
}

fn memo_store(state: &Mutex<MemoState>, key: MemoKey, records: Vec<CompactionRecord>) {
    let Ok(mut state) = state.lock() else {
        return;
    };
    state.tick = state.tick.wrapping_add(1);
    let tick = state.tick;
    if let Some(entry) = state.entries.iter_mut().find(|entry| entry.key == key) {
        entry.records = records;
        entry.last_used = tick;
        return;
    }
    while state.entries.len() >= MAX_ENTRIES {
        let Some(victim) = state
            .entries
            .iter()
            .enumerate()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(index, _)| index)
        else {
            break;
        };
        state.entries.remove(victim);
    }
    state.entries.push(MemoEntry {
        key,
        records,
        last_used: tick,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;

    use crate::transcripts::CompactionSource;

    // Each test runs against its own isolated memo state, so parallel
    // tests (and integration tests using the process-wide memo) cannot
    // evict or clear one another's entries.

    fn compaction(id: &str, summary: &str) -> CompactionRecord {
        CompactionRecord {
            id: id.to_string(),
            summary: summary.to_string(),
            first_kept_message_id: None,
            through_message_id: "m1".to_string(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 10,
            usage: None,
            retained_tail: None,
            source: Some(CompactionSource {
                through_message_id: "m1".to_string(),
                prefix_digest: "sha256:abc".to_string(),
                base_checkpoint_id: None,
            }),
            details: None,
            provider_id: None,
            model_id: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    fn message(json_value: serde_json::Value) -> MessageRecord {
        serde_json::from_value(json_value).unwrap()
    }

    /// Write a transcript file to a fresh temp data dir and return the dir
    /// plus a layout describing exactly those bytes.
    fn fixture(lines: &[&str]) -> (tempfile::TempDir, TranscriptLayout) {
        let dir = tempfile::tempdir().unwrap();
        let content = lines
            .iter()
            .map(|line| format!("{line}\n"))
            .collect::<String>();
        let path = crate::transcripts::transcript_path(dir.path(), "s1").unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &content).unwrap();
        let layout = TranscriptLayout {
            file_len: content.len() as u64,
            message_offsets: vec![0],
            compaction_offsets: vec![],
            message_announce: vec![1],
            message_anchor: vec![0],
            effective_coords: vec![1],
            top_level: vec![0],
            ..Default::default()
        };
        (dir, layout)
    }

    fn count_compute<'a>(
        calls: &'a Cell<usize>,
        records: Vec<CompactionRecord>,
        store_ok: bool,
    ) -> impl FnOnce() -> Result<(Vec<CompactionRecord>, bool)> + 'a {
        move || {
            calls.set(calls.get() + 1);
            Ok((records, store_ok))
        }
    }

    #[test]
    fn warm_hit_returns_equal_result_without_recomputing() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let expected = vec![compaction("c1", "summary")];

        let first = bounded_window_compactions_cached_with(
            &state,
            dir.path(),
            "s1",
            &layout,
            FingerprintMode::MainFull,
            ("m1", "m2"),
            &[],
            count_compute(&calls, expected.clone(), true),
        )
        .unwrap();
        let second = bounded_window_compactions_cached_with(
            &state,
            dir.path(),
            "s1",
            &layout,
            FingerprintMode::MainFull,
            ("m1", "m2"),
            &[],
            count_compute(&calls, vec![compaction("other", "no")], true),
        )
        .unwrap();

        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(&expected).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&second).unwrap(),
            serde_json::to_value(&expected).unwrap()
        );
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn page_and_carried_changes_miss() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |page: (&str, &str), carried: &[CompactionRecord]| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                &layout,
                FingerprintMode::MainFull,
                page,
                carried,
                count_compute(&calls, vec![compaction("c1", "s")], true),
            )
            .unwrap()
        };

        run(("m1", "m2"), &[]);
        run(("m1", "m2"), &[]); // hit
        assert_eq!(calls.get(), 1);
        run(("m1", "m3"), &[]); // different page last row
        run(("m0", "m2"), &[]); // different page first row
        assert_eq!(calls.get(), 3);
        run(("m1", "m2"), &[compaction("legacy", "x")]); // different carried
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn same_size_tamper_and_append_invalidate() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\",\"x\":1}"]);
        let calls = Cell::new(0);
        let run = |layout: &TranscriptLayout| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![compaction("c1", "s")], true),
            )
            .unwrap()
        };

        run(&layout);
        run(&layout);
        assert_eq!(calls.get(), 1);

        // Same-length edit: only the streamed digest can catch this.
        let path = crate::transcripts::transcript_path(dir.path(), "s1").unwrap();
        let mut tampered = std::fs::read(&path).unwrap();
        tampered[9] = b'2';
        std::fs::write(&path, &tampered).unwrap();
        run(&layout);
        assert_eq!(calls.get(), 2, "same-size tamper must recompute");

        // Append past the layout: exact-length check bypasses the memo
        // entirely (the slow path owns the torn-read behavior).
        std::fs::write(&path, [tampered.as_slice(), b"{\"id\":\"m2\"}\n"].concat()).unwrap();
        run(&layout);
        assert_eq!(calls.get(), 3, "append beyond layout must recompute");

        // A refreshed layout over the appended file has a new length and
        // digest: still a miss, then warm again under the new key.
        let mut grown = layout.clone();
        grown.file_len = (tampered.len() + "{\"id\":\"m2\"}\n".len()) as u64;
        run(&grown);
        run(&grown);
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn layout_change_misses() {
        let state = Mutex::new(MemoState::default());
        let (dir, mut layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |layout: &TranscriptLayout| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap()
        };

        run(&layout);
        run(&layout);
        assert_eq!(calls.get(), 1);

        layout.compaction_offsets.push(0);
        run(&layout);
        assert_eq!(calls.get(), 2, "layout fingerprint change must miss");
    }

    #[test]
    fn running_task_row_gate() {
        let running = message(json!({
            "id": "m1", "role": "tool", "toolName": "Task",
            "blocks": [{"type": "tool_call", "callId": "c1",
                "result": {"details": {"status": "running", "delegationId": "d1"}}}],
            "createdAt": "2026-01-01T00:00:00Z"
        }));
        let settled = message(json!({
            "id": "m2", "role": "tool", "toolName": "Task",
            "blocks": [{"type": "tool_call", "callId": "c2",
                "result": {"details": {"status": "completed", "delegationId": "d2"}}}],
            "createdAt": "2026-01-01T00:00:00Z"
        }));
        let plain = message(json!({
            "id": "m3", "role": "user",
            "blocks": [{"type": "text", "text": "hi"}],
            "createdAt": "2026-01-01T00:00:00Z"
        }));
        assert!(overlay_may_change_records(&[settled.clone(), running]));
        assert!(!overlay_may_change_records(&[settled, plain]));

        // store_ok=false (overlay may change rows) never retains.
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        for _ in 0..2 {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                &layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![compaction("c1", "s")], false),
            )
            .unwrap();
        }
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn oversize_result_is_not_retained() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let big = vec![compaction("c1", &"x".repeat(MAX_RESULT_BYTES))];
        for _ in 0..2 {
            let got = bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                &layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, big.clone(), true),
            )
            .unwrap();
            assert_eq!(got.len(), 1);
        }
        assert_eq!(calls.get(), 2, "oversize results must recompute");
    }

    #[test]
    fn entry_budget_evicts_least_recently_used() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |page_last: &str| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                &layout,
                FingerprintMode::MainFull,
                ("m1", page_last),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap()
        };

        run("p0");
        for i in 1..=MAX_ENTRIES {
            run(&format!("p{i}"));
        }
        assert_eq!(calls.get(), MAX_ENTRIES + 1);
        // The newest entry is warm; the first was evicted (LRU).
        run(&format!("p{MAX_ENTRIES}"));
        assert_eq!(calls.get(), MAX_ENTRIES + 1);
        run("p0");
        assert_eq!(calls.get(), MAX_ENTRIES + 2);
    }

    #[test]
    fn compute_error_propagates_and_stores_nothing() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        for _ in 0..2 {
            let result = bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                &layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                || -> Result<(Vec<CompactionRecord>, bool)> {
                    calls.set(calls.get() + 1);
                    anyhow::bail!("slow path failed")
                },
            );
            assert!(result.is_err());
        }
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn missing_file_bypasses_to_compute() {
        let state = Mutex::new(MemoState::default());
        let dir = tempfile::tempdir().unwrap();
        let layout = TranscriptLayout {
            file_len: 12,
            ..Default::default()
        };
        let calls = Cell::new(0);
        for _ in 0..2 {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                &layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap();
        }
        assert_eq!(calls.get(), 2, "no file to digest: always compute");
    }
    #[test]
    fn unconsumed_layout_arrays_do_not_miss() {
        let state = Mutex::new(MemoState::default());
        let (dir, mut layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |layout: &TranscriptLayout| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap()
        };

        run(&layout);
        assert_eq!(calls.get(), 1);
        // Arrays neither branch reads for the answer (message_offsets
        // is re-derived from the digest-pinned bytes on every read;
        // max_effective/task_calls/coord_walk only seed future appends)
        // are not part of the key: a layout differing only there hits.
        layout.message_offsets = vec![42];
        layout.max_effective = 99;
        run(&layout);
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn consumed_layout_arrays_miss() {
        let state = Mutex::new(MemoState::default());
        let (dir, mut layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |layout: &TranscriptLayout| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap()
        };

        run(&layout);
        assert_eq!(calls.get(), 1);
        // Every array a bounded branch reads to place or reproject a
        // divider is fingerprinted: mutating any one (even to a value
        // already mutated before it) must miss. Mutations accumulate,
        // so each step differs from the last stored key in exactly the
        // newly mutated array as well.
        layout.message_announce = vec![99];
        run(&layout);
        assert_eq!(calls.get(), 2);
        layout.effective_coords = vec![99];
        run(&layout);
        assert_eq!(calls.get(), 3);
        layout.message_anchor = vec![9];
        run(&layout);
        assert_eq!(calls.get(), 4);
        layout.top_level = vec![];
        run(&layout);
        assert_eq!(calls.get(), 5);
        layout.message_parent = vec![Some(0)];
        run(&layout);
        assert_eq!(calls.get(), 6);
        layout.parent_call_ids = vec!["call-x".to_string()];
        run(&layout);
        assert_eq!(calls.get(), 7);
        // Empty vs one inline row: same length-free distinction the
        // fast path's packed/inline classification reads.
        layout.message_child = vec![None];
        run(&layout);
        assert_eq!(calls.get(), 8);
        layout.compaction_offsets = vec![0];
        run(&layout);
        assert_eq!(calls.get(), 9);
    }

    #[test]
    fn invalidate_session_drops_only_that_session() {
        let state = Mutex::new(MemoState::default());
        let (dir, layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |session: &str| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                session,
                &layout,
                FingerprintMode::MainFull,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap()
        };

        run("s1");
        // A second session needs its own file at the same layout length.
        let other = crate::transcripts::transcript_path(dir.path(), "s2").unwrap();
        std::fs::write(
            &other,
            std::fs::read(crate::transcripts::transcript_path(dir.path(), "s1").unwrap()).unwrap(),
        )
        .unwrap();
        run("s2");
        run("s1");
        run("s2");
        assert_eq!(calls.get(), 2);

        invalidate_session_with(&state, dir.path(), "s1");
        run("s1");
        assert_eq!(calls.get(), 3, "invalidated session must recompute");
        run("s2");
        assert_eq!(calls.get(), 3, "other session must stay warm");
    }

    #[test]
    fn oracle_light_domain_ignores_fast_path_arrays_and_never_crosses() {
        // The lightweight oracle domain (pages whose packed-child
        // edges guarantee the fast path declines) fingerprints only
        // what the oracle consumes from the layout. Mutating every
        // fast-path-only array must still hit there, while the same
        // mutations miss in MainFull - and the two domains never
        // serve each other's entries.
        let state = Mutex::new(MemoState::default());
        let (dir, mut layout) = fixture(&["{\"id\":\"m1\"}"]);
        let calls = Cell::new(0);
        let run = |mode: FingerprintMode, layout: &TranscriptLayout| {
            bounded_window_compactions_cached_with(
                &state,
                dir.path(),
                "s1",
                layout,
                mode,
                ("m1", "m2"),
                &[],
                count_compute(&calls, vec![], true),
            )
            .unwrap()
        };

        run(FingerprintMode::OracleLight, &layout);
        assert_eq!(calls.get(), 1);
        // Every array the fast path reads (and the light domain must
        // not fingerprint) mutated at once: still a hit.
        layout.message_announce = vec![99];
        layout.message_anchor = vec![9];
        layout.effective_coords = vec![99];
        layout.top_level = vec![];
        layout.message_parent = vec![Some(0)];
        layout.parent_call_ids = vec!["call-x".to_string()];
        layout.message_child = vec![None];
        run(FingerprintMode::OracleLight, &layout);
        assert_eq!(calls.get(), 1, "oracle domain must ignore fast-path arrays");
        // The same layout under MainFull is a different domain: miss,
        // then warm under its own full fingerprint.
        run(FingerprintMode::MainFull, &layout);
        assert_eq!(calls.get(), 2, "domains must not cross-serve");
        run(FingerprintMode::MainFull, &layout);
        assert_eq!(calls.get(), 2);
        // And back in the light domain the entry is still the
        // light-fingerprinted one.
        run(FingerprintMode::OracleLight, &layout);
        assert_eq!(calls.get(), 2);
        // compaction_offsets is consumed by the oracle itself (its
        // chain-length check and divider reads): mutating it misses
        // in the light domain too.
        layout.compaction_offsets = vec![0];
        run(FingerprintMode::OracleLight, &layout);
        assert_eq!(calls.get(), 3);
    }
}
