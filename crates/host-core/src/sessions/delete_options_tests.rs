//! Regression, parity, and work-budget tests for `delete_message_options`.
//!
//! The options answer is a read-only menu probe: for a valid anchor it must
//! not parse, clone, and hydrate the whole transcript. These tests pin the
//! observable answer (scopes, revision counts, error strings) against the
//! retained full-hydration oracle (`delete_message_options_full`) and the
//! work actually spent (whole-file parse count from
//! `transcripts::read_stats`, light line count from the fast
//! projection). Synthetic fixtures only; no real session is read.

use super::*;
use serde_json::json;
use std::io::Write as _;

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn msg(id: &str, role: &str, content: &str, ts: &str) -> UiMessage {
    let mut message: UiMessage = serde_json::from_value(json!({
        "id": id,
        "role": role,
        "content": content,
        "createdAt": ts,
    }))
    .unwrap();
    message.role = role.into();
    message
}

/// The public (fast) answer must equal the full-hydration oracle exactly:
/// same scopes/revision stamps on success, same error string on refusal.
fn assert_parity(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<DeleteMessageOptionsResult, String> {
    let fast = delete_message_options(db, session_id, message_id);
    let full = delete_message_options_full(db, session_id, message_id);
    match (fast, full) {
        (Ok(fast), Ok(full)) => {
            assert_eq!(
                serde_json::to_value(&fast).unwrap(),
                serde_json::to_value(&full).unwrap(),
                "public/fast and full-hydration answers diverged for {message_id}"
            );
            Ok(fast)
        }
        (Err(fast), Err(full)) => {
            assert_eq!(
                fast.to_string(),
                full.to_string(),
                "error strings diverged for {message_id}"
            );
            Err(fast.to_string())
        }
        (fast, full) => {
            panic!("fast/full outcome kinds diverged for {message_id}: fast={fast:?} full={full:?}")
        }
    }
}

/// Seed `turns` two-row turns whose bodies are `body_bytes` of filler, via
/// the rewrite path (one publish, no per-row fsync churn).
fn seeded_turns(db: &Database, turns: usize, body_bytes: usize) -> String {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let filler = "x".repeat(body_bytes);
    let mut messages = Vec::new();
    for turn in 0..turns {
        messages.push(msg(
            &format!("u{turn}"),
            "user",
            &filler,
            &format!("2026-01-01T00:{:02}:00Z", turn % 60),
        ));
        messages.push(msg(
            &format!("a{turn}"),
            "assistant",
            &filler,
            &format!("2026-01-01T00:{:02}:30Z", turn % 60),
        ));
    }
    replace_messages(db, &session.id, &messages).unwrap();
    session.id
}

fn append_raw_lines(db: &Database, session_id: &str, text: &str) {
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)
        .unwrap();
    file.write_all(text.as_bytes()).unwrap();
    file.sync_all().unwrap();
}

fn raw_message_line(id: &str, role: &str, meta: Value, text: &str) -> String {
    format!(
        "{}\n",
        json!({
            "type": "message",
            "id": id,
            "role": role,
            "blocks": [{ "type": "text", "text": text }],
            "meta": meta,
            "createdAt": "2026-01-01T00:00:09Z",
        })
    )
}

#[test]
fn delete_options_for_an_early_anchor_does_not_parse_the_whole_transcript() {
    let db = test_db();
    let session_id = seeded_turns(&db, 200, 8 * 1024);

    transcripts::read_stats::reset();
    let options = delete_message_options(&db, &session_id, "u0").unwrap();
    assert_eq!(
        options.scopes,
        vec!["turn".to_string(), "after".to_string()]
    );
    assert_eq!(options.revision_count, 1);
    assert_eq!(options.active_revision, 1);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "delete_message_options parsed the whole transcript for an early anchor"
    );
    // Work budget: the single light pass runs to EOF, so every row is
    // light-decoded (blocks skipped, never materialized) even though the
    // boundary is the third row.
    assert_eq!(super::delete_options::light_lines_parsed(), 400);
}

#[test]
fn delete_options_for_a_late_anchor_streams_light_rows_without_a_full_parse() {
    let db = test_db();
    let session_id = seeded_turns(&db, 200, 8 * 1024);

    transcripts::read_stats::reset();
    let options = delete_message_options(&db, &session_id, "u199").unwrap();
    assert_eq!(options.scopes, vec!["turn".to_string()]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    // A late anchor cannot be reached without walking its prefix, but every
    // row on the way is decoded light (blocks skipped), never hydrated.
    assert_eq!(super::delete_options::light_lines_parsed(), 400);
}

#[test]
fn scopes_and_anchor_errors_match_the_full_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut nested = msg("n1", "user", "nested", "2026-01-01T00:00:02Z");
    nested.parent_tool_call_id = Some("call-1".into());
    let mut nested2 = msg("n2", "user", "nested2", "2026-01-01T00:00:03Z");
    nested2.nested_parent_tool_call_id = Some("call-1".into());
    let mut steering = msg("st1", "user", "steer", "2026-01-01T00:00:04Z");
    steering.steering = Some(true);
    for row in [
        msg("u1", "user", "one", "2026-01-01T00:00:00Z"),
        msg("t1", "tool", "trace", "2026-01-01T00:00:01Z"),
        nested,
        nested2,
        steering,
        msg("s1", "system", "sys", "2026-01-01T00:00:05Z"),
        msg("a1", "assistant", "ans", "2026-01-01T00:00:06Z"),
    ] {
        append_message(&db, &session.id, &row, None).unwrap();
    }
    // Nested/steering/system rows inside the only turn offer no "after".
    assert_eq!(
        assert_parity(&db, &session.id, "u1").unwrap().scopes,
        vec!["turn"]
    );
    for row in [
        msg("u2", "user", "two", "2026-01-01T00:00:07Z"),
        msg("a2", "assistant", "ans2", "2026-01-01T00:00:08Z"),
    ] {
        append_message(&db, &session.id, &row, None).unwrap();
    }
    assert_eq!(
        assert_parity(&db, &session.id, "u1").unwrap().scopes,
        vec!["turn", "after"]
    );
    assert_eq!(
        assert_parity(&db, &session.id, "u2").unwrap().scopes,
        vec!["turn"]
    );
    for (id, code) in [
        (
            "a1",
            "INVALID_PARAMS: messageId must reference a user message",
        ),
        (
            "n1",
            "INVALID_PARAMS: messageId must reference a top-level user message",
        ),
        (
            "n2",
            "INVALID_PARAMS: messageId must reference a top-level user message",
        ),
        (
            "st1",
            "INVALID_PARAMS: messageId must reference an independent user message",
        ),
        ("gone", "NOT_FOUND: messageId is not in this session"),
    ] {
        assert_eq!(
            assert_parity(&db, &session.id, id).unwrap_err(),
            code,
            "{id}"
        );
    }
    assert_eq!(
        assert_parity(&db, &session.id, "  ").unwrap_err(),
        "INVALID_PARAMS: messageId required"
    );
    assert_eq!(
        assert_parity(&db, "missing-session", "u1").unwrap_err(),
        "NOT_FOUND: session not found"
    );
}

#[test]
fn steering_boundary_follows_reliable_turn_ownership() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Same-turn steering stays inside the anchor turn: no "after".
    let same = begin_turn(&db, &session.id, None, None).unwrap();
    let mut steer_same = msg("steer-same", "user", "s", "2026-01-01T00:00:02Z");
    steer_same.steering = Some(true);
    for row in [
        msg("u1", "user", "one", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "a", "2026-01-01T00:00:01Z"),
        steer_same,
        msg("a1b", "assistant", "ab", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session.id, &row, Some(&same)).unwrap();
    }
    end_turn(&db, &same, "completed", None, None, false).unwrap();
    transcripts::read_stats::reset();
    let only_turn = delete_message_options(&db, &session.id, "u1").unwrap();
    assert_eq!(only_turn.scopes, vec!["turn"]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_parity(&db, &session.id, "u1").unwrap();

    // Steering owned by a different (aborted) turn is the boundary.
    let session2 = create_session(&db, None, None, None, None, None).unwrap();
    let retained = begin_turn(&db, &session2.id, None, None).unwrap();
    for row in [
        msg("v1", "user", "one", "2026-01-01T00:00:00Z"),
        msg("va1", "assistant", "a", "2026-01-01T00:00:01Z"),
        msg("v2", "user", "two", "2026-01-01T00:00:02Z"),
        msg("va2", "assistant", "a2", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session2.id, &row, Some(&retained)).unwrap();
    }
    end_turn(&db, &retained, "completed", None, None, false).unwrap();
    let aborted = begin_turn(&db, &session2.id, None, None).unwrap();
    let mut steer_other = msg("steer-other", "user", "s", "2026-01-01T00:00:04Z");
    steer_other.steering = Some(true);
    append_message(&db, &session2.id, &steer_other, Some(&aborted)).unwrap();
    append_message(
        &db,
        &session2.id,
        &msg("va3", "assistant", "a3", "2026-01-01T00:00:05Z"),
        Some(&aborted),
    )
    .unwrap();
    end_turn(&db, &aborted, "aborted", Some("TURN_ABORTED"), None, false).unwrap();
    transcripts::read_stats::reset();
    let with_after = delete_message_options(&db, &session2.id, "v2").unwrap();
    assert_eq!(with_after.scopes, vec!["turn", "after"]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_parity(&db, &session2.id, "v2").unwrap();
}

#[test]
fn protected_and_running_anchors_match_the_full_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u-before", "user", "before", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_raw_lines(
        &db,
        &session.id,
        &raw_message_line(
            "u-protected",
            "user",
            json!({ "sessionMessage": { "from": "agent-1" } }),
            "x",
        ),
    );
    assert_eq!(
        assert_parity(&db, &session.id, "u-protected").unwrap_err(),
        "PERMISSION_DENIED: session messages cannot be deleted"
    );

    let running = begin_turn(&db, &session.id, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u-running", "user", "x", "2026-01-01T00:00:01Z"),
        Some(&running),
    )
    .unwrap();
    assert_eq!(
        assert_parity(&db, &session.id, "u-running").unwrap_err(),
        "CONFLICT: cannot delete messages owned by a running turn"
    );
}

#[test]
fn revision_family_and_ambiguous_resolution_match_the_full_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let branch = |answer_id: &str| {
        let mut root = msg("v1", "user", "redo", "2026-01-01T00:00:01Z");
        root.revision_root_id = Some("v1".into());
        vec![
            root,
            msg(answer_id, "assistant", "ans", "2026-01-01T00:00:01Z"),
        ]
    };
    let b1 = branch("va1");
    let b2 = branch("va2");
    save_message_revision(&db, &session.id, "v1", &b1, false).unwrap();
    save_message_revision(&db, &session.id, "v1", &b2, true).unwrap();
    let mut live = b2[0].clone();
    live.revision_count = Some(2);
    live.active_revision = Some(2);
    append_message(&db, &session.id, &live, None).unwrap();
    append_message(&db, &session.id, &b2[1], None).unwrap();
    transcripts::read_stats::reset();
    let multi = delete_message_options(&db, &session.id, "v1").unwrap();
    assert_eq!(multi.scopes, vec!["revision", "turn"]);
    assert_eq!((multi.revision_count, multi.active_revision), (2, 2));
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_parity(&db, &session.id, "v1").unwrap();

    // No stamp and two DB-active variants: resolution is a conflict.
    let session2 = create_session(&db, None, None, None, None, None).unwrap();
    let c1 = branch("wa1");
    let c2 = branch("wa2");
    save_message_revision(&db, &session2.id, "v1", &c1, false).unwrap();
    save_message_revision(&db, &session2.id, "v1", &c2, true).unwrap();
    db.conn()
        .execute(
            "UPDATE message_revisions SET is_active = 1 WHERE session_id = ?1",
            params![session2.id],
        )
        .unwrap();
    append_raw_lines(
        &db,
        &session2.id,
        &format!(
            "{{\"type\":\"session\",\"id\":\"{}\",\"createdAt\":\"2026-01-01T00:00:00Z\"}}\n",
            session2.id
        ),
    );
    append_raw_lines(
        &db,
        &session2.id,
        &raw_message_line("v1", "user", json!({ "revisionRootId": "v1" }), "redo"),
    );
    append_message(&db, &session2.id, &c2[1], None).unwrap();
    assert_eq!(
        assert_parity(&db, &session2.id, "v1").unwrap_err(),
        "CONFLICT: current revision cannot be resolved for this message"
    );
}

#[test]
fn duplicate_ids_keep_last_content_at_the_first_slot() {
    let db = test_db();
    // Newest anchor content wins: first u-dup is valid, its duplicate is a
    // steering row, so the anchor refusal follows the newest content.
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u-dup", "user", "first", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a-dup", "assistant", "a", "2026-01-01T00:00:01Z"),
        None,
    )
    .unwrap();
    append_raw_lines(
        &db,
        &session.id,
        &raw_message_line("u-dup", "user", json!({ "steering": true }), "second"),
    );
    assert_eq!(
        assert_parity(&db, &session.id, "u-dup").unwrap_err(),
        "INVALID_PARAMS: messageId must reference an independent user message"
    );

    // A duplicate of a pre-anchor row after the anchor does not become a
    // boundary candidate: its slot stays before the anchor.
    let session2 = create_session(&db, None, None, None, None, None).unwrap();
    for row in [
        msg("p1", "user", "pre", "2026-01-01T00:00:00Z"),
        msg("u1", "user", "anchor", "2026-01-01T00:00:01Z"),
        msg("a1", "assistant", "a", "2026-01-01T00:00:02Z"),
    ] {
        append_message(&db, &session2.id, &row, None).unwrap();
    }
    append_raw_lines(
        &db,
        &session2.id,
        &raw_message_line("p1", "user", json!(null), "pre-again"),
    );
    for row in [
        msg("u2", "user", "next", "2026-01-01T00:00:04Z"),
        msg("a2", "assistant", "a2", "2026-01-01T00:00:05Z"),
    ] {
        append_message(&db, &session2.id, &row, None).unwrap();
    }
    assert_eq!(
        assert_parity(&db, &session2.id, "u1").unwrap().scopes,
        vec!["turn", "after"]
    );

    // A duplicate of a window row after the boundary reopens the answer
    // (here it turns the anchor itself into an assistant row): the early
    // exit must fall back rather than answer from the first contents.
    let session3 = create_session(&db, None, None, None, None, None).unwrap();
    for row in [
        msg("w1", "user", "anchor", "2026-01-01T00:00:00Z"),
        msg("wa1", "assistant", "a", "2026-01-01T00:00:01Z"),
        msg("w2", "user", "next", "2026-01-01T00:00:02Z"),
        msg("wa2", "assistant", "a2", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session3.id, &row, None).unwrap();
    }
    // `append_message` refuses a second row for an indexed id, so the
    // duplicate window row is written raw, as a legacy file could hold it.
    append_raw_lines(
        &db,
        &session3.id,
        &raw_message_line("w1", "assistant", json!(null), "replaced"),
    );
    assert_eq!(
        assert_parity(&db, &session3.id, "w1").unwrap_err(),
        "INVALID_PARAMS: messageId must reference a user message"
    );
}

#[test]
fn later_duplicate_with_escaped_slash_id_after_boundary_matches_full_oracle() {
    let db = test_db();
    // The duplicate arrives after a provisional boundary and its id is
    // JSON-escaped (`a\/b`); a byte scan for the verbatim id `a/b` misses
    // it, but the full reader decodes it onto the anchor slot.
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for row in [
        msg("a/b", "user", "anchor", "2026-01-01T00:00:00Z"),
        msg("esc-a1", "assistant", "a", "2026-01-01T00:00:01Z"),
        msg("esc-u2", "user", "next", "2026-01-01T00:00:02Z"),
        msg("esc-a2", "assistant", "a2", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session.id, &row, None).unwrap();
    }
    append_raw_lines(
        &db,
        &session.id,
        "{\"type\":\"message\",\"id\":\"a\\/b\",\"role\":\"assistant\",\"blocks\":[{\"type\":\"text\",\"text\":\"replaced\"}],\"createdAt\":\"2026-01-01T00:00:09Z\"}\n",
    );
    assert_eq!(
        assert_parity(&db, &session.id, "a/b").unwrap_err(),
        "INVALID_PARAMS: messageId must reference a user message"
    );

    // Same miss with whitespace around the id key/colon and an escaped
    // slash in the value.
    let session2 = create_session(&db, None, None, None, None, None).unwrap();
    for row in [
        msg("esc/ws", "user", "anchor", "2026-01-01T00:00:00Z"),
        msg("ws-a1", "assistant", "a", "2026-01-01T00:00:01Z"),
        msg("ws-u2", "user", "next", "2026-01-01T00:00:02Z"),
        msg("ws-a2", "assistant", "a2", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session2.id, &row, None).unwrap();
    }
    append_raw_lines(
        &db,
        &session2.id,
        "{ \"type\" : \"message\" , \"id\" :  \"esc\\/ws\" , \"role\" : \"assistant\" , \"blocks\" : [{\"type\":\"text\",\"text\":\"replaced\"}] , \"createdAt\" : \"2026-01-01T00:00:09Z\" }\n",
    );
    assert_eq!(
        assert_parity(&db, &session2.id, "esc/ws").unwrap_err(),
        "INVALID_PARAMS: messageId must reference a user message"
    );
}

#[test]
fn malformed_lines_match_the_full_oracle() {
    let db = test_db();
    // A message line missing required fields is skipped by the full reader;
    // the light decode rejects it and falls back to that same skipping.
    let s1 = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &s1.id,
        &msg("u1", "user", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_raw_lines(
        &db,
        &s1.id,
        "{\"type\":\"message\",\"id\":\"bad1\",\"role\":\"user\"}\n",
    );
    append_message(
        &db,
        &s1.id,
        &msg("u2", "user", "two", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();
    assert_eq!(
        assert_parity(&db, &s1.id, "u1").unwrap().scopes,
        vec!["turn", "after"]
    );

    // Garbage and unknown-kind lines are invisible to both readers, and the
    // layout stream simply never offsets to them.
    // Message ids are globally unique, so every session here needs its own.
    let s2 = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &s2.id,
        &msg("g-u1", "user", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &s2.id,
        &msg("g-u2", "user", "two", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();
    append_raw_lines(
        &db,
        &s2.id,
        "not json at all\n{\"type\":\"mystery\",\"id\":\"q1\"}\n",
    );
    transcripts::read_stats::reset();
    let got = delete_message_options(&db, &s2.id, "g-u1").unwrap();
    assert_eq!(got.scopes, vec!["turn", "after"]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_parity(&db, &s2.id, "g-u1").unwrap();

    // Non-boolean steering reads as absent in `record_to_ui`, so the raw
    // candidate is an independent boundary in both projections.
    let s3 = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &s3.id,
        &msg("h-u1", "user", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_raw_lines(
        &db,
        &s3.id,
        &raw_message_line("h-u9", "user", json!({"steering": "yes"}), "nine"),
    );
    assert_eq!(
        assert_parity(&db, &s3.id, "h-u1").unwrap().scopes,
        vec!["turn", "after"]
    );

    // `sessionMessage: null` still counts as present for the full reader.
    let s4 = create_session(&db, None, None, None, None, None).unwrap();
    append_raw_lines(
        &db,
        &s4.id,
        &raw_message_line("u-null", "user", json!({"sessionMessage": null}), "x"),
    );
    assert_eq!(
        assert_parity(&db, &s4.id, "u-null").unwrap_err(),
        "PERMISSION_DENIED: session messages cannot be deleted"
    );

    // A torn final line (no newline) is excluded by the layout but included
    // by the sequential full reader; the fast path must fall back and agree.
    let s5 = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &s5.id,
        &msg("t-u1", "user", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &s5.id,
        &msg("t-a1", "assistant", "a", "2026-01-01T00:00:01Z"),
        None,
    )
    .unwrap();
    let torn = raw_message_line("t-torn", "user", json!(null), "torn");
    append_raw_lines(&db, &s5.id, torn.trim_end_matches('\n'));
    assert_eq!(
        assert_parity(&db, &s5.id, "t-u1").unwrap().scopes,
        vec!["turn", "after"]
    );
}

#[test]
fn compaction_lines_do_not_change_the_scopes() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for row in [
        msg("u1", "user", "one", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "a", "2026-01-01T00:00:01Z"),
        msg("u2", "user", "two", "2026-01-01T00:00:02Z"),
        msg("a2", "assistant", "a2", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session.id, &row, None).unwrap();
    }
    let record: CompactionRecord = serde_json::from_value(json!({
        "id": "c1",
        "summary": "checkpoint summary",
        "throughMessageId": "a1",
        "tokensBefore": 10,
        "createdAt": "2026-01-01T00:00:04Z",
    }))
    .unwrap();
    transcripts::append_compaction(db.data_dir(), &session.id, "2026-01-01T00:00:00Z", &record)
        .unwrap();
    transcripts::read_stats::reset();
    let got = delete_message_options(&db, &session.id, "u1").unwrap();
    assert_eq!(got.scopes, vec!["turn", "after"]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_parity(&db, &session.id, "u1").unwrap();
}

fn task_record(id: &str) -> MessageRecord {
    serde_json::from_value(json!({
        "id": id,
        "role": "tool",
        "toolName": "Task",
        "blocks": [{
            "type": "tool_call",
            "callId": "call-1",
            "name": "Task",
            "args": { "prompt": "delegate" },
            "result": { "details": { "delegationId": "del-1", "status": "running", "result": "running" }, "content": "running" },
            "status": "running",
            "text": "running",
        }],
        "createdAt": "2026-01-01T00:00:01Z",
    }))
    .unwrap()
}

#[test]
fn snapshot_overlay_that_only_changes_blocks_keeps_the_fast_answer() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u1", "user", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let existing = task_record("task-1");
    transcripts::append_message(
        db.data_dir(),
        &session.id,
        "2026-01-01T00:00:00Z",
        &existing,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a1", "assistant", "a", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();
    let mut incoming = existing.clone();
    incoming.blocks[0]["text"] = json!("still running");
    incoming.blocks[0]["result"]["details"]["result"] = json!("still running");
    transcripts::snapshots::accept(
        db.data_dir(),
        &session.id,
        &existing,
        &incoming,
        "2026-01-01T00:00:03Z",
    )
    .unwrap();
    transcripts::read_stats::reset();
    let got = delete_message_options(&db, &session.id, "u1").unwrap();
    assert_eq!(got.scopes, vec!["turn"]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_parity(&db, &session.id, "u1").unwrap();
}

#[test]
fn snapshot_overlay_that_changes_light_fields_falls_back() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u1", "user", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let existing = task_record("task-1");
    transcripts::append_message(
        db.data_dir(),
        &session.id,
        "2026-01-01T00:00:00Z",
        &existing,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a1", "assistant", "a", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();
    // Hand-write a schema-1 sidecar entry whose message claims to be an
    // independent user row. The full reader overlays it into a boundary
    // ("after" appears); the light stream sees a tool row. The overlay
    // validation must detect the divergence and fall back, never answer
    // the light-only [turn] result.
    let sidecar = transcripts::transcript_path(db.data_dir(), &session.id)
        .unwrap()
        .with_extension("snapshots.jsonl");
    let line = json!({
        "type": "snapshot",
        "schema": 1,
        "sessionId": session.id,
        "savedAt": "2026-01-01T00:00:03Z",
        "callId": "call-1",
        "delegationId": "del-1",
        "message": {
            "id": "task-1",
            "role": "user",
            "blocks": [{ "type": "text", "text": "now a user row" }],
            "createdAt": "2026-01-01T00:00:01Z",
        },
    });
    std::fs::write(&sidecar, format!("{line}\n")).unwrap();
    let got = assert_parity(&db, &session.id, "u1").unwrap();
    assert_eq!(
        got.scopes,
        vec!["turn", "after"],
        "the overlaid user row must read as the boundary, as the full path does"
    );
}
