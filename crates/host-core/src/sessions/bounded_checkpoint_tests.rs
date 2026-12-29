use super::*;
use serde_json::{json, Value};

fn test_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-bounded-cp-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn ts(index: usize) -> String {
    format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
}

fn msg(id: &str, index: usize, extra: Value) -> UiMessage {
    let mut value = json!({
        "id": id,
        "role": "user",
        "content": format!("content {id}"),
        "createdAt": ts(index),
    });
    if let Value::Object(fields) = extra {
        for (key, field) in fields {
            value[key] = field;
        }
    }
    serde_json::from_value(value).unwrap()
}

fn session_with_rows(db: &Database, rows: &[UiMessage]) -> SessionSummary {
    let session = create_session_with_options(
        db,
        SessionCreateOptions {
            title: Some("bounded".into()),
            agent_id: Some("agent-1".into()),
            provider_id: Some("prov-1".into()),
            model_id: Some("model-1".into()),
            project_path: Some("/work/project".into()),
            thinking_level: Some("high".into()),
            permission_mode: Some("ask".into()),
            model_selection_source: Some("user".into()),
        },
    )
    .unwrap();
    let records: Vec<MessageRecord> = rows.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    session
}

fn checkpoint(
    id: &str,
    through: &str,
    strategy: &str,
    mode: Option<&str>,
    created: usize,
) -> CompactionRecord {
    let mut details = json!({ "strategy": strategy });
    if let Some(mode) = mode {
        details["rebuildMode"] = json!(mode);
    }
    CompactionRecord {
        id: id.into(),
        summary: format!("summary {id}"),
        first_kept_message_id: None,
        through_message_id: through.into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: Some(json!({ "input": 100, "output": 20 })),
        retained_tail: None,
        details: Some(details),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: ts(created),
    }
}

fn sourced(
    db: &Database,
    session_id: &str,
    mut record: CompactionRecord,
    base: Option<&str>,
) -> CompactionRecord {
    let live = TranscriptPreimage::read(db, session_id)
        .unwrap()
        .live_records(db, session_id)
        .unwrap();
    let through = record.through_message_id.clone();
    record.source = Some(transcripts::CompactionSource {
        through_message_id: through.clone(),
        prefix_digest: transcripts::prefix_digest(&live, &through)
            .unwrap()
            .unwrap(),
        base_checkpoint_id: base.map(str::to_owned),
    });
    record
}

fn active_id(detail: &SessionDetail) -> Option<String> {
    detail.compaction.as_ref().map(|record| record.id.clone())
}

fn assert_bounded_matches_unbounded(db: &Database, session_id: &str, expected: &str) {
    let full = get_session_with_options(db, session_id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    let bounded = get_session_with_options(
        db,
        session_id,
        SessionReadOptions {
            message_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(bounded.messages.len(), 1, "the admission read is one row");
    assert_eq!(
        active_id(&full).as_deref(),
        Some(expected),
        "unbounded active"
    );
    assert_eq!(
        active_id(&bounded).as_deref(),
        Some(expected),
        "bounded one-row tail must saturate the installed checkpoint"
    );
    assert_eq!(
        serde_json::to_value(&bounded.compaction).unwrap(),
        serde_json::to_value(&full.compaction).unwrap(),
        "bounded checkpoint identity and payload match the unbounded read"
    );
    // The launch resolver reads only summary fields; they are identical.
    assert_eq!(bounded.summary.id, full.summary.id);
    assert_eq!(bounded.summary.provider_id, full.summary.provider_id);
    assert_eq!(bounded.summary.model_id, full.summary.model_id);
    assert_eq!(bounded.summary.project_path, full.summary.project_path);
    assert_eq!(bounded.summary.agent_id, full.summary.agent_id);
    assert_eq!(bounded.summary.mode, full.summary.mode);
    assert_eq!(bounded.summary.thinking_level, full.summary.thinking_level);
    assert_eq!(
        bounded.summary.permission_mode,
        full.summary.permission_mode
    );
    assert_eq!(
        bounded.summary.model_selection_source,
        full.summary.model_selection_source
    );
}

#[test]
fn bounded_tail_matches_unbounded_for_source_checkpoint_after_last_row() {
    let db = test_db();
    let rows = vec![
        msg("u1", 0, json!({})),
        msg("u2", 1, json!({})),
        msg("u3", 2, json!({})),
    ];
    let session = session_with_rows(&db, &rows);
    let record = sourced(
        &db,
        &session.id,
        checkpoint("cp-source", "u3", "task_flow", Some("message_flow"), 8),
        None,
    );
    append_compaction(&db, &session.id, &record).unwrap();
    assert_bounded_matches_unbounded(&db, &session.id, "cp-source");
}

#[test]
fn bounded_tail_matches_unbounded_for_source_checkpoint_before_tail() {
    let db = test_db();
    let rows = vec![
        msg("u1", 0, json!({})),
        msg("u2", 1, json!({})),
        msg("u3", 2, json!({})),
    ];
    let session = session_with_rows(&db, &rows);
    let record = sourced(
        &db,
        &session.id,
        checkpoint("cp-early", "u1", "task_flow", Some("task_flow"), 8),
        None,
    );
    append_compaction(&db, &session.id, &record).unwrap();
    assert_bounded_matches_unbounded(&db, &session.id, "cp-early");
}

#[test]
fn bounded_tail_matches_unbounded_for_legacy_checkpoint_after_last_row() {
    // A raw-filed legacy source-less checkpoint saturates nothing: the
    // unbounded oracle quarantines it and the bounded tail agrees
    // (both serve no active checkpoint), with the raw page intact.
    let db = test_db();
    let rows = vec![msg("u1", 0, json!({})), msg("u2", 1, json!({}))];
    let session = session_with_rows(&db, &rows);
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &checkpoint("cp-legacy", "u2", "task_flow", None, 8),
    )
    .unwrap();
    let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert!(full.compactions.is_empty() && full.compaction.is_none());
    assert_eq!(full.messages.len(), 2);
    let bounded = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert!(bounded.compactions.is_empty() && bounded.compaction.is_none());
    assert_eq!(bounded.messages.len(), 1);
    assert_eq!(
        transcripts::read_compactions(db.data_dir(), &session.id)
            .unwrap()
            .len(),
        1,
        "raw legacy line remains on disk until an explicit mutation"
    );
}

#[test]
fn bounded_tail_matches_unbounded_for_anchored_logical_checkpoint() {
    let db = test_db();
    let rows = vec![
        msg("u1", 0, json!({ "announceOrder": 1 })),
        msg("a2", 1, json!({ "announceOrder": 2, "contextAnchor": 1 })),
        msg("u3", 2, json!({ "announceOrder": 3 })),
    ];
    let session = session_with_rows(&db, &rows);
    let mut record = sourced(
        &db,
        &session.id,
        checkpoint("cp-anchored", "a2", "task_flow", Some("task_flow"), 8),
        None,
    );
    record.logical_through_message_id = Some("a2".into());
    append_compaction(&db, &session.id, &record).unwrap();
    assert_bounded_matches_unbounded(&db, &session.id, "cp-anchored");
}

#[test]
fn bounded_tail_matches_unbounded_for_rebuild_then_undo_chain() {
    let db = test_db();
    let rows = vec![msg("u1", 0, json!({})), msg("u2", 1, json!({}))];
    let session = session_with_rows(&db, &rows);
    let rebuild = sourced(
        &db,
        &session.id,
        checkpoint("cp-rebuild", "u2", "task_flow", Some("task_flow"), 8),
        None,
    );
    append_compaction(&db, &session.id, &rebuild).unwrap();
    let undo = sourced(
        &db,
        &session.id,
        checkpoint("cp-undo", "u2", "context_restore", None, 9),
        Some("cp-rebuild"),
    );
    append_compaction(&db, &session.id, &undo).unwrap();
    assert_bounded_matches_unbounded(&db, &session.id, "cp-undo");
}

#[test]
fn bounded_tail_matches_unbounded_when_newest_source_checkpoint_went_stale() {
    let db = test_db();
    let rows = vec![msg("u1", 0, json!({})), msg("u2", 1, json!({}))];
    let session = session_with_rows(&db, &rows);
    let valid = sourced(
        &db,
        &session.id,
        checkpoint("cp-valid", "u2", "task_flow", Some("task_flow"), 8),
        None,
    );
    append_compaction(&db, &session.id, &valid).unwrap();

    let mut provisional = msg("a3", 2, json!({}));
    provisional.role = "assistant".into();
    provisional.status = Some("streaming".into());
    append_message(&db, &session.id, &provisional, None).unwrap();
    let stale = sourced(
        &db,
        &session.id,
        checkpoint("cp-stale", "a3", "task_flow", Some("task_flow"), 9),
        Some("cp-valid"),
    );
    append_compaction(&db, &session.id, &stale).unwrap();

    append_message(&db, &session.id, &msg("u4", 3, json!({})), None).unwrap();
    let mut settled = msg("a3", 2, json!({}));
    settled.role = "assistant".into();
    settled.status = Some("complete".into());
    settled.content = "settled body".into();
    append_message(&db, &session.id, &settled, None).unwrap();

    assert_bounded_matches_unbounded(&db, &session.id, "cp-valid");
}
