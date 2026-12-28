#[test]
fn malformed_same_key_line_without_message_is_preserved_by_fold() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    // Settle async maintenance first: the raw append below bypasses the
    // shared write guard every production writer takes, so it must not
    // race a publish.
    drain_maintenance_for_tests();
    // Malformed: names the same key/session/schema but lacks message+svas.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let malformed = r#"{"type":"snapshot","schema":1,"sessionId":"s1","callId":"call-1","delegationId":"delegate-1"}"#;
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(format!("{malformed}\n").as_bytes()).unwrap();
    }
    reset_cache_for_tests();
    // Drive enough further accepted turns that a fold certainly fires.
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    drain_maintenance_for_tests();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(
        raw.contains(malformed),
        "a line the full parser never accepted must survive a fold verbatim"
    );
    assert!(
        overlay_one(dir.path(), &base).blocks[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("turn-39-"),
        "newest seeded turn still overlays after the fold"
    );
}

#[test]
fn foreign_bytes_are_not_counted_as_obsolete() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // One bulky live line, plus a huge foreign line: obsolete (real
    // superseded schema-1 bytes) is zero, so no fold may fire and the
    // foreign line must simply stay.
    let progress = bulky_progress("turn-0-live", 256 * 1024);
    assert_accept(dir.path(), &base, &progress);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let foreign = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "other-session".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("foreign-bulk", 9 * 1024 * 1024),
        },
    )
    .unwrap();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(format!("{foreign}\n").as_bytes()).unwrap();
    }
    reset_cache_for_tests();
    let before_lines = snapshot_line_count(dir.path(), "s1");
    let before_len = snapshot_file_len(dir.path(), "s1");
    // Another accepted append: if foreign bytes counted as obsolete this
    // would fold (obsolete 9 MiB > floor) and rewrite the file.
    let progress2 = bulky_progress("turn-1-live", 256 * 1024);
    let started = std::time::Instant::now();
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress2);
    drain_maintenance_for_tests();
    eprintln!("plain-append (no fold): {:?}", started.elapsed());
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.contains(&foreign), "foreign line preserved");
    // Exact accounting proof: the append adds precisely one line and no
    // fold rewrote the file (a fold counting the 9 MiB foreign line as
    // obsolete would drop the superseded live line and keep the count
    // flat), and the cache charges only the one real superseded line.
    assert_eq!(
        snapshot_line_count(dir.path(), "s1"),
        before_lines + 1,
        "no fold may be claimed from foreign bytes: {before_lines} lines -> {}",
        snapshot_line_count(dir.path(), "s1")
    );
    assert!(
        snapshot_file_len(dir.path(), "s1") > before_len,
        "append must grow the file when no fold fired"
    );
    let (obsolete, _) = with_cache(dir.path(), "s1", |cache| {
        (cache.obsolete_bytes_total, cache.next_fold_obsolete)
    })
    .unwrap();
    assert!(
        obsolete < 1024 * 1024,
        "only the single superseded live line may be charged, got {obsolete}"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-1-live"
    );
}

#[test]
fn failed_fold_backs_off_without_rebuilding_cache_each_append() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Fail every fold stage during seeding: the appends stay durable
    // append-only, and the cache must be retained with a backoff floor
    // instead of being rebuilt.
    let _hooks = install_fold_hooks(FoldHooksForTests {
        fail_for: Some((dir.path().to_path_buf(), "s1".into())),
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: None,
    });
    seed_bulky_superseded(dir.path(), &base, 48, 256 * 1024);
    drain_maintenance_for_tests();
    let cache_state = |dir: &Path| {
        with_cache(dir, "s1", |cache| {
            (
                cache.obsolete_bytes_total,
                cache.next_fold_obsolete,
                cache.file_len,
                cache.by_key.len(),
            )
        })
        .unwrap()
    };
    let (obsolete1, next1, file_len1, keys1) = cache_state(dir.path());
    assert!(
        next1 > obsolete1,
        "a failed fold must record a backoff floor above current obsolete: {obsolete1} -> {next1}"
    );
    assert_eq!(keys1, 1, "cache entry retained, not rebuilt from scratch");
    assert_eq!(
        file_len1,
        snapshot_file_len(dir.path(), "s1"),
        "cache tracks the appended file without a clear"
    );
    let lines_before = snapshot_line_count(dir.path(), "s1");
    // Further appends below the floor must not retry the fold: the floor
    // stays exactly where the failure left it and lines only grow.
    for turn in 0..3 {
        let progress = bulky_progress(&format!("backoff-{turn}"), 256 * 1024);
        assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
        drain_maintenance_for_tests();
    }
    let (obsolete2, next2, _, _) = cache_state(dir.path());
    assert!(
        next2 >= next1,
        "backoff floor never regresses: {next1} -> {next2}"
    );
    assert!(
        next2 > obsolete2,
        "backoff stays ahead of obsolete while tmp is occupied: {obsolete2} vs {next2}"
    );
    assert!(obsolete2 > obsolete1, "obsolete accounting kept advancing");
    assert_eq!(snapshot_line_count(dir.path(), "s1"), lines_before + 3);
    // Once staging succeeds again and obsolete growth crosses the
    // floor, the fold does retry and converges the file.
    drop(_hooks);
    let mut converged = false;
    for turn in 0..40 {
        let progress = bulky_progress(&format!("after-{turn}"), 256 * 1024);
        let started = std::time::Instant::now();
        assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
        drain_maintenance_for_tests();
        eprintln!("retry-append turn={turn}: {:?}", started.elapsed());
        if snapshot_line_count(dir.path(), "s1") <= 10 {
            converged = true;
            break;
        }
    }
    assert!(
        converged,
        "fold must retry after obsolete crosses the floor"
    );
    assert!(overlay_one(dir.path(), &base).blocks[0]["text"]
        .as_str()
        .unwrap()
        .starts_with("after-"));
}

#[test]
fn discard_without_sidecar_creates_no_lock_and_disposes_only_own_tmp() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let lock_path = crate::transcripts::base_dir(dir.path()).join(".snapshots.lock");
    // No sidecar ever written: discard (session deletion path) and a
    // mandatory rewrite must leave no lock file behind.
    discard(dir.path(), "s1").unwrap();
    assert!(
        !lock_path.exists(),
        "no-sidecar discard must not create the shared lock"
    );
    let edited = task_record("m-task", "call-1", "delegate-1", "failed", "x", None);
    forget(dir.path(), "s1", &edited).unwrap();
    assert!(
        !lock_path.exists(),
        "no-sidecar forget must not create the shared lock"
    );
    // A leftover fold temp for THIS session is disposed under the lock.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let tmp = path.with_extension("snapshots.tmp");
    fs::write(&tmp, "partial").unwrap();
    discard(dir.path(), "s1").unwrap();
    assert!(!tmp.exists(), "own leftover tmp disposed on discard");
    assert!(
        lock_path.exists(),
        "discard under lock may create the shared lock"
    );
    // Existing lock is never unlinked by a later discard.
    discard(dir.path(), "s1").unwrap();
    assert!(lock_path.exists(), "shared lock is never unlinked");
    drop(base);
}

#[test]
fn superseded_tracking_releases_past_the_scan_ceiling_and_recovers() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Build a sidecar past the 32 MiB scan ceiling with bulky lines.
    // Seeding through accept will fold along the way; to exceed the
    // ceiling, append raw accepted-shaped lines directly, then read.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        for turn in 0..140 {
            let line = crate::transcripts::tagged(
                "snapshot",
                &SnapshotLine {
                    schema: SNAPSHOT_SCHEMA,
                    session_id: "s1".into(),
                    saved_at: CREATED_AT.into(),
                    call_id: "call-1".into(),
                    delegation_id: "delegate-1".into(),
                    message: bulky_progress(&format!("big-{turn}"), 256 * 1024),
                },
            )
            .unwrap();
            file.write_all(format!("{line}\n").as_bytes()).unwrap();
        }
    }
    assert!(snapshot_file_len(dir.path(), "s1") > COMPACT_MAX_SCAN_BYTES);
    reset_cache_for_tests();
    let observed = overlay_one(dir.path(), &base);
    assert!(
        observed.blocks[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("big-139"),
        "latest-per-key read survives ceiling overflow"
    );
    // Scalar accounting has no ceiling: obsolete is exact, derived
    // from the latest spans alone, and grows past 32 MiB. Live bytes
    // are the span sum; obsolete needs no second accepted scalar.
    let (obsolete, live) = with_cache(dir.path(), "s1", |cache| {
        (
            cache.obsolete_bytes_total,
            cache.spans.values().map(|&(_, _, len, _)| len).sum::<u64>(),
        )
    })
    .unwrap();
    assert!(
        obsolete > COMPACT_MAX_SCAN_BYTES,
        "obsolete scalar tracks past the former ceiling: {obsolete}"
    );
    assert!(
        live > 0 && live < 1024 * 1024,
        "one newest live line remains: {live}"
    );
    // Further appends stay tracked (scalar) and readable.
    let started = std::time::Instant::now();
    let progress = bulky_progress("big-live", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    drain_maintenance_for_tests();
    eprintln!("overflowed-append: {:?}", started.elapsed());
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "big-live");
    let obsolete2 =
        with_cache(dir.path(), "s1", |cache| cache.obsolete_bytes_total).unwrap();
    assert!(
        // The fold above may have converged the file (obsolete reset by
        // reload); either way accounting is live, never wedged at 0
        // with a >ceiling file.
        obsolete2 == 0 || obsolete2 > COMPACT_MAX_SCAN_BYTES,
        "accounting stays exact past the ceiling: {obsolete2}"
    );
    // Cache rebuild for a fresh small file (the old sidecar is discarded,
    // as a transcript rewrite ending in discard would) restores tracking.
    forget(dir.path(), "s1", &base).unwrap();
    assert!(
        !snapshot_path(dir.path(), "s1").unwrap().exists(),
        "forget discarded the oversized sidecar"
    );
    let progress2 = bulky_progress("small-again", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress2);
    let progress3 = bulky_progress("small-again-2", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress3);
    let obsolete3 =
        with_cache(dir.path(), "s1", |cache| cache.obsolete_bytes_total).unwrap();
    assert!(
        obsolete3 > 0,
        "superseded accounting resumes after identity rebuild: {obsolete3}"
    );
}

#[test]
fn accept_under_lock_refuses_to_reopen_a_settled_delegation() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Seed a running progress snapshot, then settle it.
    let progress = bulky_progress("run-1", 8);
    assert_accept(dir.path(), &base, &progress);
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "done-report",
        None,
    );
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &settled);
    // A stale caller still holding the old running snapshot tries to
    // append progress: under the lock, accept must refuse.
    let late = bulky_progress("late-progress", 8);
    accept(dir.path(), "s1", &base, &late, CREATED_AT).unwrap();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "done-report",
        "late progress must not reopen the settled delegation"
    );
}
