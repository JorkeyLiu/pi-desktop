//! Worktrees for the Write/Edit subagents of an isolated session (ADR 0329,
//! PRD R7/R7a).
//!
//! A delegate worktree branches from the session branch; the session worktree
//! is its owner. When the subagent ends its work is merged back with the same
//! algorithm as "Merge into project" (`merge::land`): conflicts stay in the
//! delegate worktree and the session worktree is only fast-forwarded. The
//! session is held while its worktree changes (`SessionHold`), so the parent's
//! tools do not interleave with the merge; anything git
//! still refuses keeps the subagent branch for a later retry, never forced.
//!
//! The runtime names a delegate by its chain id, so a resumed subagent keeps
//! its worktree (and any conflict it has to resolve).

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use super::git::GitRunner;
use super::include::copy_included;
use super::lifecycle::{
    discard_failed_creation, ensure_branch_free, env_for, missing_error, port_is_free, run_setup,
    setup_command, short_id, unmerged_commits, SharedState, WorktreeSummary,
};
use super::merge::{self, commit_all, commits_ahead, ensure_own_branch, land, merge_in_progress};
use super::probe::BRANCH_NAMESPACE;
use super::registry::{
    self, NewLineage, NewWorktree, SetupStatus, WorktreeLineage, WorktreeRow, WorktreeStatus,
};
use super::remove::{
    drop_admin_entry, is_real_dir, is_real_dir_chain, remove_entry, remove_worktree,
};
use super::{repo_lock, WorktreeError};
use crate::db::Database;
use crate::sessions;
use crate::tool_budget::{SessionExclusivePermit, ToolPermit};

/// What happened to a subagent's worktree when it ended; reported to the
/// parent agent in the delegate report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "result")]
pub enum DelegateSettlement {
    /// The subagent had no worktree (read-only, or not an isolated session).
    None,
    /// Nothing changed; the worktree and branch were removed.
    NoChanges,
    /// Its commits are now on the session branch; worktree and branch removed.
    Merged { commits: u64 },
    /// A conflict with the session branch stays in the subagent's worktree.
    Conflict { files: Vec<String> },
    /// git refused the fast-forward (or the session was busy); kept for retry.
    NotMerged { reason: String },
    /// The run did not complete; its changes are kept for a resume.
    Kept,
}

/// Tool root of a delegate that has its own worktree; `None` for every other
/// call (no delegation id, or a delegate without a worktree).
pub fn tool_root(
    db: &Database,
    session_id: &str,
    delegation_id: Option<&str>,
) -> Result<Option<PathBuf>, WorktreeError> {
    let Some(delegation_id) = delegation_id else {
        return Ok(None);
    };
    let Some(row) = registry::for_owner(db, session_id, Some(delegation_id))? else {
        return Ok(None);
    };
    let root = row.workspace_root();
    if row.status == WorktreeStatus::Missing
        || !is_real_dir_chain(Path::new(&row.path), &row.prefix)
    {
        return Err(missing_error());
    }
    Ok(Some(root))
}

/// Shell environment of a delegate's own worktree, else the session's.
pub fn tool_env(
    db: &Database,
    session_id: &str,
    delegation_id: Option<&str>,
) -> Vec<(String, String)> {
    let row =
        delegation_id.and_then(|id| registry::for_owner(db, session_id, Some(id)).ok().flatten());
    match row {
        Some(row) => {
            let project = sessions::session_summary(db, session_id)
                .ok()
                .flatten()
                .and_then(|summary| summary.project_path);
            env_for(&row, project.as_deref())
        }
        None => super::lifecycle::tool_env(db, session_id),
    }
}

/// The worktree a new delegate branches from and eventually merges back
/// into: the delegation owner's own worktree when a delegating subagent
/// spawns it (ADR 0353), otherwise the session row. A named owner that has
/// no live worktree row is revived only from durable, git-verified lineage
/// of a successful settle (see `revive_retired_owner`); anything else is an
/// error, never a silent fall back to the session root — a nested leaf must
/// never merge into the wrong worktree.
async fn owner_row(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    owner_delegation_id: Option<&str>,
) -> Result<WorktreeRow, WorktreeError> {
    let live = {
        let st = state.lock().await;
        registry::for_owner(&st.db, session_id, owner_delegation_id)?
    };
    if let Some(row) = live {
        if row.status == WorktreeStatus::Missing || !is_real_dir(Path::new(&row.path)) {
            return Err(missing_error());
        }
        return Ok(row);
    }
    match owner_delegation_id {
        Some(owner_id) => {
            revive_retired_owner(
                state,
                git,
                session_id,
                owner_id,
                &mut std::collections::HashSet::new(),
            )
            .await
        }
        None => Err(WorktreeError::new(
            "WORKTREE_NOT_ISOLATED",
            "the owning worktree has no isolated row",
        )),
    }
}

/// Test-only sync point for the creation-admission race: when armed for a
/// delegation id, `creation_sync_point` signals that owner resolution has
/// happened and parks the create until the test releases it — the exact
/// window between resolving the owner snapshot and taking the repository
/// lock in `create_delegate_worktree`. Keyed by delegation id so parallel
/// tests never cross-talk; fires once per arm.
#[cfg(test)]
pub(super) struct CreateGate {
    arrived: tokio::sync::Notify,
    release: tokio::sync::Notify,
    fired: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
static CREATE_GATES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<CreateGate>>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(super) fn arm_create_gate(delegation_id: &str) -> std::sync::Arc<CreateGate> {
    let gates = CREATE_GATES.get_or_init(Default::default);
    let gate = std::sync::Arc::new(CreateGate {
        arrived: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
        fired: std::sync::atomic::AtomicBool::new(false),
    });
    gates
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(delegation_id.to_string(), gate.clone());
    gate
}

#[cfg(test)]
async fn creation_sync_point(delegation_id: &str) {
    let Some(gates) = CREATE_GATES.get() else {
        return;
    };
    let gate = {
        let gates = gates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        gates.get(delegation_id).cloned()
    };
    if let Some(gate) = gate {
        if !gate.fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
            gate.arrived.notify_one();
            gate.release.notified().await;
        }
    }
}

fn not_isolated(message: &str) -> WorktreeError {
    WorktreeError::new("WORKTREE_NOT_ISOLATED", message.to_string())
}

fn lineage_unverified() -> WorktreeError {
    not_isolated("the owning worktree retired without verifiable successful-merge lineage")
}

/// Ancestor revival has no numeric depth bound: the walk terminates
/// naturally at a live owner or the session root, and a visited set guards
/// against cycles (which fail closed as unverified lineage).
/// Bound on owner re-resolutions during one creation admission: the owner
/// snapshot is taken before the repository lock, so a sibling settle racing
/// admission can invalidate it; a couple of re-resolutions from durable
/// lineage suffice, anything more is contention beyond a local fix's scope.
const MAX_OWNER_ATTEMPTS: usize = 3;

/// Re-check an owner snapshot while holding the repository lock. Under that
/// lock no settle can retire the owner concurrently, so the registry row is
/// stable: the snapshot is valid only if the same row (id, branch, path,
/// repository) is still live on disk. Any doubt invalidates — the caller
/// drops the guard and re-resolves outside the lock (revival locks the
/// repository itself, so resolving here would deadlock).
async fn validated_owner(
    state: &SharedState,
    session_id: &str,
    owner_delegation_id: Option<&str>,
    snapshot: &WorktreeRow,
) -> Option<WorktreeRow> {
    let row = {
        let st = state.lock().await;
        registry::for_owner(&st.db, session_id, owner_delegation_id).ok()?
    }?;
    (row.id == snapshot.id
        && row.branch == snapshot.branch
        && row.path == snapshot.path
        && row.common_dir == snapshot.common_dir
        && row.status != WorktreeStatus::Missing
        && is_real_dir(Path::new(&row.path)))
    .then_some(row)
}

/// Re-create the worktree of a delegating parent that already settled
/// successfully and retired (row and branch deleted), so a completed leaf
/// can resume independently without restarting its ancestors (ADR 0353).
///
/// The revival is fail-closed. The lineage row must bind this session, this
/// delegation, the deterministic branch name, the same repository
/// (`common_dir`), prefix, and owner branch as the live owner; both recorded
/// commits must still exist, the settle-time source must be an ancestor of
/// the recorded target, and that target must still be an ancestor of the
/// owner branch. The retired branch and folder must stay gone. The fresh
/// worktree branches from the owner's CURRENT tip (the historical target
/// is only ancestry proof, re-verified above): work the owner committed
/// after the retirement is part of the leaf's fresh environment, and the
/// leaf merges into the revived parent first, then upward through the
/// ordinary fast-forward path. The owner's checkout is never checkpointed
/// here: the user's uncommitted files there stay exactly as they are.
async fn revive_retired_owner(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    delegation_id: &str,
    visited: &mut std::collections::HashSet<String>,
) -> Result<WorktreeRow, WorktreeError> {
    if !visited.insert(delegation_id.to_string()) {
        return Err(lineage_unverified());
    }
    let lineage = {
        let st = state.lock().await;
        registry::lineage_for(&st.db, session_id, delegation_id)?
    }
    .ok_or_else(|| not_isolated("the owning worktree has no isolated row"))?;

    // Identity bindings that must hold before any git work is trusted.
    let expected_branch = format!(
        "{BRANCH_NAMESPACE}/{}-{}",
        short_id(session_id),
        short_id(delegation_id)
    );
    if lineage.branch != expected_branch
        || lineage.delegation_id != delegation_id
        || !matches!(lineage.outcome.as_str(), "merged" | "no_changes")
    {
        return Err(lineage_unverified());
    }

    // The owner must be available: live, or itself revivable from lineage.
    let owner = match lineage.owner_delegation_id.as_deref() {
        None => {
            let row = {
                let st = state.lock().await;
                registry::for_owner(&st.db, session_id, None)?
            }
            .ok_or_else(|| not_isolated("the owning worktree has no isolated row"))?;
            if row.status == WorktreeStatus::Missing || !is_real_dir(Path::new(&row.path)) {
                return Err(missing_error());
            }
            row
        }
        Some(grandparent_id) => {
            let live = {
                let st = state.lock().await;
                registry::for_owner(&st.db, session_id, Some(grandparent_id))?
            };
            match live {
                Some(row) => {
                    if row.status == WorktreeStatus::Missing || !is_real_dir(Path::new(&row.path)) {
                        return Err(missing_error());
                    }
                    row
                }
                None => {
                    Box::pin(revive_retired_owner(
                        state,
                        git,
                        session_id,
                        grandparent_id,
                        visited,
                    ))
                    .await?
                }
            }
        }
    };
    if owner.branch != lineage.owner_branch
        || owner.common_dir != lineage.common_dir
        || owner.prefix != lineage.prefix
        || owner.session_id.as_deref() != Some(session_id)
    {
        return Err(lineage_unverified());
    }

    let common_dir = Path::new(&lineage.common_dir);
    let _guard = repo_lock::lock(common_dir).await;
    // Another revival may have won the lock first.
    if let Some(row) = {
        let st = state.lock().await;
        registry::for_owner(&st.db, session_id, Some(delegation_id))?
    } {
        if row.status == WorktreeStatus::Missing || !is_real_dir(Path::new(&row.path)) {
            return Err(missing_error());
        }
        return Ok(row);
    }
    ensure_own_branch(git, &owner).await?;
    if merge_in_progress(git, Path::new(&owner.path)).await? {
        return Err(WorktreeError::new(
            "WORKTREE_BUSY",
            "the owning worktree has an unfinished merge conflict; resolve it first",
        ));
    }
    if !is_real_dir(common_dir) {
        return Err(lineage_unverified());
    }
    let owner_tip = verify_lineage_ancestry(git, common_dir, &lineage).await?;
    // The retired branch must stay retired, and its deterministic folder
    // (the stable chain worktree key) must be free for the fresh workspace.
    if git
        .run_git_dir(
            common_dir,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &merge::head_ref(&lineage.branch),
            ],
        )
        .await
        .is_ok()
    {
        return Err(lineage_unverified());
    }
    let name = format!("{}-{}", short_id(session_id), short_id(delegation_id));
    let parent = Path::new(&owner.path)
        .parent()
        .ok_or_else(|| WorktreeError::new("WORKTREE_INTERNAL", "session worktree has no parent"))?;
    let root = parent.join(&name);
    if root.exists() || is_real_dir(Path::new(&lineage.path)) {
        return Err(lineage_unverified());
    }
    ensure_branch_free(git, Path::new(&owner.path), &lineage.branch).await?;

    let root_text = root.to_string_lossy().into_owned();
    let project_path = sessions::session_summary(&state.lock().await.db, session_id)?
        .and_then(|summary| summary.project_path);
    let row = {
        let st = state.lock().await;
        let port = registry::next_port_base(&st.db, port_is_free)?;
        registry::insert(
            &st.db,
            &NewWorktree {
                session_id,
                delegation_id: Some(delegation_id),
                path: &root_text,
                common_dir: &lineage.common_dir,
                prefix: &lineage.prefix,
                branch: &lineage.branch,
                owner_branch: &lineage.owner_branch,
                port_base: port,
                revived_from_lineage: true,
            },
        )?
    };
    let owner_root = Path::new(&owner.path);
    let created: Result<(), WorktreeError> = async {
        git.run(
            owner_root,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                &lineage.branch,
                &root_text,
                &owner_tip,
            ],
        )
        .await?;
        git.run(
            &root,
            &[
                "worktree",
                "lock",
                "--reason",
                &format!("PI-Desktop subagent {delegation_id}"),
                &root_text,
            ],
        )
        .await?;
        if let Some(project) = project_path.as_deref() {
            let toplevel = git
                .run(Path::new(project), &["rev-parse", "--show-toplevel"])
                .await?;
            copy_included(git, Path::new(toplevel.trim()), &root).await?;
        }
        Ok(())
    }
    .await;
    if let Err(error) = created {
        discard_failed_creation(state, git, &row).await;
        return Err(error);
    }
    activate_created(state, row, project_path).await
}

/// Re-verify a lineage row against the repository: both commits exist as
/// full SHAs, the settle-time source is contained in the recorded target,
/// and that target is still contained in the owner branch. Any doubt —
/// missing objects, rewritten history, tampered fields — fails closed.
/// Returns the owner branch's current tip: the verified fresh base.
async fn verify_lineage_ancestry(
    git: &GitRunner,
    common_dir: &Path,
    lineage: &WorktreeLineage,
) -> Result<String, WorktreeError> {
    async fn resolve_commit(git: &GitRunner, common_dir: &Path, rev: &str) -> Option<String> {
        let object = format!("{rev}^{{commit}}");
        let resolved = git
            .run_git_dir(common_dir, &["rev-parse", "--verify", "--quiet", &object])
            .await
            .ok()?;
        let resolved = resolved.trim().to_string();
        (!resolved.is_empty()).then_some(resolved)
    }
    // The recorded commits must be the full SHAs they claim to be: an
    // abbreviated or substituted spelling resolves elsewhere and fails here.
    let source = resolve_commit(git, common_dir, &lineage.source_commit)
        .await
        .filter(|resolved| resolved == &lineage.source_commit)
        .ok_or_else(lineage_unverified)?;
    let target = resolve_commit(git, common_dir, &lineage.target_commit)
        .await
        .filter(|resolved| resolved == &lineage.target_commit)
        .ok_or_else(lineage_unverified)?;
    let owner_ref = merge::head_ref(&lineage.owner_branch);
    let owner_tip = resolve_commit(git, common_dir, &owner_ref)
        .await
        .ok_or_else(lineage_unverified)?;
    for (ancestor, descendant) in [(&source, &target), (&target, &owner_ref)] {
        git.run_git_dir(
            common_dir,
            &["merge-base", "--is-ancestor", ancestor, descendant],
        )
        .await
        .map_err(|_| lineage_unverified())?;
    }
    Ok(owner_tip)
}

/// Mark a freshly created worktree active and start its setup command, if
/// the project configures one (the tail of both creations).
async fn activate_created(
    state: &SharedState,
    row: WorktreeRow,
    project_path: Option<String>,
) -> Result<WorktreeRow, WorktreeError> {
    let (row, command) = {
        let st = state.lock().await;
        registry::set_status(&st.db, &row.id, WorktreeStatus::Active)?;
        let command = match project_path.as_deref() {
            Some(project) => setup_command(&st.db, project)?,
            None => None,
        };
        let status = if command.is_some() {
            SetupStatus::Running
        } else {
            SetupStatus::None
        };
        registry::set_setup_status(&st.db, &row.id, status, None)?;
        (registry::get(&st.db, &row.id)?.unwrap_or(row), command)
    };
    if let (Some(command), Some(project)) = (command, project_path) {
        tokio::spawn(run_setup(state.clone(), row.clone(), project, command));
    }
    Ok(row)
}

/// How long a merge, sync, or subagent create/merge waits for the session's
/// in-flight tools before it gives up (or, for a subagent, falls back to
/// holding only the write permit).
pub(super) const SESSION_QUIET_WAIT: Duration = Duration::from_secs(5);

/// Keeps the session's own tools away from its worktree while held.
enum SessionHold {
    /// No tool of the session runs; new ones wait.
    Exclusive { _permit: SessionExclusivePermit },
    /// A long tool (for example a test run in Bash) kept running: only the
    /// parent's Write/Edit are held back. git refuses what still collides,
    /// which keeps the subagent branch instead of forcing it.
    Writes { _permit: ToolPermit },
}

/// Commit the session worktree's uncommitted work while holding the session
/// (see `SessionHold`), so no tool of the parent lands mid-commit.
async fn checkpoint_session(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    session: &WorktreeRow,
    message: &str,
) -> Result<SessionHold, WorktreeError> {
    let budget = state.lock().await.tool_budget.clone();
    let hold = match budget
        .acquire_session_exclusive(session_id, SESSION_QUIET_WAIT)
        .await
    {
        Some(permit) => SessionHold::Exclusive { _permit: permit },
        None => {
            let permit = budget.acquire(session_id, "Write").await.map_err(|_| {
                WorktreeError::new(
                    "WORKTREE_BUSY",
                    "the session is busy writing files; try again",
                )
            })?;
            SessionHold::Writes { _permit: permit }
        }
    };
    let root = Path::new(&session.path);
    if merge_in_progress(git, root).await? {
        return Err(WorktreeError::new(
            "WORKTREE_BUSY",
            "the session has an unfinished merge conflict; resolve it first",
        ));
    }
    // A branch the parent switched to never receives the checkpoint.
    ensure_own_branch(git, session).await?;
    commit_all(git, root, message).await?;
    Ok(hold)
}

/// Re-create a vanished delegate worktree on its existing branch so the
/// subagent's committed work survives a resume; `None` when the branch is
/// gone too. The caller holds the repo lock.
async fn reattach(
    state: &SharedState,
    git: &GitRunner,
    session: &WorktreeRow,
    row: WorktreeRow,
) -> Result<Option<WorktreeRow>, WorktreeError> {
    let common_dir = Path::new(&row.common_dir);
    let branch_exists = git
        .run_git_dir(
            common_dir,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &merge::head_ref(&row.branch),
            ],
        )
        .await
        .is_ok();
    if !branch_exists {
        return Ok(None);
    }
    drop_admin_entry(common_dir, Path::new(&row.path))?;
    git.run(
        Path::new(&session.path),
        &["worktree", "add", "-q", &row.path, &row.branch],
    )
    .await?;
    git.run(
        Path::new(&row.path),
        &[
            "worktree",
            "lock",
            "--reason",
            "PI-Desktop subagent",
            &row.path,
        ],
    )
    .await?;
    let st = state.lock().await;
    registry::set_status(&st.db, &row.id, WorktreeStatus::Active)?;
    Ok(Some(registry::get(&st.db, &row.id)?.unwrap_or(row)))
}
/// Create (or, for a resumed subagent, reuse) a delegate worktree branched from
/// the session's current state.
pub async fn create_delegate_worktree(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    delegation_id: &str,
    owner_delegation_id: Option<&str>,
) -> Result<WorktreeSummary, WorktreeError> {
    // The owning worktree: a delegating subagent's own worktree for a nested
    // leaf, else the session's (ADR 0353).
    let mut session = owner_row(state, git, session_id, owner_delegation_id).await?;
    #[cfg(test)]
    creation_sync_point(delegation_id).await;
    let existing = registry::for_owner(&state.lock().await.db, session_id, Some(delegation_id))?;
    if let Some(row) = existing {
        let _guard = repo_lock::lock(Path::new(&row.common_dir)).await;
        if row.status != WorktreeStatus::Creating {
            if is_real_dir(Path::new(&row.path)) {
                // A re-attach that failed after `worktree add` left the
                // folder back but the row `missing`; the folder decides.
                if row.status == WorktreeStatus::Missing {
                    let st = state.lock().await;
                    registry::set_status(&st.db, &row.id, WorktreeStatus::Active)?;
                    return Ok(summary(&registry::get(&st.db, &row.id)?.unwrap_or(row)));
                }
                return Ok(summary(&row));
            }
            // The registered folder was replaced by a link: drop that entry
            // (never its target) so the branch can be re-attached there.
            if std::fs::symlink_metadata(&row.path).is_ok() {
                remove_entry(Path::new(&row.path))?;
            }
            if let Some(row) = reattach(state, git, &session, row.clone()).await? {
                return Ok(summary(&row));
            }
        }
        remove_worktree(git, &row).await?;
        registry::remove(&state.lock().await.db, &row.id)?;
    }

    // Admission runs under the repository lock, but the owner snapshot was
    // resolved before it: a sibling's settle may have landed and retired
    // that owner in between (its cascade sees no child row yet, because
    // this admission has not inserted one). Re-validate the snapshot under
    // the lock; when invalidated, drop the guard and re-resolve — from
    // durable lineage when the owner retired — with a bounded retry, so no
    // work starts against a stale snapshot and never against another
    // worktree. Re-resolution stays outside the lock: revival takes the
    // repository lock itself.
    let mut attempts = 0usize;
    let (_guard, session) = loop {
        attempts += 1;
        if attempts > MAX_OWNER_ATTEMPTS {
            return Err(not_isolated(
                "the owning worktree kept changing during creation",
            ));
        }
        let guard = repo_lock::lock(Path::new(&session.common_dir)).await;
        match validated_owner(state, session_id, owner_delegation_id, &session).await {
            Some(validated) => break (guard, validated),
            None => {
                drop(guard);
                session = owner_row(state, git, session_id, owner_delegation_id).await?;
            }
        }
    };
    {
        // The subagent starts from what the parent has written so far.
        let _permit = checkpoint_session(
            state,
            git,
            session_id,
            &session,
            "pi: checkpoint before subagent",
        )
        .await?;
    }

    let name = format!("{}-{}", short_id(session_id), short_id(delegation_id));
    let parent = Path::new(&session.path)
        .parent()
        .ok_or_else(|| WorktreeError::new("WORKTREE_INTERNAL", "session worktree has no parent"))?;
    let root = parent.join(&name);
    if root.exists() {
        return Err(WorktreeError::new(
            "WORKTREE_PATH_EXISTS",
            format!("{} already exists", root.display()),
        ));
    }
    let branch = format!("{BRANCH_NAMESPACE}/{name}");
    ensure_branch_free(git, Path::new(&session.path), &branch).await?;
    let root_text = root.to_string_lossy().into_owned();
    let project_path = sessions::session_summary(&state.lock().await.db, session_id)?
        .and_then(|summary| summary.project_path);

    let row = {
        let st = state.lock().await;
        let port = registry::next_port_base(&st.db, port_is_free)?;
        registry::insert(
            &st.db,
            &NewWorktree {
                session_id,
                delegation_id: Some(delegation_id),
                path: &root_text,
                common_dir: &session.common_dir,
                prefix: &session.prefix,
                branch: &branch,
                owner_branch: &session.branch,
                port_base: port,
                revived_from_lineage: false,
            },
        )?
    };

    let session_root = Path::new(&session.path);
    let created: Result<(), WorktreeError> = async {
        git.run(
            session_root,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                &branch,
                &root_text,
                &merge::head_ref(&session.branch),
            ],
        )
        .await?;
        git.run(
            &root,
            &[
                "worktree",
                "lock",
                "--reason",
                &format!("PI-Desktop subagent {delegation_id}"),
                &root_text,
            ],
        )
        .await?;
        if let Some(project) = project_path.as_deref() {
            let toplevel = git
                .run(Path::new(project), &["rev-parse", "--show-toplevel"])
                .await?;
            copy_included(git, Path::new(toplevel.trim()), &root).await?;
        }
        Ok(())
    }
    .await;
    if let Err(error) = created {
        discard_failed_creation(state, git, &row).await;
        return Err(error);
    }

    let row = activate_created(state, row, project_path).await?;
    Ok(summary(&row))
}

/// Settle a subagent's worktree when it ends. `merge` is true for a completed
/// run; a failed or stopped run keeps changes for a resume.
pub async fn settle_delegate_worktree(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    delegation_id: &str,
    merge: bool,
) -> Result<DelegateSettlement, WorktreeError> {
    let Some(row) = registry::for_owner(&state.lock().await.db, session_id, Some(delegation_id))?
    else {
        return Ok(DelegateSettlement::None);
    };
    let _guard = repo_lock::lock(Path::new(&row.common_dir)).await;
    let worktree = Path::new(&row.path);
    if !is_real_dir(worktree) {
        // The folder vanished; its branch may still hold committed work,
        // which a resume re-attaches instead of deleting.
        if unmerged_commits(git, &row).await? > 0 {
            registry::set_status(&state.lock().await.db, &row.id, WorktreeStatus::Missing)?;
            return Ok(DelegateSettlement::Kept);
        }
        // A completed run that left nothing unmerged retires cleanly; a
        // cancelled one drops without lineage (see the `!merge` path below).
        let mut cascade_owner = None;
        if merge {
            if let Some(owner) = live_owner_row(state, session_id, &row.owner_branch).await? {
                record_retirement(state, git, session_id, &row, &owner, "no_changes").await;
                cascade_owner = Some(owner);
            }
        }
        drop_row(state, git, &row).await?;
        if let Some(owner) = cascade_owner {
            settle_revived_ancestors(state, git, session_id, &owner).await;
        }
        return Ok(DelegateSettlement::NoChanges);
    }

    let resolving = merge_in_progress(git, worktree).await?;
    if !merge {
        let changed = resolving
            || commits_ahead(git, &row).await? > 0
            || !merge::worktree_status(git, worktree).await?.is_empty();
        if changed {
            return Ok(DelegateSettlement::Kept);
        }
        drop_row(state, git, &row).await?;
        return Ok(DelegateSettlement::NoChanges);
    }

    // An unfinished merge is concluded by `land` once its markers are gone;
    // committing it here could seal unresolved conflict markers.
    if !resolving {
        ensure_own_branch(git, &row).await?;
        commit_all(git, worktree, "pi: subagent changes").await?;
    }
    let commits = commits_ahead(git, &row).await?;
    if commits == 0 && !resolving {
        let mut cascade_owner = None;
        if let Some(owner) = live_owner_row(state, session_id, &row.owner_branch).await? {
            record_retirement(state, git, session_id, &row, &owner, "no_changes").await;
            cascade_owner = Some(owner);
        }
        drop_row(state, git, &row).await?;
        if let Some(owner) = cascade_owner {
            settle_revived_ancestors(state, git, session_id, &owner).await;
        }
        return Ok(DelegateSettlement::NoChanges);
    }

    // Merge lands in the worktree that owns this branch (the delegating
    // parent's worktree for a nested leaf), resolved by branch so a settle
    // needs no owner parameter.
    let session = live_owner_row(state, session_id, &row.owner_branch).await?;
    let Some(session) = session else {
        return Ok(DelegateSettlement::NotMerged {
            reason: "the owning worktree is gone".to_string(),
        });
    };
    let permit = match checkpoint_session(
        state,
        git,
        session_id,
        &session,
        "pi: checkpoint before merging subagent",
    )
    .await
    {
        Ok(permit) => permit,
        Err(error) => {
            return Ok(DelegateSettlement::NotMerged {
                reason: error.message,
            })
        }
    };
    let landed = land(git, &row, Path::new(&session.path), "pi: subagent changes").await;
    drop(permit);
    match landed {
        Ok(()) => {
            record_retirement(state, git, session_id, &row, &session, "merged").await;
            drop_row(state, git, &row).await?;
            settle_revived_ancestors(state, git, session_id, &session).await;
            Ok(DelegateSettlement::Merged { commits })
        }
        Err(error) if error.code == "WORKTREE_CONFLICT" => {
            registry::set_status(&state.lock().await.db, &row.id, WorktreeStatus::Conflict)?;
            Ok(DelegateSettlement::Conflict { files: error.files })
        }
        Err(error) => Ok(DelegateSettlement::NotMerged {
            reason: error.message,
        }),
    }
}

/// Cascade a descendant's successful settle upward through worktrees that
/// were revived from lineage: they have no model run of their own, so the
/// runtime will never settle them (the child merges into its nexus, the
/// nexus into its parent, until a live owner). Best-effort by design — the
/// descendant's settlement already succeeded, so any failure here only
/// leaves the revived row in place for a later resume, never forces a
/// merge or fabricates lineage.
async fn settle_revived_ancestors(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    owner: &WorktreeRow,
) {
    let mut current = owner.clone();
    while current.revived_from_lineage {
        // A revived parent with another live child row (an independently
        // resumed sibling still running, kept after cancellation, or
        // conflicted) must not be merged away or deleted from under that
        // child: the cascade stops here and the child's own later settle
        // re-enters it. The settled descendant's work is safe in this
        // parent's branch meanwhile. Any registry doubt retains, never drops.
        if has_live_child_row(state, session_id, &current).await {
            return;
        }
        let grand = match live_owner_row(state, session_id, &current.owner_branch).await {
            Ok(Some(row)) => row,
            Ok(None) => return,
            Err(error) => {
                tracing::warn!(branch = %current.branch, %error, "revived ancestor cascade stopped");
                return;
            }
        };
        let commits = match commits_ahead(git, &current).await {
            Ok(commits) => commits,
            Err(error) => {
                tracing::warn!(branch = %current.branch, %error, "revived ancestor cascade stopped");
                return;
            }
        };
        if commits == 0 {
            record_retirement(state, git, session_id, &current, &grand, "no_changes").await;
            if let Err(error) = drop_row(state, git, &current).await {
                tracing::warn!(branch = %current.branch, %error, "revived ancestor drop failed");
                return;
            }
            current = grand;
            continue;
        }
        let permit = match checkpoint_session(
            state,
            git,
            session_id,
            &grand,
            "pi: checkpoint before merging subagent",
        )
        .await
        {
            Ok(permit) => permit,
            Err(error) => {
                tracing::warn!(branch = %current.branch, reason = %error.message, "revived ancestor cascade stopped");
                return;
            }
        };
        let landed = land(
            git,
            &current,
            Path::new(&grand.path),
            "pi: subagent changes",
        )
        .await;
        drop(permit);
        match landed {
            Ok(()) => {
                record_retirement(state, git, session_id, &current, &grand, "merged").await;
                if let Err(error) = drop_row(state, git, &current).await {
                    tracing::warn!(branch = %current.branch, %error, "revived ancestor drop failed");
                    return;
                }
                current = grand;
            }
            Err(error) if error.code == "WORKTREE_CONFLICT" => {
                if let Err(status_error) = registry::set_status(
                    &state.lock().await.db,
                    &current.id,
                    WorktreeStatus::Conflict,
                ) {
                    tracing::warn!(branch = %current.branch, %status_error, "could not mark revived ancestor conflicted");
                }
                tracing::warn!(branch = %current.branch, files = ?error.files, "revived ancestor cascade conflicted");
                return;
            }
            Err(error) => {
                tracing::warn!(branch = %current.branch, reason = %error.message, "revived ancestor cascade stopped");
                return;
            }
        }
    }
}

/// True when some other delegation's worktree row still hangs off `parent`'s
/// branch — a resumed sibling that has not settled yet. Registry errors
/// count as "has a child", so doubt always retains the parent.
async fn has_live_child_row(state: &SharedState, session_id: &str, parent: &WorktreeRow) -> bool {
    let st = state.lock().await;
    match registry::for_session(&st.db, session_id) {
        Ok(rows) => rows.iter().any(|row| {
            row.owner_branch == parent.branch
                && row.delegation_id.is_some()
                && row.delegation_id != parent.delegation_id
        }),
        Err(error) => {
            tracing::warn!(branch = %parent.branch, %error, "could not check for child worktrees; retaining revived parent");
            true
        }
    }
}

/// The live worktree row that owns `owner_branch` (the delegating parent's
/// worktree for a nested leaf, the session's for a root delegate), resolved
/// by branch so a settle needs no owner parameter.
async fn live_owner_row(
    state: &SharedState,
    session_id: &str,
    owner_branch: &str,
) -> Result<Option<WorktreeRow>, WorktreeError> {
    let st = state.lock().await;
    let rows = registry::for_session(&st.db, session_id)?;
    Ok(rows
        .into_iter()
        .find(|candidate| candidate.branch == owner_branch)
        .filter(|candidate| {
            candidate.status != WorktreeStatus::Missing && is_real_dir(Path::new(&candidate.path))
        }))
}

/// Record durable lineage for a retirement that has already succeeded:
/// `land` fast-forwarded the owner branch to a commit containing this
/// delegate's tip (`merged`), or the delegate had nothing the owner lacked
/// (`no_changes`). Both commits are re-read from git here and the ancestry
/// is verified before anything is stored; any doubt simply stores nothing,
/// leaving a later resume fail-closed. Cancellation, conflict, and refused
/// merges never reach this helper. The caller holds the repo lock and the
/// branch still exists; `drop_row` runs afterwards.
async fn record_retirement(
    state: &SharedState,
    git: &GitRunner,
    session_id: &str,
    row: &WorktreeRow,
    owner: &WorktreeRow,
    outcome: &str,
) {
    let Some(delegation_id) = row.delegation_id.as_deref() else {
        return;
    };
    if row.session_id.as_deref() != Some(session_id)
        || owner.session_id.as_deref() != Some(session_id)
        || owner.branch != row.owner_branch
        || owner.common_dir != row.common_dir
    {
        return;
    }
    let common_dir = Path::new(&row.common_dir);
    let source = match git
        .run_git_dir(
            common_dir,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &merge::head_ref(&row.branch),
            ],
        )
        .await
    {
        Ok(source) => source.trim().to_string(),
        Err(_) => return,
    };
    let target = match git
        .run_git_dir(
            common_dir,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &merge::head_ref(&row.owner_branch),
            ],
        )
        .await
    {
        Ok(target) => target.trim().to_string(),
        Err(_) => return,
    };
    if source.is_empty() || target.is_empty() {
        return;
    }
    if git
        .run_git_dir(
            common_dir,
            &["merge-base", "--is-ancestor", &source, &target],
        )
        .await
        .is_err()
    {
        return;
    }
    let st = state.lock().await;
    if let Err(error) = registry::record_lineage(
        &st.db,
        &NewLineage {
            session_id,
            delegation_id,
            owner_delegation_id: owner.delegation_id.as_deref(),
            branch: &row.branch,
            owner_branch: &row.owner_branch,
            common_dir: &row.common_dir,
            prefix: &row.prefix,
            path: &row.path,
            source_commit: &source,
            target_commit: &target,
            outcome,
        },
    ) {
        // Losing the tombstone only loses a later independent resume
        // (fail-closed); it must not fail a settle whose merge already landed.
        tracing::warn!(%error, delegation_id, "could not record worktree lineage");
    }
}

/// Remove a delegate worktree, branch, and row; the caller holds the repo lock.
async fn drop_row(
    state: &SharedState,
    git: &GitRunner,
    row: &WorktreeRow,
) -> Result<(), WorktreeError> {
    remove_worktree(git, row).await?;
    registry::remove(&state.lock().await.db, &row.id)?;
    Ok(())
}

fn summary(row: &WorktreeRow) -> WorktreeSummary {
    WorktreeSummary {
        branch: row.branch.clone(),
        status: row.status,
        setup_status: row.setup_status,
    }
}

#[cfg(test)]
mod tests;
