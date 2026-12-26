use super::*;
use crate::transcripts::{append_message, transcript_path};
use serde_json::json;
use tempfile::tempdir;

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
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let before_lines = snapshot_line_count(dir.path(), "s1");

    // Occupy the fold's temp path with a directory so its create fails
    // after the append is already durable: accept still succeeds (the
    // append is the authority), the sidecar keeps every line, and no
    // partial replacement is swapped in.
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(&tmp).unwrap();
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
    assert_eq!(snapshot_line_count(dir.path(), "s1"), before_lines + 1);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "turn-failfold"
    );
    let _ = fs::remove_dir(&tmp);
}

#[test]
fn explicit_edit_and_rewrite_still_win_over_a_folded_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 40, 256 * 1024);
    let final_progress = bulky_progress("turn-final", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &final_progress);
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

/// The shared session-directory lock path the implementation must use.
fn shared_lock_path(data_dir: &Path) -> PathBuf {
    crate::transcripts::base_dir(data_dir).join(".snapshots.lock")
}

#[test]
fn two_writers_queue_and_settlement_is_never_lost() {
    use std::sync::{Arc, Barrier};
    use std::time::Duration;
    let dir = Arc::new(tempdir().unwrap());
    let base = base_task(dir.path());
    // Seed enough superseded bytes that writer B's append would fold.
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    reset_cache_for_tests();

    // Writer A holds the shared lock file directly (another process).
    let lock_path = shared_lock_path(dir.path());
    let holder = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .unwrap();
    holder.lock().unwrap();

    // Writer B accepts a settlement in a thread: it must queue, not
    // append unprotected, and not error silently.
    let barrier = Arc::new(Barrier::new(2));
    let child_dir = dir.clone();
    let child_base = base.clone();
    let child_barrier = barrier.clone();
    let writer = std::thread::spawn(move || {
        let settled = task_record(
            "m-task",
            "call-1",
            "delegate-1",
            "completed",
            "settled-report",
            None,
        );
        child_barrier.wait();
        accept(child_dir.path(), "s1", &child_base, &settled, CREATED_AT)
    });
    barrier.wait();
    std::thread::sleep(Duration::from_millis(300));
    // While A holds the lock, B must not have appended its line yet: the
    // raw file must not contain the settlement text.
    let raw_while_held = fs::read_to_string(snapshot_path(dir.path(), "s1").unwrap()).unwrap();
    assert!(
        !raw_while_held.contains("settled-report"),
        "writer queued behind the lock must not append unprotected"
    );
    drop(holder);
    let result = writer.join().unwrap();
    result.unwrap();
    // After release, B's append landed (possibly folded), the overlay is
    // the settlement, and a cold read agrees.
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "settled-report"
    );
    reset_cache_for_tests();
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(
        observed.blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(observed.blocks[0]["text"], "settled-report");
}

#[test]
fn forget_under_held_lock_succeeds_after_queue_and_never_resurrects() {
    use std::time::Duration;
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "progress-old",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "progress-old"
    );

    let lock_path = shared_lock_path(dir.path());
    let holder = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .unwrap();
    holder.lock().unwrap();
    let edited = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "failed",
        "caller-edit",
        None,
    );
    let child_dir = dir.path().to_path_buf();
    let child_edited = edited.clone();
    let forgetter = std::thread::spawn(move || forget(&child_dir, "s1", &child_edited));
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        !forgetter.is_finished(),
        "forget must wait for the lock, not silently skip"
    );
    drop(holder);
    forgetter.join().unwrap().unwrap();
    let raw_after =
        fs::read_to_string(snapshot_path(dir.path(), "s1").unwrap()).unwrap_or_default();
    assert!(
        !raw_after.contains("progress-old"),
        "forget must actually remove the entry before reporting success"
    );
    // Overlay over a running launch row after forget: no resurrection.
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}

#[test]
fn malformed_same_key_line_without_message_is_preserved_by_fold() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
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
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    // Occupy the fold temp path for the whole seeding: every fold fails
    // at creation, the appends stay durable append-only, and the cache
    // must be retained with a backoff floor instead of being rebuilt.
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(tmp.parent().unwrap()).ok();
    fs::create_dir(&tmp).unwrap();
    seed_bulky_superseded(dir.path(), &base, 48, 256 * 1024);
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
    // Once the temp path is free and obsolete growth crosses the floor,
    // the fold does retry and converges the file.
    let _ = fs::remove_dir(&tmp);
    let mut converged = false;
    for turn in 0..40 {
        let progress = bulky_progress(&format!("after-{turn}"), 256 * 1024);
        let started = std::time::Instant::now();
        assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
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
    let (overflowed, superseded_len, obsolete, _next) = with_cache(dir.path(), "s1", |cache| {
        (
            cache.superseded_overflowed,
            cache.superseded.len(),
            cache.obsolete_bytes_total,
            cache.next_fold_obsolete,
        )
    })
    .unwrap();
    assert!(overflowed, "tracking must stop past the scan ceiling");
    assert_eq!(
        superseded_len, 0,
        "superseded set released past the ceiling"
    );
    assert_eq!(obsolete, 0, "obsolete accounting released past the ceiling");
    // Further appends stay untracked but readable.
    let started = std::time::Instant::now();
    let progress = bulky_progress("big-live", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    eprintln!("overflowed-append: {:?}", started.elapsed());
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "big-live");
    let (overflowed2, superseded2) = with_cache(dir.path(), "s1", |cache| {
        (cache.superseded_overflowed, cache.superseded.len())
    })
    .unwrap();
    assert!(
        overflowed2 && superseded2 == 0,
        "still untracked past the ceiling"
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
    let (overflowed3, superseded3, obsolete3) = with_cache(dir.path(), "s1", |cache| {
        (
            cache.superseded_overflowed,
            cache.superseded.len(),
            cache.obsolete_bytes_total,
        )
    })
    .unwrap();
    assert!(
        !overflowed3,
        "tracking resumes after identity rebuild under the ceiling"
    );
    assert!(
        superseded3 >= 1 && obsolete3 > 0,
        "superseded tracking resumed: {superseded3}/{obsolete3}"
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

/// Raw accepted-shaped snapshot line for an arbitrary key/message.
fn raw_snapshot_line(call_id: &str, delegation_id: &str, message: MessageRecord) -> String {
    crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "s1".into(),
            saved_at: CREATED_AT.into(),
            call_id: call_id.into(),
            delegation_id: delegation_id.into(),
            message,
        },
    )
    .unwrap()
}

#[test]
fn forget_removes_a_parseable_unterminated_tail_only_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    // The whole sidecar is one unterminated, fully parseable schema-1 line
    // for the forgotten key. Mandatory forget must remove it too.
    let tail = raw_snapshot_line("call-1", "delegate-1", bulky_progress("tail-only", 8));
    fs::write(&path, tail.as_bytes()).unwrap(); // no trailing \n
    forget(dir.path(), "s1", &base).unwrap();
    assert!(
        !path.exists(),
        "excluded parseable tail-only sidecar must not survive forget"
    );
    reset_cache_for_tests();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}

#[test]
fn forget_drops_parseable_tail_beside_other_complete_lines() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let other_line = raw_snapshot_line(
        "call-2",
        "delegate-2",
        task_record(
            "m-task-2",
            "call-2",
            "delegate-2",
            "running",
            "other-complete",
            None,
        ),
    );
    let trap = raw_snapshot_line("call-1", "delegate-1", bulky_progress("trap-tail", 8));
    fs::write(&path, format!("{other_line}\n{trap}")).unwrap(); // trap unterminated
    forget(dir.path(), "s1", &base).unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(
        raw.contains("other-complete"),
        "other key line survives forget"
    );
    assert!(
        !raw.contains("trap-tail"),
        "excluded parseable tail must be dropped by forget, got: {raw:?}"
    );
    // Append another task afterwards: cold read must not resurrect call-1.
    let other_base = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "started-2",
        None,
    );
    let other_progress = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "other-progress",
        None,
    );
    assert_accept(dir.path(), &other_base, &other_progress);
    reset_cache_for_tests();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
    assert_eq!(
        overlay_one(dir.path(), &other_base).blocks[0]["text"],
        "other-progress"
    );
}

#[test]
fn append_of_another_task_fences_a_parseable_tail_instead_of_promoting_it() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let complete = raw_snapshot_line("call-1", "delegate-1", bulky_progress("complete-newest", 8));
    let trap = raw_snapshot_line("call-1", "delegate-1", bulky_progress("trap-tail", 8));
    fs::write(&path, format!("{complete}\n{trap}")).unwrap(); // trap unterminated
                                                              // Appending a DIFFERENT task must not terminate-and-promote the tail
                                                              // over the newest complete line for call-1.
    let other_base = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "started-2",
        None,
    );
    let other_progress = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "other-progress",
        None,
    );
    assert_accept(dir.path(), &other_base, &other_progress);
    let raw = fs::read_to_string(&path).unwrap();
    assert!(
        raw.contains(&format!("{trap}{TORN_TAIL_FENCE}")),
        "tail raw bytes preserved with fence suffix, got tail of: {:?}",
        &raw[raw.len().saturating_sub(200)..]
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "complete-newest",
        "fenced tail must not supersede the newest complete line"
    );
    assert_eq!(
        overlay_one(dir.path(), &other_base).blocks[0]["text"],
        "other-progress"
    );
}

#[test]
fn reader_skips_invalid_utf8_lines_and_torn_multibyte_tail() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let before = raw_snapshot_line("call-1", "delegate-1", bulky_progress("before-invalid", 8));
    let after = raw_snapshot_line("call-1", "delegate-1", bulky_progress("after-invalid", 8));
    let mut bytes = format!("{before}\n").into_bytes();
    bytes.extend_from_slice(&[0xff, 0xfe, 0x80, b'\n']); // invalid UTF-8 complete line
    bytes.extend_from_slice(format!("{after}\n").as_bytes());
    bytes.extend_from_slice(&[0xe2, 0x82]); // torn multibyte tail, no newline
    fs::write(&path, &bytes).unwrap();
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalid"
    );
    // Second read must not error forever on the invalid line.
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalid"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalid"
    );
}

#[test]
fn rewrite_create_failure_preserves_original_and_foreign_tmp() {
    let dir = tempdir().unwrap();
    let _base = base_task(dir.path());
    seed_raw_bulky(dir.path(), "s1", "tf", 4, 8);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let before = fs::read(&path).unwrap();
    // A directory squatting on the temp path: creating the rewrite temp
    // fails, and that foreign occupant is not ours to delete.
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(&tmp).unwrap();
    let sentinel = tmp.join("sentinel");
    fs::write(&sentinel, "keep me").unwrap();
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    assert!(
        prune_after_rewrite(dir.path(), "s1", &retain).is_err(),
        "temp creation failure must be an explicit error"
    );
    assert_eq!(
        fs::read(&path).unwrap(),
        before,
        "original untouched on failure"
    );
    assert_eq!(
        fs::read_to_string(&sentinel).unwrap(),
        "keep me",
        "foreign tmp occupant must survive a failed create"
    );
}

#[test]
fn append_fences_an_oversized_parseable_tail_at_any_size() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let complete = raw_snapshot_line("call-1", "delegate-1", bulky_progress("complete-newest", 8));
    // One parseable schema-1 tail line just past the 32 MiB scan ceiling.
    // The ceiling bounds fold tracking only; tail classification happens
    // in the reader scan that already buffers this line, so the append
    // fences it exactly like a small tail — never a bare termination that
    // would promote it over `complete-newest`.
    let oversized_tail = raw_snapshot_line(
        "call-1",
        "delegate-1",
        bulky_progress(
            "oversized-tail",
            COMPACT_MAX_SCAN_BYTES as usize + 64 * 1024,
        ),
    );
    assert!(
        oversized_tail.len() as u64 > COMPACT_MAX_SCAN_BYTES,
        "seed tail must exceed the scan ceiling: {}",
        oversized_tail.len()
    );
    fs::write(&path, format!("{complete}\n{oversized_tail}")).unwrap(); // tail unterminated
    let other_base = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "started-2",
        None,
    );
    let other_progress = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "other-progress",
        None,
    );
    assert_accept(dir.path(), &other_base, &other_progress);
    let raw = fs::read(&path).unwrap();
    assert!(
        raw.windows(TORN_TAIL_FENCE.len())
            .any(|w| w == TORN_TAIL_FENCE.as_bytes()),
        "oversized parseable tail must be fenced, not promoted"
    );
    // The tail text occurs twice in its own line (result and block text);
    // both occurrences preserved means the bytes were fenced in place,
    // not truncated or duplicated.
    assert!(
        raw.windows(b"oversized-tail".len())
            .filter(|w| *w == b"oversized-tail")
            .count()
            == 2,
        "oversized tail bytes preserved (fenced in place)"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "complete-newest",
        "oversized tail must not supersede the newest complete line"
    );
    assert_eq!(
        overlay_one(dir.path(), &other_base).blocks[0]["text"],
        "other-progress"
    );
}

#[test]
fn append_snapshot_line_creates_missing_file_and_appends_to_existing() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("nested").join("s1.snapshots.jsonl");
    // Missing file (and missing parent): the open creates both, and the
    // opened file's length is 0, so this is the plain single-line append.
    append_snapshot_line(&path, false, 0, "first".into()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\n");
    // Existing complete file: appended after the last complete line.
    append_snapshot_line(&path, false, 6, "second".into()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\n");
    // Unterminated tail, unfenced: plain termination ahead of the record.
    fs::write(&path, "first\ntorn").unwrap();
    append_snapshot_line(&path, false, 6, "second".into()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\ntorn\nsecond\n");
}

#[test]
fn append_snapshot_line_io_failure_is_an_explicit_error() {
    let dir = tempdir().unwrap();
    // A directory squatting on the sidecar path: the open fails, and the
    // error propagates instead of being masked as an empty sidecar.
    let path = dir.path().join("s1.snapshots.jsonl");
    fs::create_dir(&path).unwrap();
    assert!(
        append_snapshot_line(&path, false, 0, "line".into()).is_err(),
        "append to a non-file path must fail explicitly"
    );
}

fn seed_session_snapshot(
    dir: &Path,
    session: &str,
    id: &str,
    call_id: &str,
    delegation_id: &str,
    text: &str,
    pad: usize,
) -> MessageRecord {
    let base = task_record(id, call_id, delegation_id, "running", "started", None);
    append_message(dir, session, CREATED_AT, &base).unwrap();
    let progress = task_record(
        id,
        call_id,
        delegation_id,
        "running",
        text,
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(pad) })),
    );
    accept(dir, session, &base, &progress, CREATED_AT).unwrap();
    base
}

fn overlay_session(dir: &Path, session: &str, base: &MessageRecord) -> MessageRecord {
    let mut copy = base.clone();
    overlay(dir, session, std::slice::from_mut(&mut copy)).unwrap();
    copy
}

#[test]
fn cache_pressure_evicts_lru_sessions_and_reloads_them_from_disk() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    // Forty sessions at ~2 MiB of charged overlay each: slots stay
    // under the cap, bytes cannot — eviction must be by bytes (LRU).
    let mut bases = Vec::new();
    for index in 0..40 {
        let session = format!("press-{index}");
        let base = seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-press-{index}"),
            &format!("call-press-{index}"),
            &format!("delegate-press-{index}"),
            &format!("press-{index}-live"),
            2 * 1024 * 1024,
        );
        bases.push(base);
    }
    assert!(
        snapshot_cache_resident_bytes() <= SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
        "resident charge must return under budget after publishes, got {}",
        snapshot_cache_resident_bytes()
    );
    assert!(
        snapshot_cache_entry_count() <= SNAPSHOT_CACHE_MAX_ENTRIES,
        "slot budget holds"
    );
    assert!(
        !snapshot_cache_contains(dir.path(), "press-0"),
        "the least-recently-used early session must have been evicted under byte pressure"
    );
    // Eviction dropped only the derived copy: the sidecar still holds
    // the snapshot, and reading the evicted session reloads it.
    let reloaded = overlay_session(dir.path(), "press-0", &bases[0]);
    assert_eq!(reloaded.blocks[0]["text"], "press-0-live");
    assert!(
        snapshot_cache_contains(dir.path(), "press-0"),
        "re-read re-admits the evicted session from disk"
    );
    assert!(
        snapshot_cache_resident_bytes() <= SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
        "budget holds after reload too (press-0 is not oversize alone)"
    );
}

#[test]
fn cache_charge_is_incremental_on_append_and_stable_on_read() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = seed_session_snapshot(
        dir.path(),
        "charge-1",
        "m-charge",
        "call-charge",
        "delegate-charge",
        "charge-small",
        1024,
    );
    let charge_of = |dir: &Path| {
        with_cache(dir, "charge-1", |cache| {
            (cache.estimated_bytes, cache.by_key.len())
        })
        .unwrap()
    };
    let (small_charge, keys) = charge_of(dir.path());
    assert_eq!(keys, 1);
    assert!(
        small_charge > 1024,
        "charge accounts the owned message bodies, got {small_charge}"
    );
    // A pure read (cache hit) must not re-charge or re-scan.
    let scans_before = snapshot_cache_full_scans_for_tests(dir.path(), "charge-1");
    assert_eq!(
        overlay_session(dir.path(), "charge-1", &base).blocks[0]["text"],
        "charge-small"
    );
    let (after_read_charge, _) = charge_of(dir.path());
    assert_eq!(after_read_charge, small_charge, "reads do not re-charge");
    // Replacing the one key with a bulky snapshot moves the charge by
    // roughly the new body — via the appended line only, no full scan.
    let bulky = task_record(
        "m-charge",
        "call-charge",
        "delegate-charge",
        "running",
        "charge-bulky",
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(1024 * 1024) })),
    );
    accept(dir.path(), "charge-1", &base, &bulky, CREATED_AT).unwrap();
    let (bulky_charge, _) = charge_of(dir.path());
    assert!(
        bulky_charge > small_charge + 512 * 1024,
        "replacement charge tracks the new owned body: {small_charge} -> {bulky_charge}"
    );
    assert_eq!(
        snapshot_cache_full_scans_for_tests(dir.path(), "charge-1"),
        scans_before,
        "append/read of a resident entry never re-parses the whole sidecar"
    );
}

#[test]
fn oversized_single_session_stays_resident_without_rescanning() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    // One session, ~280 distinct keys at ~256 KiB each: its own
    // estimated charge exceeds the whole byte budget. Seeding goes
    // through the real append path (base row + accept per key).
    let mut first_base = None;
    for index in 0..280 {
        let base = seed_session_snapshot(
            dir.path(),
            "oversize-1",
            &format!("m-over-{index}"),
            &format!("call-over-{index}"),
            &format!("delegate-over-{index}"),
            &format!("over-{index}-live"),
            256 * 1024,
        );
        if index == 0 {
            first_base = Some(base);
        }
    }
    let first_base = first_base.unwrap();
    let (estimated, keys) = with_cache(dir.path(), "oversize-1", |cache| {
        (cache.estimated_bytes, cache.by_key.len())
    })
    .unwrap();
    assert_eq!(keys, 280);
    assert!(
        estimated > SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
        "seeded entry alone exceeds the byte budget: {estimated}"
    );
    assert!(
        snapshot_cache_contains(dir.path(), "oversize-1"),
        "the oversize entry is admitted alone instead of never cached"
    );
    assert_eq!(
        snapshot_cache_entry_count(),
        1,
        "isolated store holds the oversize session alone"
    );
    // Further appends/reads of the hot oversize session are tail-only:
    // no whole-file reparse, and the newest snapshot still resolves.
    let scans_before = snapshot_cache_full_scans_for_tests(dir.path(), "oversize-1");
    let progress = task_record(
        "m-over-0",
        "call-over-0",
        "delegate-over-0",
        "running",
        "over-0-newer",
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(256 * 1024) })),
    );
    accept(dir.path(), "oversize-1", &first_base, &progress, CREATED_AT).unwrap();
    assert_eq!(
        overlay_session(dir.path(), "oversize-1", &first_base).blocks[0]["text"],
        "over-0-newer"
    );
    assert_eq!(
        snapshot_cache_full_scans_for_tests(dir.path(), "oversize-1"),
        scans_before,
        "hot oversize session must not be re-parsed from offset 0 per append/read"
    );
}

#[test]
fn fold_retry_floor_survives_overlay_eviction_and_reload() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(tmp.parent().unwrap()).ok();
    fs::create_dir(&tmp).unwrap();
    seed_bulky_superseded(dir.path(), &base, 48, 256 * 1024);
    let floor_before = fold_retry_floor_for_tests(dir.path(), "s1")
        .expect("failed folds must record a decoupled retry floor");
    assert!(
        snapshot_cache_contains(dir.path(), "s1"),
        "seeded session resident before pressure"
    );
    // Slot pressure from 130 tiny real sessions: the overlay entry
    // (LRU) is evicted; the retry registry must not be.
    for index in 0..130 {
        let session = format!("tiny-{index}");
        seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-tiny-{index}"),
            &format!("call-tiny-{index}"),
            &format!("delegate-tiny-{index}"),
            "tiny-live",
            8,
        );
    }
    assert!(
        !snapshot_cache_contains(dir.path(), "s1"),
        "s1 overlay entry evicted under slot pressure"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(floor_before),
        "eviction must not erase the fold backoff floor"
    );
    // Reload from disk: obsolete accounting is re-derived, and the
    // loaded floor is the pre-eviction one.
    assert!(
        overlay_one(dir.path(), &base).blocks[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("turn-47-"),
        "newest seeded snapshot resolves after reload"
    );
    let (loaded_floor, obsolete) = with_cache(dir.path(), "s1", |cache| {
        (cache.next_fold_obsolete, cache.obsolete_bytes_total)
    })
    .unwrap();
    assert_eq!(
        loaded_floor, floor_before,
        "reloaded entry re-attaches the surviving floor"
    );
    assert!(
        obsolete >= 8 * 1024 * 1024,
        "obsolete re-derived on reload: {obsolete}"
    );
    // The temp path is still obstructed. One more append below the
    // floor must not retry the fold: a retry would fail and raise the
    // floor; no retry leaves it byte-identical and the line count
    // grows by exactly one.
    let lines_before = snapshot_line_count(dir.path(), "s1");
    let progress = bulky_progress("post-eviction-1", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    assert_eq!(snapshot_line_count(dir.path(), "s1"), lines_before + 1);
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(floor_before),
        "no fold retry below the surviving floor after reload"
    );
    // Free the temp path and grow obsolete past the floor: the fold
    // does retry, converges, and clears the registry entry.
    let _ = fs::remove_dir(&tmp);
    let mut converged = false;
    for turn in 0..40 {
        let progress = bulky_progress(&format!("post-eviction-retry-{turn}"), 256 * 1024);
        assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
        if snapshot_line_count(dir.path(), "s1") <= 10 {
            converged = true;
            break;
        }
    }
    assert!(
        converged,
        "fold must retry and converge once past the surviving floor"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        None,
        "successful fold clears the retry registry entry"
    );
}

#[test]
fn fold_retry_recorded_for_captured_identity_after_eviction_between_plan_and_failure() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(tmp.parent().unwrap()).ok();
    fs::create_dir(&tmp).unwrap();
    seed_bulky_superseded(dir.path(), &base, 48, 256 * 1024);
    // Start clean: invalidation drops the seeding-era entry and
    // floor, but the sidecar (and its obsolete accounting) remains.
    clear_cache(dir.path(), "s1");
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);
    // Capture a fold plan exactly as `maybe_fold_after_append` does:
    // ranges, the file identity at plan time, and the obsolete total.
    let (ranges, identity, obsolete) = with_cache(dir.path(), "s1", |cache| {
        fold_plan(cache).map(|ranges| (ranges, cache.identity.clone(), cache.obsolete_bytes_total))
    })
    .unwrap()
    .expect("seeded obsolete bytes must plan a fold");
    assert!(obsolete >= COMPACT_MIN_OBSOLETE_BYTES);
    // Evict s1's overlay slot *after* the plan clone and *before* the
    // fold runs: slot pressure from 130 tiny real sessions (their
    // publishes also take the cache mutex, sequentially here — no
    // file lock is held across this step, mirroring a reader thread
    // whose `with_cache` publish evicts s1 while a fold is in flight
    // under the shared write guard in another thread).
    for index in 0..130 {
        let session = format!("tiny-plan-{index}");
        seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-tiny-plan-{index}"),
            &format!("call-tiny-plan-{index}"),
            &format!("delegate-tiny-plan-{index}"),
            "tiny-live",
            8,
        );
    }
    assert!(
        !snapshot_cache_contains(dir.path(), "s1"),
        "s1 slot evicted between plan clone and fold failure"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        None,
        "no floor recorded yet at eviction time"
    );
    // The fold now fails (temp path obstructed). With no resident
    // entry to update, `note_fold_failure` must still record the
    // floor in the decoupled registry, for the identity captured at
    // plan time — taking only the cache mutex, so the write guard
    // held by the production caller cannot deadlock against it.
    let outcome = fold_superseded(dir.path(), "s1", &ranges, &identity, obsolete);
    assert!(outcome.is_err(), "fold against obstructed temp must fail");
    let expected_floor = obsolete.saturating_add(COMPACT_RETRY_INCREMENT_BYTES);
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(expected_floor),
        "floor recorded for the captured identity despite the absent slot"
    );
    // Through the next real append: the reload must attach that floor
    // (identity match) and not retry the fold below it — a wrong or
    // unstable identity would drop the floor on load, retry, fail,
    // and raise it.
    let lines_before = snapshot_line_count(dir.path(), "s1");
    let progress = bulky_progress("after-plan-eviction", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    assert_eq!(
        snapshot_line_count(dir.path(), "s1"),
        lines_before + 1,
        "no fold retry on the next append after reload"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(expected_floor),
        "floor unchanged through reload+append: identity matched, no retry"
    );
    let _ = fs::remove_dir(&tmp);
}

#[test]
fn sidecar_invalidation_clears_the_decoupled_retry_floor() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(tmp.parent().unwrap()).ok();
    fs::create_dir(&tmp).unwrap();
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    assert!(
        fold_retry_floor_for_tests(dir.path(), "s1").is_some(),
        "failed folds recorded a floor"
    );
    // forget drops the entry (and the whole sidecar): file-changed
    // invalidation, unlike capacity eviction, clears the floor too.
    // (Free the obstructed temp path first: discard's temp removal
    // fails on a directory, which is the fold path's concern, not
    // this invalidation's.)
    let _ = fs::remove_dir(&tmp);
    forget(dir.path(), "s1", &base).unwrap();
    assert!(!path.exists(), "forget discarded the sidecar");
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);
    assert!(!snapshot_cache_contains(dir.path(), "s1"));
    let _ = fs::remove_dir(&tmp);
    // A fresh snapshot for the same session starts with no stale
    // backoff gating it, and overlays normally.
    let progress = bulky_progress("after-invalidation", 256 * 1024);
    assert_accept(dir.path(), &base, &progress);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalidation"
    );
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);

    // Re-record a floor, then discard (session deletion): also cleared.
    fs::create_dir(&tmp).unwrap();
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    assert!(fold_retry_floor_for_tests(dir.path(), "s1").is_some());
    let _ = fs::remove_dir(&tmp);
    discard(dir.path(), "s1").unwrap();
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);
    assert!(!snapshot_cache_contains(dir.path(), "s1"));
    assert!(!path.exists());
    // Isolated store: discarding the only session releases everything.
    assert_eq!(snapshot_cache_entry_count(), 0);
    assert_eq!(snapshot_cache_resident_bytes(), 0);
}

#[test]
fn cache_eviction_is_lru_not_fifo_touch_protects_the_oldest_session() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base_a = seed_session_snapshot(
        dir.path(),
        "lru-a",
        "m-lru-a",
        "call-lru-a",
        "delegate-lru-a",
        "a-live",
        8,
    );
    let base_b = seed_session_snapshot(
        dir.path(),
        "lru-b",
        "m-lru-b",
        "call-lru-b",
        "delegate-lru-b",
        "b-live",
        8,
    );
    // Fill the isolated store to exactly the slot cap: a + b + 126.
    for index in 0..126 {
        let session = format!("lru-f{index}");
        seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-lru-f{index}"),
            &format!("call-lru-f{index}"),
            &format!("delegate-lru-f{index}"),
            "filler-live",
            8,
        );
    }
    assert_eq!(snapshot_cache_entry_count(), SNAPSHOT_CACHE_MAX_ENTRIES);
    assert!(snapshot_cache_contains(dir.path(), "lru-a"));
    assert!(snapshot_cache_contains(dir.path(), "lru-b"));
    // Touch the oldest entry. Under FIFO it would still be the next
    // victim; under LRU it is now the most-recently-used.
    assert_eq!(
        overlay_session(dir.path(), "lru-a", &base_a).blocks[0]["text"],
        "a-live"
    );
    // One more publish over the cap evicts exactly one entry.
    seed_session_snapshot(
        dir.path(),
        "lru-extra",
        "m-lru-extra",
        "call-lru-extra",
        "delegate-lru-extra",
        "extra-live",
        8,
    );
    assert!(
        snapshot_cache_contains(dir.path(), "lru-a"),
        "touched oldest session survives slot pressure (LRU, not FIFO)"
    );
    assert!(
        !snapshot_cache_contains(dir.path(), "lru-b"),
        "least-recently-used untouched session is the victim"
    );
    assert_eq!(snapshot_cache_entry_count(), SNAPSHOT_CACHE_MAX_ENTRIES);
    // The victim reloads correctly from disk.
    assert_eq!(
        overlay_session(dir.path(), "lru-b", &base_b).blocks[0]["text"],
        "b-live"
    );
    assert!(snapshot_cache_contains(dir.path(), "lru-b"));
}

#[test]
fn cache_charge_shrinks_when_a_large_snapshot_is_replaced_by_a_small_one() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = seed_session_snapshot(
        dir.path(),
        "shrink-1",
        "m-shrink",
        "call-shrink",
        "delegate-shrink",
        "shrink-large",
        1024 * 1024,
    );
    let charge_of =
        |dir: &Path| with_cache(dir, "shrink-1", |cache| cache.estimated_bytes).unwrap();
    let large_charge = charge_of(dir.path());
    let small = task_record(
        "m-shrink",
        "call-shrink",
        "delegate-shrink",
        "running",
        "shrink-small",
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(8) })),
    );
    accept(dir.path(), "shrink-1", &base, &small, CREATED_AT).unwrap();
    let small_charge = charge_of(dir.path());
    assert!(
        small_charge + 512 * 1024 < large_charge,
        "replacing the only key with a small snapshot releases the large charge: {large_charge} -> {small_charge}"
    );
    assert_eq!(
        overlay_session(dir.path(), "shrink-1", &base).blocks[0]["text"],
        "shrink-small"
    );
    // Isolated store held only this session: discard releases all.
    discard(dir.path(), "shrink-1").unwrap();
    assert_eq!(snapshot_cache_entry_count(), 0);
    assert_eq!(snapshot_cache_resident_bytes(), 0);
}

#[test]
fn retry_floor_for_a_replaced_file_identity_never_gates_the_new_file() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = seed_session_snapshot(
        dir.path(),
        "s1",
        "m-task",
        "call-1",
        "delegate-1",
        "mismatch-live",
        8,
    );
    // Record a floor against a foreign identity, as `note_fold_failure`
    // would for a file that has since been replaced.
    let bogus_floor = u64::MAX / 2;
    {
        let cache_store = snapshot_cache();
        let mut guard = cache_store
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        guard.next_tick = guard.next_tick.saturating_add(1);
        let tick = guard.next_tick;
        guard.retry.insert(
            cache_key(dir.path(), "s1"),
            FoldRetryState {
                identity: crate::transcripts::layout::FileIdentity::Available {
                    platform: "test",
                    volume_id: 1,
                    file_id: [9; 16],
                },
                next_fold_obsolete: bogus_floor,
                last_used: tick,
            },
        );
    }
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(bogus_floor)
    );
    // The real read path must drop the mismatched floor (single
    // truth: the registry entry dies, the loaded copy is 0) and
    // still resolve the overlay.
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "mismatch-live"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        None,
        "identity-mismatched floor is dropped on load, not carried"
    );
    assert_eq!(
        with_cache(dir.path(), "s1", |cache| cache.next_fold_obsolete).unwrap(),
        0,
        "no stale floor survives in the resident copy"
    );
}
