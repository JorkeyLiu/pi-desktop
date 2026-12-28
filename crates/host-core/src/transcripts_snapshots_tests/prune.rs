/// Seed raw accepted-shaped bulky lines (no append fold: written directly).
fn seed_raw_bulky(dir: &Path, session: &str, prefix: &str, turns: usize, pad: usize) -> String {
    let path = snapshot_path(dir, "s1").unwrap();
    let mut last = String::new();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        for turn in 0..turns {
            let text = format!("{prefix}-{turn}");
            let line = crate::transcripts::tagged(
                "snapshot",
                &SnapshotLine {
                    schema: SNAPSHOT_SCHEMA,
                    session_id: session.into(),
                    saved_at: CREATED_AT.into(),
                    call_id: "call-1".into(),
                    delegation_id: "delegate-1".into(),
                    message: bulky_progress(&text, pad),
                },
            )
            .unwrap();
            last = text;
            file.write_all(format!("{line}\n").as_bytes()).unwrap();
        }
    }
    last
}

#[test]
fn prune_reclaims_superseded_lines_of_retained_keys_past_the_scan_ceiling() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // >32MiB sidecar: append-fold ceiling already disables tracking, but
    // the rewrite/prune path must still reclaim superseded lines of a
    // retained key, keeping exactly its newest accepted line.
    let newest = seed_raw_bulky(dir.path(), "s1", "big", 140, 256 * 1024);
    let before_len = snapshot_file_len(dir.path(), "s1");
    assert!(
        before_len > COMPACT_MAX_SCAN_BYTES,
        "seed must exceed ceiling: {before_len}"
    );
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    let started = std::time::Instant::now();
    prune_after_rewrite(dir.path(), "s1", &retain).unwrap();
    let elapsed = started.elapsed();
    let after_len = snapshot_file_len(dir.path(), "s1");
    // Logical byte counts and wall time only: prune streams the file in
    // two passes under the lock (2x logical reads, 2x parses). Device
    // writes are not measured here.
    eprintln!(
        "prune-reclaim: before={before_len}B after={after_len}B elapsed={elapsed:?} (logical bytes only, 2-pass prune; device writes not measured)"
    );
    assert!(
        after_len < before_len / 4,
        "prune must reclaim superseded retained-key bytes past ceiling: {before_len} -> {after_len}"
    );
    assert_eq!(
        snapshot_line_count(dir.path(), "s1"),
        1,
        "only newest retained line remains"
    );
    reset_cache_for_tests();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], newest);
}

#[test]
fn prune_preserves_unaccepted_lines_verbatim_while_reclaiming() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let newest = seed_raw_bulky(dir.path(), "s1", "keep", 8, 256 * 1024);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let foreign = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "other-session".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("foreign-x", 8),
        },
    )
    .unwrap();
    let malformed = r#"{"type":"snapshot","schema":1,"sessionId":"s1","callId":"call-1","delegationId":"delegate-1"}"#;
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(format!("{foreign}\n{malformed}\n").as_bytes())
            .unwrap();
        file.write_all(br#"{"type":"snapshot","schema":1,"sessionId":"s1""#)
            .unwrap();
    }
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    prune_after_rewrite(dir.path(), "s1", &retain).unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.contains(&foreign), "foreign preserved verbatim");
    assert!(raw.contains(malformed), "malformed preserved verbatim");
    assert!(
        raw.contains(r#"{"type":"snapshot","schema":1,"sessionId":"s1""#),
        "torn tail preserved verbatim"
    );
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], newest);
}

#[test]
fn rewrite_benchmark_append_vs_prune_logical_io_and_latency() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Plain appends (no fold: few small lines) timed as baseline.
    let mut plain = Vec::new();
    for turn in 0..5 {
        let progress = bulky_progress(&format!("p-{turn}"), 256 * 1024);
        let t = std::time::Instant::now();
        assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
        plain.push(t.elapsed());
    }
    drain_maintenance_for_tests();
    let newest = seed_raw_bulky(dir.path(), "s1", "bench", 40, 256 * 1024);
    let raw_len = snapshot_file_len(dir.path(), "s1");
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    let t = std::time::Instant::now();
    prune_after_rewrite(dir.path(), "s1", &retain).unwrap();
    let prune_elapsed = t.elapsed();
    let after_len = snapshot_file_len(dir.path(), "s1");
    // Logical bytes and wall time only. Prune is two streaming passes
    // under the lock: expect roughly 2x logical read bytes and 2x parses
    // of the raw file, plus one temp-file write of after_len and its sync.
    // Device writes are not measured and no device-side claim is made;
    // appends add one line each.
    eprintln!(
        "rewrite-bench: raw={raw_len}B after={after_len}B prune={prune_elapsed:?} plain-max={:?} plain={plain:?}",
        plain.iter().max()
    );
    assert!(
        after_len < raw_len / 4,
        "bench prune must reclaim: {raw_len} -> {after_len}"
    );
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], newest);
}

#[test]
fn prune_never_promotes_an_unterminated_valid_json_tail_of_a_retained_key() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let newest = seed_raw_bulky(dir.path(), "s1", "term", 6, 256 * 1024);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    // Trap: a fully valid accepted-shaped line for the SAME retained key
    // but WITHOUT trailing newline (torn tail). It must survive verbatim
    // (unterminated, exactly as-is) and must never become the overlay.
    let trap = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "s1".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("trap-tail", 8),
        },
    )
    .unwrap();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(trap.as_bytes()).unwrap(); // no trailing \n
    }
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    prune_after_rewrite(dir.path(), "s1", &retain).unwrap();
    let raw = fs::read(snapshot_path(dir.path(), "s1").unwrap()).unwrap();
    assert!(
        raw.ends_with(trap.as_bytes()),
        "unterminated trap tail preserved verbatim at EOF"
    );
    assert!(
        !raw[..raw.len() - trap.len()]
            .windows(9)
            .any(|w| w == b"trap-tail"),
        "trap content appears only in the unterminated tail"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        newest,
        "unterminated tail must not supersede the newest complete line"
    );
}

#[test]
fn prune_computed_from_pre_swap_cache_preserves_a_late_append() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    // Seed a running snapshot, build a rewrite plan from it, then a
    // settlement append lands after the plan but before prune.
    let progress = bulky_progress("before-plan", 256 * 1024);
    assert_accept(dir.path(), &base, &progress);
    // Empty record set: the rewrite cannot decide the key, so the plan retains it.
    let plan = plan_rewrite(dir.path(), "s1", &[]).unwrap().unwrap();
    assert!(plan.retain.contains(&index_key("call-1", "delegate-1")));
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "late-settlement",
        None,
    );
    accept(
        dir.path(),
        "s1",
        &overlay_one(dir.path(), &base),
        &settled,
        CREATED_AT,
    )
    .unwrap();
    // Prune with the pre-swap retain set (key still retained): the late
    // settlement is the newest physical line and must survive.
    prune_after_rewrite(dir.path(), "s1", &plan.retain).unwrap();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "late-settlement",
        "newest restored after prune"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "late-settlement"
    );
    // And mandatory forget for a non-retained key still removes it.
    forget(dir.path(), "s1", &base).unwrap();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}

#[test]
fn cleanup_preserves_invalid_utf8_and_unknown_rows_through_fold_prune_and_forget() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_raw_bulky(dir.path(), "s1", "seeded", 40, 256 * 1024);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let invalid: &[u8] = b"\xff\xfe\x80invalid-utf8\x81\n";
    let newer = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA + 1,
            session_id: "s1".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("unknown-newer", 8),
        },
    )
    .unwrap();
    let foreign = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "other-session".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: bulky_progress("unknown-foreign", 8),
        },
    )
    .unwrap();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(invalid).unwrap();
        file.write_all(format!("{newer}\n{foreign}\n").as_bytes())
            .unwrap();
    }
    let occurrences = |haystack: &[u8], needle: &[u8]| {
        haystack
            .windows(needle.len())
            .filter(|window| *window == needle)
            .count()
    };
    let retained = |raw: &[u8]| {
        occurrences(raw, invalid) == 1
            && occurrences(raw, newer.as_bytes()) == 1
            && occurrences(raw, foreign.as_bytes()) == 1
    };

    // Fold: the append-triggered fold drops the seeded superseded lines
    // and copies every other byte, invalid and unknown rows included.
    reset_cache_for_tests();
    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
    drain_maintenance_for_tests();
    let raw = fs::read(&path).unwrap();
    assert!(
        retained(&raw),
        "fold must retain invalid/unknown rows verbatim"
    );
    assert_eq!(
        occurrences(&raw, b"turn-final"),
        2,
        "exactly the newest live line remains after the fold"
    );
    assert_eq!(
        occurrences(&raw, b"seeded-39"),
        0,
        "the fold must have dropped superseded lines"
    );
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-final"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-final",
        "cold overlay after fold"
    );

    // Prune: reclaims superseded lines of the retained key only.
    let newest = seed_raw_bulky(dir.path(), "s1", "prune-seed", 8, 256 * 1024);
    reset_cache_for_tests();
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    prune_after_rewrite(dir.path(), "s1", &retain).unwrap();
    let raw = fs::read(&path).unwrap();
    assert!(
        retained(&raw),
        "prune must retain invalid/unknown rows verbatim"
    );
    assert_eq!(occurrences(&raw, newest.as_bytes()), 2);
    assert_eq!(occurrences(&raw, b"prune-seed-0"), 0);
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        newest,
        "cold overlay after prune"
    );

    // Forget: drops only the interpreted key's lines; what remains is
    // exactly the invalid and unknown bytes, and the launch row is back.
    forget(dir.path(), "s1", &base).unwrap();
    let mut expected = invalid.to_vec();
    expected.extend(newer.as_bytes());
    expected.push(b'\n');
    expected.extend(foreign.as_bytes());
    expected.push(b'\n');
    assert_eq!(
        fs::read(&path).unwrap(),
        expected,
        "forget must leave invalid/unknown bytes byte-for-byte"
    );
    reset_cache_for_tests();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}
