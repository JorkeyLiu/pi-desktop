/// Seed raw accepted-shaped lines directly (no per-line accept/fold), the
/// way a long-lived process that never folded left them: `turns` bulky
/// schema-1 lines for the one `s1` key, newest last.
fn seed_raw_bulky_lines(dir: &Path, turns: usize, pad: usize) {
    let path = snapshot_path(dir, "s1").unwrap();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    use std::io::Write;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .unwrap();
    for turn in 0..turns {
        let line = crate::transcripts::tagged(
            "snapshot",
            &SnapshotLine {
                schema: SNAPSHOT_SCHEMA,
                session_id: "s1".into(),
                saved_at: CREATED_AT.into(),
                call_id: "call-1".into(),
                delegation_id: "delegate-1".into(),
                message: bulky_progress(&format!("raw-{turn}"), pad),
            },
        )
        .unwrap();
        file.write_all(format!("{line}\n").as_bytes()).unwrap();
    }
}

#[test]
fn oversized_sidecar_converges_on_update_past_the_scan_ceiling() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // ~36 MiB of superseded lines for one key: past the old 32 MiB scan
    // ceiling, with ~31 MiB live afterwards. Convergence must not depend
    // on the file being under any ceiling.
    seed_raw_bulky_lines(dir.path(), 140, 256 * 1024);
    let seeded_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        seeded_len > COMPACT_MAX_SCAN_BYTES,
        "seed must exceed the former scan ceiling: {seeded_len}"
    );
    reset_cache_for_tests();

    let final_progress = bulky_progress("raw-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    drain_maintenance_for_tests();

    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        after_len < 4 * 1024 * 1024,
        "141 bulky writes (~36 MiB raw) must converge to the one live line: {after_len}"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "raw-final"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "raw-final",
        "cold read sees the same converged newest overlay"
    );
}

#[test]
fn cold_cache_oversized_sidecar_converges_on_the_first_update() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 140, 256 * 1024);
    // Cold from the start: no in-process growth ever happened in this
    // process; the first update after restart must still converge.
    reset_cache_for_tests();
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "cold-settled",
        None,
    );
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &settled);
    drain_maintenance_for_tests();
    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        after_len < 1024 * 1024,
        "one small settlement line converges the cold oversized file: {after_len}"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "cold-settled"
    );
}

#[test]
fn under_threshold_sidecar_is_left_append_only() {
    // Control: below the obsolete floor nothing folds (existing small-file
    // behavior), and the newest overlay still resolves hot and cold.
    let dir2 = tempdir().unwrap();
    let base2 = task_record("m-task", "call-1", "delegate-1", "running", "started", None);
    append_message(dir2.path(), "s1", CREATED_AT, &base2).unwrap();
    seed_bulky_superseded(dir2.path(), &base2, 4, 256 * 1024);
    let before = snapshot_line_count(dir2.path(), "s1");
    let progress = bulky_progress("small-final", 256 * 1024);
    let mut existing = base2.clone();
    overlay(dir2.path(), "s1", std::slice::from_mut(&mut existing)).unwrap();
    accept(dir2.path(), "s1", &existing, &progress, CREATED_AT).unwrap();
    drain_maintenance_for_tests();
    assert_eq!(
        snapshot_line_count(dir2.path(), "s1"),
        before + 1,
        "under-threshold appends stay append-only"
    );
}

/// One-shot post-stage barrier hook: the first staged fold for the
/// target blocks until the test releases it; later stages pass through.
fn one_shot_stage_barrier(
    dir: &Path,
) -> (
    FoldHooksForTests,
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::Sender<()>,
) {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = std::sync::Arc::new(std::sync::Mutex::new(release_rx));
    let fired = std::sync::Arc::new(AtomicBool::new(false));
    let hook: std::sync::Arc<dyn Fn() + Send + Sync> = std::sync::Arc::new(move || {
        if fired.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = started_tx.send(());
        let _ = release_rx.lock().unwrap_or_else(|p| p.into_inner()).recv();
    });
    (
        FoldHooksForTests {
            fail_for: None,
            after_stage_for: Some((dir.to_path_buf(), "s1".into())),
            after_stage: Some(hook),
        panic_fold_for: None,
        },
        started_rx,
        release_tx,
    )
}

#[test]
fn append_during_staging_is_grafted_and_newest_wins() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 40, 256 * 1024);
    reset_cache_for_tests();
    let (hooks, started_rx, release_tx) = one_shot_stage_barrier(dir.path());
    let _hooks = install_fold_hooks(hooks);

    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    started_rx.recv_timeout(std::time::Duration::from_secs(30)).unwrap();
    // A newer append lands while the fold is staged (source grew).
    let during = bulky_progress("during-staging", 256 * 1024);
    let existing = overlay_one(dir.path(), &base);
    assert_accept(dir.path(), &existing, &during);
    release_tx.send(()).unwrap();
    drain_maintenance_for_tests();

    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "during-staging",
        "append during staging must not be lost by the publish"
    );
    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        after_len < 4 * 1024 * 1024,
        "grafted publish still converges superseded bytes: {after_len}"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "during-staging",
        "cold read agrees after graft"
    );
}

#[test]
fn delete_and_recreate_during_staging_restages_against_new_file() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 40, 256 * 1024);
    reset_cache_for_tests();
    let (hooks, started_rx, release_tx) = one_shot_stage_barrier(dir.path());
    let _hooks = install_fold_hooks(hooks);

    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    started_rx.recv_timeout(std::time::Duration::from_secs(30)).unwrap();
    // Replace the sidecar wholesale (new identity) mid-staging.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    fs::remove_file(&path).unwrap();
    seed_raw_bulky_lines(dir.path(), 140, 256 * 1024);
    release_tx.send(()).unwrap();
    drain_maintenance_for_tests();

    let observed = overlay_one(dir.path(), &base);
    assert!(
        observed.blocks[0]["text"].as_str().unwrap().starts_with("raw-139"),
        "publish must restage against the recreated file, not swap over it: {}",
        observed.blocks[0]["text"]
    );
    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        after_len < 4 * 1024 * 1024,
        "restaged fold converges the recreated file: {after_len}"
    );
}

#[test]
fn same_length_rewrite_during_staging_is_not_swapped_over() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 40, 256 * 1024);
    reset_cache_for_tests();
    let (hooks, started_rx, release_tx) = one_shot_stage_barrier(dir.path());
    let _hooks = install_fold_hooks(hooks);

    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    started_rx.recv_timeout(std::time::Duration::from_secs(30)).unwrap();
    // Same-length in-place rewrite of the latest line's blob, mid-stage:
    // length alone cannot distinguish it; the stamp must.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let mut bytes = fs::read(&path).unwrap();
    let needle: &[u8] = b"xxxxxxxxxxxxxxxxxxxx";
    let at = bytes
        .windows(needle.len())
        .rposition(|w| w == needle)
        .expect("blob run present");
    bytes[at] = b'y';
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.write_all(&bytes).unwrap();
        file.sync_data().unwrap();
    }
    release_tx.send(()).unwrap();
    drain_maintenance_for_tests();

    let raw = fs::read(&path).unwrap();
    assert!(
        raw.windows(needle.len()).any(|w| w == b"yxxxxxxxxxxxxxxxxxxx"),
        "same-length rewrite must survive: publish restages, never swaps over it"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-final"
    );
}

#[test]
fn large_live_group_over_32mib_converges_and_keeps_every_latest() {
    let dir = tempdir().unwrap();
    // 32 distinct keys, ~1 MiB live each: live bytes alone exceed the
    // former 32 MiB scan ceiling (a true live group, not dead bytes).
    let mut bases = Vec::new();
    for index in 0..32 {
        bases.push(seed_session_snapshot(
            dir.path(),
            "s1",
            &format!("m-live-{index}"),
            &format!("call-live-{index}"),
            &format!("delegate-live-{index}"),
            &format!("live-{index}-v1"),
            1024 * 1024,
        ));
    }
    drain_maintenance_for_tests();
    for (index, base) in bases.iter().enumerate() {
        let progress = task_record(
            &format!("m-live-{index}"),
            &format!("call-live-{index}"),
            &format!("delegate-live-{index}"),
            "running",
            &format!("live-{index}-v2"),
            Some(json!({ "generation": 2, "summary": "s", "blob": "z".repeat(1024 * 1024) })),
        );
        accept(dir.path(), "s1", base, &progress, CREATED_AT).unwrap();
    }
    drain_maintenance_for_tests();

    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        after_len > COMPACT_MAX_SCAN_BYTES,
        "live group itself exceeds 32 MiB and must be kept: {after_len}"
    );
    assert!(
        after_len < 48 * 1024 * 1024,
        "superseded bytes bounded against a >32MiB live group: {after_len}"
    );
    for (index, base) in bases.iter().enumerate() {
        assert_eq!(
            overlay_session(dir.path(), "s1", base).blocks[0]["text"],
            format!("live-{index}-v2"),
            "every key's newest snapshot survives"
        );
    }
}

#[test]
fn crash_orphan_stage_reaped_only_when_marker_lock_is_free() {
    let dir = tempdir().unwrap();
    reset_cache_for_tests();
    let sidecar = snapshot_path(dir.path(), "s1").unwrap();
    let sessions_dir = sidecar.parent().unwrap().to_path_buf();
    fs::create_dir_all(&sessions_dir).unwrap();
    let tmp = sessions_dir.join("s1.snapshots.tmp.tmp4242-dead");
    let marker = sessions_dir.join("s1.snapshots.tmp.tmp4242-dead.stage-lock");
    fs::write(&tmp, "partial stage").unwrap();
    fs::write(&marker, "").unwrap();
    // Live owner: marker locked by this process must never be reaped.
    let live_marker = fs::OpenOptions::new().write(true).open(&marker).unwrap();
    live_marker.try_lock().unwrap();
    assert_eq!(reap_stale_stages(dir.path(), "s1"), 0);
    assert!(tmp.exists() && marker.exists(), "live stage untouched");
    drop(live_marker);
    // Owner gone (lock free): the orphan is provably ownerless.
    assert_eq!(reap_stale_stages(dir.path(), "s1"), 1);
    assert!(!tmp.exists() && !marker.exists(), "dead orphan reaped");
}

#[test]
fn discard_reaps_crash_orphan_stages_even_without_a_sidecar() {
    let dir = tempdir().unwrap();
    reset_cache_for_tests();
    let sidecar = snapshot_path(dir.path(), "s1").unwrap();
    let sessions_dir = sidecar.parent().unwrap().to_path_buf();
    fs::create_dir_all(&sessions_dir).unwrap();
    // Crash orphan: temp + unlocked marker, and no sidecar at all.
    // Discard must take the guarded path (not the no-lock fastpath)
    // and reap it instead of leaking it forever.
    let tmp = sessions_dir.join("s1.snapshots.tmp.tmp7777-dead");
    let marker = sessions_dir.join("s1.snapshots.tmp.tmp7777-dead.stage-lock");
    fs::write(&tmp, "partial").unwrap();
    fs::write(&marker, "").unwrap();
    assert!(!sidecar.exists());
    discard(dir.path(), "s1").unwrap();
    assert!(!tmp.exists() && !marker.exists(), "orphan stage reaped on discard");
}

#[test]
fn discard_never_deletes_a_live_stage() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 4, 256 * 1024);
    // A live stage (marker locked by this process, as a running fold
    // in another process would hold it) must survive discard_locked.
    let (stage, _marker_file) = create_stage(dir.path(), "s1").unwrap();
    assert!(stage.tmp.exists());
    discard(dir.path(), "s1").unwrap();
    assert!(stage.tmp.exists(), "live stage temp untouched by discard");
    assert!(stage.marker_path.exists(), "live stage marker untouched");
}

#[test]
fn stage_creation_exposes_marker_locked_before_temp() {
    let dir = tempdir().unwrap();
    reset_cache_for_tests();
    // After creation returns, the marker is already locked: a reaper
    // (which also takes the write guard creation held) can only ever
    // observe locked-marker-plus-temp for a live stage.
    let (stage, marker_file) = create_stage(dir.path(), "s1").unwrap();
    assert!(stage.tmp.exists() && stage.marker_path.exists());
    let removed = reap_stale_stages(dir.path(), "s1");
    assert_eq!(removed, 0, "live stage never reaped");
    assert!(stage.tmp.exists());
    // Crash between marker creation and temp creation leaves a lone
    // unlocked marker — reapable (temp absent is fine).
    let lone_marker = stage.tmp.with_file_name("s1.snapshots.tmp.tmp1.stage-lock");
    fs::write(&lone_marker, "").unwrap();
    let stage_tmp = stage.tmp.clone();
    drop(marker_file);
    drop(stage); // live-stage Drop removes its own temp+marker
    assert!(!stage_tmp.exists());
    assert_eq!(reap_stale_stages(dir.path(), "s1"), 1, "lone marker reaped");
}

#[test]
fn isolated_worker_drain_respawns_after_failed_spawn_and_converges() {
    // Isolated worker (no global state touched): first spawn fails,
    // the job stays queued, and shutdown-drain — which closes *new*
    // queues — must still respawn to drain the pre-shutdown job.
    let dir = tempdir().unwrap();
    let _cache = ScopedTestCache::install();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 40, 256 * 1024);
    reset_cache_for_tests();
    let store = snapshot_cache();
    let iso = isolated_worker_for_tests();
    iso.fail_next_spawn_for_tests();
    let accepted = iso.queue_job(store.clone(), cache_key(dir.path(), "s1"));
    assert!(accepted);
    // The injected failure fired exactly once and is observable.
    assert!(iso.spawn_failed(), "spawn failure recorded, not latched silently");
    assert!(iso.spawn_attempt_count() >= 1);
    assert_eq!(iso.queued_len(), 1, "job retained across spawn failure");
    // Production shutdown semantics on the isolated worker: drain
    // respawns (for_drain) even though shutdown refuses new queues.
    iso.drain(std::time::Duration::from_secs(30)).unwrap();
    assert!(!iso.spawn_failed(), "spawn failure cleared after successful retry");
    assert_eq!(iso.queued_len(), 0);
    assert!(iso.await_worker_exit(std::time::Duration::from_secs(5)));
    // New queues are refused after shutdown (separate acceptance).
    assert!(!iso.queue_job(store.clone(), cache_key(dir.path(), "s1")));
    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(after_len < 4 * 1024 * 1024, "pre-shutdown job converged during drain: {after_len}");
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "raw-39");
}

#[test]
fn isolated_worker_persistent_spawn_failure_drains_bounded_without_spin() {
    // Every spawn fails: drain must return TimedOut-ish Err within
    // its bound (not hang for the full slice spinning), attempts
    // must stay backoff-spaced (drain calls ensure_worker sparsely,
    // and wait_drained sleeps between failures), and queued jobs
    // are dropped only at the deadline with an observable error.
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let _base = base_task(dir.path());
    let store = snapshot_cache();
    let iso = isolated_worker_for_tests();
    iso.set_fail_all_spawns_for_tests(true);
    assert!(iso.queue_job(store.clone(), cache_key(dir.path(), "s1")));
    let started = std::time::Instant::now();
    let outcome = iso.drain(std::time::Duration::from_millis(600));
    let elapsed = started.elapsed();
    assert!(outcome.is_err(), "persistent spawn failure must surface, not hang: {outcome:?}");
    assert!(
        elapsed >= std::time::Duration::from_millis(550),
        "drain waited its bound (deadline checked, not spun past): {elapsed:?}"
    );
    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "drain returned promptly after bound: {elapsed:?}"
    );
    let attempts = iso.spawn_attempt_count();
    assert!(
        (2..500).contains(&attempts),
        "backoff-spaced retries, not a busy spin: {attempts} attempts in {elapsed:?}"
    );
    assert_eq!(iso.queued_len(), 0, "queued job dropped only at deadline");
}

#[test]
fn worker_panic_in_fold_resets_running_and_later_work_converges() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 40, 256 * 1024);
    reset_cache_for_tests();
    let _hooks = install_fold_hooks(FoldHooksForTests {
        fail_for: None,
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: Some((dir.path().to_path_buf(), "s1".into())),
    });
    let progress = bulky_progress("panic-run", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    // The fold panics on the worker; drain must return (running was
    // reset and notified), not hang.
    drain_maintenance_for_tests();
    drop(_hooks);
    let progress2 = bulky_progress("after-panic", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress2);
    drain_maintenance_for_tests();
    let after_len = snapshot_file_len(dir.path(), "s1");
    assert!(after_len < 4 * 1024 * 1024, "converges once panic hook gone: {after_len}");
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "after-panic");
}

#[test]
fn unavailable_identity_is_rejected_never_treated_as_equal() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky_lines(dir.path(), 40, 256 * 1024);
    reset_cache_for_tests();
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let before = fs::read(&path).unwrap();
    let store = snapshot_cache();
    let plan = FoldPlan {
        latest_ranges: HashSet::new(),
        identity: crate::transcripts::layout::FileIdentity::Unavailable,
        obsolete: 64 * 1024 * 1024,
        complete_len: before.len() as u64,
    };
    let outcome = stage_and_publish(&store, dir.path(), "s1", &plan).unwrap();
    assert!(matches!(outcome, FoldOutcome::Unsupported));
    assert_eq!(fs::read(&path).unwrap(), before, "nothing published on unavailable identity");
    let _ = base;
}
