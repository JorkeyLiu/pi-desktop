//! One staged fold: stream outside all locks, publish under the
//! write guard with stamp revalidation (graft bounded growth, else
//! restage), plus the per-session attempt loop that drives it.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Context, Result};

use super::super::cache::{cache_key, clear_cache_in, with_cache_in, SnapshotCacheState};
use super::super::lock::snapshot_write_guard;
use super::super::record::{snapshot_path, SnapshotLine, SNAPSHOT_SCHEMA};
use super::plan::{
    fold_plan, note_fold_failure_in, stamp_of_file, stamp_of_path, FoldPlan, MAX_GRAFT_BYTES,
    MAX_STAGE_ATTEMPTS,
};
use super::stage::{
    create_stage, hook_after_stage, hook_fail_stage, hook_panic_stage, reap_stale_stages,
    StageGuard,
};

// ---------------------------------------------------------------------------
// One staged fold: stream outside all locks, publish under the write
// guard with stamp revalidation (graft bounded growth, else restage).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FoldOutcome {
    Published,
    /// Source moved incompatibly during staging; caller may restage.
    Stale,
    /// Nothing to fold (no plan territory / sidecar vanished).
    Aborted,
    /// File identity unavailable: publishing could not be made safe
    /// against delete+recreate aliasing, so this run stops without
    /// swapping (the sidecar stays append-only). Never retried in a
    /// tight loop.
    Unsupported,
}

/// Whether a complete line staged at `(start,end)` drops: it lies in
/// plan territory, parses as this session's schema-1 snapshot, and is
/// not a latest range. Everything else — live, foreign, malformed,
/// newer-schema, invalid UTF-8, post-plan appends, torn tail — keeps
/// verbatim. Parsing here is outside every lock, once per fold, and
/// folds are amortized (they only fire after >= 8 MiB of new dead
/// bytes and >= half the live bytes), never per append.
fn staged_line_drops(
    chunk: &[u8],
    start: u64,
    end: u64,
    plan: &FoldPlan,
    session_id: &str,
) -> bool {
    if end > plan.complete_len || chunk.last() != Some(&b'\n') {
        return false;
    }
    if plan.latest_ranges.contains(&(start, end)) {
        return false;
    }
    let Ok(text) = std::str::from_utf8(chunk).map(|t| t.trim()) else {
        return false;
    };
    match serde_json::from_str::<SnapshotLine>(text) {
        Ok(record) => record.schema == SNAPSHOT_SCHEMA && record.session_id == session_id,
        Err(_) => false,
    }
}

fn stage_fold(
    session_id: &str,
    plan: &FoldPlan,
    source: &File,
    source_len: u64,
    stage: &StageGuard,
) -> Result<(u64, bool)> {
    let mut reader = BufReader::new(source);
    reader.seek(SeekFrom::Start(0))?;
    let mut writer = BufWriter::new(
        OpenOptions::new()
            .write(true)
            .open(&stage.tmp)
            .with_context(|| format!("open {}", stage.tmp.display()))?,
    );
    let mut offset: u64 = 0;
    let mut staged_len: u64 = 0;
    let mut kept_any = false;
    let mut buf: Vec<u8> = Vec::new();
    while offset < source_len {
        buf.clear();
        let read = reader.read_until(b'\n', &mut buf)?;
        if read == 0 {
            break;
        }
        let take = std::cmp::min(read as u64, source_len - offset) as usize;
        let chunk = &buf[..take];
        let start = offset;
        let end = offset + take as u64;
        if !staged_line_drops(chunk, start, end, plan, session_id) {
            writer.write_all(chunk)?;
            kept_any = true;
            staged_len += take as u64;
        }
        offset += read as u64;
        if (take as u64) < read as u64 {
            break;
        }
    }
    writer.flush()?;
    writer.get_ref().sync_data()?;
    Ok((staged_len, kept_any))
}

pub(crate) fn stage_and_publish(
    store: &Arc<Mutex<SnapshotCacheState>>,
    data_dir: &Path,
    session_id: &str,
    plan: &FoldPlan,
) -> Result<FoldOutcome> {
    if hook_fail_stage(data_dir, session_id) {
        return Err(anyhow!("injected snapshot fold stage failure"));
    }
    hook_panic_stage(data_dir, session_id);
    let path = snapshot_path(data_dir, session_id)?;
    // Open the source first and keep the handle through publish: the
    // open inode pins the staged source against delete+recreate inode
    // reuse, so the publish-time identity comparison cannot be fooled
    // by a recycled inode number.
    let source = match File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(FoldOutcome::Aborted),
        Err(e) => return Err(e).with_context(|| format!("open {}", path.display())),
    };
    let (mut stage, _marker) = create_stage(data_dir, session_id)?;
    // Re-stamp from the open handle after staging setup: the staged
    // territory is exactly [0, source_len) of this inode.
    let source_meta = source
        .metadata()
        .with_context(|| format!("stat {}", path.display()))?;
    let source_stamp = stamp_of_file(&source, &source_meta);
    // Unavailable identity is never "equal": with no trustworthy
    // identity, delete+recreate aliasing cannot be excluded, so the
    // fold refuses to publish anything (append-only from here).
    if !plan.identity.is_available() || !source_stamp.identity.is_available() {
        tracing::warn!(
            session = session_id,
            "snapshot fold skipped: file identity unavailable"
        );
        return Ok(FoldOutcome::Unsupported);
    }
    // The opened inode must be in plan territory: same identity as the
    // plan, at least the complete length the plan ranges describe.
    // A replaced file (rewrite/fold/delete+recreate) restages.
    if source_stamp.identity != plan.identity || source_stamp.len < plan.complete_len {
        return Ok(FoldOutcome::Stale);
    }
    let (_staged_len, kept_any) = stage_fold(session_id, plan, &source, source_stamp.len, &stage)?;
    hook_after_stage(data_dir, session_id);

    // Publish: brief guard hold for revalidation + graft + swap only.
    let _guard = snapshot_write_guard(data_dir)?;
    let live_meta = match fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(FoldOutcome::Aborted),
        Err(e) => return Err(e).with_context(|| format!("stat {}", path.display())),
    };
    let live_stamp = stamp_of_path(&path, &live_meta);
    if !live_stamp.identity.is_available() {
        tracing::warn!(
            session = session_id,
            "snapshot fold publish skipped: file identity unavailable"
        );
        return Ok(FoldOutcome::Unsupported);
    }
    if live_stamp.identity != source_stamp.identity {
        return Ok(FoldOutcome::Stale);
    }
    let handle_stamp = stamp_of_file(&source, &source.metadata()?);
    if handle_stamp.identity != source_stamp.identity {
        return Ok(FoldOutcome::Stale);
    }
    if live_stamp.len < source_stamp.len {
        return Ok(FoldOutcome::Stale);
    }
    if live_stamp.len == source_stamp.len
        && (live_stamp.mtime_ns != source_stamp.mtime_ns
            || live_stamp.ctime_ns != source_stamp.ctime_ns)
    {
        // Same length, different stamps: same-length in-place rewrite.
        return Ok(FoldOutcome::Stale);
    }
    let growth = live_stamp.len - source_stamp.len;
    if growth > MAX_GRAFT_BYTES {
        return Ok(FoldOutcome::Stale);
    }
    if !kept_any && growth > 0 {
        // Bytes appended during staging are not in the (empty) staged
        // copy; discarding would lose them. Restage against the grown
        // source instead.
        return Ok(FoldOutcome::Stale);
    }
    if !kept_any {
        // Staged copy is empty (every line dropped): the sidecar is
        // discarded whole, exactly like a rewrite that kept nothing.
        drop(_marker);
        stage.disarm();
        let _ = fs::remove_file(&stage.tmp);
        super::super::lock::discard_locked(data_dir, session_id)?;
        stage.remove_marker();
        clear_cache_in(store, data_dir, session_id);
        return Ok(FoldOutcome::Published);
    }
    if growth > 0 {
        // Graft the appended tail verbatim from the pinned source
        // inode: appended bytes never alter the staged prefix (writer
        // contract), and a grafted superseding line simply wins over
        // the staged latest it follows; the next fold reclaims it.
        let mut tail = vec![0u8; growth as usize];
        let mut handle = &source;
        handle.seek(SeekFrom::Start(source_stamp.len))?;
        handle.read_exact(&mut tail)?;
        let mut out = OpenOptions::new().append(true).open(&stage.tmp)?;
        out.write_all(&tail)?;
        out.flush()?;
        out.sync_data()?;
    }
    super::super::super::swap_into_place(&stage.tmp, &path)?;
    stage.disarm();
    drop(_marker);
    stage.remove_marker();
    clear_cache_in(store, data_dir, session_id);
    Ok(FoldOutcome::Published)
}

pub(crate) fn current_plan(
    store: &Arc<Mutex<SnapshotCacheState>>,
    data_dir: &Path,
    session_id: &str,
) -> Result<Option<FoldPlan>> {
    with_cache_in(store, data_dir, session_id, fold_plan)
}

/// Run maintenance for one queued session until the trigger clears.
/// Errors are recorded as backoff and reported by the caller (worker
/// logs; the synchronous test entry propagates).
pub(crate) fn run_fold_attempts(
    maintenance_worker: &Arc<super::worker::MaintenanceWorker>,
    store: &Arc<Mutex<SnapshotCacheState>>,
    data_dir: &Path,
    session_id: &str,
) -> Result<()> {
    let key = cache_key(data_dir, session_id);
    // Reap crash orphans unconditionally (live markers stay locked).
    reap_stale_stages(data_dir, session_id);
    loop {
        let Some(mut plan) = current_plan(store, data_dir, session_id)? else {
            return Ok(());
        };
        let mut stale_attempts = 0usize;
        let outcome = loop {
            match stage_and_publish(store, data_dir, session_id, &plan) {
                Ok(FoldOutcome::Unsupported) => return Ok(()),
                Ok(FoldOutcome::Published) | Ok(FoldOutcome::Aborted) => break Ok(()),
                Ok(FoldOutcome::Stale) => {
                    stale_attempts += 1;
                    if stale_attempts > MAX_STAGE_ATTEMPTS {
                        // Bounded restages spent this run: re-queue so a
                        // finite burst converges once it settles, even
                        // if its final append already returned.
                        let _ = maintenance_worker.queue_job(store.clone(), key.clone());
                        break Ok(());
                    }
                    match current_plan(store, data_dir, session_id)? {
                        Some(fresh) => {
                            plan = fresh; // restage outside the guard
                            continue;
                        }
                        None => break Ok(()),
                    }
                }
                Err(e) => break Err(e),
            }
        };
        match outcome {
            Ok(()) => {
                if stale_attempts > MAX_STAGE_ATTEMPTS {
                    return Ok(());
                }
                // Loop: a burst that landed during staging may still
                // satisfy the trigger; convergence ends when a fresh
                // plan does not fire. Each publish reclaimed at least
                // half the live bytes, so this terminates for any
                // finite burst.
                continue;
            }
            Err(error) => {
                note_fold_failure_in(store, &key, &plan.identity, plan.obsolete);
                return Err(error);
            }
        }
    }
}
