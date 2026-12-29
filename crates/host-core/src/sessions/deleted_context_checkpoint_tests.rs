//! Deleted-turn checkpoint invalidation: a scoped turn delete retires
//! every durable checkpoint whose payload (summary or `retainedTail`)
//! provably covered a discarded row, at the native ownership boundary,
//! in both the splice fast path and the fallback rewrite. Checkpoints
//! provably filed before the discarded range survive untouched.
//! Synthetic fixtures only; no real session is read.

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

fn append_turn(db: &Database, session_id: &str, user: UiMessage, assistant: UiMessage) {
    let turn = begin_turn(db, session_id, None, None).unwrap();
    append_message(db, session_id, &user, Some(&turn)).unwrap();
    append_message(db, session_id, &assistant, Some(&turn)).unwrap();
    end_turn(db, &turn, "completed", None, None, false).unwrap();
}

/// Four ordinary turns u1/a1 .. u4/a4 in order.
fn four_turns(db: &Database, session_id: &str) {
    append_turn(
        db,
        session_id,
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
        db,
        session_id,
        msg(
            "u2",
            "user",
            "betakeep second prompt",
            "2026-01-01T00:00:02Z",
        ),
        msg(
            "a2",
            "assistant",
            "betakeep second answer",
            "2026-01-01T00:00:03Z",
        ),
    );
    append_turn(
        db,
        session_id,
        msg("u3", "user", "deletesecond prompt", "2026-01-01T00:00:04Z"),
        msg(
            "a3",
            "assistant",
            "deletemarker third answer",
            "2026-01-01T00:00:05Z",
        ),
    );
    append_turn(
        db,
        session_id,
        msg(
            "u4",
            "user",
            "gammakeep fourth prompt",
            "2026-01-01T00:00:06Z",
        ),
        msg(
            "a4",
            "assistant",
            "gammakeep fourth answer",
            "2026-01-01T00:00:07Z",
        ),
    );
}

fn tail_entry(id: &str, role: &str, content: &str) -> serde_json::Value {
    json!([{ "id": id, "role": role, "content": content }])
}

/// A checkpoint record filed exactly as a rebuild/undo/rebuild chain
/// files: `firstKept == through` unless the caller moves it, and a
/// `retainedTail` carrying the projected rows it covers.
fn checkpoint(
    id: &str,
    through: &str,
    first_kept: Option<&str>,
    tail: serde_json::Value,
    created_at: &str,
) -> CompactionRecord {
    CompactionRecord {
        id: id.into(),
        summary: format!("summary {id}"),
        first_kept_message_id: Some(first_kept.unwrap_or(through).into()),
        through_message_id: through.into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: None,
        retained_tail: Some(tail),
        details: Some(json!({ "strategy": "task_flow" })),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: created_at.into(),
    }
}

/// A main-only source proof over the live rows through `anchor`
/// (the anchored/source-less-boundary shape carries no source; this
/// helper builds the sourced records whose proof anchor is older
/// than their tail). `base` names the checkpoint in force at capture.
fn sourced<F: FnOnce(&mut CompactionRecord)>(
    db: &Database,
    session_id: &str,
    mut record: CompactionRecord,
    anchor: &str,
    base: Option<&str>,
    mutate: F,
) -> CompactionRecord {
    let live = TranscriptPreimage::read(db, session_id)
        .unwrap()
        .live_records(db, session_id)
        .unwrap();
    let digest = transcripts::prefix_digest::prefix_digests_main(&live, &[anchor], false)
        .unwrap()
        .digest_for(anchor)
        .unwrap()
        .to_owned();
    record.source = Some(transcripts::CompactionSource {
        through_message_id: anchor.into(),
        prefix_digest: digest,
        base_checkpoint_id: base.map(str::to_owned),
    });
    mutate(&mut record);
    record
}

fn served_checkpoint_ids(db: &Database, session_id: &str) -> Vec<String> {
    get_session(db, session_id)
        .unwrap()
        .unwrap()
        .compactions
        .iter()
        .map(|record| record.id.clone())
        .collect()
}

fn served_ids(db: &Database, session_id: &str) -> Vec<String> {
    get_session(db, session_id)
        .unwrap()
        .unwrap()
        .messages
        .iter()
        .map(|m| m.id.clone())
        .collect()
}

/// The five-checkpoint chain from the acceptance shape:
/// prior (through a1, filed before the deletion range) -> rebuild x3
/// covering the deleted turn, filed at the surviving a4 boundary
/// (sourced shape: through/firstKept/source at a4, chained bases, tails
/// embedding the penultimate a3 turn) -> undo at the same boundary.
fn seed_chain(db: &Database, session_id: &str) {
    let prior = sourced(
        db,
        session_id,
        checkpoint(
            "cp-prior",
            "a1",
            None,
            tail_entry("a1", "assistant", "alphakeep first answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a1",
        None,
        |_| {},
    );
    append_compaction(db, session_id, &prior).unwrap();

    let rebuild1 = sourced(
        db,
        session_id,
        checkpoint(
            "cp-rebuild-1",
            "a4",
            None,
            json!([
                { "id": "u3", "role": "user", "content": "deletesecond prompt" },
                { "id": "a3", "role": "assistant", "content": "deletemarker third answer" },
            ]),
            "2026-01-01T00:00:09Z",
        ),
        "a4",
        Some("cp-prior"),
        |_| {},
    );
    append_compaction(db, session_id, &rebuild1).unwrap();

    // Rebuilds 2 and 3 embed the active tail (baseline carry-forward),
    // so each covers the deleted turn even though their own anchors
    // sit at a3.
    let rebuild2 = sourced(
        db,
        session_id,
        checkpoint(
            "cp-rebuild-2",
            "a4",
            None,
            json!([
                { "id": "u3", "role": "user", "content": "deletesecond prompt" },
                { "id": "a3", "role": "assistant", "content": "deletemarker third answer" },
            ]),
            "2026-01-01T00:00:10Z",
        ),
        "a4",
        Some("cp-rebuild-1"),
        |_| {},
    );
    append_compaction(db, session_id, &rebuild2).unwrap();

    let rebuild3 = sourced(
        db,
        session_id,
        checkpoint(
            "cp-rebuild-3",
            "a4",
            None,
            json!([
                { "id": "u3", "role": "user", "content": "deletesecond prompt" },
                { "id": "a3", "role": "assistant", "content": "deletemarker third answer" },
            ]),
            "2026-01-01T00:00:11Z",
        ),
        "a4",
        Some("cp-rebuild-2"),
        |_| {},
    );
    append_compaction(db, session_id, &rebuild3).unwrap();

    let undo = sourced(
        db,
        session_id,
        checkpoint(
            "cp-undo",
            "a4",
            None,
            json!([{ "id": "a3", "role": "assistant", "content": "deletemarker third answer" }]),
            "2026-01-01T00:00:12Z",
        ),
        "a4",
        Some("cp-rebuild-3"),
        |_| {},
    );
    append_compaction(db, session_id, &undo).unwrap();

    assert_eq!(
        served_checkpoint_ids(db, session_id),
        vec![
            "cp-prior",
            "cp-rebuild-1",
            "cp-rebuild-2",
            "cp-rebuild-3",
            "cp-undo"
        ],
        "the seeded chain is served before the delete"
    );
}

/// (mid, id, seq, turn_id, text) in seq order.
type IndexRow = (i64, String, i64, Option<String>, Option<String>);

/// The fast-path preservation witness: a real splice keeps survivor
/// mids/seq in place, where a reseating rewrite would churn them.
fn index_rows(db: &Database, session_id: &str) -> Vec<IndexRow> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached(
            "SELECT mid, id, seq, turn_id, text FROM messages \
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
            ))
        })
        .unwrap();
    rows.map(|row| row.unwrap()).collect()
}

fn assert_after_delete(db: &Database, session_id: &str) {
    assert_eq!(
        served_ids(db, session_id),
        vec!["u1", "a1", "u2", "a2", "u4", "a4"],
        "surviving suffix rows stay live"
    );
    assert_eq!(
        served_checkpoint_ids(db, session_id),
        vec!["cp-prior"],
        "only the provably unaffected prior checkpoint survives durably"
    );
    let detail = get_session(db, session_id).unwrap().unwrap();
    assert_eq!(
        detail.compaction.as_ref().map(|record| record.id.as_str()),
        Some("cp-prior"),
        "the active checkpoint falls back to the surviving prior record"
    );
    // Search follows the transcript rows, never a checkpoint tail.
    assert!(search_messages(db, "deletemarker", 10).unwrap().is_empty());
    assert_eq!(search_messages(db, "gammakeep", 10).unwrap().len(), 2);
}

#[test]
fn turn_delete_with_covering_checkpoints_applies_splice_and_retires_them() {
    let mut db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);
    seed_chain(&db, &session.id);

    // The splice must APPLY while covering checkpoints exist: it
    // retires them from the staged owner instead of refusing, so an
    // ordinary turn delete on a rebuilt history keeps the fast path
    // (no staging repack of unrelated retained children).
    let discard_set: std::collections::HashSet<String> =
        ["u3".to_string(), "a3".to_string()].into_iter().collect();
    let splice = transcripts::prepare_splice_discard(
        db.data_dir(),
        &session.id,
        &discard_set,
        true,
        transcripts::SpliceOverlayPolicy::Preserve,
    )
    .unwrap();
    assert!(
        splice.is_some(),
        "splice must apply and retire covering checkpoints from the staged owner"
    );
    drop(splice);

    // Survivor mids now: the production splice path (and the scoped
    // fast-path DB commit behind it) must keep them and resequence in
    // place; a fallback rewrite reseat would churn mids.
    let before = index_rows(&db, &session.id);

    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);

    let after = index_rows(&db, &session.id);
    let survivor_before: Vec<_> = before
        .iter()
        .filter(|row| row.1 != "u3" && row.1 != "a3")
        .cloned()
        .collect();
    assert_eq!(after.len(), survivor_before.len());
    for (row, prev) in after.iter().zip(survivor_before.iter()) {
        assert_eq!(
            row.0, prev.0,
            "survivor mid churned for {} (fast path lost)",
            row.1
        );
        assert_eq!(row.1, prev.1);
        assert_eq!(row.3, prev.3, "turn attribution changed for {}", row.1);
    }
    assert_eq!(
        after.iter().map(|row| row.2).collect::<Vec<_>>(),
        vec![0, 1, 2, 3, 4, 5],
        "survivor seq resequenced in place"
    );

    // Durability: a fresh connection serves the same chain.
    let db = db.reopen();
    assert_after_delete(db, &session.id);
}

#[test]
fn turn_delete_invalidates_covering_checkpoints_via_fallback_rewrite() {
    let mut db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);
    seed_chain(&db, &session.id);

    // Drift a survivor column so the splice/fast path refuses and the
    // full rewrite (with its reseat) owns the delete.
    db.conn()
        .execute(
            "UPDATE messages SET text = ?1 WHERE session_id = ?2 AND id = 'a4'",
            params!["driftedword fourth answer", session.id],
        )
        .unwrap();

    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);
    // The fallback reseat repaired the drifted survivor.
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    let a4 = detail.messages.iter().find(|m| m.id == "a4").unwrap();
    assert_eq!(a4.content, "gammakeep fourth answer");

    let db = db.reopen();
    assert_after_delete(db, &session.id);
}

#[test]
fn sourced_checkpoint_covering_deleted_turn_is_invalidated_after_delete() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    // Prior sourced checkpoint through a1 (provably before the delete).
    let prior = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-prior",
            "a1",
            None,
            tail_entry("a1", "assistant", "alphakeep first answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a1",
        None,
        |_| {},
    );
    append_compaction(&db, &session.id, &prior).unwrap();

    // Sourced checkpoint whose proof and physical through anchor at
    // a4 while its retained tail embeds the deleted a3 turn: the
    // deleted rows sit inside the proved prefix and inside the tail.
    let covering = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-covering",
            "a4",
            None,
            json!([
                { "id": "u3", "role": "user", "content": "deletesecond prompt" },
                { "id": "a3", "role": "assistant", "content": "deletemarker third answer" },
            ]),
            "2026-01-01T00:00:09Z",
        ),
        "a4",
        Some("cp-prior"),
        |_| {},
    );
    append_compaction(&db, &session.id, &covering).unwrap();

    assert_eq!(
        served_checkpoint_ids(&db, &session.id),
        vec!["cp-prior", "cp-covering"],
        "both checkpoints validate before the delete"
    );

    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);
}

#[test]
fn checkpoint_after_deleted_range_without_provable_start_is_invalidated() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    let prior = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-prior",
            "a1",
            None,
            tail_entry("a1", "assistant", "alphakeep first answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a1",
        None,
        |_| {},
    );
    append_compaction(&db, &session.id, &prior).unwrap();

    // Filed after the deleted range with firstKept beyond it: no native
    // field proves its payload starts after the deleted turn (a rebuild
    // embeds its baseline chain), so it cannot be proven unaffected.
    let after = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-after",
            "a4",
            Some("u4"),
            tail_entry("a4", "assistant", "gammakeep fourth answer"),
            "2026-01-01T00:00:09Z",
        ),
        "a4",
        Some("cp-prior"),
        |_| {},
    );
    append_compaction(&db, &session.id, &after).unwrap();

    assert_eq!(
        served_checkpoint_ids(&db, &session.id),
        vec!["cp-prior", "cp-after"],
        "both checkpoints validate before the delete (firstKept ordering holds)"
    );

    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);
}

#[test]
fn delete_before_any_checkpoint_coverage_preserves_the_chain() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    // A checkpoint whose whole coverage ends at a2: deleting the later
    // u3/a3 turn cannot have been embedded in it.
    let prior = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-prior",
            "a2",
            None,
            tail_entry("a2", "assistant", "betakeep second answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a2",
        None,
        |_| {},
    );
    append_compaction(&db, &session.id, &prior).unwrap();

    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        served_ids(&db, &session.id),
        vec!["u1", "a1", "u2", "a2", "u4", "a4"]
    );
    assert_eq!(
        served_checkpoint_ids(&db, &session.id),
        vec!["cp-prior"],
        "a checkpoint ending before the discarded range is untouched"
    );
}

#[test]
fn off_lock_scoped_preparation_retires_covering_checkpoints_on_publish() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);
    seed_chain(&db, &session.id);

    // The production off-lock seam the scoped RPC drives: capture ->
    // prepare_scoped_full -> validate -> publish -> reseat. The
    // prepared chain is published unchanged, so the coverage
    // retirement must already have happened in the preparation.
    let capture = capture_scoped_full(&db, &session.id).expect("capture available");
    let prepared = prepare_scoped_full(db.data_dir(), &session.id, "u3", "turn", &capture)
        .expect("preparation offered")
        .expect("preparation succeeds");
    assert_eq!(
        prepared
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        vec!["cp-prior"],
        "the prepared chain already excludes every covering checkpoint"
    );
    assert!(matches!(
        validate_prepared_scoped_full(&db, &session.id, &prepared).unwrap(),
        PreparedCommit::Applied(())
    ));
    let published_stamp =
        publish_prepared_scoped_full(db.data_dir(), &session.id, &prepared).unwrap();
    assert!(published_stamp.is_some(), "publish must land");
    let result = reseat_prepared_scoped_full(&db, &session.id, &prepared, published_stamp).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);
}

#[test]
fn earlier_anchor_undo_poisons_later_records_through_production_delete() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    // Drift a survivor column so the splice/fast path refuses and the
    // fallback rewrite owns the delete: this exercises the
    // invalidate-original-chain-BEFORE-resolution ordering on the
    // production rewrite path, not a helper in isolation.
    db.conn()
        .execute(
            "UPDATE messages SET text = ?1 WHERE session_id = ?2 AND id = 'a4'",
            params!["driftedword fourth answer", session.id],
        )
        .unwrap();

    let prior = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-prior",
            "a1",
            None,
            tail_entry("a1", "assistant", "alphakeep first answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a1",
        None,
        |_| {},
    );
    append_compaction(&db, &session.id, &prior).unwrap();

    // Anchored undo whose firstKept names the deleted a3 row:
    // resolution against the kept rows drops it on its own
    // (compaction_valid_for_records: no a3 firstKept), but coverage must
    // poison it BEFORE resolution — every later record embeds its tail.
    // A sourced filing anchors the undo at the surviving a4 boundary
    // (source == through, firstKept a3 <= a4 while a3 lives); the
    // poisoning under test is unchanged.
    let undo = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-undo-early",
            "a4",
            Some("a3"),
            tail_entry("a3", "assistant", "deletemarker third answer"),
            "2026-01-01T00:00:09Z",
        ),
        "a4",
        Some("cp-prior"),
        |_| {},
    );
    append_compaction(&db, &session.id, &undo).unwrap();

    // Filed after the undo; its own coverage ends at a2, before the
    // deleted range, so post-resolution filtering alone would keep
    // it. It embeds the undo's active tail and must fall with it.
    let after = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-after-undo",
            "a2",
            Some("a2"),
            tail_entry("a2", "assistant", "betakeep second answer"),
            "2026-01-01T00:00:10Z",
        ),
        "a2",
        Some("cp-undo-early"),
        |_| {},
    );
    append_compaction(&db, &session.id, &after).unwrap();

    assert_eq!(
        served_checkpoint_ids(&db, &session.id),
        vec!["cp-prior", "cp-undo-early", "cp-after-undo"],
        "the seeded chain is served before the delete"
    );

    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);

    // Poisoning isolation: Part A alone cannot prove coverage
    // poisoning, because its successor is chained on the undo
    // (base = cp-undo-early), so the resolver's base cascade drops it
    // as soon as the undo falls even if poisoning were removed. This
    // fixture removes the cascade. (A *sourced, resolving* undo cannot
    // play the undo's role here: a base-null successor is only active
    // while the resolved prefix is empty, so after a resolving undo it
    // could never be served pre-delete. The undo is therefore filed
    // raw and source-less — it never resolves and never advances the
    // resolved chain — exactly the anchored-undo copy shape whose
    // firstKept reaches the deleted row.)
    let db2 = test_db();
    let session2 = create_session(&db2, None, None, None, None, None).unwrap();
    four_turns(&db2, &session2.id);
    // Same splice-refusing drift as Part A: the fallback rewrite owns
    // this delete.
    db2.conn()
        .execute(
            "UPDATE messages SET text = ?1 WHERE session_id = ?2 AND id = 'a4'",
            params!["driftedword fourth answer", session2.id],
        )
        .unwrap();

    // Raw source-less anchored-undo copy: through a2, firstKept a3
    // (inside the range about to be deleted), tail carrying a3.
    let undo_raw = checkpoint(
        "cp-undo-raw",
        "a2",
        Some("a3"),
        tail_entry("a3", "assistant", "deletemarker third answer"),
        "2026-01-01T00:00:09Z",
    );
    transcripts::append_compaction(
        db2.data_dir(),
        &session2.id,
        &session2.created_at,
        &undo_raw,
    )
    .unwrap();

    // Independent sourced successor, filed raw after the undo so its
    // base-null placement is retained by construction (the normal
    // append path would stamp the capture's actual base instead of
    // letting the fixture state the independence directly). Its own
    // prefix ends at a2 — before the deleted range — and its tail
    // carries only a2.
    let successor = sourced(
        &db2,
        &session2.id,
        checkpoint(
            "cp-independent",
            "a2",
            Some("a2"),
            tail_entry("a2", "assistant", "betakeep second answer"),
            "2026-01-01T00:00:10Z",
        ),
        "a2",
        None,
        |_| {},
    );
    transcripts::append_compaction(
        db2.data_dir(),
        &session2.id,
        &session2.created_at,
        &successor,
    )
    .unwrap();

    assert_eq!(
        served_checkpoint_ids(&db2, &session2.id),
        vec!["cp-independent"],
        "pre-delete: the source-less undo is quarantined and the independent \
         base-null successor is active on its own valid source"
    );

    let result2 = delete_messages_scoped(&db2, &session2.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result2.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        served_ids(&db2, &session2.id),
        vec!["u1", "a1", "u2", "a2", "u4", "a4"],
        "surviving suffix rows stay live"
    );
    // Resolution alone would keep cp-independent: the undo drops
    // without advancing the resolved prefix, the successor's base is
    // null against that empty prefix, and its a2 prefix digest still
    // matches the kept rows. Only coverage poisoning — the undo's
    // firstKept reaching the dropped range latches every later record
    // in `compactions_surviving_rewrite` — removes it.
    assert_eq!(
        served_checkpoint_ids(&db2, &session2.id),
        Vec::<String>::new(),
        "the independent successor falls only through coverage poisoning"
    );
}

#[test]
fn tail_delete_refuses_checkpoint_with_logical_through_in_tail() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    // Physical through/firstKept sit before the cut; only the logical
    // anchor reaches into the deleted tail. The tail guard must refuse
    // exactly as it does for a physical anchor in the tail — including
    // on the packed-child fallback branch that republishes the chain.
    let record = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-logical",
            "a2",
            None,
            tail_entry("a2", "assistant", "betakeep second answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a2",
        None,
        |record| {
            record.logical_through_message_id = Some("a3".into());
        },
    );
    append_compaction(&db, &session.id, &record).unwrap();

    let error = delete_tail_from(&db, &session.id, "u3").unwrap_err();
    assert!(
        error
            .to_string()
            .contains("CONFLICT: tail deletion crosses a compaction record"),
        "logical-through tail coverage must refuse the tail delete: {error}"
    );
    // Nothing mutated: rows and checkpoint all still served.
    assert_eq!(
        served_ids(&db, &session.id),
        vec!["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4"]
    );
    assert_eq!(served_checkpoint_ids(&db, &session.id), vec!["cp-logical"]);
}

#[test]
fn sourced_append_proof_and_append_are_atomic_against_off_lock_publish() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    let prior = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-prior",
            "a1",
            None,
            tail_entry("a1", "assistant", "alphakeep first answer"),
            "2026-01-01T00:00:08Z",
        ),
        "a1",
        None,
        |_| {},
    );
    append_compaction(&db, &session.id, &prior).unwrap();

    // Candidate sourced through a4 over the live prefix unfurled by
    // deleting u3/a3: its prefix digest dies with the delete.
    let candidate = sourced(
        &db,
        &session.id,
        checkpoint(
            "cp-candidate",
            "a4",
            None,
            tail_entry("a4", "assistant", "gammakeep fourth answer"),
            "2026-01-01T00:00:09Z",
        ),
        "a4",
        Some("cp-prior"),
        |_| {},
    );

    // Off-lock scoped-full preparation against the pre-delete file.
    let capture = capture_scoped_full(&db, &session.id).expect("capture available");
    let prepared = prepare_scoped_full(db.data_dir(), &session.id, "u3", "turn", &capture)
        .expect("preparation offered")
        .expect("preparation succeeds");

    // Pause the append thread after proof verification — inside the
    // session write lock in the fixed code. The publish thread then
    // contends on that lock at write_transcript_with_compactions_if_stamp.
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    transcripts::arm_splice_prep_gate(&session.id, entered_tx, release_rx);

    let sqlite_path = db.data_dir().join("test.sqlite");
    let append_session = session.id.clone();
    let append_thread = std::thread::spawn(move || {
        let db2 = crate::db::Database::open(&sqlite_path).unwrap();
        append_compaction(&db2, &append_session, &candidate)
    });
    let entered = entered_rx.recv_timeout(std::time::Duration::from_secs(30));
    assert!(entered.is_ok(), "append never reached the post-proof gate");

    let publish_data_dir = db.data_dir().to_path_buf();
    let publish_session = session.id.clone();
    let publish_prepared = prepared.clone();
    let publish_thread = std::thread::spawn(move || {
        publish_prepared_scoped_full(&publish_data_dir, &publish_session, &publish_prepared)
    });
    let _ = release_tx.send(());
    let appended = append_thread.join().unwrap();
    let published = publish_thread.join().unwrap();

    // Deterministic in the fixed code: the append held the session
    // lock from proof to file append, so the publish — spawned while
    // the append was paused mid-window — could only recheck after the
    // candidate was filed, and its exact-stamp check then sees the
    // moved source and publishes nothing. (Pre-fix, the same
    // interleave filed the candidate onto the post-delete owner:
    // proof read, delete published, append landed on the new file.)
    // The caller retries with a fresh capture, exactly as the
    // off-lock RPC does; that retry's preparation now sees the
    // candidate in the chain and coverage-retires it with the delete.
    assert!(
        appended.is_ok(),
        "append filed against the live line: {appended:?}"
    );
    assert!(published.unwrap().is_none(), "stale publish lands nothing");
    assert_eq!(
        served_checkpoint_ids(&db, &session.id),
        vec!["cp-prior", "cp-candidate"],
        "candidate filed before the delete; nothing published over it"
    );

    let capture2 = capture_scoped_full(&db, &session.id).expect("capture available");
    let prepared2 = prepare_scoped_full(db.data_dir(), &session.id, "u3", "turn", &capture2)
        .expect("preparation offered")
        .expect("preparation succeeds");
    assert!(matches!(
        validate_prepared_scoped_full(&db, &session.id, &prepared2).unwrap(),
        PreparedCommit::Applied(())
    ));
    let published_stamp2 =
        publish_prepared_scoped_full(db.data_dir(), &session.id, &prepared2).unwrap();
    assert!(published_stamp2.is_some(), "retry publish must land");
    let result =
        reseat_prepared_scoped_full(&db, &session.id, &prepared2, published_stamp2).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);
}

/// Each pack generation's exact bytes plus file identity (inode +
/// length + hash): a pure splice discard must leave all four untouched.
fn packs_fingerprint(db: &Database, session_id: &str) -> Vec<(u64, u64, u64, String)> {
    use std::os::unix::fs::MetadataExt as _;
    transcripts::child_pack::list_gens(db.data_dir(), session_id)
        .iter()
        .map(|gen| {
            let path = transcripts::child_pack::pack_path(db.data_dir(), session_id, *gen).unwrap();
            let bytes = std::fs::read(&path).unwrap();
            (
                *gen,
                std::fs::metadata(&path).unwrap().ino(),
                bytes.len() as u64,
                transcripts::child_pack::sha256_hex(&bytes),
            )
        })
        .collect()
}

fn snapshots_sidecar_path(db: &Database, session_id: &str) -> std::path::PathBuf {
    transcripts::transcript_path(db.data_dir(), session_id)
        .unwrap()
        .with_extension("snapshots.jsonl")
}

/// The sidecar's exact bytes plus file identity (inode + length + hash):
/// a pure splice discard must leave all three untouched.
fn snapshots_fingerprint(db: &Database, session_id: &str) -> (u64, u64, String) {
    use std::os::unix::fs::MetadataExt as _;
    let path = snapshots_sidecar_path(db, session_id);
    let Ok(meta) = std::fs::metadata(&path) else {
        return (0, 0, String::new());
    };
    let bytes = std::fs::read(&path).unwrap();
    (
        meta.ino(),
        bytes.len() as u64,
        transcripts::child_pack::sha256_hex(&bytes),
    )
}

fn snapshots_bytes(db: &Database, session_id: &str) -> Vec<u8> {
    std::fs::read(snapshots_sidecar_path(db, session_id)).unwrap_or_default()
}

fn delegation_task(
    id: &str,
    call_id: &str,
    delegation_id: &str,
    created_at: &str,
    status: &str,
    turns: i64,
) -> UiMessage {
    serde_json::from_value(json!({
        "id": id, "role": "tool", "content": "", "createdAt": created_at,
        "toolName": "Task", "toolCallId": call_id,
        "toolResult": { "details": { "delegationId": delegation_id, "status": status, "turns": turns } },
    }))
    .unwrap()
}

/// Accept a settlement snapshot through the producer seam, exactly as
/// the append path files it (mirrors child_storage_tests' helper).
fn accept_task_settlement(db: &Database, session_id: &str, task_id: &str, settled: &UiMessage) {
    let live = TranscriptPreimage::read(db, session_id)
        .unwrap()
        .live_records(db, session_id)
        .unwrap();
    let existing = live
        .iter()
        .find(|record| record.id == task_id)
        .unwrap_or_else(|| panic!("task {task_id} missing"))
        .clone();
    transcripts::snapshots::accept(
        db.data_dir(),
        session_id,
        &existing,
        &ui_to_record(settled).0,
        "2026-01-01T00:00:30.000Z",
    )
    .unwrap();
}

/// The exact raw owner line (verbatim text) for `id`, no overlay applied.
fn raw_owner_line(db: &Database, session_id: &str, id: &str) -> String {
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    std::fs::read_to_string(&path)
        .unwrap()
        .lines()
        .find(|line| {
            serde_json::from_str::<Value>(line)
                .map(|value| value["type"] == "message" && value["id"] == id)
                .unwrap_or(false)
        })
        .unwrap_or_else(|| panic!("no raw line for {id}"))
        .to_string()
}

/// Production scoped splice over a rebuilt history must retire the
/// covering checkpoints from the staged owner while leaving every
/// unrelated retained artifact byte-identical: the packed child
/// generation (identity + bytes), the nonempty snapshots sidecar
/// (identity + bytes), the raw retained Task launch line, and the
/// earlier checkpoint that ends before the discarded turn (id,
/// through coord/position, source as filed).
#[test]
fn splice_delete_preserves_packed_child_snapshot_and_prior_checkpoint_identity() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let session_id = session.id.clone();

    let mut child1: UiMessage = serde_json::from_value(json!({
        "id": "child1", "role": "assistant", "content": "retained child body",
        "createdAt": "2026-01-01T00:00:02Z", "parentToolCallId": "call-1",
    }))
    .unwrap();
    child1.parent_tool_call_id = Some("call-1".into());
    replace_messages(
        &db,
        &session_id,
        &[
            msg(
                "u1",
                "user",
                "alphakeep first prompt",
                "2026-01-01T00:00:00Z",
            ),
            delegation_task(
                "task1",
                "call-1",
                "del-1",
                "2026-01-01T00:00:01Z",
                "running",
                0,
            ),
            child1,
            msg(
                "u2",
                "user",
                "betakeep second prompt",
                "2026-01-01T00:00:03Z",
            ),
            msg(
                "a2",
                "assistant",
                "betakeep second answer",
                "2026-01-01T00:00:04Z",
            ),
            msg("u3", "user", "deletesecond prompt", "2026-01-01T00:00:05Z"),
            msg(
                "a3",
                "assistant",
                "deletemarker third answer",
                "2026-01-01T00:00:06Z",
            ),
            msg(
                "u4",
                "user",
                "gammakeep fourth prompt",
                "2026-01-01T00:00:07Z",
            ),
            msg(
                "a4",
                "assistant",
                "gammakeep fourth answer",
                "2026-01-01T00:00:08Z",
            ),
        ],
    )
    .unwrap();
    accept_task_settlement(
        &db,
        &session_id,
        "task1",
        &delegation_task(
            "task1",
            "call-1",
            "del-1",
            "2026-01-01T00:00:01Z",
            "completed",
            7,
        ),
    );
    assert!(
        !snapshots_bytes(&db, &session_id).is_empty(),
        "fixture sidecar must be genuinely nonempty before the delete"
    );

    // Earlier safe checkpoint ending at a2 (before the u3/a3 discard),
    // plus a covering rebuild at the surviving a4 boundary whose tail
    // embeds the discarded turn — the record the splice must retire
    // from the staged owner without touching anything else.
    let prior = sourced(
        &db,
        &session_id,
        checkpoint(
            "cp-prior",
            "a2",
            None,
            tail_entry("a2", "assistant", "betakeep second answer"),
            "2026-01-01T00:00:09Z",
        ),
        "a2",
        None,
        |_| {},
    );
    append_compaction(&db, &session_id, &prior).unwrap();
    let covering = sourced(
        &db,
        &session_id,
        checkpoint(
            "cp-rebuild",
            "a4",
            None,
            json!([
                { "id": "u3", "role": "user", "content": "deletesecond prompt" },
                { "id": "a3", "role": "assistant", "content": "deletemarker third answer" },
            ]),
            "2026-01-01T00:00:10Z",
        ),
        "a4",
        Some("cp-prior"),
        |_| {},
    );
    append_compaction(&db, &session_id, &covering).unwrap();
    assert_eq!(
        served_checkpoint_ids(&db, &session_id),
        vec!["cp-prior", "cp-rebuild"],
        "both checkpoints validate before the delete"
    );
    let prior_filed = get_session(&db, &session_id)
        .unwrap()
        .unwrap()
        .compactions
        .into_iter()
        .find(|record| record.id == "cp-prior")
        .unwrap();

    let packs_before = packs_fingerprint(&db, &session_id);
    assert_eq!(packs_before.len(), 1, "fixture packs into one generation");
    let sidecar_before = snapshots_fingerprint(&db, &session_id);
    let sidecar_bytes_before = snapshots_bytes(&db, &session_id);
    let launch_line_before = raw_owner_line(&db, &session_id, "task1");
    let rows_before = index_rows(&db, &session_id);

    let result = delete_messages_scoped(&db, &session_id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        served_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u2", "a2", "u4", "a4"],
        "surviving suffix rows stay live"
    );
    assert_eq!(
        served_checkpoint_ids(&db, &session_id),
        vec!["cp-prior"],
        "covering checkpoint retired; earlier safe checkpoint survives"
    );

    // Fast path really applied: survivor mids/turns preserved (a
    // fallback reseat would churn mids), seq resequenced in place.
    let rows_after = index_rows(&db, &session_id);
    let survivor_before: Vec<_> = rows_before
        .iter()
        .filter(|row| row.1 != "u3" && row.1 != "a3")
        .cloned()
        .collect();
    assert_eq!(rows_after.len(), survivor_before.len());
    for (row, prev) in rows_after.iter().zip(survivor_before.iter()) {
        assert_eq!(
            row.0, prev.0,
            "survivor mid churned for {} (fast path lost)",
            row.1
        );
        assert_eq!(row.1, prev.1);
        assert_eq!(row.3, prev.3, "turn attribution changed for {}", row.1);
    }
    assert_eq!(
        rows_after.iter().map(|row| row.2).collect::<Vec<_>>(),
        (0..rows_after.len() as i64).collect::<Vec<_>>(),
        "survivor seq resequenced in place"
    );

    // Unrelated retained artifacts byte-identical: pack generation
    // identity+hash, sidecar identity+bytes, raw launch line.
    assert_eq!(
        packs_fingerprint(&db, &session_id),
        packs_before,
        "splice repacked the unrelated retained child generation"
    );
    assert_eq!(
        snapshots_fingerprint(&db, &session_id),
        sidecar_before,
        "splice rewrote or replaced the snapshots sidecar"
    );
    assert_eq!(
        snapshots_bytes(&db, &session_id),
        sidecar_bytes_before,
        "splice changed sidecar bytes"
    );
    assert_eq!(
        raw_owner_line(&db, &session_id, "task1"),
        launch_line_before,
        "splice rewrote the retained launch line"
    );

    // Earlier checkpoint identity untouched: same id, through anchor,
    // filed coordinates and source as served before the delete.
    let prior_after = get_session(&db, &session_id)
        .unwrap()
        .unwrap()
        .compactions
        .into_iter()
        .find(|record| record.id == "cp-prior")
        .expect("prior checkpoint survives");
    assert_eq!(
        prior_after.through_message_id,
        prior_filed.through_message_id
    );
    assert_eq!(prior_after.through_coord, prior_filed.through_coord);
    assert_eq!(prior_after.through_position, prior_filed.through_position);
    assert_eq!(prior_after.source, prior_filed.source);
    assert_eq!(
        prior_after.first_kept_message_id,
        prior_filed.first_kept_message_id
    );

    // Cold reads still settle the retained launch from disk alone, and
    // search follows surviving rows only.
    transcripts::snapshots::reset_cache_for_tests();
    let cold = get_session(&db, &session_id).unwrap().unwrap();
    let task1 = cold.messages.iter().find(|m| m.id == "task1").unwrap();
    assert_eq!(
        task1.tool_result.as_ref().unwrap()["details"]["status"],
        "completed",
        "retained settlement still served after the splice"
    );
    assert_eq!(
        cold.messages
            .iter()
            .find(|m| m.id == "child1")
            .unwrap()
            .content,
        "retained child body"
    );
    assert!(search_messages(&db, "deletemarker", 10).unwrap().is_empty());
    assert_eq!(search_messages(&db, "gammakeep", 10).unwrap().len(), 2);
}

#[test]
fn failed_final_splice_swap_leaves_live_and_foreign_temp_untouched() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);
    seed_chain(&db, &session.id);

    let data_dir = db.data_dir();
    let live_path = transcripts::transcript_path(data_dir, &session.id).unwrap();
    let live_before = std::fs::read(&live_path).unwrap();
    // A foreign temp beside the live file (another writer's staged
    // work) must survive this call's failure path untouched; sweeping
    // cleanup of temps this call did not create is out of bounds.
    let foreign_tmp = live_path.with_extension("jsonl.tmp-foreign-sentinel");
    std::fs::write(&foreign_tmp, b"another writer staged bytes").unwrap();
    let temp_names = |data_dir: &std::path::Path| -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(data_dir.join("sessions"))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp"))
            .collect();
        names.sort();
        names
    };
    let foreign_name = foreign_tmp
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert_eq!(temp_names(data_dir), vec![foreign_name.clone()]);

    // One-pass staging performs no swap of its own: arm the one-shot
    // failure before preparation and require preparation to succeed
    // with exactly one new staged temp beside the foreign one. Any
    // stage swap onto a per-session destination would consume the arm
    // and refuse here. The destination fragment is this session's id,
    // unique to this test's files.
    transcripts::arm_swap_failure_for_test(&session.id);
    let discard_set: std::collections::HashSet<String> =
        ["u3".to_string(), "a3".to_string()].into_iter().collect();
    let proof = transcripts::prepare_splice_discard(
        data_dir,
        &session.id,
        &discard_set,
        true,
        transcripts::SpliceOverlayPolicy::Preserve,
    )
    .unwrap()
    .expect("preparation stages in one pass without any swap");
    let staged_names = temp_names(data_dir);
    assert_eq!(
        staged_names.len(),
        2,
        "exactly the foreign temp and this call's staged owner: {staged_names:?}"
    );
    assert!(staged_names.contains(&foreign_name));

    // The single remaining swap is the commit rename onto the live
    // path; its injected failure must surface as an error and leave
    // the staged owner where it was staged, the live transcript
    // byte-identical, and the foreign temp untouched.
    let error = transcripts::commit_splice_discard(data_dir, &session.id, &proof).unwrap_err();
    assert!(
        error.to_string().contains("injected swap failure"),
        "commit must surface the injected swap failure: {error}"
    );
    assert_eq!(
        std::fs::read(&live_path).unwrap(),
        live_before,
        "a failed commit swap must leave the live transcript untouched"
    );
    assert_eq!(
        std::fs::read(&foreign_tmp).unwrap(),
        b"another writer staged bytes",
        "a foreign temp must never be cleaned up by this call"
    );
    assert_eq!(
        temp_names(data_dir),
        staged_names,
        "a failed commit swap leaves its staged owner in place"
    );

    // Dropping the proof removes only its own staged temp.
    drop(proof);
    assert_eq!(
        temp_names(data_dir),
        vec![foreign_name],
        "dropping the proof must remove only its own staged temp"
    );
    assert_eq!(
        std::fs::read(&foreign_tmp).unwrap(),
        b"another writer staged bytes",
        "a foreign temp must never be cleaned up by this call"
    );
    assert_eq!(
        std::fs::read(&live_path).unwrap(),
        live_before,
        "a failed staged swap must leave the live transcript untouched"
    );

    // No loss: the untouched live transcript still serves the full
    // pre-delete history, and an unarmed retry applies the delete
    // through the same one-pass splice.
    assert_eq!(
        served_ids(&db, &session.id),
        vec!["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4"]
    );
    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_after_delete(&db, &session.id);
}

#[test]
fn splice_falls_back_when_checkpoint_anchor_is_forward_of_its_line() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    // A retained anchor (`a2`) filed before its own row: one-pass
    // staging meets the checkpoint before the anchor is streamed, so
    // coverage cannot be proven either way and the splice must fall
    // back to the full rewrite instead of guessing.
    let record = checkpoint(
        "cp-forward",
        "a2",
        None,
        tail_entry("a2", "assistant", "betakeep second answer"),
        "2026-01-01T00:00:08Z",
    );
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let owner = std::fs::read_to_string(&path).unwrap();
    let checkpoint_line = format!(
        "{{\"type\":\"compaction\",{}}}\n",
        serde_json::to_string(&record)
            .unwrap()
            .trim_start_matches('{')
            .trim_end_matches('}')
    );
    let mut rebuilt = String::new();
    for line in owner.lines() {
        if line.contains("\"a2\"") && line.contains("\"type\":\"message\"") {
            rebuilt.push_str(checkpoint_line.trim_end_matches('\n'));
            rebuilt.push('\n');
        }
        rebuilt.push_str(line);
        rebuilt.push('\n');
    }
    std::fs::write(&path, rebuilt).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    let live_before = std::fs::read(&path).unwrap();

    let discard_set: std::collections::HashSet<String> =
        ["u3".to_string(), "a3".to_string()].into_iter().collect();
    let splice = transcripts::prepare_splice_discard(
        db.data_dir(),
        &session.id,
        &discard_set,
        true,
        transcripts::SpliceOverlayPolicy::Preserve,
    )
    .unwrap();
    assert!(
        splice.is_none(),
        "a forward anchor cannot be proven in one pass; the splice must fall back"
    );
    assert_eq!(std::fs::read(&path).unwrap(), live_before);
    let leftovers: Vec<String> = std::fs::read_dir(db.data_dir().join("sessions"))
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains(".tmp"))
        .collect();
    assert_eq!(
        leftovers,
        Vec::<String>::new(),
        "no staged temp survives a refusal"
    );

    // The production delete still applies through the fallback rewrite.
    let result = delete_messages_scoped(&db, &session.id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        served_ids(&db, &session.id),
        vec!["u1", "a1", "u2", "a2", "u4", "a4"]
    );
}

#[test]
fn splice_falls_back_when_checkpoint_anchor_is_dangling() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    four_turns(&db, &session.id);

    // The through anchor names no row in the file: one-pass staging
    // can never stream it, so the splice must fall back instead of
    // treating the missing anchor as covering nothing.
    let record = checkpoint(
        "cp-dangling",
        "ghost",
        Some("a1"),
        tail_entry("a1", "assistant", "alphakeep first answer"),
        "2026-01-01T00:00:08Z",
    );
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let owner = std::fs::read_to_string(&path).unwrap();
    let checkpoint_line = format!(
        "{{\"type\":\"compaction\",{}}}\n",
        serde_json::to_string(&record)
            .unwrap()
            .trim_start_matches('{')
            .trim_end_matches('}')
    );
    std::fs::write(&path, format!("{owner}{checkpoint_line}")).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    let live_before = std::fs::read(&path).unwrap();

    let discard_set: std::collections::HashSet<String> =
        ["u3".to_string(), "a3".to_string()].into_iter().collect();
    let splice = transcripts::prepare_splice_discard(
        db.data_dir(),
        &session.id,
        &discard_set,
        true,
        transcripts::SpliceOverlayPolicy::Preserve,
    )
    .unwrap();
    assert!(
        splice.is_none(),
        "a dangling anchor cannot be proven in one pass; the splice must fall back"
    );
    assert_eq!(std::fs::read(&path).unwrap(), live_before);
    let leftovers: Vec<String> = std::fs::read_dir(db.data_dir().join("sessions"))
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains(".tmp"))
        .collect();
    assert_eq!(
        leftovers,
        Vec::<String>::new(),
        "no staged temp survives a refusal"
    );
}
#[test]
fn prepare_tail_splice_refuses_physical_through_into_tail() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for (id, ts) in [
        ("keep1", "2026-01-01T00:00:00Z"),
        ("tail1", "2026-01-01T00:00:01Z"),
        ("tail2", "2026-01-01T00:00:02Z"),
    ] {
        append_message(&db, &session.id, &msg(id, "user", id, ts), None).unwrap();
    }
    // Same out-of-order legacy shape as the locked-path test: the
    // checkpoint line sits before the anchored row in the file, its
    // only tail anchor is the physical `through_message_id`, and it
    // carries no source/logical anchor.
    let record = CompactionRecord {
        id: "cp-offlock-physical".into(),
        summary: "legacy physical through".into(),
        first_kept_message_id: Some("keep1".into()),
        through_message_id: "tail2".into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 100,
        usage: None,
        retained_tail: None,
        details: None,
        provider_id: None,
        model_id: None,
        source: None,
        created_at: "2026-01-01T00:00:03Z".into(),
    };
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let owner = std::fs::read_to_string(&path).unwrap();
    let checkpoint_line = format!(
        "{{\"type\":\"compaction\",{}}}\n",
        serde_json::to_string(&record)
            .unwrap()
            .trim_start_matches('{')
            .trim_end_matches('}')
    );
    let mut rebuilt = String::new();
    for line in owner.lines() {
        if line.contains("\"tail1\"") && line.contains("\"type\":\"message\"") {
            rebuilt.push_str(checkpoint_line.trim_end_matches('\n'));
            rebuilt.push('\n');
        }
        rebuilt.push_str(line);
        rebuilt.push('\n');
    }
    std::fs::write(&path, rebuilt).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    let live_before = std::fs::read(&path).unwrap();

    let prepared = match prepare_tail_splice(db.data_dir(), &session.id, "tail1") {
        Some(Err(error)) => error,
        Some(Ok(_)) => panic!("physical through into the tail must refuse off-lock"),
        None => panic!("preparation must decide, not doubt"),
    };
    assert!(
        prepared
            .to_string()
            .contains("CONFLICT: tail deletion crosses a compaction record"),
        "physical through into the tail must refuse off-lock too, got {prepared}"
    );
    assert_eq!(std::fs::read(&path).unwrap(), live_before);
}
