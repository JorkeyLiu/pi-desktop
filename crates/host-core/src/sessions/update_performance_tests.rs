//! Isolated measurement of the bounded session-update host calls.
//!
//! Run with:
//!
//! ```text
//! cargo test -p host-core --bin pi-desktop-host-core -- \
//!   --ignored --nocapture update_performance_fixture_reports_work
//! ```
//!
//! The point is a before/after comparison on one fixture and one toolchain,
//! not a pass/fail gate. Every measured call is preceded by a counter reset and
//! reported with the number of whole-file transcript parses it performed, so a
//! redundant read shows up even when the wall-clock difference is small. There
//! are deliberately no wall-clock thresholds: shared CI machines would make
//! them flaky and they would tell nothing about the work a call performs.

use super::*;

/// A small conversation: every call on it is dominated by fixed costs.
const SHORT_ROWS: usize = 8;
/// A long conversation: every saved whole-file parse is visible here.
const LONG_ROWS: usize = 4_000;
/// Text per row. `LONG_ROWS` of it makes a multi-megabyte transcript, which is
/// the shape that made a per-update full read expensive.
const ROW_TEXT: usize = 2_048;

fn without_canonical_coord(messages: &[UiMessage]) -> serde_json::Value {
    let mut value = serde_json::to_value(messages).unwrap();
    if let Some(rows) = value.as_array_mut() {
        for row in rows {
            if let Some(obj) = row.as_object_mut() {
                obj.remove("canonicalCoord");
                obj.remove("canonicalPosition");
            }
        }
    }
    value
}

fn fixture_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-perf-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn message(id: &str, role: &str, content: &str, ts: &str) -> UiMessage {
    UiMessage {
        id: id.into(),
        role: role.into(),
        content: content.into(),
        command: None,
        skill_mentions: None,
        attachments: None,
        voice_origin: None,
        steering: None,
        created_at: ts.into(),
        thinking: None,
        thinking_signature: None,
        thinking_redacted: None,
        status: None,
        response_finality: None,
        model_id: None,
        provider_id: None,
        usage: None,
        response_duration_ms: None,
        model_stream_duration_ms: None,
        response_output_tokens: None,
        throughput: None,
        error: None,
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
        tool_name: None,
        tool_call_id: None,
        provider_tool_call_id: None,
        tool_status: None,
        tool_args: None,
        tool_result: None,
        tool_completed_at: None,
        tool_duration_ms: None,
        is_error: None,
        parent_tool_call_id: None,
        nested_parent_tool_call_id: None,
        agent_name: None,
        hosted_search: None,
        model_system: None,
        session_message: None,
        announce_order: None,
        context_anchor: None,
        canonical_coord: None,
        canonical_position: None,
        child_payload_summary: None,
    }
}

/// A deterministic conversation of `rows` rows: alternating prompts and
/// answers with one tool row per turn pair, all carrying realistic payload
/// size. Ids and timestamps are stable so the same fixture is seeded on every
/// run.
fn conversation(namespace: &str, rows: usize) -> Vec<UiMessage> {
    let body = "x".repeat(ROW_TEXT);
    (0..rows)
        .map(|index| {
            // Message ids are globally unique in the index, so every seeded
            // session namespaces its rows.
            let id = format!("{namespace}-m{index:05}");
            let ts = format!("2025-05-01T00:00:00.{:03}Z", index % 1000);
            let role = match index % 4 {
                0 => "user",
                1 => "assistant",
                _ => "tool",
            };
            let mut row = message(&id, role, &format!("row {index} {body}"), &ts);
            if role == "tool" {
                row.tool_name = Some("read".into());
                row.tool_call_id = Some(format!("call{index:05}"));
                row.tool_result = Some(serde_json::json!({ "content": body }));
            }
            if role == "user" {
                row.session_message = None;
            }
            row
        })
        .collect()
}

/// Seed one session whose transcript and index hold the fixture conversation.
///
/// The seeding itself is not measured; it uses the same rewrite path a
/// regenerate does, which is the cheapest way to publish a large transcript.
fn seeded_session(db: &Database, rows: usize) -> (SessionSummary, Vec<UiMessage>) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let messages = conversation(&session.id, rows);
    replace_messages(db, &session.id, &messages).unwrap();
    (session, messages)
}

fn measure(label: &str, run: impl FnOnce()) {
    transcripts::read_stats::reset();
    let started = std::time::Instant::now();
    run();
    let elapsed = started.elapsed();
    println!(
        "{label:<46} {:>9.2} ms   full_transcript_parses={}",
        elapsed.as_secs_f64() * 1_000.0,
        transcripts::read_stats::full_parses()
    );
}

#[test]
#[ignore = "measurement fixture: run explicitly with --ignored --nocapture"]
fn update_performance_fixture_reports_work() {
    for rows in [SHORT_ROWS, LONG_ROWS] {
        println!("\n== fixture: {rows} rows ==");
        let db = fixture_db();

        // Configure only rewrites session metadata; it used to answer by
        // materializing the whole session.
        let (session, _messages) = seeded_session(&db, rows);
        measure("session.configure", || {
            configure_session_with_thinking(
                &db,
                &session.id,
                "agent",
                Some("p1"),
                Some("m1"),
                None,
                None,
            )
            .unwrap();
        });

        // A turn that was never regenerated owns no revision history. Its
        // stamp lives in the transcript, so answering "none" still needs the
        // one durable read; what matters is that it stores nothing.
        let (session, _messages) = seeded_session(&db, rows);
        measure("session.saveActiveRevision (no revisions)", || {
            assert!(save_active_branch_revision(&db, &session.id)
                .unwrap()
                .is_none());
        });

        // The single-message delete reads the transcript once under the lock,
        // edits the row set and rewrites the file.
        let (session, messages) = seeded_session(&db, rows);
        let victim = messages[rows - 1].id.clone();
        measure("session.deleteMessages", || {
            delete_messages(&db, &session.id, &victim).unwrap();
        });

        // The regenerate cut reads the transcript, archives the discarded
        // branch and rewrites the kept prefix.
        let (session, messages) = seeded_session(&db, rows);
        let cut = messages[rows / 2].id.clone();
        measure("session.truncateFrom", || {
            truncate_from(&db, &session.id, Some(&cut), None).unwrap();
        });
    }
}

/// `session.configure` and `session.moveProject` answer with the session's own
/// index row: the same summary a full session read reports, with no transcript
/// parse behind either call.
#[test]
fn configure_and_move_answer_from_the_index_without_parsing_the_transcript() {
    let db = fixture_db();
    let (session, _messages) = seeded_session(&db, SHORT_ROWS);

    transcripts::read_stats::reset();
    let configured = configure_session_with_thinking(
        &db,
        &session.id,
        "agent",
        Some("p1"),
        Some("m1"),
        None,
        None,
    )
    .unwrap()
    .expect("a live session answers with its summary");
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "configure parsed the transcript to read an index row"
    );
    // The value the renderer receives has to stay byte-identical to the one a
    // full read hands back, or a bounded answer changes the wire payload.
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&configured).unwrap(),
        serde_json::to_value(&detail.summary).unwrap()
    );

    let target = std::env::temp_dir().join(format!("pi-perf-move-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&target).unwrap();
    transcripts::read_stats::reset();
    let MoveSessionProjectResult::Moved(moved) =
        move_session_project(&db, &session.id, &target.to_string_lossy()).unwrap()
    else {
        panic!("an idle session must move to the requested project");
    };
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "move parsed the transcript to read an index row"
    );
    assert_eq!(
        serde_json::to_value(&*moved).unwrap(),
        serde_json::to_value(session_summary(&db, &session.id).unwrap().unwrap()).unwrap()
    );

    // The not-found answer comes from the same row, so it also costs no parse.
    transcripts::read_stats::reset();
    assert!(matches!(
        move_session_project(&db, "missing-session", &target.to_string_lossy()).unwrap(),
        MoveSessionProjectResult::NotFound
    ));
    assert_eq!(transcripts::read_stats::full_parses(), 0);
}

/// A turn with no regenerate stamp answers `None` and writes no revision
/// history. The stamp lives in the transcript rather than the revision table,
/// so the one durable read cannot be skipped: a stamped root with zero stored
/// rows is a reachable state and must still be handled.
#[test]
fn a_stamp_free_revision_save_stores_nothing() {
    let db = fixture_db();
    let (session, messages) = seeded_session(&db, SHORT_ROWS);
    let revisions = |db: &Database| -> i64 {
        db.conn()
            .query_row(
                "SELECT COUNT(*) FROM message_revisions WHERE session_id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(revisions(&db), 0, "the fixture never regenerated a turn");

    transcripts::read_stats::reset();
    assert!(save_active_branch_revision(&db, &session.id)
        .unwrap()
        .is_none());
    assert_eq!(
        transcripts::read_stats::full_parses(),
        1,
        "the stamp is in the transcript, so one durable read is required"
    );
    assert_eq!(revisions(&db), 0, "a no-op answer wrote revision history");
    // Nothing changed in the transcript either: the same rows, same order.
    assert_eq!(
        without_canonical_coord(&get_session(&db, &session.id).unwrap().unwrap().messages),
        serde_json::to_value(messages).unwrap()
    );
}

/// The early no-op answer must not skip a session that does hold history:
/// with a stored family the call still reads the transcript and refreshes the
/// live branch's reference.
#[test]
fn a_stored_revision_family_is_still_read_and_archived() {
    let db = fixture_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut root = message("u1", "user", "start", "2025-05-01T00:00:00Z");
    root.revision_count = Some(1);
    root.active_revision = Some(1);
    append_message(&db, &session.id, &root, None).unwrap();
    save_message_revision(&db, &session.id, "u1", std::slice::from_ref(&root), true).unwrap();
    append_message(
        &db,
        &session.id,
        &message("a1", "assistant", "the answer", "2025-05-01T00:01:00Z"),
        None,
    )
    .unwrap();

    transcripts::read_stats::reset();
    let saved = save_active_branch_revision(&db, &session.id)
        .unwrap()
        .expect("a stamped root still archives");
    assert_eq!(
        transcripts::read_stats::full_parses(),
        1,
        "the archive is built from the durable transcript"
    );
    assert_eq!(saved.revision_count, 1);
    assert!(!saved.archived, "the family is refreshed, not extended");
}

/// Delete and regenerate cut decide against the transcript and rewrite it from
/// the same parse: one whole-file read, not one per step.
#[test]
fn delete_and_truncate_rewrite_from_one_transcript_read() {
    let db = fixture_db();
    let (session, messages) = seeded_session(&db, SHORT_ROWS);
    let victim = messages[SHORT_ROWS - 1].id.clone();
    transcripts::read_stats::reset();
    let deleted = delete_messages(&db, &session.id, &victim).unwrap();
    assert_eq!(
        transcripts::read_stats::full_parses(),
        1,
        "the delete parsed the transcript more than once"
    );
    assert_eq!(deleted.deleted_ids, vec![victim]);
    assert_eq!(deleted.kept_count, (SHORT_ROWS - 1) as i64);
    assert_eq!(
        without_canonical_coord(&get_session(&db, &session.id).unwrap().unwrap().messages),
        serde_json::to_value(messages[..SHORT_ROWS - 1].to_vec()).unwrap()
    );

    let (session, messages) = seeded_session(&db, SHORT_ROWS);
    let cut = messages[SHORT_ROWS / 2].id.clone();
    transcripts::read_stats::reset();
    let truncated = truncate_from(&db, &session.id, Some(&cut), None).unwrap();
    assert_eq!(
        transcripts::read_stats::full_parses(),
        1,
        "the cut parsed the transcript more than once"
    );
    assert_eq!(truncated.kept_count, (SHORT_ROWS / 2) as i64);
    assert_eq!(
        without_canonical_coord(&get_session(&db, &session.id).unwrap().unwrap().messages),
        serde_json::to_value(messages[..SHORT_ROWS / 2].to_vec()).unwrap()
    );
}
