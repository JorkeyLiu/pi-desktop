//! Integration coverage for the shared single-pass prefix digest, the
//! layout-proven context-state skip, and the bounded-compaction memo:
//! the observable answers (served checkpoint chain, context-state
//! checkpoint, append acceptance) must match the pre-integration reads,
//! while the repeated work (whole-file parses) is spent at most once.
//! Synthetic fixtures only; no real session is read.

use super::*;
use serde_json::json;
use std::io::Write as _;

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn msg(id: &str, content: &str, ts: &str) -> UiMessage {
    let mut message: UiMessage = serde_json::from_value(json!({
        "id": id,
        "role": "user",
        "content": content,
        "createdAt": ts,
    }))
    .unwrap();
    message.role = "user".into();
    message
}

fn checkpoint(id: &str, first: &str, through: &str) -> CompactionRecord {
    CompactionRecord {
        id: id.into(),
        summary: format!("summary {id}"),
        first_kept_message_id: Some(first.into()),
        through_message_id: through.into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: None,
        retained_tail: None,
        details: Some(json!({ "strategy": "task_flow" })),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: "2026-01-01T00:00:09Z".into(),
    }
}

/// Append each row through the real message path.
fn append_rows(db: &Database, session_id: &str, rows: &[(&str, &str)]) {
    for (index, (id, content)) in rows.iter().enumerate() {
        append_message(
            db,
            session_id,
            &msg(id, content, &format!("2026-01-01T00:00:{index:02}Z")),
            None,
        )
        .unwrap();
    }
}

fn append_raw(db: &Database, session_id: &str, text: &str) {
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)
        .unwrap();
    file.write_all(text.as_bytes()).unwrap();
    file.sync_all().unwrap();
}

/// Replace one same-length byte span in the transcript file (a tampered
/// covered row: identity, order, and file length all stay put).
fn tamper_same_length(db: &Database, session_id: &str, from: &[u8], to: &[u8]) {
    assert_eq!(from.len(), to.len());
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let mut bytes = std::fs::read(&path).unwrap();
    let at = bytes
        .windows(from.len())
        .position(|window| window == from)
        .expect("tamper target present in transcript");
    bytes[at..at + to.len()].copy_from_slice(to);
    std::fs::write(&path, &bytes).unwrap();
}

fn bounded_tail(db: &Database, session_id: &str) -> SessionDetail {
    get_session_with_options(
        db,
        session_id,
        SessionReadOptions {
            message_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap()
}

fn served_ids(detail: &SessionDetail) -> Vec<&str> {
    detail
        .compactions
        .iter()
        .map(|record| record.id.as_str())
        .collect()
}

/// Seed a source-bearing checkpoint through the real capture + append path:
/// rows, a snapshot phrased at its tail, then a checkpoint filed against it,
/// then any rows that follow the boundary.
fn seeded_source_checkpoint(
    db: &Database,
    prefix: &str,
    checkpoint_id: &str,
) -> (String, Vec<CompactionRecord>) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let rows = [
        (format!("{prefix}-u1"), "alpha-one"),
        (format!("{prefix}-u2"), "bravo-two"),
    ];
    append_rows(
        db,
        &session.id,
        &rows
            .iter()
            .map(|(id, content)| (id.as_str(), *content))
            .collect::<Vec<_>>(),
    );
    let snapshot = compaction_source_snapshot(db, &session.id)
        .unwrap()
        .unwrap();
    let source = snapshot.source.expect("a populated line has a boundary");
    let mut filed = checkpoint(checkpoint_id, &rows[0].0, &rows[1].0);
    filed.source = Some(source);
    append_compaction(db, &session.id, &filed).unwrap();
    append_rows(
        db,
        &session.id,
        &[(format!("{prefix}-u3").as_str(), "charlie-three")],
    );
    (session.id, vec![filed])
}

#[test]
fn warm_bounded_window_second_read_avoids_the_full_parse() {
    let db = test_db();
    let (session_id, filed) = seeded_source_checkpoint(&db, "warm", "warm-cp");

    // Cold read: the whole chain is parsed and verified once.
    let cold = bounded_tail(&db, &session_id);
    assert_eq!(served_ids(&cold), vec![filed[0].id.as_str()]);
    assert_eq!(
        cold.compaction.as_ref().unwrap().id,
        filed[0].id,
        "the bounded tail serves the validated source checkpoint"
    );

    // Warm reopen of the same page: same answer, no second full parse.
    transcripts::read_stats::reset();
    let warm = bounded_tail(&db, &session_id);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "warm bounded read re-parsed the whole transcript"
    );
    assert_eq!(
        serde_json::to_value(&warm.compactions).unwrap(),
        serde_json::to_value(&cold.compactions).unwrap(),
        "warm and cold bounded projections diverged"
    );
}

#[test]
fn tampered_covered_row_recomputes_and_drops_the_stale_checkpoint() {
    let db = test_db();
    let (session_id, filed) = seeded_source_checkpoint(&db, "tamper", "tamper-cp");

    let cold = bounded_tail(&db, &session_id);
    assert_eq!(served_ids(&cold), vec![filed[0].id.as_str()]);

    // Same length, same ids, same order: only the digest key can tell.
    tamper_same_length(&db, &session_id, b"alpha-one", b"Alpha-one");

    transcripts::read_stats::reset();
    let after = bounded_tail(&db, &session_id);
    // Not-from-memo evidence: answering from the memo would serve the
    // pre-tamper result with zero validating reads. The recomputation
    // re-reads the parent rows through the layout index (lines parsed
    // >= 1); a sequential full parse is one way to recompute, no longer
    // the only way, so the count asserts validating work, not its shape.
    assert!(
        transcripts::read_stats::lines_parsed() >= 1 || transcripts::read_stats::full_parses() >= 1,
        "tampered file was answered from the memo instead of recomputing"
    );
    assert!(
        !served_ids(&after).contains(&filed[0].id.as_str()),
        "stale checkpoint survived a same-length covered-row tamper"
    );
}

#[test]
fn chained_source_checkpoints_resolve_and_fall_together() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("chain-u1", "alpha-one"), ("chain-u2", "bravo-two")],
    );
    let first_source = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    let mut first = checkpoint("chain-cp1", "chain-u1", "chain-u2");
    first.source = Some(first_source);
    append_compaction(&db, &session.id, &first).unwrap();

    append_rows(&db, &session.id, &[("chain-u3", "charlie-three")]);
    let second_source = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    assert_eq!(
        second_source.base_checkpoint_id.as_deref(),
        Some("chain-cp1"),
        "the tail snapshot names the checkpoint in force at its boundary"
    );
    let mut second = checkpoint("chain-cp2", "chain-u1", "chain-u3");
    second.source = Some(second_source);
    append_compaction(&db, &session.id, &second).unwrap();

    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(served_ids(&served), vec!["chain-cp1", "chain-cp2"]);

    // One tampered covered row invalidates the first prefix, and with its
    // base gone the second falls too — both were resolved in the one pass.
    tamper_same_length(&db, &session.id, b"alpha-one", b"Alpha-one");
    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert!(
        served.compactions.is_empty(),
        "tampered chain still projected: {:?}",
        served_ids(&served)
    );
    let snapshot = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.source.unwrap().base_checkpoint_id, None);
}

#[test]
fn verify_rejects_a_candidate_whose_captured_prefix_was_tampered() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("cand-u1", "alpha-one"), ("cand-u2", "bravo-two")],
    );
    let source = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    tamper_same_length(&db, &session.id, b"alpha-one", b"Alpha-one");

    let mut candidate = checkpoint("cand-cp", "cand-u1", "cand-u2");
    candidate.source = Some(source);
    let error = append_compaction(&db, &session.id, &candidate).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("transcript prefix this checkpoint covers changed"),
        "unexpected refusal: {error}"
    );
}

#[test]
fn context_state_without_compactions_skips_the_full_parse() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("ncp-u1", "one"), ("ncp-u2", "two"), ("ncp-u3", "three")],
    );

    transcripts::read_stats::reset();
    let state = session_context_state(&db, &session.id).unwrap().unwrap();
    assert!(state.checkpoint.is_none());
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "context state parsed the whole transcript to prove no checkpoint"
    );

    // A legacy checkpoint is not layout-invisible: the main-projection
    // validating read runs (indexed line reads, no whole-file full parse)
    // and serves it, exactly as the uncapped read does.
    let legacy = checkpoint("ncp-legacy", "ncp-u1", "ncp-u2");
    append_compaction(&db, &session.id, &legacy).unwrap();
    transcripts::read_stats::reset();
    let state = session_context_state(&db, &session.id).unwrap().unwrap();
    assert_eq!(state.checkpoint.as_ref().unwrap().id, "ncp-legacy");
    assert!(
        transcripts::read_stats::lines_parsed() >= 1,
        "legacy checkpoint answered without the validating main-projection read"
    );
}

#[test]
fn context_state_torn_or_malformed_compaction_cannot_give_false_absence() {
    let db = test_db();

    // A torn final compaction line (no newline) is excluded by the layout
    // but included by the sequential reader; the exact-length guard must
    // keep the skip from answering `None` here.
    let torn_session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &torn_session.id,
        &[("torn-u1", "one"), ("torn-u2", "two")],
    );
    let torn_line = json!({
        "type": "compaction",
        "id": "torn-cp",
        "summary": "torn summary",
        "firstKeptMessageId": "torn-u1",
        "throughMessageId": "torn-u2",
        "tokensBefore": 1,
        "details": { "strategy": "task_flow" },
        "createdAt": "2026-01-01T00:00:09Z",
    })
    .to_string();
    append_raw(&db, &torn_session.id, &torn_line);
    transcripts::read_stats::reset();
    let state = session_context_state(&db, &torn_session.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        state.checkpoint.as_ref().unwrap().id,
        "torn-cp",
        "torn compaction tail was reported as no checkpoint"
    );
    assert!(transcripts::read_stats::full_parses() >= 1);
    // A complete but malformed compaction line still occupies a layout
    // compaction offset, so the skip cannot fire; the validating
    // main-projection read skips the line and the answer stays `None`.
    let bad_session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &bad_session.id,
        &[("bad-u1", "one"), ("bad-u2", "two")],
    );
    append_raw(
        &db,
        &bad_session.id,
        "{\"type\":\"compaction\",\"id\":\"bad\"}\n",
    );
    transcripts::read_stats::reset();
    let state = session_context_state(&db, &bad_session.id)
        .unwrap()
        .unwrap();
    assert!(state.checkpoint.is_none());
    assert!(
        transcripts::read_stats::lines_parsed() >= 1 || transcripts::read_stats::full_parses() >= 1,
        "malformed compaction line was answered from the layout skip"
    );
}
