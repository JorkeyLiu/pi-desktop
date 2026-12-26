//! Transcript-rewrite reconciliation: fold accepted overlays into the rows
//! a rewrite writes, then prune the sidecar, plus the two-pass sidecar
//! rewrite both paths share.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, Write},
    path::Path,
};

use anyhow::{Context, Result};

use super::cache::{clear_cache, with_cache};
use super::lock::{discard_locked, snapshot_write_guard};
use super::record::{
    index_key, record_key, snapshot_equivalent, snapshot_path, task_identity, SnapshotLine,
    SNAPSHOT_SCHEMA,
};
use super::MessageRecord;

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
pub(super) fn launch_rows(
    data_dir: &Path,
    session_id: &str,
) -> Result<HashMap<String, MessageRecord>> {
    let mut rows = HashMap::new();
    super::super::layout::with_layout_recovery(data_dir, session_id, |layout| {
        let indices: Vec<usize> = layout
            .task_calls()
            .iter()
            .map(|task| task.message_index)
            .collect();
        if indices.is_empty() {
            return Ok(());
        }
        let read = super::super::read_transcript_indices_with_layout(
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
pub(super) fn rewrite_sidecar(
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
    if let Err(error) = super::super::swap_into_place(&tmp, &path) {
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
