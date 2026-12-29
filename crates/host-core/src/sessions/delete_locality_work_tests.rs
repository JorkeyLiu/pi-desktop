use super::*;
use serde_json::json;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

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

fn insert_raw_message(
    db: &Database,
    session_id: &str,
    id: &str,
    seq: i64,
    turn_id: Option<&str>,
    text: &str,
    created_at: i64,
) {
    db.conn()
        .execute(
            "INSERT INTO messages (id, session_id, turn_id, seq, role, tool_name, is_error, text, created_at, streaming)
             VALUES (?1, ?2, ?3, ?4, 'assistant', NULL, 0, ?5, ?6, 0)",
            params![id, session_id, turn_id, seq, text, created_at],
        )
        .unwrap();
}

fn insert_raw_turn(db: &Database, session_id: &str, id: &str, started_at: i64) {
    db.conn()
        .execute(
            "INSERT INTO turns (id, session_id, status, started_at) VALUES (?1, ?2, 'completed', ?3)",
            params![id, session_id, started_at],
        )
        .unwrap();
}

fn append_four(db: &Database, session_id: &str) {
    for message in [
        msg("u1", "user", "first question", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "first answer", "2026-01-01T00:00:01Z"),
        msg("u2", "user", "second question", "2026-01-01T00:00:02Z"),
        msg("a2", "assistant", "second answer", "2026-01-01T00:00:03Z"),
    ] {
        append_message(db, session_id, &message, None).unwrap();
    }
}

fn index_ids_seqs(db: &Database, session_id: &str) -> Vec<(String, i64)> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, seq FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
        )
        .unwrap();
    let rows = stmt
        .query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .unwrap();
    rows.map(|row| row.unwrap()).collect()
}

fn fts_count(db: &Database, term: &str) -> i64 {
    db.conn()
        .query_row(
            "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?1",
            params![term],
            |row| row.get(0),
        )
        .unwrap()
}

/// Populated ownership must stay exactly the original join: valid rows
/// are owned; NULL turn ids, turns of another session, and turns that
/// no longer exist (drift) are absent.
#[test]
fn populated_ownership_matches_original_join_including_orphans_and_drift() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let other = create_session(&db, None, None, None, None, None).unwrap();
    insert_raw_turn(&db, &session.id, "turn-a", 1);
    insert_raw_turn(&db, &session.id, "turn-drift", 2);
    insert_raw_turn(&db, &other.id, "turn-other", 3);
    insert_raw_message(&db, &session.id, "m-valid", 0, Some("turn-a"), "valid", 10);
    insert_raw_message(
        &db,
        &session.id,
        "m-valid-2",
        1,
        Some("turn-a"),
        "valid2",
        11,
    );
    insert_raw_message(&db, &session.id, "m-null", 2, None, "null", 12);
    insert_raw_message(
        &db,
        &session.id,
        "m-cross",
        3,
        Some("turn-other"),
        "cross",
        13,
    );
    insert_raw_message(
        &db,
        &session.id,
        "m-drift",
        4,
        Some("turn-drift"),
        "drift",
        14,
    );
    insert_raw_message(
        &db,
        &other.id,
        "m-other",
        0,
        Some("turn-other"),
        "other",
        15,
    );
    db.conn()
        .execute(
            "INSERT INTO turns (id, session_id, status, started_at) VALUES ('turn-running', ?1, 'running', 4)",
            params![session.id],
        )
        .unwrap();
    insert_raw_message(
        &db,
        &session.id,
        "m-running",
        5,
        Some("turn-running"),
        "running",
        16,
    );
    db.conn()
        .execute("DELETE FROM turns WHERE id = 'turn-drift'", [])
        .unwrap();

    // Oracle: the original join, run verbatim against the same state.
    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached(
            "SELECT m.id, m.turn_id
             FROM messages m
             JOIN turns t ON t.id = m.turn_id AND t.session_id = m.session_id
             WHERE m.session_id = ?1 AND m.turn_id IS NOT NULL",
        )
        .unwrap();
    let rows = stmt
        .query_map(params![session.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .unwrap();
    let expected: HashMap<String, String> = rows.map(|row| row.unwrap()).collect();

    let ownership = reliable_turn_ownership(&db, &session.id).unwrap();
    assert_eq!(ownership, expected);
    assert_eq!(ownership.get("m-valid").map(String::as_str), Some("turn-a"));
    assert!(!ownership.contains_key("m-null"));
    assert!(
        !ownership.contains_key("m-cross"),
        "wrong-session turn leaked"
    );
    assert!(!ownership.contains_key("m-drift"), "drifted turn leaked");
    assert!(!ownership.contains_key("m-other"), "other session leaked");
    assert_eq!(
        ownership.get("m-running").map(String::as_str),
        Some("turn-running"),
        "running-turn ownership parity"
    );
}

/// The splice commit must resequence only survivors whose target seq
/// actually moves. With discarded holes at positions 2 and 5, the
/// prefix (positions 0-1) is already correct, positions 3-4 shift by
/// one, and positions 6-9 shift by two. Counted by trigger, not time.
#[test]
fn splice_commit_updates_only_shifted_survivors_with_multiple_holes() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for seq in 0..10i64 {
        let text = match seq {
            2 => "discardedterm two".to_string(),
            9 => "survivorterm nine".to_string(),
            _ => format!("row {seq}"),
        };
        insert_raw_message(
            &db,
            &session.id,
            &format!("m{seq}"),
            seq,
            None,
            &text,
            100 + seq,
        );
    }
    db.conn()
        .execute_batch(
            "CREATE TABLE seq_update_log(id TEXT NOT NULL);
             CREATE TRIGGER locality_seq_log_trg
             AFTER UPDATE OF seq ON messages
             BEGIN INSERT INTO seq_update_log VALUES (NEW.id); END;",
        )
        .unwrap();
    let plan = SpliceScopedPlan {
        discarded_ids: vec!["m2".to_string(), "m5".to_string()],
        physical_ids: (0..10).map(|seq| format!("m{seq}")).collect(),
        retired_roots: Vec::new(),
        revision_root: None,
        index_columns: HashMap::new(),
    };
    let baseline = db.cert_counters();
    commit_splice_scoped_db(&db, &session.id, &plan, baseline).unwrap();

    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached("SELECT id FROM seq_update_log")
        .unwrap();
    let rows = stmt.query_map([], |row| row.get::<_, String>(0)).unwrap();
    let updated: Vec<String> = rows.map(|row| row.unwrap()).collect();
    assert_eq!(
        updated,
        vec!["m3", "m4", "m6", "m7", "m8", "m9"],
        "only shifted survivors may be updated, in ascending order"
    );
    assert_eq!(
        index_ids_seqs(&db, &session.id),
        vec![
            ("m0".to_string(), 0),
            ("m1".to_string(), 1),
            ("m3".to_string(), 2),
            ("m4".to_string(), 3),
            ("m6".to_string(), 4),
            ("m7".to_string(), 5),
            ("m8".to_string(), 6),
            ("m9".to_string(), 7),
        ]
    );
    assert_eq!(
        fts_count(&db, "discardedterm"),
        0,
        "deleted row left in FTS"
    );
    assert_eq!(fts_count(&db, "survivorterm"), 1, "survivor lost from FTS");
}

/// Corruption of any single survivor index column must refuse the
/// splice and fall back to the full reseat, which repairs the stored
/// columns from the transcript. One fresh database per column.
#[test]
fn survivor_column_corruption_falls_back_and_repairs_each_column() {
    let corruptions: [(&str, &str); 6] = [
        (
            "text",
            "UPDATE messages SET text = 'corruptedword' WHERE id = 'a3'",
        ),
        ("role", "UPDATE messages SET role = 'bogus' WHERE id = 'a3'"),
        (
            "tool_name",
            "UPDATE messages SET tool_name = 'bogus-tool' WHERE id = 'a3'",
        ),
        (
            "is_error",
            "UPDATE messages SET is_error = 1 WHERE id = 'a3'",
        ),
        (
            "created_at",
            "UPDATE messages SET created_at = created_at + 777000 WHERE id = 'a3'",
        ),
        (
            "streaming",
            "UPDATE messages SET streaming = 99 WHERE id = 'a3'",
        ),
    ];
    for (column, sql) in corruptions {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_four(&db, &session.id);
        append_message(
            &db,
            &session.id,
            &msg("u3", "user", "third question", "2026-01-01T00:00:04Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &msg("a3", "assistant", "survivoranswer", "2026-01-01T00:00:05Z"),
            None,
        )
        .unwrap();
        let original: (
            String,
            Option<String>,
            i64,
            Option<String>,
            i64,
            Option<i64>,
        ) = db
            .conn()
            .query_row(
                "SELECT role, tool_name, is_error, text, created_at, streaming
                 FROM messages WHERE id = 'a3'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        db.conn().execute(sql, []).unwrap();

        let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None)
            .unwrap_or_else(|error| panic!("{column}: delete failed: {error}"));
        assert_eq!(
            result.deleted_ids,
            vec!["u2".to_string(), "a2".to_string()],
            "{column}: wrong discard"
        );
        let repaired: (
            String,
            Option<String>,
            i64,
            Option<String>,
            i64,
            Option<i64>,
        ) = db
            .conn()
            .query_row(
                "SELECT role, tool_name, is_error, text, created_at, streaming
                 FROM messages WHERE id = 'a3'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(repaired, original, "{column}: survivor column not repaired");
        assert_eq!(
            index_ids_seqs(&db, &session.id),
            vec![
                ("u1".to_string(), 0),
                ("a1".to_string(), 1),
                ("u3".to_string(), 2),
                ("a3".to_string(), 3),
            ],
            "{column}: reseat sequence wrong"
        );
        assert_eq!(
            fts_count(&db, "survivoranswer"),
            1,
            "{column}: FTS lost survivor"
        );
        assert_eq!(
            fts_count(&db, "corruptedword"),
            0,
            "{column}: FTS kept corruption"
        );
    }
}

/// A stored sequence that is not exactly 0..n over the physical ids
/// must refuse the splice and be repaired by the full reseat.
#[test]
fn seq_drift_falls_back_and_repairs() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_four(&db, &session.id);
    db.conn()
        .execute(
            "UPDATE messages SET seq = seq + 100 WHERE session_id = ?1",
            params![session.id],
        )
        .unwrap();
    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert_eq!(
        index_ids_seqs(&db, &session.id),
        vec![("u1".to_string(), 0), ("a1".to_string(), 1)]
    );
}

/// A stored row beyond the physical sequence (extra index row the
/// transcript does not know) must not panic the splice proof; the
/// proof refuses and the full reseat drops the stray row.
#[test]
fn extra_stored_row_beyond_physical_ids_does_not_panic_and_reseats() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_four(&db, &session.id);
    insert_raw_message(&db, &session.id, "extra-row", 4, None, "extra", 9999);
    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert_eq!(
        index_ids_seqs(&db, &session.id),
        vec![("u1".to_string(), 0), ("a1".to_string(), 1)]
    );
}

/// Removing the redundant ownership re-read at prepared commit must
/// not remove the fresh indexed-roots revalidation: a root indexed
/// after preparation still forces Fallback.
#[test]
fn prepared_commit_still_revalidates_indexed_roots_fresh() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_four(&db, &session.id);
    let capture = capture_scoped_splice(&db, &session.id).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &session.id, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO message_revisions (id, session_id, root_user_id, revision_index, created_at)
             VALUES ('rev-ghost', ?1, 'ghost-root', 1, 1)",
            params![session.id],
        )
        .unwrap();
    let outcome = commit_prepared_scoped_splice(&db, &session.id, prepared).unwrap();
    assert!(
        matches!(outcome, PreparedCommit::Fallback),
        "fresh ghost root must force fallback"
    );
    assert_eq!(index_ids_seqs(&db, &session.id).len(), 4);
}

/// Same fresh-roots revalidation for the prepared scoped-full gate.
#[test]
fn prepared_full_validation_still_revalidates_indexed_roots_fresh() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_four(&db, &session.id);
    let capture = capture_scoped_full(&db, &session.id).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &session.id, "u2", "after", &capture)
        .unwrap()
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO message_revisions (id, session_id, root_user_id, revision_index, created_at)
             VALUES ('rev-ghost', ?1, 'ghost-root', 1, 1)",
            params![session.id],
        )
        .unwrap();
    let outcome = validate_prepared_scoped_full(&db, &session.id, &prepared).unwrap();
    assert!(
        matches!(outcome, PreparedCommit::Fallback),
        "fresh ghost root must force fallback"
    );
}

fn light_proj(id: &str, protected: bool) -> delete_options::LightProjection {
    delete_options::LightProjection {
        id: id.to_string(),
        role: "assistant".to_string(),
        parent_present: false,
        nested_present: false,
        steering: None,
        session_message_present: protected,
        revision_root_id: None,
        active_revision: None,
    }
}

/// Run `f` under a SQLite progress handler firing on every VM
/// instruction and return its result with the instruction count.
fn measure_vm<R>(db: &Database, f: impl FnOnce() -> R) -> (R, u64) {
    extern "C" fn progress_callback(arg: *mut std::ffi::c_void) -> std::ffi::c_int {
        let counter = unsafe { &*(arg as *const AtomicU64) };
        counter.fetch_add(1, Ordering::Relaxed);
        0
    }
    let counter = Arc::new(AtomicU64::new(0));
    let counter_arg = Arc::as_ptr(&counter) as *mut std::ffi::c_void;
    let conn = db.conn();
    let handle = unsafe { conn.handle() };
    unsafe {
        rusqlite::ffi::sqlite3_progress_handler(handle, 1, Some(progress_callback), counter_arg);
    }
    let result = f();
    unsafe {
        rusqlite::ffi::sqlite3_progress_handler(handle, 0, None, std::ptr::null_mut());
    }
    (result, counter.load(Ordering::Relaxed))
}

/// RAII removal of the `sqlite3_trace_v2` hook installed by
/// `trace_sqls`: dropping the guard unregisters the callback before
/// the collector it points into can drop, on every exit path —
/// normal return and unwinding panic alike.
struct StatementTraceGuard {
    handle: *mut rusqlite::ffi::sqlite3,
}

impl Drop for StatementTraceGuard {
    fn drop(&mut self) {
        unsafe {
            rusqlite::ffi::sqlite3_trace_v2(self.handle, 0, None, std::ptr::null_mut());
        }
    }
}

/// Run `f` under `sqlite3_trace_v2` statement tracing and return its
/// result with the expanded SQL of every statement executed in
/// between. This is query-shape evidence, not a call count: it proves
/// which statement shapes a phase actually ran, independently of the
/// mandatory all-survivor column/sequence scans sharing the commit.
fn trace_sqls<R>(db: &Database, f: impl FnOnce() -> R) -> (R, Vec<String>) {
    unsafe extern "C" fn trace_callback(
        _event: u32,
        arg: *mut std::ffi::c_void,
        stmt: *mut std::ffi::c_void,
        _extra: *mut std::ffi::c_void,
    ) -> std::ffi::c_int {
        let sqls = unsafe { &*(arg as *const Mutex<Vec<String>>) };
        let raw = unsafe {
            rusqlite::ffi::sqlite3_expanded_sql(stmt as *mut rusqlite::ffi::sqlite3_stmt)
        };
        if !raw.is_null() {
            let text = unsafe { std::ffi::CStr::from_ptr(raw) }
                .to_string_lossy()
                .into_owned();
            // `sqlite3_expanded_sql` hands back SQLite-owned memory;
            // the copy above is ours, so release the original.
            unsafe {
                rusqlite::ffi::sqlite3_free(raw.cast::<std::ffi::c_void>());
            }
            if let Ok(mut guard) = sqls.lock() {
                guard.push(text);
            }
        }
        0
    }
    let collected = Arc::new(Mutex::new(Vec::new()));
    let arg = Arc::as_ptr(&collected) as *mut std::ffi::c_void;
    let handle = unsafe { db.conn().handle() };
    unsafe {
        rusqlite::ffi::sqlite3_trace_v2(
            handle,
            rusqlite::ffi::SQLITE_TRACE_STMT,
            Some(trace_callback),
            arg,
        );
    }
    // Declared after `collected`, so the guard drops (and unregisters
    // the callback) before the collector — including when `f` panics
    // and this frame unwinds.
    let _guard = StatementTraceGuard { handle };
    let result = f();
    let sqls = collected.lock().unwrap().clone();
    (result, sqls)
}

/// The retired whole-session ownership load's statement shape: the
/// messages/turns join over every row of the session, with no
/// per-message point filter.
fn is_full_ownership_sql(sql: &str) -> bool {
    let lower = sql.to_ascii_lowercase();
    lower.contains("join turns") && lower.contains("m.turn_id") && !lower.contains("m.id =")
}

/// The targeted point-ownership lookup's statement shape: the same
/// join pinned to one message id.
fn is_targeted_owner_sql(sql: &str) -> bool {
    let lower = sql.to_ascii_lowercase();
    lower.contains("join turns") && lower.contains("m.id =")
}

fn ts(index: usize) -> String {
    format!("2026-01-01T00:{:02}:{:02}Z", index / 60, index % 60)
}

/// The populated late-anchor async seam: with hundreds of unrelated
/// rows before the anchor, resolving the turn bound must do bounded
/// point-lookup owner work instead of the whole-session ownership
/// join, whose VM work over the same fixture is measured as the
/// baseline contrast. The seam then applies the turn delete.
#[test]
fn populated_late_anchor_targeted_seam_bounds_owner_work_and_applies() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for i in 0..100usize {
        append_message(
            &db,
            &session.id,
            &msg(&format!("u-f{i}"), "user", "filler question", &ts(2 * i)),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &msg(
                &format!("a-f{i}"),
                "assistant",
                "filler answer",
                &ts(2 * i + 1),
            ),
            None,
        )
        .unwrap();
    }
    let turn2 = begin_turn(&db, &session.id, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u2", "user", "second question", &ts(200)),
        Some(&turn2),
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a2", "assistant", "second answer", &ts(201)),
        Some(&turn2),
    )
    .unwrap();
    end_turn(&db, &turn2, "completed", None, None, false).unwrap();
    let turn3 = begin_turn(&db, &session.id, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u3", "user", "third question", &ts(202)),
        Some(&turn3),
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a3", "assistant", "third answer", &ts(203)),
        Some(&turn3),
    )
    .unwrap();
    end_turn(&db, &turn3, "completed", None, None, false).unwrap();

    // Baseline: the retired whole-session ownership load over the
    // same populated fixture.
    let (ownership, full_vm) =
        measure_vm(&db, || reliable_turn_ownership(&db, &session.id).unwrap());
    assert_eq!(ownership.len(), 4, "only the anchor segment is owned");
    // The shape predicate must actually fire on the retired join's
    // expanded SQL, or the seam/commit assertions below could pass
    // vacuously on a spacing mismatch.
    let (_, baseline_sqls) = trace_sqls(&db, || reliable_turn_ownership(&db, &session.id).unwrap());
    assert!(
        baseline_sqls.iter().any(|sql| is_full_ownership_sql(sql)),
        "predicate must match the full ownership join: {baseline_sqls:?}"
    );

    // Capture carries roots only; the targeted resolution must stay
    // bounded no matter how much unrelated history precedes the anchor.
    // Every statement the pre-commit seam executes is traced: no
    // whole-session ownership join may appear in capture or resolution.
    let stream = stream_scoped_splice(db.data_dir(), &session.id, "u2", "turn")
        .unwrap()
        .unwrap();
    let anchor_rows_len = stream.rows.len();
    let (((capture, turn_end), targeted_vm), seam_sqls) = trace_sqls(&db, || {
        let capture = capture_scoped_splice(&db, &session.id).unwrap();
        let (turn_end, targeted_vm) = measure_vm(&db, || {
            resolve_scoped_splice_turn_end(&db, &session.id, &stream)
        });
        ((capture, turn_end), targeted_vm)
    });
    let turn_end = turn_end.expect("targeted boundary must resolve");
    assert_eq!(turn_end, anchor_rows_len - 2, "boundary is u3");
    assert!(
        targeted_vm < 1000,
        "targeted boundary work {targeted_vm} VM instructions over 204 rows"
    );
    assert!(
        targeted_vm * 3 < full_vm,
        "targeted ({targeted_vm}) must stay well under the full ownership load ({full_vm})"
    );
    assert!(
        !seam_sqls.iter().any(|sql| is_full_ownership_sql(sql)),
        "capture/resolve ran the whole-session ownership join: {seam_sqls:?}"
    );
    assert!(
        seam_sqls.iter().any(|sql| is_targeted_owner_sql(sql)),
        "capture/resolve never ran a targeted owner lookup: {seam_sqls:?}"
    );
    eprintln!(
        "owner work differential: targeted_vm={targeted_vm} full_vm={full_vm}          seam_statements={} commit_statements_pending",
        seam_sqls.len()
    );

    let prepared = stage_scoped_splice(
        db.data_dir(),
        &session.id,
        "turn",
        stream,
        turn_end,
        &capture.indexed_roots,
    )
    .expect("staging must succeed");
    // The commit phase is traced separately: its mandatory survivor
    // column/sequence scans remain, but ownership must be re-resolved
    // with targeted point lookups only. Reintroducing the
    // whole-session ownership load here fails this assertion even
    // though the commit still applies.
    let (outcome, commit_sqls) = trace_sqls(&db, || {
        commit_prepared_scoped_splice(&db, &session.id, prepared)
    });
    let outcome = outcome.unwrap();
    assert!(
        commit_sqls.iter().any(|sql| is_targeted_owner_sql(sql)),
        "commit never re-resolved ownership by targeted lookup: {commit_sqls:?}"
    );
    assert!(
        !commit_sqls.iter().any(|sql| is_full_ownership_sql(sql)),
        "commit ran the whole-session ownership join: {commit_sqls:?}"
    );
    eprintln!(
        "owner work differential: targeted_vm={targeted_vm} full_vm={full_vm}          seam_statements={} commit_statements={}",
        seam_sqls.len(),
        commit_sqls.len()
    );
    let result = match outcome {
        PreparedCommit::Applied(result) => result,
        PreparedCommit::Retry => panic!("populated seam retried instead of applying"),
        PreparedCommit::Fallback => panic!("populated seam fell back instead of applying"),
    };
    assert_eq!(result.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert_eq!(index_ids_seqs(&db, &session.id).len(), 202);
}

/// Steering parity on the async seam: a steering successor owned by
/// the anchor turn stays inside the turn, one owned by another turn
/// cuts it, and one with no proven owner follows the non-steering
/// rule (inside). Driven through stream -> resolve -> stage -> commit.
#[test]
fn async_seam_steering_boundary_parity() {
    // mode: 0 = steerer owned by anchor turn, 1 = other turn, 2 = unowned.
    fn run(mode: u64) -> Vec<String> {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn1 = begin_turn(&db, &session.id, None, None).unwrap();
        let mut steer = msg("steer", "user", "steered", &ts(4));
        steer.steering = Some(true);
        for row in [
            msg("u1", "user", "one", &ts(0)),
            msg("a1", "assistant", "a", &ts(1)),
            msg("u2", "user", "two", &ts(2)),
            msg("a2", "assistant", "a2", &ts(3)),
        ] {
            append_message(&db, &session.id, &row, Some(&turn1)).unwrap();
        }
        let steer_turn = (mode == 0).then_some(turn1.as_str());
        append_message(&db, &session.id, &steer, steer_turn).unwrap();
        append_message(
            &db,
            &session.id,
            &msg("a3", "assistant", "a3", &ts(5)),
            steer_turn,
        )
        .unwrap();
        end_turn(&db, &turn1, "completed", None, None, false).unwrap();
        if mode == 1 {
            // The steerer lands in a different turn after the anchor
            // turn ended: append with no turn, then reassign its
            // index row (and its answer) to the other completed turn
            // directly, the same index state append under that turn
            // would have produced.
            let other = begin_turn(&db, &session.id, None, None).unwrap();
            end_turn(&db, &other, "completed", None, None, false).unwrap();
            db.conn()
                .execute(
                    "UPDATE messages SET turn_id = ?1 WHERE session_id = ?2 AND id IN ('steer', 'a3')",
                    params![other, session.id],
                )
                .unwrap();
        }
        let turn4 = begin_turn(&db, &session.id, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &msg("u4", "user", "four", &ts(6)),
            Some(&turn4),
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &msg("a4", "assistant", "a4", &ts(7)),
            Some(&turn4),
        )
        .unwrap();
        end_turn(&db, &turn4, "completed", None, None, false).unwrap();

        let capture = capture_scoped_splice(&db, &session.id).unwrap();
        let prepared =
            prepare_scoped_splice(&db, db.data_dir(), &session.id, "u2", "turn", &capture)
                .unwrap()
                .unwrap();
        match commit_prepared_scoped_splice(&db, &session.id, prepared).unwrap() {
            PreparedCommit::Applied(result) => result.deleted_ids,
            _other => panic!("mode {mode}: expected Applied"),
        }
    }
    assert_eq!(
        run(0),
        vec![
            "u2".to_string(),
            "a2".to_string(),
            "steer".to_string(),
            "a3".to_string()
        ],
        "same-turn steering stays inside"
    );
    assert_eq!(
        run(1),
        vec!["u2".to_string(), "a2".to_string()],
        "other-turn steering cuts the turn"
    );
    assert_eq!(
        run(2),
        vec![
            "u2".to_string(),
            "a2".to_string(),
            "steer".to_string(),
            "a3".to_string()
        ],
        "unowned steering follows the non-steering rule"
    );
}

/// Fresh boundary drift between preparation and commit (the
/// successor's owning turn now matches the anchor) must retry, never
/// apply the stale range.
#[test]
fn async_commit_boundary_drift_retries() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn2 = begin_turn(&db, &session.id, None, None).unwrap();
    for row in [
        msg("u2", "user", "two", &ts(0)),
        msg("a2", "assistant", "a2", &ts(1)),
    ] {
        append_message(&db, &session.id, &row, Some(&turn2)).unwrap();
    }
    end_turn(&db, &turn2, "completed", None, None, false).unwrap();
    let turn3 = begin_turn(&db, &session.id, None, None).unwrap();
    for row in [
        msg("u3", "user", "three", &ts(2)),
        msg("a3", "assistant", "a3", &ts(3)),
    ] {
        append_message(&db, &session.id, &row, Some(&turn3)).unwrap();
    }
    end_turn(&db, &turn3, "completed", None, None, false).unwrap();

    let capture = capture_scoped_splice(&db, &session.id).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &session.id, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    db.conn()
        .execute(
            "UPDATE messages SET turn_id = ?1 WHERE session_id = ?2 AND id = 'u3'",
            params![turn2, session.id],
        )
        .unwrap();
    let outcome = commit_prepared_scoped_splice(&db, &session.id, prepared).unwrap();
    assert!(
        matches!(outcome, PreparedCommit::Retry),
        "moved boundary must retry"
    );
    assert_eq!(
        index_ids_seqs(&db, &session.id).len(),
        4,
        "retry must not mutate"
    );
}

/// An unknown anchor is streamed doubt (`None`), so the RPC layer
/// falls back to the locked path that answers NOT_FOUND.
#[test]
fn async_stream_unknown_anchor_falls_back() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_four(&db, &session.id);
    assert!(
        stream_scoped_splice(db.data_dir(), &session.id, "nope", "turn").is_none(),
        "unknown anchor must be doubt"
    );
}

/// The targeted running guard: protected rows refuse first; with no
/// running turns the discard clears with no owner lookups; a running
/// turn owning any discarded row (assistant rows included) conflicts;
/// a running turn owning only retained rows clears.
#[test]
fn targeted_guard_running_and_protected_rules() {
    // Running turn owning a discarded hidden assistant row -> CONFLICT.
    {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at) VALUES ('run-1', ?1, 'running', 1)",
                params![session.id],
            )
            .unwrap();
        insert_raw_message(&db, &session.id, "hidden-a", 0, Some("run-1"), "x", 1);
        let mut hidden_a = light_proj("hidden-a", false);
        hidden_a.parent_present = true;
        let discarded = vec![light_proj("u2", false), hidden_a];
        let err = targeted_light_discard_guard(&db, &session.id, &discarded)
            .err()
            .expect("guard refusal");
        assert!(
            err.to_string()
                .contains("CONFLICT: cannot delete messages owned by a running turn"),
            "{err}"
        );
    }
    // A genuinely hidden user row (nested parentage) discarded into a
    // running turn conflicts too: hidden rows are guarded even though
    // they never cut a boundary.
    {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at) VALUES ('run-1', ?1, 'running', 1)",
                params![session.id],
            )
            .unwrap();
        insert_raw_message(&db, &session.id, "hidden-u", 0, Some("run-1"), "x", 1);
        let mut hidden_u = light_proj("hidden-u", false);
        hidden_u.role = "user".to_string();
        hidden_u.nested_present = true;
        let discarded = vec![hidden_u];
        let err = targeted_light_discard_guard(&db, &session.id, &discarded)
            .err()
            .expect("guard refusal");
        assert!(
            err.to_string()
                .contains("CONFLICT: cannot delete messages owned by a running turn"),
            "{err}"
        );
    }
    // Running turn owning only a retained row -> Clear.
    {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at) VALUES ('run-1', ?1, 'running', 1)",
                params![session.id],
            )
            .unwrap();
        insert_raw_message(&db, &session.id, "kept-a", 0, Some("run-1"), "x", 1);
        insert_raw_message(&db, &session.id, "u2", 1, None, "x", 2);
        let discarded = vec![light_proj("u2", false)];
        assert!(matches!(
            targeted_light_discard_guard(&db, &session.id, &discarded).unwrap(),
            TargetedDiscardGuard::Clear
        ));
    }
    // Empty running set -> Clear (and, by construction, no owner
    // lookups run: the guard returns before the per-id loop).
    {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        insert_raw_message(&db, &session.id, "u2", 0, None, "x", 1);
        let discarded = vec![light_proj("u2", false)];
        let (outcome, vm) = measure_vm(&db, || {
            targeted_light_discard_guard(&db, &session.id, &discarded).unwrap()
        });
        assert!(matches!(outcome, TargetedDiscardGuard::Clear));
        assert!(vm < 1000, "empty-running guard work {vm} VM instructions");
    }
    // Protected discarded row refuses before any running logic.
    {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at) VALUES ('run-1', ?1, 'running', 1)",
                params![session.id],
            )
            .unwrap();
        let discarded = vec![light_proj("u2", true)];
        let err = targeted_light_discard_guard(&db, &session.id, &discarded)
            .err()
            .expect("guard refusal");
        assert!(
            err.to_string()
                .contains("PERMISSION_DENIED: session messages cannot be deleted"),
            "{err}"
        );
    }
}

/// A hidden user successor never cuts the targeted boundary, even
/// when another turn owns it and it is not steering-exempt; the next
/// visible user row does. The same row made visible cuts at once.
#[test]
fn targeted_boundary_ignores_hidden_successor() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    insert_raw_turn(&db, &session.id, "turn-a", 1);
    insert_raw_turn(&db, &session.id, "turn-b", 2);
    insert_raw_message(&db, &session.id, "u-anchor", 0, Some("turn-a"), "x", 1);
    insert_raw_message(&db, &session.id, "hidden-u", 1, Some("turn-b"), "x", 2);
    insert_raw_message(&db, &session.id, "u-next", 2, Some("turn-b"), "x", 3);
    let user_proj = |id: &str, hidden: bool| {
        let mut row = light_proj(id, false);
        row.role = "user".to_string();
        row.parent_present = hidden;
        row
    };
    let rows = vec![
        user_proj("u-anchor", false),
        user_proj("hidden-u", true),
        user_proj("u-next", false),
    ];
    let end = delete_options::targeted_turn_end(&db, &session.id, &rows, 0)
        .expect("targeted boundary must resolve");
    assert_eq!(end, 2, "hidden successor is passed; visible u-next cuts");
    let mut visible = rows.clone();
    visible[1].parent_present = false;
    let end = delete_options::targeted_turn_end(&db, &session.id, &visible, 0)
        .expect("targeted boundary must resolve");
    assert_eq!(end, 1, "the same successor visible cuts at its slot");
}
