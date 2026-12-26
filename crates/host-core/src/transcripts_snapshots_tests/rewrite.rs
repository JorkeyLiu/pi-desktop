fn user_record(id: &str, text: &str) -> MessageRecord {
    MessageRecord {
        id: id.into(),
        role: "user".into(),
        tool_name: None,
        is_error: false,
        blocks: json!([{ "type": "text", "text": text }]),
        meta: None,
        created_at: CREATED_AT.into(),
        announce_order: None,
        context_anchor: None,
    }
}

/// Every message line of the physical transcript, as raw JSON.
fn raw_message_rows(data_dir: &Path) -> Vec<Value> {
    fs::read_to_string(transcript_path(data_dir, "s1").unwrap())
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|value| value["type"] == "message")
        .collect()
}

fn row<'a>(rows: &'a [Value], id: &str) -> &'a Value {
    rows.iter()
        .find(|row| row["id"] == id)
        .unwrap_or_else(|| panic!("{id} must survive the rewrite"))
}

#[test]
fn a_rewrite_keeps_a_settled_report_and_checkpoint_through_an_unrelated_edit() {
    let dir = tempdir().unwrap();
    append_message(
        dir.path(),
        "s1",
        CREATED_AT,
        &user_record("u-before", "before"),
    )
    .unwrap();
    let launch = base_task(dir.path());
    append_message(
        dir.path(),
        "s1",
        CREATED_AT,
        &user_record("u-after", "after"),
    )
    .unwrap();

    let report = "r".repeat(200_000);
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        &report,
        Some(json!({ "generation": 1, "summary": "context replaced" })),
    );
    assert_accept(dir.path(), &launch, &settled);
    assert_eq!(snapshot_line_count(dir.path(), "s1"), 1);

    // An unrelated user edit rewrites the whole transcript. The settled Task
    // row is not touched by it, so its report and checkpoint must travel with
    // the rewrite instead of being dropped with the sidecar.
    crate::transcripts::write_transcript(
        dir.path(),
        "s1",
        CREATED_AT,
        &[
            user_record("u-before", "edited before"),
            launch.clone(),
            user_record("u-after", "edited after"),
        ],
    )
    .unwrap();

    let rows = raw_message_rows(dir.path());
    let task = row(&rows, "m-task");
    let details = &task["blocks"][0]["result"]["details"];
    assert_eq!(details["status"], "completed");
    assert_eq!(
        details["result"].as_str().unwrap().len(),
        200_000,
        "the settled report must stay byte complete in the transcript"
    );
    assert_eq!(
        task["blocks"][0]["text"].as_str().unwrap().len(),
        200_000,
        "the tool text the parent reads back must stay complete"
    );
    assert_eq!(details["handoffCheckpoint"]["generation"], 1);
    assert_eq!(row(&rows, "u-before")["blocks"][0]["text"], "edited before");
    assert_eq!(row(&rows, "u-after")["blocks"][0]["text"], "edited after");
    assert!(
        !snapshot_path(dir.path(), "s1").unwrap().exists(),
        "the folded entry must be pruned after the rewrite"
    );

    let mut read = crate::transcripts::read_transcript(dir.path(), "s1").unwrap();
    overlay(dir.path(), "s1", &mut read).unwrap();
    let task = read.iter().find(|record| record.id == "m-task").unwrap();
    assert_eq!(task.blocks[0]["result"]["details"]["status"], "completed");
    assert_eq!(
        task.blocks[0]["result"]["details"]["result"]
            .as_str()
            .unwrap()
            .len(),
        200_000
    );
}

#[test]
fn an_explicit_edit_of_the_task_row_is_not_overwritten_by_its_overlay() {
    let dir = tempdir().unwrap();
    let launch = base_task(dir.path());
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        None,
    );
    assert_accept(dir.path(), &launch, &settled);

    // The caller hands in content that matches neither the launch row nor the
    // snapshot: that is an explicit edit, and it wins over the overlay.
    let edited = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "failed",
        "caller text",
        None,
    );
    crate::transcripts::write_transcript(
        dir.path(),
        "s1",
        CREATED_AT,
        std::slice::from_ref(&edited),
    )
    .unwrap();

    let rows = raw_message_rows(dir.path());
    assert_eq!(rows.len(), 1);
    assert_eq!(
        row(&rows, "m-task")["blocks"][0]["result"]["details"]["status"],
        "failed"
    );
    assert_eq!(row(&rows, "m-task")["blocks"][0]["text"], "caller text");
    assert!(!snapshot_path(dir.path(), "s1").unwrap().exists());

    let mut read = crate::transcripts::read_transcript(dir.path(), "s1").unwrap();
    overlay(dir.path(), "s1", &mut read).unwrap();
    assert_eq!(read[0].blocks[0]["result"]["details"]["status"], "failed");
}

#[test]
fn non_tail_update_message_slow_path_retires_overlay_across_reload() {
    let dir = tempdir().unwrap();
    append_message(
        dir.path(),
        "s1",
        CREATED_AT,
        &user_record("u-before", "before"),
    )
    .unwrap();
    let launch = base_task(dir.path());
    append_message(
        dir.path(),
        "s1",
        CREATED_AT,
        &user_record("u-after", "after"),
    )
    .unwrap();
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "child turn 1",
        None,
    );
    assert_accept(dir.path(), &launch, &progress);
    assert_eq!(
        overlay_one(dir.path(), &launch).blocks[0]["text"],
        "child turn 1"
    );

    // The Task row is not the last line, so update_message takes its
    // whole-file rewrite path; that path must still forget the overlay.
    let edited = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "failed",
        "caller text",
        None,
    );
    assert!(crate::transcripts::update_message(dir.path(), "s1", &edited).unwrap());
    assert!(
        !snapshot_path(dir.path(), "s1").unwrap().exists(),
        "the slow-path edit must retire the overlay entry"
    );

    reset_cache_for_tests();
    let mut read = crate::transcripts::read_transcript(dir.path(), "s1").unwrap();
    overlay(dir.path(), "s1", &mut read).unwrap();
    assert_eq!(read.len(), 3);
    assert_eq!(read[0].id, "u-before");
    assert_eq!(read[0].blocks[0]["text"], "before");
    assert_eq!(read[1].id, "m-task");
    assert_eq!(read[1].blocks[0]["text"], "caller text");
    assert_eq!(read[1].blocks[0]["result"]["details"]["status"], "failed");
    assert_eq!(read[2].id, "u-after");
    assert_eq!(read[2].blocks[0]["text"], "after");
}

#[test]
fn a_rewrite_that_drops_the_task_row_keeps_its_overlay_for_a_later_restore() {
    let dir = tempdir().unwrap();
    let launch = base_task(dir.path());
    let report = "r".repeat(200_000);
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        &report,
        Some(json!({ "generation": 1, "summary": "context replaced" })),
    );
    assert_accept(dir.path(), &launch, &settled);

    // The rewrite does not carry this Task call at all (a truncated tail, a
    // revision switch to another family), so it cannot judge the entry.
    crate::transcripts::write_transcript(
        dir.path(),
        "s1",
        CREATED_AT,
        &[user_record("u-only", "only")],
    )
    .unwrap();
    assert_eq!(
        snapshot_line_count(dir.path(), "s1"),
        1,
        "an entry the rewrite cannot judge is retained, not destroyed"
    );

    // Restoring the same Task call still reads as settled.
    crate::transcripts::write_transcript(
        dir.path(),
        "s1",
        CREATED_AT,
        std::slice::from_ref(&launch),
    )
    .unwrap();
    let mut read = crate::transcripts::read_transcript(dir.path(), "s1").unwrap();
    overlay(dir.path(), "s1", &mut read).unwrap();
    assert_eq!(
        read[0].blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(
        read[0].blocks[0]["result"]["details"]["result"]
            .as_str()
            .unwrap()
            .len(),
        200_000
    );
    assert_eq!(snapshot_line_count(dir.path(), "s1"), 1);
}

#[test]
fn a_newer_schema_line_survives_a_rewrite_it_cannot_be_applied_by() {
    let dir = tempdir().unwrap();
    let launch = base_task(dir.path());
    let settled = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "completed",
        "final report",
        None,
    );
    assert_accept(dir.path(), &launch, &settled);

    // A newer build wrote a line this build does not interpret. It is data for
    // that build to recover, and a cleanup path must not delete it.
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let line = crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA + 1,
            session_id: "s1".into(),
            saved_at: CREATED_AT.into(),
            call_id: "call-1".into(),
            delegation_id: "delegate-1".into(),
            message: settled.clone(),
        },
    )
    .unwrap();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(line.as_bytes()).unwrap();
        file.write_all(b"\n").unwrap();
    }

    crate::transcripts::write_transcript(
        dir.path(),
        "s1",
        CREATED_AT,
        std::slice::from_ref(&launch),
    )
    .unwrap();

    let raw = fs::read_to_string(&path).unwrap();
    assert_eq!(raw.lines().count(), 1);
    assert!(
        raw.contains("\"schema\":2"),
        "the uninterpretable line must be copied back verbatim: {raw}"
    );
    assert!(!raw.contains("\"schema\":1"));
    assert_eq!(
        row(&raw_message_rows(dir.path()), "m-task")["blocks"][0]["result"]["details"]["status"],
        "completed"
    );
}
