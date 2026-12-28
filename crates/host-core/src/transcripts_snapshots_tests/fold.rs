/// Pad a progress snapshot with a large checkpoint-sized text so superseded
/// lines add up to real bytes, the way child turns accumulate in a long run.
fn bulky_progress(text: &str, pad: usize) -> MessageRecord {
    task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        text,
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(pad) })),
    )
}

fn seed_bulky_superseded(dir: &Path, base: &MessageRecord, turns: usize, pad: usize) {
    let mut existing = base.clone();
    for turn in 0..turns {
        let text = format!("turn-{turn}-{}", "y".repeat(64));
        let progress = bulky_progress(&text, pad);
        assert_accept(dir, &existing, &progress);
        existing = overlay_one(dir, base);
    }
}

#[test]
fn append_triggered_fold_converges_superseded_lines_and_keeps_the_newest() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Each line is ~256 KiB; 40 superseded lines clear the 8 MiB floor with
    // room, while the trigger's live-half rule keeps firing as turns land.
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    let before_len = snapshot_file_len(dir.path(), "s1");
    let before_lines = snapshot_line_count(dir.path(), "s1");
    assert!(
        before_len < 16 * 1024 * 1024,
        "seed must stay below the fold ceiling so a fold is legal: {before_len}"
    );

    // 41 accepted bulky lines in total. Amortized folds fire during the
    // run and after it; what must hold regardless of exactly which append
    // crossed the 8 MiB floor is bounded convergence: far fewer lines and
    // bytes than were ever written, never growth from a fold, and the
    // newest overlay still reading back (hot and cold).
    let final_progress = bulky_progress("turn-final", 256 * 1024);
    // Synthetic release measurement (run with --release --nocapture):
    // report the converged byte/line counts and this append's duration
    // for the record; correctness asserts stay exact below.
    let started = std::time::Instant::now();
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    drain_maintenance_for_tests();
    eprintln!(
        "fold-convergence: before={before_len}B/{before_lines}L after={}B/{}L final-append={:?}",
        snapshot_file_len(dir.path(), "s1"),
        snapshot_line_count(dir.path(), "s1"),
        started.elapsed()
    );

    let after_len = snapshot_file_len(dir.path(), "s1");
    let after_lines = snapshot_line_count(dir.path(), "s1");
    assert!(
        after_lines <= before_lines + 1 && after_lines <= 10,
        "41 writes must converge, not accumulate: {before_lines} -> {after_lines}"
    );
    assert!(
        after_len < 4 * 1024 * 1024,
        "41 bulky writes (~10.7 MiB raw) must not stay on disk: {after_len}"
    );
    assert!(
        after_len <= before_len + 300 * 1024,
        "a fold must never grow the sidecar beyond the new append: {before_len} -> {after_len}"
    );
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(observed.blocks[0]["text"], "turn-final");
    // Cold read (cache reset) sees exactly the same newest overlay.
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-final"
    );
}

#[test]
fn fold_preserves_unknown_foreign_and_torn_lines_verbatim() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    // Settle async maintenance before the raw unlocked appends below.
    drain_maintenance_for_tests();

    // Foreign-session and newer-schema lines are data this build cannot
    // judge: a fold must copy them back byte for byte, never drop them
    // and never count them as the newest line for a key.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let foreign = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "other-session".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("foreign", 8),
        },
    )
    .unwrap();
    let newer = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA + 1,
            session_id: "s1".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("newer-schema", 8),
        },
    )
    .unwrap();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(format!("{foreign}\n{newer}\n").as_bytes())
            .unwrap();
        // Torn tail: an unterminated partial line at EOF.
        file.write_all(br#"{"type":"snapshot","schema":1,"sessionId":"s1""#)
            .unwrap();
    }
    reset_cache_for_tests();

    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    drain_maintenance_for_tests();

    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.contains(&foreign), "foreign line must survive verbatim");
    assert!(
        raw.contains(&newer),
        "newer-schema line must survive verbatim"
    );
    assert!(
        raw.contains(r#"{"type":"snapshot","schema":1,"sessionId":"s1""#),
        "torn tail must survive verbatim"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-final"
    );
    // The surviving schema-1 lines for this session are exactly the newest.
    let live: Vec<&str> = raw
        .lines()
        .filter(|line| line.contains("\"schema\":1") && line.contains("\"turn-final\""))
        .collect();
    assert_eq!(live.len(), 1);
}

#[test]
fn accept_queues_on_the_shared_lock_instead_of_appending_unprotected() {
    use std::time::Duration;
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    reset_cache_for_tests();
    let before_len = snapshot_file_len(dir.path(), "s1");
    // Another writer holds the shared sessions-directory lock: accept
    // must queue behind it (blocking lock), not append unprotected.
    let lock_path = crate::transcripts::base_dir(dir.path()).join(".snapshots.lock");
    let holder = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .unwrap();
    holder.lock().unwrap();
    let progress = bulky_progress("turn-held", 256 * 1024);
    let existing = overlay_one(dir.path(), &base);
    let child_dir = dir.path().to_path_buf();
    let writer =
        std::thread::spawn(move || accept(&child_dir, "s1", &existing, &progress, CREATED_AT));
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        !writer.is_finished(),
        "accept must wait on the shared lock, not append unprotected"
    );
    assert_eq!(
        snapshot_file_len(dir.path(), "s1"),
        before_len,
        "no byte may land while the lock is held"
    );
    drop(holder);
    writer.join().unwrap().unwrap();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-held"
    );
}

#[test]
fn a_failed_fold_tmp_creation_leaves_the_append_intact() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Inject a stage failure for the whole seeding: folds fail (and
    // back off) while every append stays durable and append-only.
    let _hooks = install_fold_hooks(FoldHooksForTests {
        fail_for: Some((dir.path().to_path_buf(), "s1".into())),
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: None,
    });
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    drain_maintenance_for_tests();
    let before_lines = snapshot_line_count(dir.path(), "s1");
    let progress = bulky_progress("turn-failfold", 256 * 1024);
    let result = accept(
        dir.path(),
        "s1",
        &overlay_one(dir.path(), &base),
        &progress,
        CREATED_AT,
    );
    assert!(
        result.is_ok(),
        "append durability must not depend on the fold"
    );
    drain_maintenance_for_tests();
    assert_eq!(snapshot_line_count(dir.path(), "s1"), before_lines + 1);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-failfold"
    );
    assert!(
        fold_retry_floor_for_tests(dir.path(), "s1").is_some(),
        "failed fold must record backoff"
    );
    // No stage temp or marker may leak on the failure path.
    let leftovers: Vec<_> = fs::read_dir(crate::transcripts::base_dir(dir.path()))
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains("snapshots.tmp.tmp"))
        .collect();
    assert!(leftovers.is_empty(), "stage leftovers: {leftovers:?}");
}

#[test]
fn explicit_edit_and_rewrite_still_win_over_a_folded_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    drain_maintenance_for_tests();
    assert!(
        snapshot_line_count(dir.path(), "s1") <= 10,
        "the seeded run must have converged through amortized folds"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-final"
    );

    // Explicit single-line edit: forget must drop the folded entry so the
    // caller's row is never resurrected over by the overlay.
    let edited = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "failed",
        "caller text",
        None,
    );
    assert!(crate::transcripts::update_message(dir.path(), "s1", &edited).unwrap());
    let mut read = crate::transcripts::read_transcript(dir.path(), "s1").unwrap();
    overlay(dir.path(), "s1", &mut read).unwrap();
    // `read_transcript` returns physical rows; the append fast path may
    // leave the edited row as a second physical line that session-level
    // keep-first-slot dedupe resolves to the caller's content. What must
    // hold either way: the sidecar entry is gone, so no overlay can
    // resurrect the folded snapshot over the edit, and some row carries
    // exactly the caller's content.
    assert!(
        !snapshot_path(dir.path(), "s1").unwrap().exists(),
        "forget must drop the folded entry"
    );
    assert!(
        read.iter()
            .any(|record| record.blocks[0]["text"] == "caller text"
                && record.blocks[0]["result"]["details"]["status"] == "failed"),
        "the explicit edit must survive verbatim"
    );
}
