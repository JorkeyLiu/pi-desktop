//! Private fold staging: locked-marker temp ownership, guarded
//! orphan reaping, and the test hooks keyed to one (data_dir,
//! session) so parallel tests never cross-fire.

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{anyhow, Context, Result};

use super::super::lock::snapshot_write_guard;
use super::super::record::snapshot_path;

// ---------------------------------------------------------------------------
// Private staging with a locked ownership marker. The marker file is
// held under an exclusive file lock for the stage's whole life, which
// is what makes crash orphans reapable without ever deleting another
// live process's temp: reaping try-locks the marker and only removes
// files whose lock is free (owner dead or finished).
// ---------------------------------------------------------------------------

pub(crate) struct StageGuard {
    pub(crate) tmp: PathBuf,
    pub(crate) marker_path: PathBuf,
    armed: bool,
}

impl StageGuard {
    pub(crate) fn disarm(&mut self) {
        self.armed = false;
    }
    pub(crate) fn remove_marker(&self) {
        let _ = fs::remove_file(&self.marker_path);
    }
}

impl Drop for StageGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.tmp);
            let _ = fs::remove_file(&self.marker_path);
        }
    }
}

fn stage_paths(data_dir: &Path, session_id: &str) -> Result<(PathBuf, PathBuf)> {
    let path = snapshot_path(data_dir, session_id)?;
    let preferred = path.with_extension("snapshots.tmp");
    let tmp = super::super::super::child_pack::unique_tmp_path(&preferred);
    let mut marker_name = tmp
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    marker_name.push_str(".stage-lock");
    let marker = tmp.with_file_name(marker_name);
    Ok((tmp, marker))
}

/// Create the stage temp and its ownership marker, locked, as one
/// guarded sequence: marker created and locked *before* the temp is
/// visible, all under a brief hold of the shared write guard (metadata
/// ops only — no staging under it). Because every reaper also runs
/// under that same guard, no reaper can ever observe the half-created
/// pair: a visible marker is always either locked by its live owner
/// or ownerless because its owner died. Returns the guard struct
/// plus the marker file handle (held for the stage's whole life;
/// dropping it releases the lock). The write guard itself is released
/// on return, before any staging work.
pub(crate) fn create_stage(data_dir: &Path, session_id: &str) -> Result<(StageGuard, File)> {
    let _create_guard = snapshot_write_guard(data_dir)?;
    let (tmp, _marker_path) = stage_paths(data_dir, session_id)?;
    if let Some(parent) = tmp.parent() {
        fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    let mut last_error: Option<anyhow::Error> = None;
    for _ in 0..3 {
        let (tmp, marker_path) = stage_paths(data_dir, session_id)?;
        // Marker first: create_new_file on the marker, lock it, only
        // then create the temp it owns. A crash anywhere in here
        // leaves either nothing, a lone marker (reapable: lock free,
        // temp absent), or a locked marker + temp (reapable after
        // death frees the lock) — never an uncollectable temp.
        let marker = match super::super::super::child_pack::create_new_file(&marker_path) {
            Ok(marker) => marker,
            Err(e) => {
                last_error = Some(e);
                continue;
            }
        };
        match marker.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                let _ = fs::remove_file(&marker_path);
                last_error = Some(anyhow!("snapshot stage marker already locked"));
                continue;
            }
            Err(std::fs::TryLockError::Error(e)) => {
                // Locking unsupported here: ownership cannot be proven
                // by lock state, so this stage is still created but
                // reaping will skip it forever rather than delete a
                // possibly-live stage (documented residual window).
                let _ = e;
            }
        }
        match super::super::super::child_pack::create_new_file(&tmp) {
            Ok(_) => {
                return Ok((
                    StageGuard {
                        tmp,
                        marker_path,
                        armed: true,
                    },
                    marker,
                ));
            }
            Err(e) => {
                let _ = fs::remove_file(&marker_path);
                last_error = Some(e);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow!("create snapshot stage temp")))
}

/// Whether any stage files (temp or marker) for this session exist
/// in the sessions directory. Cheap directory probe used by discard's
/// no-lock fastpath: only a completely stageless, sidecarless session
/// may skip the shared lock entirely.
pub(crate) fn has_stage_files(data_dir: &Path, session_id: &str) -> bool {
    let dir = super::super::super::base_dir(data_dir);
    let prefix = format!("{session_id}.snapshots.tmp.tmp");
    let Ok(entries) = fs::read_dir(&dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(&prefix))
    })
}

/// Remove crash-orphaned stage temps for one session, under the
/// shared write guard (taken briefly; removals are metadata ops).
/// Only files whose ownership marker lock is free are removed — a
/// live owner's marker stays locked for its stage's whole life, so a
/// live stage is never touched. Returns how many orphans were removed.
pub(crate) fn reap_stale_stages(data_dir: &Path, session_id: &str) -> usize {
    match snapshot_write_guard(data_dir) {
        Ok(_guard) => reap_stale_stages_locked(data_dir, session_id),
        Err(error) => {
            tracing::warn!(%error, session = session_id, "snapshot stage reap skipped: write guard unavailable");
            0
        }
    }
}

/// [`reap_stale_stages`] with the write guard already held by the
/// caller (discard paths). The marker lock is held *through* the
/// removes: ownership is proven, then the temp and marker are
/// unlinked while still locked, so no other reaper or creator can
/// interleave between proof and removal.
///
/// Crash guarantee, stated exactly: normal failures and drops remove
/// the stage synchronously. A process killed mid-stage (SIGKILL)
/// cannot run cleanup, so its temp + marker remain until a later
/// maintenance run or a discard for the same session reaps them —
/// the marker lock is released by the kernel at process death, which
/// is what makes the orphan provably ownerless. Residual window: on
/// a platform refusing file locks, orphans are skipped (never deleted
/// blind) and stay until the session's stages are otherwise removed.
pub(crate) fn reap_stale_stages_locked(data_dir: &Path, session_id: &str) -> usize {
    let dir = super::super::super::base_dir(data_dir);
    let prefix = format!("{session_id}.snapshots.tmp.tmp");
    let Ok(entries) = fs::read_dir(&dir) else {
        return 0;
    };
    #[cfg(test)]
    note_reap_scan(&dir);
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !name.starts_with(&prefix) || !name.ends_with(".stage-lock") {
            continue;
        }
        let marker_path = entry.path();
        let stem = name.strip_suffix(".stage-lock").unwrap_or(name);
        let tmp_path = dir.join(stem);
        let Ok(marker) = OpenOptions::new().write(true).open(&marker_path) else {
            continue;
        };
        if marker.try_lock().is_err() {
            continue; // live owner (or locking unsupported): never touch
        }
        // Still holding the marker lock: prove-then-remove is atomic
        // against every other guarded creator/reaper.
        let _ = fs::remove_file(&tmp_path);
        if fs::remove_file(&marker_path).is_ok() {
            removed += 1;
        }
        drop(marker);
    }
    removed
}

/// Test evidence for "no whole-sessions-dir scan on no-work jobs":
/// per-base-dir count of `reap_stale_stages_locked` directory scans.
/// Keyed by sessions dir so parallel tests (distinct tempdirs) never
/// pollute each other's counts.
#[cfg(test)]
static REAP_SCAN_COUNTS: OnceLock<std::sync::Mutex<std::collections::HashMap<PathBuf, u64>>> =
    OnceLock::new();

#[cfg(test)]
fn note_reap_scan(dir: &Path) {
    let counts =
        REAP_SCAN_COUNTS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    *counts
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(dir.to_path_buf())
        .or_default() += 1;
}

#[cfg(test)]
pub(crate) fn reap_scan_count_for_tests(data_dir: &Path) -> u64 {
    let dir = super::super::super::base_dir(data_dir);
    REAP_SCAN_COUNTS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&dir)
        .copied()
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Test hooks (stage-failure injection + a post-stage barrier point),
// keyed to one (data_dir, session) so parallel tests never cross-fire.
// ---------------------------------------------------------------------------

#[cfg(test)]
pub(crate) struct FoldHooksForTests {
    pub(crate) fail_for: Option<(PathBuf, String)>,
    pub(crate) after_stage_for: Option<(PathBuf, String)>,
    pub(crate) after_stage: Option<Arc<dyn Fn() + Send + Sync>>,
    pub(crate) panic_fold_for: Option<(PathBuf, String)>,
}

/// RAII handle for one installed hook set. Dropping removes exactly
/// this installation (matched by its (data_dir, session) key) from
/// the registry; parallel tests installing hooks for their own
/// tempdirs never overwrite or restore each other's entries.
#[cfg(test)]
pub(crate) struct FoldHooksGuard {
    key: Option<(PathBuf, String)>,
}

#[cfg(test)]
static FOLD_HOOKS: OnceLock<Mutex<Vec<FoldHooksForTests>>> = OnceLock::new();

#[cfg(test)]
fn fold_hooks_cell() -> &'static Mutex<Vec<FoldHooksForTests>> {
    FOLD_HOOKS.get_or_init(|| Mutex::new(Vec::new()))
}

#[cfg(test)]
fn hook_key_of(hooks: &FoldHooksForTests) -> Option<(PathBuf, String)> {
    hooks
        .fail_for
        .clone()
        .or_else(|| hooks.after_stage_for.clone())
        .or_else(|| hooks.panic_fold_for.clone())
}

#[cfg(test)]
fn hook_matches(target: &Option<(PathBuf, String)>, data_dir: &Path, session_id: &str) -> bool {
    target
        .as_ref()
        .is_some_and(|(d, s)| d == data_dir && s == session_id)
}

#[cfg(test)]
pub(crate) fn hook_fail_stage(data_dir: &Path, session_id: &str) -> bool {
    let guard = fold_hooks_cell().lock().unwrap_or_else(|p| p.into_inner());
    guard
        .iter()
        .any(|h| hook_matches(&h.fail_for, data_dir, session_id))
}

#[cfg(test)]
pub(crate) fn hook_panic_stage(data_dir: &Path, session_id: &str) {
    let armed = {
        let guard = fold_hooks_cell().lock().unwrap_or_else(|p| p.into_inner());
        guard
            .iter()
            .any(|h| hook_matches(&h.panic_fold_for, data_dir, session_id))
    };
    if armed {
        panic!("injected snapshot fold panic");
    }
}

#[cfg(test)]
pub(crate) fn hook_after_stage(data_dir: &Path, session_id: &str) {
    let hook = {
        let guard = fold_hooks_cell().lock().unwrap_or_else(|p| p.into_inner());
        guard
            .iter()
            .filter(|h| hook_matches(&h.after_stage_for, data_dir, session_id))
            .find_map(|h| h.after_stage.clone())
    };
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
pub(crate) fn install_fold_hooks(hooks: FoldHooksForTests) -> FoldHooksGuard {
    let key = hook_key_of(&hooks);
    fold_hooks_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .push(hooks);
    FoldHooksGuard { key }
}

#[cfg(test)]
impl Drop for FoldHooksGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            fold_hooks_cell()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .retain(|h| hook_key_of(h).as_ref() != Some(&key));
        }
    }
}

#[cfg(not(test))]
pub(crate) fn hook_fail_stage(_data_dir: &Path, _session_id: &str) -> bool {
    false
}

#[cfg(not(test))]
pub(crate) fn hook_after_stage(_data_dir: &Path, _session_id: &str) {}

#[cfg(not(test))]
pub(crate) fn hook_panic_stage(_data_dir: &Path, _session_id: &str) {}
