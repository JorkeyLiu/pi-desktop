use super::*;
use serde_json::json;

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
    message.content = content.into();
    message
}

/// (mid, id, seq, turn_id, text, created_at, streaming) in seq order.
type IndexRow = (
    i64,
    String,
    i64,
    Option<String>,
    Option<String>,
    i64,
    Option<i64>,
);

fn index_rows(db: &Database, session_id: &str) -> Vec<IndexRow> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached(
            "SELECT mid, id, seq, turn_id, text, created_at, streaming FROM messages
             WHERE session_id = ?1 ORDER BY seq ASC",
        )
        .unwrap();
    let rows = stmt
        .query_map(params![session_id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        })
        .unwrap();
    rows.map(|row| row.unwrap()).collect()
}

fn fts_match_count(db: &Database, term: &str) -> i64 {
    db.conn()
        .query_row(
            "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?1",
            params![term],
            |row| row.get(0),
        )
        .unwrap()
}

fn ids(db: &Database, session_id: &str) -> Vec<String> {
    get_session(db, session_id)
        .unwrap()
        .unwrap()
        .messages
        .iter()
        .map(|m| m.id.clone())
        .collect()
}

fn append_turn(db: &Database, session_id: &str, user: UiMessage, assistant: UiMessage) {
    let turn = begin_turn(db, session_id, None, None).unwrap();
    append_message(db, session_id, &user, Some(&turn)).unwrap();
    append_message(db, session_id, &assistant, Some(&turn)).unwrap();
    end_turn(db, &turn, "completed", None, None, false).unwrap();
}

#[test]
fn turn_delete_preserves_survivor_mid_fts_turn_and_seq_without_reseat() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphakeep first prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphakeep first answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u2",
            "user",
            "betadelete second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betadelete second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u3",
            "user",
            "gammakeep third prompt",
            "2026-01-01T00:00:04Z",
        ),
        msg(
            "a3",
            "assistant",
            "gammaanswer third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    // A tool survivor carries NULL index text; the fast path must keep it NULL.
    let mut tool = msg("t3", "tool", "tooloutputword", "2026-01-01T00:00:06Z");
    tool.tool_name = Some("Read".into());
    tool.tool_call_id = Some("call-3".into());
    append_message(&db, &session.id, &tool, None).unwrap();

    let before = index_rows(&db, &session.id);
    assert_eq!(before.len(), 7);
    let survivor_before: Vec<_> = before
        .iter()
        .filter(|row| row.1 != "u2" && row.1 != "a2")
        .cloned()
        .collect();
    assert_eq!(fts_match_count(&db, "betadelete"), 2);
    assert_eq!(fts_match_count(&db, "gammaanswer"), 1);

    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(result.kept_count, 5);
    assert_eq!(result.last_seq, 5);
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1", "u3", "a3", "t3"]);

    let after = index_rows(&db, &session.id);
    assert_eq!(after.len(), 5);
    // Same mids (no delete+reinsert churn), same turn attribution, same
    // projected columns; only seq shifted for the suffix after u2/a2.
    let expected_seqs = [0, 1, 2, 3, 4];
    for ((row, prev), seq) in after.iter().zip(survivor_before.iter()).zip(expected_seqs) {
        assert_eq!(row.0, prev.0, "mid churned for {}", row.1);
        assert_eq!(row.1, prev.1);
        assert_eq!(row.2, seq, "seq not resequenced for {}", row.1);
        assert_eq!(row.3, prev.3, "turn attribution changed for {}", row.1);
        assert_eq!(row.4, prev.4, "text changed for {}", row.1);
        assert_eq!(row.5, prev.5, "created_at changed for {}", row.1);
        assert_eq!(row.6, prev.6, "streaming changed for {}", row.1);
    }
    assert_eq!(after[4].4, None);

    let last_seq: i64 = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(last_seq, 5);

    // Search-visible FTS state: kept terms survive, deleted terms are gone.
    assert_eq!(fts_match_count(&db, "alphakeep"), 2);
    assert_eq!(fts_match_count(&db, "gammaanswer"), 1);
    assert_eq!(fts_match_count(&db, "betadelete"), 0);
    let hits = search_messages(&db, "gammaanswer", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].message_id, "a3");
    assert!(search_messages(&db, "betadelete", 10).unwrap().is_empty());
}

#[test]
fn after_delete_preserves_prefix_mids_seq_and_fts() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphakeep first prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphakeep first answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u2",
            "user",
            "betadelete second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betadelete second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u3",
            "user",
            "gammadelete third prompt",
            "2026-01-01T00:00:04Z",
        ),
        msg(
            "a3",
            "assistant",
            "gammadelete third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    let before = index_rows(&db, &session.id);

    let result = delete_messages_scoped(&db, &session.id, "u1", Some("after"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2", "u3", "a3"]);
    assert_eq!(result.kept_count, 2);
    assert_eq!(result.last_seq, 2);
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1"]);

    let after = index_rows(&db, &session.id);
    assert_eq!(after.len(), 2);
    for (row, prev) in after.iter().zip(before.iter()) {
        assert_eq!(row.0, prev.0, "prefix mid churned for {}", row.1);
        assert_eq!(row.2, prev.2);
        assert_eq!(row.3, prev.3);
        assert_eq!(row.4, prev.4);
    }
    assert_eq!(fts_match_count(&db, "alphakeep"), 2);
    assert_eq!(fts_match_count(&db, "betadelete"), 0);
    assert_eq!(fts_match_count(&db, "gammadelete"), 0);
}

#[test]
fn drifted_survivor_columns_fall_back_to_full_reseat_and_repair() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphakeep first prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphakeep first answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u2",
            "user",
            "betadelete second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betadelete second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u3",
            "user",
            "gammakeep third prompt",
            "2026-01-01T00:00:04Z",
        ),
        msg(
            "a3",
            "assistant",
            "gammaanswer third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    // Drift two survivor columns away from the authoritative transcript:
    // a3 text (the UPDATE OF text trigger keeps FTS in step with the drift)
    // and a1 streaming. The fast path must refuse and the full reseat repair.
    db.conn()
        .execute(
            "UPDATE messages SET text = ?1 WHERE session_id = ?2 AND id = 'a3'",
            params!["driftedword answer", session.id],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE messages SET streaming = 1 WHERE session_id = ?1 AND id = 'a1'",
            params![session.id],
        )
        .unwrap();
    assert_eq!(fts_match_count(&db, "driftedword"), 1);

    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1", "u3", "a3"]);

    let after = index_rows(&db, &session.id);
    assert_eq!(
        after.iter().map(|r| r.2).collect::<Vec<_>>(),
        vec![0, 1, 2, 3]
    );
    let a3 = after.iter().find(|r| r.1 == "a3").unwrap();
    assert_eq!(
        a3.4.as_deref(),
        Some("gammaanswer third answer"),
        "drifted text not repaired"
    );
    let a1 = after.iter().find(|r| r.1 == "a1").unwrap();
    assert_eq!(a1.6, Some(0), "drifted streaming not repaired");
    assert_eq!(fts_match_count(&db, "gammaanswer"), 1);
    assert_eq!(fts_match_count(&db, "driftedword"), 0);
    assert_eq!(fts_match_count(&db, "betadelete"), 0);
    let hits = search_messages(&db, "gammaanswer", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].message_id, "a3");
}

#[test]
fn missing_survivor_index_row_falls_back_and_repairs() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphakeep first prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphakeep first answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u2",
            "user",
            "betadelete second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betadelete second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u3",
            "user",
            "gammakeep third prompt",
            "2026-01-01T00:00:04Z",
        ),
        msg(
            "a3",
            "assistant",
            "gammaanswer third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    // Missing survivor index row (drift): the transcript file still holds a3.
    db.conn()
        .execute(
            "DELETE FROM messages WHERE session_id = ?1 AND id = 'a3'",
            params![session.id],
        )
        .unwrap();
    assert_eq!(fts_match_count(&db, "gammaanswer"), 0);

    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1", "u3", "a3"]);

    let after = index_rows(&db, &session.id);
    assert_eq!(
        after.iter().map(|r| r.2).collect::<Vec<_>>(),
        vec![0, 1, 2, 3]
    );
    let a3 = after.iter().find(|r| r.1 == "a3").unwrap();
    assert_eq!(a3.4.as_deref(), Some("gammaanswer third answer"));
    assert_eq!(fts_match_count(&db, "gammaanswer"), 1);
    assert_eq!(fts_match_count(&db, "betadelete"), 0);
}

#[test]
fn gapped_survivor_seq_falls_back_and_repairs_order() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphakeep first prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphakeep first answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u2",
            "user",
            "betadelete second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betadelete second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u3",
            "user",
            "gammakeep third prompt",
            "2026-01-01T00:00:04Z",
        ),
        msg(
            "a3",
            "assistant",
            "gammaanswer third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    // Non-contiguous seq on the last survivor: seq order can no longer be
    // proven to be the file order, so the full reseat must repair it.
    db.conn()
        .execute(
            "UPDATE messages SET seq = 999 WHERE session_id = ?1 AND id = 'a3'",
            params![session.id],
        )
        .unwrap();

    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1", "u3", "a3"]);

    let after = index_rows(&db, &session.id);
    assert_eq!(
        after.iter().map(|r| (r.1.clone(), r.2)).collect::<Vec<_>>(),
        vec![
            ("u1".into(), 0),
            ("a1".into(), 1),
            ("u3".into(), 2),
            ("a3".into(), 3)
        ]
    );
    assert_eq!(fts_match_count(&db, "gammaanswer"), 1);
    assert_eq!(fts_match_count(&db, "betadelete"), 0);
}

#[test]
fn first_turn_delete_preserves_survivor_mids_fts_turn_and_seq_without_reseat() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphadelete first prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphadelete first answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u2",
            "user",
            "betakeep second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betaanswer second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        &db,
        &session.id,
        msg(
            "u3",
            "user",
            "gammakeep third prompt",
            "2026-01-01T00:00:04Z",
        ),
        msg(
            "a3",
            "assistant",
            "gammaanswer third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    let before = index_rows(&db, &session.id);
    let survivor_before: Vec<_> = before
        .iter()
        .filter(|row| row.1 != "u1" && row.1 != "a1")
        .cloned()
        .collect();
    assert_eq!(fts_match_count(&db, "alphadelete"), 2);

    // Deleting the first turn shifts every survivor (none keeps its seq);
    // a full reseat would also churn every survivor mid.
    let result = delete_messages_scoped(&db, &session.id, "u1", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1"]);
    assert_eq!(result.kept_count, 4);
    assert_eq!(result.last_seq, 4);
    assert_eq!(ids(&db, &session.id), vec!["u2", "a2", "u3", "a3"]);

    let after = index_rows(&db, &session.id);
    assert_eq!(after.len(), 4);
    for ((row, prev), seq) in after.iter().zip(survivor_before.iter()).zip([0, 1, 2, 3]) {
        assert_eq!(row.0, prev.0, "mid churned for {}", row.1);
        assert_eq!(row.1, prev.1);
        assert_eq!(row.2, seq, "seq not resequenced for {}", row.1);
        assert_eq!(row.3, prev.3, "turn attribution changed for {}", row.1);
        assert_eq!(row.4, prev.4, "text changed for {}", row.1);
        assert_eq!(row.5, prev.5, "created_at changed for {}", row.1);
        assert_eq!(row.6, prev.6, "streaming changed for {}", row.1);
    }
    let last_seq: i64 = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(last_seq, 4);
    assert_eq!(fts_match_count(&db, "alphadelete"), 0);
    assert_eq!(fts_match_count(&db, "betaanswer"), 1);
    assert_eq!(fts_match_count(&db, "gammaanswer"), 1);
    let hits = search_messages(&db, "betaanswer", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].message_id, "a2");
}

#[test]
fn sole_turn_delete_leaves_empty_survivors_zero_last_seq_and_no_fts() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_turn(
        &db,
        &session.id,
        msg(
            "u1",
            "user",
            "alphadelete only prompt",
            "2026-01-01T00:00:00Z",
        ),
        msg(
            "a1",
            "assistant",
            "alphadelete only answer",
            "2026-01-01T00:00:01Z",
        ),
    );
    assert_eq!(fts_match_count(&db, "alphadelete"), 2);

    let result = delete_messages_scoped(&db, &session.id, "u1", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1"]);
    assert_eq!(result.kept_count, 0);
    assert_eq!(result.last_seq, 0);
    assert_eq!(ids(&db, &session.id), Vec::<String>::new());
    assert!(index_rows(&db, &session.id).is_empty());
    let last_seq: i64 = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(last_seq, 0);
    assert_eq!(fts_match_count(&db, "alphadelete"), 0);
    assert!(search_messages(&db, "alphadelete", 10).unwrap().is_empty());

    // The emptied session stays appendable at seq 0.
    append_message(
        &db,
        &session.id,
        &msg("u9", "user", "freshkeep prompt", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();
    let rows = index_rows(&db, &session.id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].1, "u9");
    assert_eq!(rows[0].2, 0);
}
