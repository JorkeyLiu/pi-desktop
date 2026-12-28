//! The shared cross-process sidecar write lock and sidecar discard.

use std::{
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};

use super::cache::clear_cache;
use super::record::snapshot_path;

/// Path of the one shared, persistent sidecar write lock.
///
/// It lives in the sessions directory (`base_dir`) beside every sidecar —
/// not per session — so it is created once, carries no per-session residue
/// to clean up, and a session's discard never unlinks/recreates it (which
/// would split old and new waiters across two inodes).
fn shared_lock_path(data_dir: &Path) -> PathBuf {
    super::super::base_dir(data_dir).join(".snapshots.lock")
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
pub(crate) fn snapshot_write_guard(data_dir: &Path) -> Result<File> {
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

/// Remove every snapshot line and the cache for this session.
///
/// Only callers that take the whole sidecar with it use this: session deletion,
/// and [`rewrite_sidecar`] once nothing is left to keep. A transcript rewrite
/// does not — it folds the effective content into the rows first, then prunes
/// per entry (see [`super::rewrite::plan_rewrite`] / [`super::rewrite::prune_after_rewrite`]), because a
/// snapshot may be the only copy of a settled report.
pub(crate) fn discard(data_dir: &Path, session_id: &str) -> Result<()> {
    // No sidecar and no cache entry: deleting a session that never had
    // snapshots must not create the shared lock file (or its parent
    // directory) as a side effect. A leftover fold temp for this session,
    // if one exists, is session-owned residue handled under the lock in
    // [`discard_locked`]; when neither exists there is nothing to do.
    let path = snapshot_path(data_dir, session_id)?;
    let tmp = path.with_extension("snapshots.tmp");
    // Crash-orphaned stage temps/markers are this session's residue
    // too: with a sidecar gone they would otherwise leak forever
    // (maintenance reap only runs for sessions that fold again).
    // Their presence takes the guarded path below, where reaping
    // removes only provably ownerless (unlocked-marker) stages.
    if !path.exists() && !tmp.exists() && !super::fold::has_stage_files(data_dir, session_id) {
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
pub(super) fn discard_locked(data_dir: &Path, session_id: &str) -> Result<()> {
    clear_cache(data_dir, session_id);
    // Reap this session's ownerless stage temps/markers first (the
    // write guard is already held by the caller — no recursion into
    // `reap_stale_stages`, which would re-take it). A live stage's
    // marker stays locked, so a concurrent fold's temp survives.
    super::fold::reap_stale_stages_locked(data_dir, session_id);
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
