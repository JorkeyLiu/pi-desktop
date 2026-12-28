
const CREATED_AT: &str = "2026-10-11T00:00:00.000Z";

fn task_record(
    id: &str,
    call_id: &str,
    delegation_id: &str,
    status: &str,
    result_text: &str,
    checkpoint: Option<Value>,
) -> MessageRecord {
    let mut details = json!({
        "delegationId": delegation_id,
        "status": status,
        "result": result_text,
    });
    if let Some(checkpoint) = checkpoint {
        details["handoffCheckpoint"] = checkpoint;
    }
    MessageRecord {
        id: id.into(),
        role: "tool".into(),
        tool_name: Some("Task".into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": call_id,
            "name": "Task",
            "args": {"description": "delegate"},
            "result": {"details": details},
            "text": result_text,
        }]),
        meta: Some(json!({ "status": "success" })),
        created_at: CREATED_AT.into(),
        announce_order: None,
        context_anchor: None,
    }
}

fn base_task(data_dir: &Path) -> MessageRecord {
    let record = task_record("m-task", "call-1", "delegate-1", "running", "started", None);
    append_message(data_dir, "s1", CREATED_AT, &record).unwrap();
    record
}

fn overlay_one(data_dir: &Path, record: &MessageRecord) -> MessageRecord {
    let mut copy = record.clone();
    overlay(data_dir, "s1", std::slice::from_mut(&mut copy)).unwrap();
    copy
}

fn assert_accept(data_dir: &Path, existing: &MessageRecord, incoming: &MessageRecord) {
    accept(data_dir, "s1", existing, incoming, CREATED_AT).unwrap();
}

#[test]
fn snapshots_leave_the_transcript_prefix_and_layout_untouched() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let before_bytes = fs::read(transcript_path(dir.path(), "s1").unwrap()).unwrap();
    let before_layout =
        crate::transcripts::layout::refresh_layout(dir.path(), "s1", Default::default()).unwrap();

    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(observed.blocks[0]["text"], "child turn 1");

    let after_bytes = fs::read(transcript_path(dir.path(), "s1").unwrap()).unwrap();
    assert_eq!(
        before_bytes, after_bytes,
        "the immutable transcript prefix must not move"
    );
    let after_layout =
        crate::transcripts::layout::refresh_layout(dir.path(), "s1", Default::default()).unwrap();
    assert_eq!(after_layout.message_count(), before_layout.message_count());
    assert_eq!(after_layout.file_len, before_layout.file_len);
    assert_eq!(after_layout.message_offsets, before_layout.message_offsets);
}

#[test]
fn completed_snapshot_keeps_the_runtime_checkpoint_losslessly() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        Some(json!({
            "generation": 1,
            "summary": "context replaced",
            "systemPrompt": "x".repeat(1_048_576),
        })),
    );
    assert_accept(dir.path(), &base, &progress);
    let running = overlay_one(dir.path(), &base);
    let completed = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        Some(json!({
            "generation": 1,
            "summary": "context replaced",
            "systemPrompt": "x".repeat(1_048_576),
        })),
    );
    assert_accept(dir.path(), &running, &completed);
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(
        observed.blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(observed.blocks[0]["text"], "final report");
    let checkpoint = &observed.blocks[0]["result"]["details"]["handoffCheckpoint"];
    assert_eq!(
        checkpoint["systemPrompt"].as_str().unwrap().len(),
        1_048_576,
        "the checkpoint must not be capped by a display limit"
    );
}

#[test]
fn higher_stored_handoff_generation_keeps_its_checkpoint_over_divergent_incoming_text() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let gen1 = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "turn-one",
        Some(json!({ "generation": 1, "summary": "gen-one" })),
    );
    assert_accept(dir.path(), &base, &gen1);
    let gen2 = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "turn-two",
        Some(json!({ "generation": 2, "summary": "gen-two" })),
    );
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &gen2);
    let stored = overlay_one(dir.path(), &base);
    assert_eq!(
        stored.blocks[0]["result"]["details"]["handoffCheckpoint"]["generation"],
        2
    );

    // Incoming carries an older generation and divergent exact text: the
    // text updates, the stored higher-generation checkpoint never regresses.
    let divergent = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "divergent-turn",
        Some(json!({ "generation": 1, "summary": "gen-one-again" })),
    );
    assert_accept(dir.path(), &stored, &divergent);
    assert_eq!(snapshot_line_count(dir.path(), "s1"), 3);
    for cold in [false, true] {
        if cold {
            reset_cache_for_tests();
        }
        let observed = overlay_one(dir.path(), &base);
        assert_eq!(observed.blocks[0]["text"], "divergent-turn");
        assert_eq!(
            observed.blocks[0]["result"]["details"]["result"],
            "divergent-turn"
        );
        let checkpoint = &observed.blocks[0]["result"]["details"]["handoffCheckpoint"];
        assert_eq!(checkpoint["generation"], 2);
        assert_eq!(checkpoint["summary"], "gen-two");
    }
}

#[test]
fn a_settled_delegation_never_reopens() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let completed = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        None,
    );
    assert_accept(dir.path(), &base, &completed);
    let settled = overlay_one(dir.path(), &base);
    let late = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "late progress",
        None,
    );
    assert_accept(dir.path(), &settled, &late);
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(
        observed.blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(snapshot_line_count(dir.path(), "s1"), 1);
}

#[test]
fn identical_snapshot_content_does_not_churn_the_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let completed = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        None,
    );
    assert_accept(dir.path(), &base, &completed);
    let settled = overlay_one(dir.path(), &base);
    let duplicate = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        None,
    );
    assert_accept(dir.path(), &settled, &duplicate);
    assert_eq!(snapshot_line_count(dir.path(), "s1"), 1);
}

#[test]
fn snapshots_match_call_id_and_delegation_id() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let other_call = task_record(
        "m-task",
        "call-2",
        "delegate-1",
        "running",
        "wrong call",
        None,
    );
    assert_accept(dir.path(), &base, &other_call);
    let other_delegation = task_record(
        "m-task",
        "call-1",
        "delegate-2",
        "running",
        "wrong delegation",
        None,
    );
    assert_accept(dir.path(), &base, &other_delegation);
    assert!(!snapshot_path(dir.path(), "s1").unwrap().exists());
}

#[test]
fn restart_recovery_and_torn_tail_are_recovered_append_only() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    reset_cache_for_tests();
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(observed.blocks[0]["text"], "child turn 1");

    // A crash mid-append leaves a partial line; it must not be applied, and a
    // later append must terminate it rather than fuse with it.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    use std::io::Write;
    file.write_all(br#"{"type":"snapshot","schema":1"#).unwrap();
    drop(file);
    reset_cache_for_tests();
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(observed.blocks[0]["text"], "child turn 1");

    let completed = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        None,
    );
    assert_accept(dir.path(), &observed, &completed);
    reset_cache_for_tests();
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(
        observed.blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(snapshot_line_count(dir.path(), "s1"), 3);
}

#[test]
fn discard_removes_the_sidecar_and_its_cache() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    assert!(overlay_one(dir.path(), &base).blocks[0]["text"] == "child turn 1");
    discard(dir.path(), "s1").unwrap();
    assert!(!snapshot_path(dir.path(), "s1").unwrap().exists());
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}

#[test]
fn a_legacy_in_place_task_row_is_read_unchanged() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(
        serde_json::to_value(&observed).unwrap(),
        serde_json::to_value(&base).unwrap()
    );
}

#[test]
fn transcript_rewrite_discards_the_superseded_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    crate::transcripts::write_transcript(dir.path(), "s1", CREATED_AT, std::slice::from_ref(&base))
        .unwrap();
    assert!(
        !snapshot_path(dir.path(), "s1").unwrap().exists(),
        "a rewrite must not leave a snapshot able to resurrect"
    );
}

#[test]
fn snapshot_file_length_cache_advances_only_over_complete_lines() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    assert_eq!(
        snapshot_file_len(dir.path(), "s1"),
        fs::metadata(snapshot_path(dir.path(), "s1").unwrap())
            .unwrap()
            .len()
    );
}

#[test]
fn an_in_place_settlement_from_an_older_build_wins_over_the_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "child turn 1"
    );
    // An older build splices the settlement into the launch line instead of
    // appending it, and knows nothing about the sidecar. That in-place row is
    // newer evidence than the snapshot written before it.
    let settled = task_record("m-task", "call-1", "delegate-1", "completed", "done", None);
    assert!(
        crate::transcripts::update_message(dir.path(), "s1", &settled).unwrap(),
        "the launch line is still present"
    );
    let mut current = crate::transcripts::read_transcript(dir.path(), "s1")
        .unwrap()
        .pop()
        .unwrap();
    overlay(dir.path(), "s1", std::slice::from_mut(&mut current)).unwrap();
    assert_eq!(
        current.blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(current.blocks[0]["text"], "done");
}

fn bounded_one(
    data_dir: &Path,
    record: &MessageRecord,
    max_snapshot_bytes: u64,
) -> (MessageRecord, BoundedOverlayOutcome) {
    let mut copy = record.clone();
    let outcome =
        overlay_bounded_resident(data_dir, "s1", std::slice::from_mut(&mut copy), max_snapshot_bytes)
            .unwrap();
    (copy, outcome)
}

#[test]
fn bounded_resident_overlay_applies_under_budget_and_refuses_over_without_clone() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    // Warm the resident entry the way an ordinary page overlay does.
    let _ = overlay_one(dir.path(), &base);

    let clones_before = overlay_snapshot_clones_for_tests();
    let (observed, outcome) = bounded_one(dir.path(), &base, 1024 * 1024);
    assert_eq!(outcome, BoundedOverlayOutcome::Applied);
    assert_eq!(observed.blocks[0]["text"], "child turn 1");
    assert_eq!(
        overlay_snapshot_clones_for_tests() - clones_before,
        1,
        "the under-budget bounded overlay clones the one snapshot"
    );

    let clones_before = overlay_snapshot_clones_for_tests();
    let (observed, outcome) = bounded_one(dir.path(), &base, 1);
    assert_eq!(outcome, BoundedOverlayOutcome::OverBudget);
    assert_eq!(
        observed.blocks[0]["text"], "started",
        "an over-budget bounded overlay leaves the record untouched"
    );
    assert_eq!(
        overlay_snapshot_clones_for_tests() - clones_before,
        0,
        "the span budget refuses before any snapshot body is cloned"
    );
}

#[test]
fn bounded_resident_overlay_refuses_evicted_and_stale_without_scan() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    let _ = overlay_one(dir.path(), &base);

    // Evicted/reset between the page overlay and the bounded call: a
    // fresh scoped store has no resident entry for this sidecar.
    {
        let _evicted = ScopedTestCache::install();
        let clones_before = overlay_snapshot_clones_for_tests();
        let (observed, outcome) = bounded_one(dir.path(), &base, 1024 * 1024);
        assert_eq!(outcome, BoundedOverlayOutcome::ResidentUnavailable);
        assert_eq!(observed.blocks[0]["text"], "started");
        assert_eq!(overlay_snapshot_clones_for_tests() - clones_before, 0);
        assert_eq!(
            snapshot_cache_full_scans_for_tests(dir.path(), "s1"),
            0,
            "the bounded path must not cold-load or rescan the sidecar"
        );
    }

    // Stale: the sidecar grew past the resident parsed length without
    // a refresh (an unparsed unterminated append nobody parsed yet;
    // unterminated so even a background cache refresh cannot advance
    // the parsed length past it and mask the staleness).
    {
        use std::io::Write;
        let path = snapshot_path(dir.path(), "s1").unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"unparsed-append").unwrap();
        drop(file);
    }
    let clones_before = overlay_snapshot_clones_for_tests();
    let scans_before = snapshot_cache_full_scans_for_tests(dir.path(), "s1");
    let (observed, outcome) = bounded_one(dir.path(), &base, 1024 * 1024);
    assert_eq!(outcome, BoundedOverlayOutcome::ResidentUnavailable);
    assert_eq!(observed.blocks[0]["text"], "started");
    assert_eq!(overlay_snapshot_clones_for_tests() - clones_before, 0);
    assert_eq!(
        snapshot_cache_full_scans_for_tests(dir.path(), "s1") - scans_before,
        0,
        "a stale resident entry refuses without a refresh scan"
    );
}

#[test]
fn bounded_resident_overlay_without_sidecar_applies_nothing() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    assert!(!snapshot_path(dir.path(), "s1").unwrap().exists());
    let clones_before = overlay_snapshot_clones_for_tests();
    let (observed, outcome) = bounded_one(dir.path(), &base, 0);
    assert_eq!(
        outcome,
        BoundedOverlayOutcome::Applied,
        "no sidecar means provably no snapshot: decidable with no cache entry"
    );
    assert_eq!(observed.blocks[0]["text"], "started");
    assert_eq!(overlay_snapshot_clones_for_tests() - clones_before, 0);
}
