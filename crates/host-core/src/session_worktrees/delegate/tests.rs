use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::Mutex;

use super::*;
use crate::session_worktrees::lifecycle::{self, create_session_worktree};
use crate::session_worktrees::test_support::{git_cmd, init_repo, link_dir};
use crate::state::AppState;

struct Env {
    _dir: tempfile::TempDir,
    state: SharedState,
    git: GitRunner,
    project: PathBuf,
    session: String,
    session_root: PathBuf,
}

async fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let project = init_repo(&dir.path().join("project"));
    fs::write(project.join("f.txt"), "one\ntwo\nthree\n").unwrap();
    git_cmd(&project, &["add", "f.txt"]);
    git_cmd(&project, &["commit", "-q", "-m", "f"]);
    let data = dir.path().join("data");
    fs::create_dir_all(&data).unwrap();
    let state: SharedState = Arc::new(Mutex::new(AppState::open(&data).unwrap()));
    let git = GitRunner::default();
    let session = {
        let st = state.lock().await;
        crate::sessions::create_session_with_options(
            &st.db,
            crate::sessions::SessionCreateOptions {
                model_selection_source: None,
                title: Some("Isolated".into()),
                agent_id: None,
                provider_id: None,
                model_id: None,
                project_path: Some(project.to_string_lossy().into_owned()),
                thinking_level: None,
                permission_mode: None,
            },
        )
        .unwrap()
        .id
    };
    create_session_worktree(&state, &git, &session, &project.to_string_lossy())
        .await
        .unwrap();
    let session_root = lifecycle::tool_root(&state.lock().await.db, &session)
        .unwrap()
        .unwrap();
    Env {
        _dir: dir,
        state,
        git,
        project,
        session,
        session_root,
    }
}

impl Env {
    async fn create(&self, delegation: &str) -> PathBuf {
        create_delegate_worktree(&self.state, &self.git, &self.session, delegation, None)
            .await
            .unwrap();
        tool_root(&self.state.lock().await.db, &self.session, Some(delegation))
            .unwrap()
            .unwrap()
    }

    async fn settle(&self, delegation: &str, merge: bool) -> DelegateSettlement {
        settle_delegate_worktree(&self.state, &self.git, &self.session, delegation, merge)
            .await
            .unwrap()
    }

    async fn row(&self, delegation: &str) -> Option<WorktreeRow> {
        registry::for_owner(&self.state.lock().await.db, &self.session, Some(delegation)).unwrap()
    }

    fn branches(&self) -> String {
        git_cmd(&self.project, &["branch", "--list"])
    }
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap()
}

/// R7: the subagent starts from the parent's current, uncommitted state, and
/// only calls that name its chain id resolve to its worktree.
#[tokio::test]
async fn a_writing_subagent_starts_from_the_parents_current_files() {
    let env = env().await;
    fs::write(env.session_root.join("parent.txt"), "draft").unwrap();
    let root = env.create("chain-a").await;

    assert_ne!(root, env.session_root);
    assert_eq!(read(&root.join("parent.txt")), "draft");
    assert_eq!(git_cmd(&env.session_root, &["status", "--porcelain"]), "");
    assert!(git_cmd(&env.session_root, &["log", "--format=%s", "-1"])
        .contains("checkpoint before subagent"));

    let st = env.state.lock().await;
    assert_eq!(tool_root(&st.db, &env.session, None).unwrap(), None);
    assert_eq!(
        tool_root(&st.db, &env.session, Some("unknown")).unwrap(),
        None
    );
    let own: std::collections::HashMap<_, _> = tool_env(&st.db, &env.session, Some("chain-a"))
        .into_iter()
        .collect();
    let parent: std::collections::HashMap<_, _> =
        tool_env(&st.db, &env.session, None).into_iter().collect();
    assert_ne!(own["PI_PORT"], parent["PI_PORT"]);
    assert_eq!(PathBuf::from(&own["PI_WORKTREE_ROOT"]), root);
}

/// AC10 + AC11: two writing subagents edit one file in parallel without
/// interfering, and both land on the session branch.
#[tokio::test]
async fn parallel_subagents_merge_back_into_the_session() {
    let env = env().await;
    let a = env.create("chain-a").await;
    let b = env.create("chain-b").await;
    fs::write(a.join("f.txt"), "ONE\ntwo\nthree\n").unwrap();
    fs::write(b.join("f.txt"), "one\ntwo\nTHREE\n").unwrap();
    assert_eq!(read(&a.join("f.txt")), "ONE\ntwo\nthree\n");
    assert_eq!(read(&b.join("f.txt")), "one\ntwo\nTHREE\n");

    assert_eq!(
        env.settle("chain-a", true).await,
        DelegateSettlement::Merged { commits: 1 }
    );
    assert_eq!(
        env.settle("chain-b", true).await,
        DelegateSettlement::Merged { commits: 1 }
    );
    assert_eq!(read(&env.session_root.join("f.txt")), "ONE\ntwo\nTHREE\n");
    assert!(!a.exists() && !b.exists());
    assert!(env.row("chain-a").await.is_none());
    assert!(!env.branches().contains("-chain"), "{}", env.branches());
    assert_eq!(read(&env.project.join("f.txt")), "one\ntwo\nthree\n");
}

/// AC11: a subagent without changes leaves no worktree or branch.
#[tokio::test]
async fn a_subagent_without_changes_leaves_nothing_behind() {
    let env = env().await;
    let root = env.create("chain-a").await;
    let before = env.branches();
    assert_eq!(
        env.settle("chain-a", true).await,
        DelegateSettlement::NoChanges
    );
    assert!(!root.exists());
    assert!(env.row("chain-a").await.is_none());
    assert!(env.branches().lines().count() < before.lines().count());
}

/// AC11: a conflict stays in the subagent worktree; after it is resolved
/// (as a resumed subagent would), the merge is retried and lands.
#[tokio::test]
async fn a_conflict_is_kept_for_the_subagent_and_merges_after_resolution() {
    let env = env().await;
    let a = env.create("chain-a").await;
    let b = env.create("chain-b").await;
    fs::write(a.join("f.txt"), "FROM A\ntwo\nthree\n").unwrap();
    fs::write(b.join("f.txt"), "FROM B\ntwo\nthree\n").unwrap();
    assert_eq!(
        env.settle("chain-a", true).await,
        DelegateSettlement::Merged { commits: 1 }
    );

    assert_eq!(
        env.settle("chain-b", true).await,
        DelegateSettlement::Conflict {
            files: vec!["f.txt".into()]
        }
    );
    assert_eq!(
        env.row("chain-b").await.unwrap().status,
        WorktreeStatus::Conflict
    );
    assert_eq!(
        read(&env.session_root.join("f.txt")),
        "FROM A\ntwo\nthree\n"
    );
    assert!(!env.session_root.join(".git").is_dir());
    assert_eq!(git_cmd(&env.session_root, &["status", "--porcelain"]), "");

    // A resume reuses the same worktree, conflict included.
    assert_eq!(env.create("chain-b").await, b);
    fs::write(b.join("f.txt"), "FROM A AND B\ntwo\nthree\n").unwrap();
    assert!(matches!(
        env.settle("chain-b", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert_eq!(
        read(&env.session_root.join("f.txt")),
        "FROM A AND B\ntwo\nthree\n"
    );
    assert!(!b.exists());
}

/// A failed or stopped run keeps its work for a resume and is not merged.
#[tokio::test]
async fn an_unfinished_run_keeps_its_changes_unmerged() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("new.txt"), "partial").unwrap();
    assert_eq!(env.settle("chain-a", false).await, DelegateSettlement::Kept);
    assert!(a.join("new.txt").exists());
    assert!(!env.session_root.join("new.txt").exists());

    let b = env.create("chain-b").await;
    assert_eq!(
        env.settle("chain-b", false).await,
        DelegateSettlement::NoChanges
    );
    assert!(!b.exists());
    assert_eq!(
        env.settle("never-created", true).await,
        DelegateSettlement::None
    );
}

/// Anything git refuses keeps the subagent branch; nothing is forced.
#[tokio::test]
async fn an_unfinished_session_merge_blocks_without_forcing() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("g.txt"), "subagent").unwrap();
    // The session worktree is in the middle of its own conflict resolution.
    git_cmd(&env.project, &["checkout", "-q", "-b", "side"]);
    fs::write(env.project.join("f.txt"), "SIDE\ntwo\nthree\n").unwrap();
    git_cmd(&env.project, &["commit", "-q", "-am", "side"]);
    git_cmd(&env.project, &["checkout", "-q", "main"]);
    fs::write(env.session_root.join("f.txt"), "SESSION\ntwo\nthree\n").unwrap();
    git_cmd(&env.session_root, &["commit", "-q", "-am", "session"]);
    let merged = std::process::Command::new("git")
        .arg("-C")
        .arg(&env.session_root)
        .args(["merge", "side"])
        .output()
        .unwrap();
    assert!(!merged.status.success());

    match env.settle("chain-a", true).await {
        DelegateSettlement::NotMerged { reason } => assert!(reason.contains("merge"), "{reason}"),
        other => panic!("expected NotMerged, got {other:?}"),
    }
    assert!(a.join("g.txt").exists());
    assert!(env.row("chain-a").await.is_some());
    assert!(!env.session_root.join("g.txt").exists());
}

/// A vanished subagent folder keeps its committed branch, and a resume
/// re-attaches it instead of deleting the work.
#[tokio::test]
async fn a_vanished_subagent_folder_keeps_and_reattaches_its_branch() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("g.txt"), "committed").unwrap();
    git_cmd(&a, &["add", "g.txt"]);
    git_cmd(&a, &["commit", "-q", "-m", "subagent work"]);
    let branch = env.row("chain-a").await.unwrap().branch;
    crate::session_worktrees::remove::clear_contents(&a).unwrap();
    fs::remove_dir_all(&a).unwrap();

    assert_eq!(env.settle("chain-a", true).await, DelegateSettlement::Kept);
    assert!(env.branches().contains(&branch));

    let resumed = env.create("chain-a").await;
    assert_eq!(read(&resumed.join("g.txt")), "committed");
    assert!(matches!(
        env.settle("chain-a", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert_eq!(read(&env.session_root.join("g.txt")), "committed");
}

/// A long parent tool (for example a test run in Bash) never blocks the
/// subagent: after a bounded wait it merges holding only the write permit.
#[tokio::test]
async fn a_long_parent_tool_does_not_block_the_merge_back() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("g.txt"), "subagent").unwrap();
    let budget = env.state.lock().await.tool_budget.clone();
    let _long_bash = budget.acquire(&env.session, "Bash").await.unwrap();

    assert!(matches!(
        env.settle("chain-a", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert_eq!(read(&env.session_root.join("g.txt")), "subagent");
}

/// Review follow-ups: a vanished subagent folder still counts toward the
/// delete warning, and a row left `missing` next to an existing folder is
/// usable again.
#[tokio::test]
async fn vanished_subagent_work_is_reported_and_a_restored_folder_is_usable() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("g.txt"), "committed").unwrap();
    git_cmd(&a, &["add", "g.txt"]);
    git_cmd(&a, &["commit", "-q", "-m", "subagent work"]);
    crate::session_worktrees::remove::clear_contents(&a).unwrap();
    fs::remove_dir_all(&a).unwrap();
    let pending = lifecycle::pending_work(&env.state, &env.git, &env.session)
        .await
        .unwrap();
    assert!(pending.unmerged_commits >= 1, "{pending:?}");

    // A re-attach that failed after `worktree add` leaves the folder back
    // but the row `missing`.
    let b = env.create("chain-b").await;
    let row = env.row("chain-b").await.unwrap();
    registry::set_status(&env.state.lock().await.db, &row.id, WorktreeStatus::Missing).unwrap();
    assert_eq!(env.create("chain-b").await, b);
    assert_eq!(
        env.row("chain-b").await.unwrap().status,
        WorktreeStatus::Active
    );
}

/// With the owner branch gone, commits a subagent branch shares with the
/// session still count: the subagent branch is deleted with the session.
#[tokio::test]
async fn subagent_branches_do_not_hide_session_work_when_the_owner_is_gone() {
    let env = env().await;
    fs::write(env.session_root.join("f.txt"), "session\n").unwrap();
    git_cmd(&env.session_root, &["commit", "-q", "-am", "session work"]);
    env.create("chain-a").await;
    git_cmd(&env.project, &["branch", "-m", "main", "renamed"]);
    let pending = lifecycle::pending_work(&env.state, &env.git, &env.session)
        .await
        .unwrap();
    assert!(pending.unmerged_commits >= 1, "{pending:?}");
}

/// The parent switched its worktree to another branch: no checkpoint lands
/// on that branch, no subagent worktree is created, and a subagent whose own
/// worktree was switched is not committed or merged either.
#[tokio::test]
async fn a_switched_branch_never_receives_a_subagent_checkpoint() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("sub.txt"), "sub").unwrap();
    git_cmd(&a, &["checkout", "-q", "-b", "sub-side"]);
    let kept = settle_delegate_worktree(&env.state, &env.git, &env.session, "chain-a", true)
        .await
        .unwrap_err();
    assert_eq!(kept.code, "WORKTREE_SESSION_BRANCH_CHANGED");
    assert_eq!(git_cmd(&a, &["status", "--porcelain"]).trim(), "?? sub.txt");

    git_cmd(&env.session_root, &["checkout", "-q", "-b", "side"]);
    fs::write(env.session_root.join("parent.txt"), "draft").unwrap();
    let error = create_delegate_worktree(&env.state, &env.git, &env.session, "chain-b", None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "WORKTREE_SESSION_BRANCH_CHANGED");
    assert_eq!(
        git_cmd(&env.session_root, &["status", "--porcelain"]).trim(),
        "?? parent.txt"
    );
    assert!(env.row("chain-b").await.is_none());
}

/// A subagent folder replaced by a link (a junction on Windows) is not used;
/// a resume drops the link, never its target, and re-attaches the branch.
#[tokio::test]
async fn a_subagent_folder_replaced_by_a_link_is_reattached_without_its_target() {
    let env = env().await;
    let a = env.create("chain-a").await;
    fs::write(a.join("g.txt"), "committed").unwrap();
    git_cmd(&a, &["add", "g.txt"]);
    git_cmd(&a, &["commit", "-q", "-m", "subagent work"]);
    let outside = env._dir.path().join("user-folder");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("KEEP_ME.txt"), "keep").unwrap();
    crate::session_worktrees::remove::clear_contents(&a).unwrap();
    fs::remove_dir_all(&a).unwrap();
    link_dir(&outside, &a);

    assert_eq!(
        tool_root(&env.state.lock().await.db, &env.session, Some("chain-a"))
            .unwrap_err()
            .code,
        "WORKTREE_MISSING"
    );
    assert_eq!(env.create("chain-a").await, a);
    assert!(fs::symlink_metadata(&a).unwrap().is_dir());
    assert_eq!(read(&a.join("g.txt")), "committed");
    assert_eq!(read(&outside.join("KEEP_ME.txt")), "keep");
    assert!(!outside.join("g.txt").exists());
}

/// ADR 0353: a nested leaf branches from its delegating owner's worktree
/// and merges back there first — never independently into the session
/// worktree. The owner then merges its own worktree into the session.
#[tokio::test]
async fn a_nested_leaf_merges_into_its_owning_worktree_before_the_owner_merges_up() {
    let env = env().await;
    let nexus = env.create("chain-nexus").await;
    fs::write(nexus.join("nexus.txt"), "from nexus").unwrap();

    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    let leaf = tool_root(&env.state.lock().await.db, &env.session, Some("chain-leaf"))
        .unwrap()
        .unwrap();
    assert_ne!(leaf, nexus);
    assert_eq!(read(&leaf.join("nexus.txt")), "from nexus");
    fs::write(leaf.join("leaf.txt"), "from leaf").unwrap();

    let settlement = env.settle("chain-leaf", true).await;
    assert!(
        matches!(settlement, DelegateSettlement::Merged { .. }),
        "{settlement:?}"
    );
    assert_eq!(read(&nexus.join("leaf.txt")), "from leaf");
    assert!(!env.session_root.join("leaf.txt").exists());

    let settlement = env.settle("chain-nexus", true).await;
    assert!(
        matches!(settlement, DelegateSettlement::Merged { .. }),
        "{settlement:?}"
    );
    assert_eq!(read(&env.session_root.join("leaf.txt")), "from leaf");
    assert_eq!(read(&env.session_root.join("nexus.txt")), "from nexus");
}

/// Creation-admission race: leaf B resolves its (revived) owner, then the
/// first leaf's settle runs to completion — cascading, retiring, and
/// deleting that owner — before B takes the repository lock. B must not
/// build against the stale snapshot: admission re-resolves the owner under
/// the lock (reviving it afresh from lineage, from the current tip) and B
/// is created safely, then settles normally. Deterministic: the create
/// gate parks B at the exact post-resolution sync point; no sleeps.
#[tokio::test]
async fn a_leaf_admitted_during_its_siblings_settle_creates_from_the_current_owner() {
    let env = env().await;
    settled_chain(&env).await;

    // Leaf A resumes under the retired nexus (reviving it) and writes work.
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf-a",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    let leaf_a = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-leaf-a"),
    )
    .unwrap()
    .unwrap();
    fs::write(leaf_a.join("a.txt"), "from a").unwrap();
    fs::write(env.session_root.join("user-dirty.txt"), "mine").unwrap();

    // Leaf B's creation is parked right after it resolved the revived nexus
    // as its owner — before it holds the repository lock or inserts its row.
    let gate = arm_create_gate("chain-leaf-b");
    let state = env.state.clone();
    let git = env.git.clone();
    let session = env.session.clone();
    let admitted = tokio::spawn(async move {
        create_delegate_worktree(&state, &git, &session, "chain-leaf-b", Some("chain-nexus")).await
    });
    gate.arrived.notified().await;

    // A settles first: with no child row under the nexus yet, the cascade
    // lands A's work in the session and retires (deletes) the nexus.
    assert!(matches!(
        env.settle("chain-leaf-a", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert!(env.row("chain-nexus").await.is_none());
    assert_eq!(read(&env.session_root.join("a.txt")), "from a");

    // Release B: admission must re-resolve the owner durably (fresh revival
    // from the current session tip), never fall back or build on the stale
    // snapshot.
    gate.release.notify_one();
    let summary = admitted
        .await
        .unwrap()
        .expect("leaf B admission survives its sibling's settle");
    let _ = summary;
    let leaf_b = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-leaf-b"),
    )
    .unwrap()
    .unwrap();
    assert!(env.row("chain-nexus").await.is_some(), "owner re-revived");
    assert_eq!(read(&leaf_b.join("a.txt")), "from a");
    assert_eq!(read(&leaf_b.join("leaf.txt")), "from leaf");
    assert_eq!(read(&env.session_root.join("user-dirty.txt")), "mine");

    fs::write(leaf_b.join("b.txt"), "from b").unwrap();
    assert!(matches!(
        env.settle("chain-leaf-b", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert_eq!(read(&env.session_root.join("b.txt")), "from b");
    assert!(env.row("chain-nexus").await.is_none());
}

/// The retirement commit in lineage is proof, not the fresh base: after the
/// chain retired, the session committed unrelated new work. A resumed leaf
/// must start from the owner's CURRENT tip (seeing that new content, with
/// no spurious old-base divergence on settle), while the user's uncommitted
/// session files stay untouched.
#[tokio::test]
async fn a_resumed_leaf_starts_from_the_owners_current_tip() {
    let env = env().await;
    settled_chain(&env).await;

    // Unrelated new committed work lands in the session workspace after
    // retirement, plus the user's own uncommitted file.
    fs::write(env.session_root.join("new-in-session.txt"), "session new").unwrap();
    git_cmd(&env.session_root, &["add", "new-in-session.txt"]);
    git_cmd(
        &env.session_root,
        &["commit", "-q", "-m", "session advances"],
    );
    fs::write(env.session_root.join("user-dirty.txt"), "mine").unwrap();

    resume_leaf(&env).await.unwrap();
    let leaf = tool_root(&env.state.lock().await.db, &env.session, Some("chain-leaf"))
        .unwrap()
        .unwrap();
    assert_eq!(
        read(&leaf.join("new-in-session.txt")),
        "session new",
        "resumed leaf must see the owner's current committed content"
    );
    assert_eq!(read(&leaf.join("leaf.txt")), "from leaf");
    assert_eq!(read(&env.session_root.join("user-dirty.txt")), "mine");
    assert!(git_cmd(&env.session_root, &["status", "--porcelain"]).contains("user-dirty.txt"));

    fs::write(leaf.join("further.txt"), "further").unwrap();
    assert!(
        matches!(
            env.settle("chain-leaf", true).await,
            DelegateSettlement::Merged { .. }
        ),
        "the resumed leaf's result merges back without old-base divergence"
    );
    assert_eq!(read(&env.session_root.join("further.txt")), "further");
    assert_eq!(
        read(&env.session_root.join("new-in-session.txt")),
        "session new"
    );
    assert!(env.row("chain-nexus").await.is_none());
}

/// Two leaves resumed independently under the same retired nexus: the first
/// leaf's settle must not merge away or delete the revived nexus while the
/// second leaf is still active. The second leaf's cancellation retains its
/// work and the nexus; its later successful settle cascades everything
/// (both leaves' work) into the session.
#[tokio::test]
async fn a_revived_nexus_survives_until_its_last_resumed_child_settles() {
    let env = env().await;
    settled_chain(&env).await;

    for delegation in ["chain-leaf-a", "chain-leaf-b"] {
        create_delegate_worktree(
            &env.state,
            &env.git,
            &env.session,
            delegation,
            Some("chain-nexus"),
        )
        .await
        .unwrap();
    }
    let leaf_a = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-leaf-a"),
    )
    .unwrap()
    .unwrap();
    let leaf_b = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-leaf-b"),
    )
    .unwrap()
    .unwrap();
    let nexus_root = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-nexus"),
    )
    .unwrap()
    .unwrap();

    fs::write(leaf_a.join("a.txt"), "from a").unwrap();
    fs::write(leaf_b.join("b.txt"), "from b").unwrap();

    // First leaf settles successfully while the second is still active:
    // its work lands in the revived nexus, which must survive untouched
    // for the sibling (row, folder, and branch all still there).
    assert!(matches!(
        env.settle("chain-leaf-a", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert!(
        env.row("chain-nexus").await.is_some(),
        "revived nexus must not be retired under its active child"
    );
    assert_eq!(read(&nexus_root.join("a.txt")), "from a");
    assert!(leaf_b.join("b.txt").exists(), "sibling workspace intact");
    assert!(
        !env.session_root.join("a.txt").exists(),
        "first child's work waits in the nexus until the last child settles"
    );

    // The sibling is cancelled with uncommitted work: settle(!merge) keeps
    // its row and folder, and the nexus stays reachable too.
    assert_eq!(
        env.settle("chain-leaf-b", false).await,
        DelegateSettlement::Kept
    );
    assert!(env.row("chain-nexus").await.is_some());
    assert_eq!(read(&leaf_b.join("b.txt")), "from b");

    // The sibling's later successful settle completes the cascade: both
    // leaves' work reaches the session and the nexus finally retires.
    assert!(matches!(
        env.settle("chain-leaf-b", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert_eq!(read(&env.session_root.join("a.txt")), "from a");
    assert_eq!(read(&env.session_root.join("b.txt")), "from b");
    assert!(env.row("chain-nexus").await.is_none());
}

/// A conflicting resumed sibling retains its row, workspace, and the revived
/// nexus — a failed cascade hop never deletes reachable work.
#[tokio::test]
async fn a_conflicting_resumed_sibling_keeps_the_revived_nexus() {
    let env = env().await;
    settled_chain(&env).await;
    for delegation in ["chain-leaf-a", "chain-leaf-b"] {
        create_delegate_worktree(
            &env.state,
            &env.git,
            &env.session,
            delegation,
            Some("chain-nexus"),
        )
        .await
        .unwrap();
    }
    let leaf_a = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-leaf-a"),
    )
    .unwrap()
    .unwrap();
    let leaf_b = tool_root(
        &env.state.lock().await.db,
        &env.session,
        Some("chain-leaf-b"),
    )
    .unwrap()
    .unwrap();
    fs::write(leaf_a.join("f.txt"), "A\ntwo\nthree\n").unwrap();
    fs::write(leaf_b.join("f.txt"), "B\ntwo\nthree\n").unwrap();

    assert!(matches!(
        env.settle("chain-leaf-a", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert!(matches!(
        env.settle("chain-leaf-b", true).await,
        DelegateSettlement::Conflict { .. }
    ));
    assert!(env.row("chain-leaf-b").await.is_some());
    assert!(env.row("chain-nexus").await.is_some());
    // The conflicted child's work stays reachable in its own workspace
    // (with the usual conflict markers for resolution).
    assert!(read(&leaf_b.join("f.txt")).contains("B"));
}

/// A leaf whose nexus settled successfully (merged into the session) can be
/// resumed by the user on its own: the retired nexus is revived from the
/// verified merge, the leaf merges into the revived nexus first, and only
/// then does the nexus merge into the session. The user's uncommitted
/// session files are left untouched by the revival.
#[tokio::test]
async fn a_completed_leaf_resumes_after_its_nexus_merged_up() {
    let env = env().await;
    let nexus = env.create("chain-nexus").await;
    fs::write(nexus.join("nexus.txt"), "from nexus").unwrap();
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    let leaf = tool_root(&env.state.lock().await.db, &env.session, Some("chain-leaf"))
        .unwrap()
        .unwrap();
    fs::write(leaf.join("leaf.txt"), "from leaf").unwrap();
    assert!(matches!(
        env.settle("chain-leaf", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert!(matches!(
        env.settle("chain-nexus", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert!(env.row("chain-nexus").await.is_none());
    assert_eq!(read(&env.session_root.join("leaf.txt")), "from leaf");

    // The user's own uncommitted file in the session worktree.
    fs::write(env.session_root.join("user-dirty.txt"), "mine").unwrap();

    // Independent resume of the completed leaf.
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    let revived_leaf = tool_root(&env.state.lock().await.db, &env.session, Some("chain-leaf"))
        .unwrap()
        .unwrap();
    assert_eq!(read(&revived_leaf.join("leaf.txt")), "from leaf");
    assert_eq!(read(&revived_leaf.join("nexus.txt")), "from nexus");
    // The revival left the session's dirty file uncommitted and untouched.
    assert_eq!(read(&env.session_root.join("user-dirty.txt")), "mine");
    assert!(git_cmd(&env.session_root, &["status", "--porcelain"]).contains("user-dirty.txt"));

    fs::write(revived_leaf.join("leaf-again.txt"), "again").unwrap();
    assert!(matches!(
        env.settle("chain-leaf", true).await,
        DelegateSettlement::Merged { .. }
    ));
    // The leaf's settle cascades: leaf into the revived nexus, then the
    // nexus into the session — the revived nexus has no run of its own to
    // settle it, and the runtime never names it again.
    assert_eq!(read(&env.session_root.join("leaf-again.txt")), "again");
    assert!(env.row("chain-nexus").await.is_none());
    assert_eq!(
        env.settle("chain-nexus", true).await,
        DelegateSettlement::None
    );
}

/// The same resume works when the nexus settled with no changes at all.
#[tokio::test]
async fn a_completed_leaf_resumes_after_its_nexus_settled_without_changes() {
    let env = env().await;
    env.create("chain-nexus").await;
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    assert_eq!(
        env.settle("chain-leaf", true).await,
        DelegateSettlement::NoChanges
    );
    assert_eq!(
        env.settle("chain-nexus", true).await,
        DelegateSettlement::NoChanges
    );

    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    let leaf = tool_root(&env.state.lock().await.db, &env.session, Some("chain-leaf"))
        .unwrap()
        .unwrap();
    fs::write(leaf.join("leaf.txt"), "from leaf").unwrap();
    assert!(matches!(
        env.settle("chain-leaf", true).await,
        DelegateSettlement::Merged { .. }
    ));
    // The cascade carried the leaf's work through the revived nexus into
    // the session; no nexus settle remains for the runtime to perform.
    assert_eq!(read(&env.session_root.join("leaf.txt")), "from leaf");
    assert_eq!(
        env.settle("chain-nexus", true).await,
        DelegateSettlement::None
    );
}

/// Nexus and leaf both settle successfully; both rows retire.
async fn settled_chain(env: &Env) {
    let nexus = env.create("chain-nexus").await;
    fs::write(nexus.join("nexus.txt"), "from nexus").unwrap();
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
    .unwrap();
    let leaf = tool_root(&env.state.lock().await.db, &env.session, Some("chain-leaf"))
        .unwrap()
        .unwrap();
    fs::write(leaf.join("leaf.txt"), "from leaf").unwrap();
    assert!(matches!(
        env.settle("chain-leaf", true).await,
        DelegateSettlement::Merged { .. }
    ));
    assert!(matches!(
        env.settle("chain-nexus", true).await,
        DelegateSettlement::Merged { .. }
    ));
}

async fn resume_leaf(env: &Env) -> Result<WorktreeSummary, WorktreeError> {
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-leaf",
        Some("chain-nexus"),
    )
    .await
}

async fn lineage(env: &Env, delegation: &str) -> Option<registry::WorktreeLineage> {
    registry::lineage_for(&env.state.lock().await.db, &env.session, delegation).unwrap()
}

async fn tamper_lineage(env: &Env, sql: &str) {
    env.state
        .lock()
        .await
        .db
        .conn()
        .execute(sql, rusqlite::params![env.session])
        .unwrap();
}

/// Without lineage the retired parent is indistinguishable from an abnormal
/// deletion: the resume fails closed and creates nothing.
#[tokio::test]
async fn a_leaf_resume_without_lineage_is_rejected_and_creates_nothing() {
    let env = env().await;
    settled_chain(&env).await;
    assert!(lineage(&env, "chain-nexus").await.is_some());
    tamper_lineage(
        &env,
        "DELETE FROM worktree_lineage WHERE session_id = ?1 AND delegation_id = 'chain-nexus'",
    )
    .await;
    fs::write(env.session_root.join("user-dirty.txt"), "mine").unwrap();

    let error = resume_leaf(&env).await.unwrap_err();
    assert_eq!(error.code, "WORKTREE_NOT_ISOLATED");
    assert!(env.row("chain-nexus").await.is_none());
    assert!(env.row("chain-leaf").await.is_none());
    assert_eq!(read(&env.session_root.join("user-dirty.txt")), "mine");
}

/// Corrupted lineage — bogus commit, foreign repository, or a target the
/// owner branch no longer contains — is rejected at every step; restoring
/// the verified values makes the same resume succeed again.
#[tokio::test]
async fn corrupted_lineage_is_rejected_until_restored() {
    let env = env().await;
    settled_chain(&env).await;
    let original = lineage(&env, "chain-nexus").await.unwrap();

    tamper_lineage(
        &env,
        "UPDATE worktree_lineage SET target_commit = '0000000000000000000000000000000000000000' \
         WHERE session_id = ?1 AND delegation_id = 'chain-nexus'",
    )
    .await;
    assert_eq!(
        resume_leaf(&env).await.unwrap_err().code,
        "WORKTREE_NOT_ISOLATED"
    );

    {
        let st = env.state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE worktree_lineage SET target_commit = ?2, common_dir = '/elsewhere/.git' \
                 WHERE session_id = ?1 AND delegation_id = 'chain-nexus'",
                rusqlite::params![env.session, original.target_commit],
            )
            .unwrap();
    }
    assert_eq!(
        resume_leaf(&env).await.unwrap_err().code,
        "WORKTREE_NOT_ISOLATED"
    );

    // A real commit the owner branch does not contain: ancestry must fail.
    git_cmd(&env.project, &["checkout", "-q", "-b", "side-sha"]);
    fs::write(env.project.join("side.txt"), "side").unwrap();
    git_cmd(&env.project, &["add", "side.txt"]);
    git_cmd(&env.project, &["commit", "-q", "-m", "side"]);
    let side_sha = git_cmd(&env.project, &["rev-parse", "side-sha"]);
    git_cmd(&env.project, &["checkout", "-q", "main"]);
    {
        let st = env.state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE worktree_lineage SET target_commit = ?2, common_dir = ?3 \
                 WHERE session_id = ?1 AND delegation_id = 'chain-nexus'",
                rusqlite::params![env.session, side_sha.trim(), original.common_dir],
            )
            .unwrap();
    }
    assert_eq!(
        resume_leaf(&env).await.unwrap_err().code,
        "WORKTREE_NOT_ISOLATED"
    );
    assert!(env.row("chain-nexus").await.is_none());
    assert!(env.row("chain-leaf").await.is_none());

    {
        let st = env.state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE worktree_lineage SET target_commit = ?2, common_dir = ?3 \
                 WHERE session_id = ?1 AND delegation_id = 'chain-nexus'",
                rusqlite::params![env.session, original.target_commit, original.common_dir],
            )
            .unwrap();
    }
    resume_leaf(&env).await.unwrap();
    assert!(env.row("chain-leaf").await.is_some());
}

/// Cancellation creates no successful lineage, whether the run kept changes
/// or dropped clean: its leaf cannot resume through it afterwards.
#[tokio::test]
async fn cancelled_settles_create_no_lineage() {
    let env = env().await;
    let nexus = env.create("chain-nexus").await;
    fs::write(nexus.join("nexus.txt"), "from nexus").unwrap();
    assert_eq!(
        env.settle("chain-nexus", false).await,
        DelegateSettlement::Kept
    );
    assert!(lineage(&env, "chain-nexus").await.is_none());

    fs::remove_file(nexus.join("nexus.txt")).unwrap();
    assert_eq!(
        env.settle("chain-nexus", false).await,
        DelegateSettlement::NoChanges
    );
    assert!(lineage(&env, "chain-nexus").await.is_none());
    assert_eq!(
        resume_leaf(&env).await.unwrap_err().code,
        "WORKTREE_NOT_ISOLATED"
    );
}

/// Discarding a session's worktrees discards its lineage with them.
#[tokio::test]
async fn discarding_session_worktrees_removes_lineage() {
    let env = env().await;
    settled_chain(&env).await;
    assert!(lineage(&env, "chain-nexus").await.is_some());
    lifecycle::remove_session_worktrees(&env.state, &env.git, &env.session)
        .await
        .unwrap();
    assert!(lineage(&env, "chain-nexus").await.is_none());
    assert!(lineage(&env, "chain-leaf").await.is_none());
    assert_eq!(
        resume_leaf(&env).await.unwrap_err().code,
        "WORKTREE_NOT_ISOLATED"
    );
}

/// The nexus itself also resumes after settling, fresh from the session.
#[tokio::test]
async fn a_settled_nexus_resumes_fresh_from_the_session() {
    let env = env().await;
    settled_chain(&env).await;
    let nexus = env.create("chain-nexus").await;
    assert_eq!(read(&nexus.join("nexus.txt")), "from nexus");
    assert_eq!(read(&nexus.join("leaf.txt")), "from leaf");
    assert_eq!(
        env.settle("chain-nexus", true).await,
        DelegateSettlement::NoChanges
    );
}

/// A retired lineage deeper than the old four-edge bound revives: the
/// traversal ends at the session row by visited-set cycle guard, not by a
/// numeric depth cap (ADR 0354: no hidden depth limit).
#[tokio::test]
async fn a_deep_retired_lineage_revives_beyond_four_edges() {
    let env = env().await;
    for i in 0..=6usize {
        let id = format!("chain-{i}");
        let owner = (i > 0).then(|| format!("chain-{}", i - 1));
        create_delegate_worktree(&env.state, &env.git, &env.session, &id, owner.as_deref())
            .await
            .unwrap();
        let root = tool_root(&env.state.lock().await.db, &env.session, Some(&id))
            .unwrap()
            .unwrap();
        fs::write(root.join(format!("level-{i}.txt")), format!("level {i}")).unwrap();
    }
    for i in (0..=6usize).rev() {
        env.settle(&format!("chain-{i}"), true).await;
    }
    assert!(env.row("chain-6").await.is_none());
    assert!(env.row("chain-0").await.is_none());

    // Resuming under the deepest retired ancestor must walk six lineage
    // edges back to the session and revive every ancestor on the way.
    create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-new",
        Some("chain-6"),
    )
    .await
    .unwrap();
    let root = tool_root(&env.state.lock().await.db, &env.session, Some("chain-new"))
        .unwrap()
        .unwrap();
    assert_eq!(read(&root.join("level-6.txt")), "level 6");
    assert_eq!(read(&root.join("level-0.txt")), "level 0");
}

/// A cyclic lineage fails closed instead of recursing forever, and leaves
/// no partially revived worktree behind.
#[tokio::test]
async fn a_cyclic_lineage_is_rejected() {
    let env = env().await;
    settled_chain(&env).await;
    tamper_lineage(
        &env,
        "UPDATE worktree_lineage SET owner_delegation_id = 'chain-leaf' \
         WHERE session_id = ?1 AND delegation_id = 'chain-nexus'",
    )
    .await;

    let error = create_delegate_worktree(
        &env.state,
        &env.git,
        &env.session,
        "chain-new",
        Some("chain-nexus"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "WORKTREE_NOT_ISOLATED");
    assert!(env.row("chain-new").await.is_none());
    assert!(env.row("chain-nexus").await.is_none());
    assert!(env.row("chain-leaf").await.is_none());
}
