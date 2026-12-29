//! Phase-1 RED regressions for the two remaining scoped-delete gaps:
//!
//! 1. The crash window between publishing the new transcript file and
//!    committing the database index transaction. Today a death (or an
//!    in-process commit failure) in that window leaves stale `messages`
//!    rows, a stale `sessions.last_seq`, and stale FTS/search hits for
//!    rows the transcript no longer contains, and nothing reconciles
//!    them at reopen or before the next search/append. The desired
//!    behavior is a durable scoped intent written before the rename
//!    (synced, directory-synced) and replayed — guarded against current
//!    source and database drift — before reopen completes, before
//!    search, and before the next write; replay must be idempotent and
//!    must preserve unrelated newer database-only state.
//! 2. Repeated ordinary turn/after deletes re-reading every unrelated
//!    survivor's `text` column from the database on each delete. Once a
//!    successful local delete has established a connection-local
//!    validation certificate for the exact surviving state, later
//!    deletes of the same connection may reuse it (zero unrelated
//!    survivor TEXT work) only while every invalidation input still
//!    matches: current source recheck, the connection counter sample
//!    (`total_changes()` covers same-connection writes, direct FTS
//!    shadow writes included; `data_version` covers external commits;
//!    `schema_version` covers DDL) bound before the validation
//!    decision and revalidated inside the committing transaction,
//!    and no external `data_version` change. Any miss takes the
//!    existing strict validation/full reseat unchanged. Ordinary
//!    deletes, replay, and tail cuts run NO FTS5 integrity-check,
//!    rebuild, or global WAL checkpoint: the baseline invariant is
//!    that `messages` triggers maintain the external-content FTS
//!    index, and direct FTS shadow writes are out of contract
//!    (neither detected globally nor repaired by ordinary deletes). The certificate is
//!    connection-local and is re-established strictly after restart;
//!    it is derived only from a known-local successful deletion plus
//!    a current source recheck, never from file stamps alone, and it
//!    never replaces the durable retained child-body proof.
//!
//! The crash tests are deterministic: the post-swap hook panics after
//! the rename + directory sync and before any caller database
//! transaction, and the ABORT tests fail the index transaction's
//! final statement in-process. Tests marked GUARD already pass on the
//! current strict-validation code and exist to pin behavior the
//! certificate must not weaken; the rest are expected RED until the
//! production implementation lands.

use super::*;
use serde_json::json;
use std::sync::{Arc, Mutex};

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

fn ts(index: usize) -> String {
    format!("2026-01-01T00:{:02}:{:02}Z", index / 60, index % 60)
}

/// Three completed turns. The middle turn carries the unique
/// `zebradiscarded` term; the last turn's assistant row carries the
/// unique survivor term.
fn three_turn_session(db: &Database) -> (String, String, String, String) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    let mut turns = Vec::new();
    for (user, assistant, user_text, assistant_text) in [
        ("u1", "a1", "first question", "first answer"),
        (
            "u2",
            "a2",
            "zebradiscarded question",
            "zebradiscarded answer",
        ),
        ("u3", "a3", "third question", "giraffesurvivor answer"),
    ] {
        let turn = begin_turn(db, &sid, None, None).unwrap();
        let base = turns.len() * 2;
        append_message(
            db,
            &sid,
            &msg(user, "user", user_text, &ts(base)),
            Some(&turn),
        )
        .unwrap();
        append_message(
            db,
            &sid,
            &msg(assistant, "assistant", assistant_text, &ts(base + 1)),
            Some(&turn),
        )
        .unwrap();
        end_turn(db, &turn, "completed", None, None, false).unwrap();
        turns.push(turn);
    }
    (sid, turns[0].clone(), turns[1].clone(), turns[2].clone())
}

fn plain_four_turn_session(db: &Database) -> String {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    for (index, (user, assistant, user_text, assistant_text)) in [
        ("u1", "a1", "first question", "first answer"),
        (
            "u2",
            "a2",
            "zebradiscarded question",
            "zebradiscarded answer",
        ),
        ("u3", "a3", "third question", "third answer"),
        ("u4", "a4", "fourth question", "ottersurvivorterm answer"),
    ]
    .into_iter()
    .enumerate()
    {
        append_message(
            db,
            &sid,
            &msg(user, "user", user_text, &ts(index * 2)),
            None,
        )
        .unwrap();
        append_message(
            db,
            &sid,
            &msg(assistant, "assistant", assistant_text, &ts(index * 2 + 1)),
            None,
        )
        .unwrap();
    }
    sid
}

fn index_rows(db: &Database, session_id: &str) -> Vec<(String, i64, Option<String>)> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, seq, turn_id FROM messages
             WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
        )
        .unwrap();
    let rows = stmt
        .query_map(params![session_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap();
    rows.map(|row| row.unwrap()).collect()
}

fn last_seq(db: &Database, session_id: &str) -> i64 {
    db.conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn detail_ids(db: &Database, session_id: &str) -> Vec<String> {
    get_session(db, session_id)
        .unwrap()
        .unwrap()
        .messages
        .iter()
        .map(|message| message.id.clone())
        .collect()
}

fn search_session_ids(db: &Database, term: &str) -> Vec<String> {
    crate::session_search::search(db, term, 0, 30)
        .unwrap()
        .hits
        .iter()
        .map(|hit| hit.session.id.clone())
        .collect()
}

fn transcript_text(db: &Database, session_id: &str) -> String {
    std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), session_id).unwrap())
        .unwrap()
}

fn stored_text(db: &Database, message_id: &str) -> Option<String> {
    db.conn()
        .query_row(
            "SELECT text FROM messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .unwrap()
}

/// Representative sequence: prepare/commit a scoped turn delete, die
/// after the transcript rename but before the database transaction,
/// reopen, then search and append. The reopen must replay the scoped
/// intent so the index, `last_seq`, and search agree with the file;
/// survivor turn ownership (database-only state) must survive replay.
#[test]
fn post_swap_crash_then_reopen_search_and_append_are_consistent() {
    let mut db = test_db();
    let (sid, turn1, _turn2, turn3) = three_turn_session(&db);
    assert!(search_session_ids(&db, "zebradiscarded").contains(&sid));

    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    }));
    assert!(
        crashed.is_err(),
        "the post-swap crash hook must fire before the database transaction"
    );
    // Precondition: the window was really crossed — the new file is
    // authoritative and no longer contains the discarded turn.
    let file = transcript_text(&db, &sid);
    assert!(
        !file.contains("zebradiscarded"),
        "precondition: rename landed before the crash"
    );
    assert!(file.contains("giraffesurvivor"));

    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["u1", "a1", "u3", "a3"]);
    assert_eq!(
        index_rows(reopened, &sid),
        vec![
            ("u1".to_string(), 0, Some(turn1.clone())),
            ("a1".to_string(), 1, Some(turn1.clone())),
            ("u3".to_string(), 2, Some(turn3.clone())),
            ("a3".to_string(), 3, Some(turn3.clone())),
        ],
        "reopen recovery must realign the index with the published file \
         without reseating away database-only turn ownership"
    );
    assert_eq!(last_seq(reopened, &sid), 4);
    assert!(
        !search_session_ids(reopened, "zebradiscarded").contains(&sid),
        "stale index row must not be searchable after reopen"
    );
    assert!(search_session_ids(reopened, "giraffesurvivor").contains(&sid));

    // The next write after recovery appends at the recovered tail.
    append_message(
        reopened,
        &sid,
        &msg("u4", "user", "newappendterm question", &ts(10)),
        None,
    )
    .unwrap();
    append_message(
        reopened,
        &sid,
        &msg("a4", "assistant", "newappendterm answer", &ts(11)),
        None,
    )
    .unwrap();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert_eq!(last_seq(reopened, &sid), 6);
    let seqs: Vec<(String, i64)> = index_rows(reopened, &sid)
        .into_iter()
        .map(|(id, seq, _)| (id, seq))
        .collect();
    assert_eq!(
        seqs,
        vec![
            ("u1".to_string(), 0),
            ("a1".to_string(), 1),
            ("u3".to_string(), 2),
            ("a3".to_string(), 3),
            ("u4".to_string(), 4),
            ("a4".to_string(), 5),
        ]
    );
    assert!(search_session_ids(reopened, "newappendterm").contains(&sid));

    // Replay is idempotent: a second reopen changes nothing.
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert_eq!(last_seq(reopened, &sid), 6);
    assert!(!search_session_ids(reopened, "zebradiscarded").contains(&sid));
}

/// Same window, but the failure is in-process: the index transaction
/// aborts on its final statement after the rename. The error return
/// must not leave stale rows exposed to search or to the next append
/// on the same connection — recovery is retried before the next
/// database consumer (here: search, then append).
#[test]
fn inprocess_abort_after_rename_recovers_before_search_and_append() {
    let db = test_db();
    let (sid, turn1, _turn2, turn3) = three_turn_session(&db);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_splice_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected splice failure'); END;",
        )
        .unwrap();
    let error = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap_err();
    assert!(
        error.to_string().contains("injected splice failure"),
        "{error}"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_splice_commit;")
        .unwrap();
    // Precondition: the rename landed, so the file is ahead of the index.
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));

    assert!(
        !search_session_ids(&db, "zebradiscarded").contains(&sid),
        "a failed commit must recover (or fence) before search can \
         expose the discarded rows still sitting in the index"
    );
    assert_eq!(
        index_rows(&db, &sid),
        vec![
            ("u1".to_string(), 0, Some(turn1.clone())),
            ("a1".to_string(), 1, Some(turn1.clone())),
            ("u3".to_string(), 2, Some(turn3.clone())),
            ("a3".to_string(), 3, Some(turn3.clone())),
        ]
    );
    assert_eq!(last_seq(&db, &sid), 4);

    append_message(
        &db,
        &sid,
        &msg("u4", "user", "newappendterm question", &ts(10)),
        None,
    )
    .unwrap();
    assert_eq!(last_seq(&db, &sid), 5);
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u3", "a3", "u4"]);
    assert!(search_session_ids(&db, "newappendterm").contains(&sid));
}

fn branch(id: &str, answer_id: &str, answer: &str, ts: &str) -> Vec<UiMessage> {
    let mut root = msg(id, "user", "redo it", ts);
    root.revision_root_id = Some(id.into());
    let mut reply = msg(answer_id, "assistant", answer, ts);
    reply.content = answer.into();
    vec![root, reply]
}

fn seed_two_version_family(
    db: &Database,
    session_id: &str,
    root: &str,
    first_reply: &str,
    second_reply: &str,
    ts: &str,
) {
    let branch1 = branch(root, first_reply, "first", ts);
    let branch2 = branch(root, second_reply, "second", ts);
    save_message_revision(db, session_id, root, &branch1, false).unwrap();
    save_message_revision(db, session_id, root, &branch2, true).unwrap();
    let mut live_root = branch2[0].clone();
    live_root.revision_count = Some(2);
    live_root.active_revision = Some(2);
    append_message(db, session_id, &live_root, None).unwrap();
    append_message(db, session_id, &branch2[1], None).unwrap();
}

/// The full-rewrite fallback has the same file-first window. Replay
/// must retire exactly the deleted turn's revision family, keep the
/// retained family (payloads still activatable — archive semantics),
/// preserve survivor turn ownership, and be idempotent across reopens.
#[test]
fn abort_on_rewrite_path_replays_retirement_and_preserves_families() {
    let mut db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    seed_two_version_family(&db, &sid, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &sid,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &msg("u2", "user", "second question", "2026-01-01T00:00:04Z"),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg("a9", "assistant", "second answer", "2026-01-01T00:00:05Z"),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();

    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_rewrite_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected rewrite failure'); END;",
        )
        .unwrap();
    let error = delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).unwrap_err();
    assert!(
        error.to_string().contains("injected rewrite failure"),
        "{error}"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_rewrite_commit;")
        .unwrap();
    // Precondition: the rewrite already published the file.
    assert!(!transcript_text(&db, &sid).contains("\"a1second\""));

    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["u0", "r0b", "u2", "a9"]);
    assert_eq!(
        index_rows(reopened, &sid)
            .into_iter()
            .map(|(id, seq, _)| (id, seq))
            .collect::<Vec<_>>(),
        vec![
            ("u0".to_string(), 0),
            ("r0b".to_string(), 1),
            ("u2".to_string(), 2),
            ("a9".to_string(), 3),
        ]
    );
    let turn_ids: Vec<Option<String>> = index_rows(reopened, &sid)
        .into_iter()
        .map(|(_, _, turn_id)| turn_id)
        .collect();
    assert_eq!(turn_ids[2].as_deref(), Some(turn.as_str()));
    assert_eq!(turn_ids[3].as_deref(), Some(turn.as_str()));
    assert_eq!(last_seq(reopened, &sid), 4);
    assert!(
        list_message_revisions(reopened, &sid, "u1")
            .unwrap()
            .is_empty(),
        "replay must retire the deleted turn's family"
    );
    assert_eq!(
        list_message_revisions(reopened, &sid, "u0").unwrap().len(),
        2,
        "replay must not erase the retained family"
    );
    let restored = activate_message_revision(reopened, &sid, "u0", 1, &[]).unwrap();
    assert_eq!(restored[1].content, "first");
    let restored = activate_message_revision(reopened, &sid, "u0", 2, &[]).unwrap();
    assert_eq!(restored[1].content, "second");
    assert_eq!(detail_ids(reopened, &sid), vec!["u0", "r0b", "u2", "a9"]);

    // Idempotent: a second reopen + replay changes nothing.
    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["u0", "r0b", "u2", "a9"]);
    assert!(list_message_revisions(reopened, &sid, "u1")
        .unwrap()
        .is_empty());
    assert_eq!(
        list_message_revisions(reopened, &sid, "u0").unwrap().len(),
        2
    );
    assert_eq!(last_seq(reopened, &sid), 4);
}

/// RAII removal of the `sqlite3_trace_v2` hook installed by
/// `trace_sqls` below.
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

/// Run `f` under `sqlite3_trace_v2` statement tracing; returns its
/// result with the expanded SQL of every executed statement.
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
    let _guard = StatementTraceGuard { handle };
    let result = f();
    let sqls = collected.lock().unwrap().clone();
    (result, sqls)
}

fn is_survivor_text_scan(sql: &str) -> bool {
    let lower = sql.to_ascii_lowercase();
    lower.contains("from messages") && lower.contains("text")
}

/// Work counter, by statement shape: the first delete establishes the
/// certificate; the second delete on the same connection must execute
/// no statement that reads the `text` column of the session's
/// `messages` rows (the all-survivor comparison), while still
/// deleting exactly its turn, clearing FTS, and keeping survivors
/// searchable. The baseline predicate is proven non-vacuous by
/// tracing the scan shape directly before the certified delete.
#[test]
fn repeated_local_delete_does_zero_unrelated_survivor_text_work() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    // Non-vacuity: the retired all-survivor scan shape really does
    // match this predicate when traced directly.
    let (_, baseline_sqls) = trace_sqls(&db, || {
        let _ = survivor_columns_match(
            &db,
            &sid,
            &["u1".to_string(), "a1".to_string()],
            &std::collections::HashSet::new(),
            &HashMap::new(),
            &HashMap::new(),
        );
    });
    assert!(
        baseline_sqls.iter().any(|sql| is_survivor_text_scan(sql)),
        "predicate must match the survivor scan: {baseline_sqls:?}"
    );

    // First delete: establishes the certificate (may scan strictly).
    let first = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    assert_eq!(first.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);

    // Second delete, certified: no unrelated survivor TEXT reads.
    let (second, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap()
    });
    assert_eq!(second.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    let text_scans: Vec<&String> = sqls
        .iter()
        .filter(|sql| is_survivor_text_scan(sql))
        .collect();
    assert!(
        text_scans.is_empty(),
        "certified delete re-read survivor text: {text_scans:?} (all: {sqls:?})"
    );
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u4", "a4"]);
    assert_eq!(last_seq(&db, &sid), 4);
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid));
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Out-of-contract premise (restored baseline invariant): a direct
/// FTS shadow write bypasses every `messages` trigger and is
/// neither detected by a global FTS scan nor repaired by ordinary
/// deletes. What DOES hold: the shadow write moves
/// `total_changes()`, so the connection-local certificate misses
/// conservatively and the next delete revalidates survivor text
/// strictly — while running no integrity-check, rebuild, or WAL
/// checkpoint SQL, and still applying the delete exactly.
#[test]
fn direct_fts_shadow_write_misses_certificate_without_global_fts_work() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let first = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    assert_eq!(first.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));

    // Bypass every messages trigger: delete a4's FTS entry directly
    // through the external-content shadow command.
    let (mid, text): (i64, String) = db
        .conn()
        .query_row(
            "SELECT mid, text FROM messages WHERE id = 'a4'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?1, ?2)",
            params![mid, text],
        )
        .unwrap();
    // Precondition: the shadow entry is gone while the row is intact.
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert!(
        !search_session_ids(&db, "ottersurvivorterm").contains(&sid),
        "precondition: shadow-deleted survivor is unsearchable"
    );

    let (second, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap()
    });
    assert_eq!(second.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u4", "a4"]);
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "survivor row text was never touched by the shadow write"
    );
    assert!(
        sqls.iter().any(|sql| is_survivor_text_scan(sql)),
        "moved counters must miss the certificate into strict validation: {sqls:?}"
    );
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "ordinary delete must run no global FTS check/rebuild/checkpoint: {sqls:?}"
    );
}

/// GUARD (passes on current strict validation): a same-connection
/// autocommit corruption of a survivor's stored text must invalidate
/// any certificate and be repaired by the next delete's fallback,
/// exactly as on the current all-survivor comparison path.
#[test]
fn guard_same_connection_text_corruption_is_repaired_by_next_delete() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    db.conn()
        .execute(
            "UPDATE messages SET text = 'poisonedzebraterm' WHERE id = 'a4'",
            [],
        )
        .unwrap();
    let result = delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "survivor text must be reseated from the transcript"
    );
    assert!(!search_session_ids(&db, "poisonedzebraterm").contains(&sid));
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u4", "a4"]);
}

/// GUARD: a mutation rolled back on the same connection must not
/// corrupt the next delete — the mutation epoch is transactional, so
/// a rolled-back write neither invalidates spuriously into wrong
/// results nor leaks its text into search.
#[test]
fn guard_rolled_back_mutation_does_not_corrupt_next_delete() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    {
        let tx = db.conn().unchecked_transaction().unwrap();
        tx.execute(
            "UPDATE messages SET text = 'poisonedzebraterm' WHERE id = 'a4'",
            [],
        )
        .unwrap();
        tx.rollback().unwrap();
    }
    let result = delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert!(!search_session_ids(&db, "poisonedzebraterm").contains(&sid));
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// GUARD / bundled-SQLite probe for the certificate's counter
/// sample (the design that replaced the TEMP-trigger epoch):
/// `total_changes()` must move on (a) same-connection autocommit
/// writes, (b) direct FTS shadow writes (which bypass every
/// `messages` trigger — this is what makes the certificate miss
/// conservatively instead of certifying over shadow divergence),
/// and (c) the `turns -> messages.turn_id SET NULL` cascade writes.
/// A rolled-back write leaves stored text untouched.
#[test]
fn guard_counters_see_same_connection_shadow_and_cascade_writes() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &msg("u1", "user", "probe question", &ts(0)),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg("a1", "assistant", "probe answer", &ts(1)),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();

    // Rolled-back write: stored text unchanged.
    {
        let tx = db.conn().unchecked_transaction().unwrap();
        tx.execute(
            "UPDATE messages SET text = 'probechange' WHERE id = 'a1'",
            [],
        )
        .unwrap();
        tx.rollback().unwrap();
    }
    assert_eq!(stored_text(&db, "a1").as_deref(), Some("probe answer"));

    // (a) Autocommit writes move total_changes.
    let before = db.conn().total_changes();
    db.conn()
        .execute(
            "UPDATE messages SET text = 'probechange' WHERE id = 'a1'",
            [],
        )
        .unwrap();
    assert!(
        db.conn().total_changes() > before,
        "same-connection write must move total_changes"
    );

    // (b) Direct FTS shadow writes move total_changes too, even
    // though no messages trigger fires for them.
    let (mid, text): (i64, String) = db
        .conn()
        .query_row(
            "SELECT mid, text FROM messages WHERE id = 'a1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let before = db.conn().total_changes();
    db.conn()
        .execute(
            "INSERT INTO messages_fts(messages_fts, rowid, text)
             VALUES ('delete', ?1, ?2)",
            params![mid, text],
        )
        .unwrap();
    assert!(
        db.conn().total_changes() > before,
        "bundled SQLite must count a direct FTS shadow write in total_changes"
    );

    // (c) The turns -> messages.turn_id SET NULL cascade writes move
    // it as well.
    let before = db.conn().total_changes();
    db.conn()
        .execute("DELETE FROM turns WHERE id = ?1", params![turn])
        .unwrap();
    let cascaded: Option<String> = db
        .conn()
        .query_row("SELECT turn_id FROM messages WHERE id = 'a1'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(cascaded, None, "FK cascade precondition");
    assert!(
        db.conn().total_changes() > before,
        "FK cascade writes must move total_changes"
    );
}

fn intent_file_path(db: &Database, sid: &str) -> std::path::PathBuf {
    transcripts::scoped_intent::intent_path(db.data_dir(), sid).unwrap()
}

/// Crash after the durable commit but before the intent unlink:
/// replay sees exact post ids on both sides and only clears.
#[test]
fn already_applied_intent_replay_after_commit_is_idempotent() {
    let mut db = test_db();
    let sid = plain_four_turn_session(&db);
    let pre_stamp = transcripts::transcript_source_stamp(db.data_dir(), &sid).unwrap();
    let physical: Vec<String> = ["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4"]
        .iter()
        .map(|id| id.to_string())
        .collect();
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    assert!(!intent_file_path(&db, &sid).exists());
    // Recreate the intent exactly as it stood before the unlink.
    let payload = scoped_intent_payload(
        Some(&pre_stamp),
        &physical,
        &["u2".to_string(), "a2".to_string()],
        &[],
    );
    transcripts::scoped_intent::write_intent(db.data_dir(), &sid, &payload).unwrap();
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert_eq!(last_seq(reopened, &sid), 6);
    assert!(
        !intent_file_path(reopened, &sid).exists(),
        "replay must clear the intent"
    );
    assert!(search_session_ids(reopened, "ottersurvivorterm").contains(&sid));
}

/// An aborted in-process commit stays fenced: targeted append fails
/// closed and catalog search excludes the session (never serving
/// its stale rows) while the fault persists, then recover once it
/// is removed.
#[test]
fn aborted_commit_stays_fenced_until_fault_removed() {
    let db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_splice_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected splice failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).is_err());
    let fenced_hits = crate::session_search::search(&db, "zebradiscarded", 0, 30).unwrap();
    assert!(
        !fenced_hits.hits.iter().any(|hit| hit.session.id == sid),
        "fenced session must be excluded from catalog hits, never served stale: {fenced_hits:?}"
    );
    assert!(
        append_message(
            &db,
            &sid,
            &msg("u4", "user", "newappendterm question", &ts(10)),
            None
        )
        .is_err(),
        "append must fail closed while fenced"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_splice_commit;")
        .unwrap();
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid));
    append_message(
        &db,
        &sid,
        &msg("u4", "user", "newappendterm question", &ts(10)),
        None,
    )
    .unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u3", "a3", "u4"]);
}

/// A same-session external append landing between the crash and the
/// replay (present on both file and database) must survive replay.
#[test]
fn external_newer_append_before_replay_is_preserved() {
    let mut db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None);
    }));
    assert!(crashed.is_err());
    // External writer: file append + index row, bypassing this
    // connection's entrypoints entirely.
    let created = session_created_at(&db, &sid).unwrap();
    let (record, text) = ui_to_record(&msg("u4", "user", "externalnewerterm question", &ts(10)));
    transcripts::append_message(db.data_dir(), &sid, &created, &record).unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages (session_id, id, seq, role, text, created_at) VALUES (?1, 'u4', 6, 'user', ?2, 10000)",
            params![sid, text],
        )
        .unwrap();
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "u4"]
    );
    assert_eq!(last_seq(reopened, &sid), 5);
    assert!(search_session_ids(reopened, "externalnewerterm").contains(&sid));
    assert!(!search_session_ids(reopened, "zebradiscarded").contains(&sid));
}

/// A corrupt intent fences its session fail-closed until the file
/// is removed: catalog search excludes it (localized — other
/// sessions still search), targeted append fails, and removal
/// itself unfences without touching the consistent index.
#[test]
fn corrupt_intent_fails_closed_until_removed() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    std::fs::write(intent_file_path(&db, &sid), b"not json at all").unwrap();
    let hits = crate::session_search::search(&db, "ottersurvivorterm", 0, 30).unwrap();
    assert!(
        !hits.hits.iter().any(|hit| hit.session.id == sid),
        "corrupt-intent session must be excluded, not served stale: {hits:?}"
    );
    assert!(append_message(
        &db,
        &sid,
        &msg("u5", "user", "afterwards question", &ts(12)),
        None
    )
    .is_err());
    std::fs::remove_file(intent_file_path(&db, &sid)).unwrap();
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
    append_message(
        &db,
        &sid,
        &msg("u5", "user", "afterwards question", &ts(12)),
        None,
    )
    .unwrap();
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4", "u5"]
    );
}

/// Source drift after the crash (a file-only row the plan never saw)
/// reconciles strictly against the live file instead of applying the
/// stale plan: the ghost row survives, the discarded turn does not.
#[test]
fn source_drift_after_crash_reconciles_to_live_file() {
    let mut db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None);
    }));
    assert!(crashed.is_err());
    let created = session_created_at(&db, &sid).unwrap();
    let (record, _) = ui_to_record(&msg("ghost", "user", "ghostdriftterm question", &ts(12)));
    transcripts::append_message(db.data_dir(), &sid, &created, &record).unwrap();
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "ghost"]
    );
    assert_eq!(last_seq(reopened, &sid), 5);
    assert!(search_session_ids(reopened, "ghostdriftterm").contains(&sid));
    assert!(!search_session_ids(reopened, "zebradiscarded").contains(&sid));
}

/// A checked directory-sync fault before the rename leaves the old
/// file and the old index untouched; the intent retained by the fault
/// resolves as not-published, and a retry then succeeds cleanly.
#[test]
fn dir_sync_fault_before_rename_leaves_old_file_and_db() {
    let db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    assert!(!fragment.is_empty());
    transcripts::child_pack::arm_dir_sync_failure_for_test(&fragment);
    assert!(delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).is_err());
    assert!(
        transcript_text(&db, &sid).contains("zebradiscarded"),
        "old file intact"
    );
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u2", "a2", "u3", "a3"]
    );
    assert_eq!(last_seq(&db, &sid), 6);
    // Retry (one-shot fault consumed) completes the delete.
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u3", "a3"]);
}

/// The certificate is connection-local: after a restart the next
/// delete takes the strict path again (survivor TEXT comparison runs).
#[test]
fn cert_absent_after_restart_takes_strict_path() {
    let mut db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    let reopened = db.reopen();
    let (second, sqls) = trace_sqls(reopened, || {
        delete_messages_scoped(reopened, &sid, "u3", Some("turn"), None).unwrap()
    });
    assert_eq!(second.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    assert!(
        sqls.iter().any(|sql| is_survivor_text_scan(sql)),
        "post-restart delete must revalidate strictly: {sqls:?}"
    );
    assert_eq!(detail_ids(reopened, &sid), vec!["u1", "a1", "u4", "a4"]);
}

/// An external connection's commit moves `data_version`, invalidating
/// the certificate; the next delete repairs strictly instead of
/// trusting the planted state.
#[test]
fn external_db_mutation_invalidates_certificate_and_repairs() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    let external = Database::open(&db.data_dir().join("test.sqlite")).unwrap();
    external
        .conn()
        .execute(
            "UPDATE messages SET text = 'externalpoison' WHERE id = 'a4'",
            [],
        )
        .unwrap();
    drop(external);
    delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap();
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert!(!search_session_ids(&db, "externalpoison").contains(&sid));
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Prepared scoped splice: crash between its rename and DB commit
/// replays at reopen exactly like the locked splice.
#[test]
fn prepared_splice_crash_then_reopen_recovers() {
    let mut db = test_db();
    let (sid, turn1, _, turn3) = three_turn_session(&db);
    let capture = capture_scoped_splice(&db, &sid).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = commit_prepared_scoped_splice(&db, &sid, prepared);
    }));
    assert!(crashed.is_err());
    let reopened = db.reopen();
    assert_eq!(
        index_rows(reopened, &sid),
        vec![
            ("u1".to_string(), 0, Some(turn1.clone())),
            ("a1".to_string(), 1, Some(turn1.clone())),
            ("u3".to_string(), 2, Some(turn3.clone())),
            ("a3".to_string(), 3, Some(turn3.clone())),
        ]
    );
    assert_eq!(last_seq(reopened, &sid), 4);
    assert!(!search_session_ids(reopened, "zebradiscarded").contains(&sid));
}

/// Off-lock scoped-full publish: death after the funnel publish but
/// before the reseat replays the intent at reopen.
#[test]
fn publish_before_reseat_crash_then_reopen_recovers() {
    let mut db = test_db();
    let sid = plain_four_turn_session(&db);
    let capture = capture_scoped_full(&db, &sid).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    publish_prepared_scoped_full(db.data_dir(), &sid, &prepared).unwrap();
    assert!(
        intent_file_path(&db, &sid).exists(),
        "precondition: intent stands"
    );
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert_eq!(last_seq(reopened, &sid), 6);
    assert!(!intent_file_path(reopened, &sid).exists());
    assert!(!search_session_ids(reopened, "zebradiscarded").contains(&sid));
    assert!(search_session_ids(reopened, "ottersurvivorterm").contains(&sid));
}

/// Session removal also removes any standing intent file.
#[test]
fn session_removal_cleans_intent_file() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    std::fs::write(intent_file_path(&db, &sid), b"{}").unwrap();
    assert!(delete_session(&db, &sid).unwrap());
    assert!(!intent_file_path(&db, &sid).exists());
}

fn is_fts_rebuild(sql: &str) -> bool {
    sql.to_ascii_lowercase().contains("'rebuild'")
}

/// Global FTS/WAL work ordinary scoped deletes, replay, and tail
/// cuts must never run (the measured 20x cold regression came from
/// exactly this class of work on every delete).
fn is_global_fts_work(sql: &str) -> bool {
    let lower = sql.to_ascii_lowercase();
    lower.contains("integrity-check") || is_fts_rebuild(sql) || lower.contains("wal_checkpoint")
}

fn synchronous_mode(db: &Database) -> i64 {
    match db
        .conn()
        .query_row("PRAGMA synchronous", [], |row| {
            row.get::<_, rusqlite::types::Value>(0)
        })
        .unwrap()
    {
        rusqlite::types::Value::Integer(n) => n,
        rusqlite::types::Value::Text(text) => match text.trim() {
            "OFF" => 0,
            "NORMAL" => 1,
            "FULL" => 2,
            "EXTRA" => 3,
            other => other.parse().unwrap(),
        },
        other => panic!("unexpected synchronous value {other:?}"),
    }
}

fn is_reseat_insert(sql: &str) -> bool {
    sql.to_ascii_lowercase().contains("insert into messages (")
}

fn shadow_delete_fts_entry(db: &Database, message_id: &str) {
    let (mid, text): (i64, String) = db
        .conn()
        .query_row(
            "SELECT mid, text FROM messages WHERE id = ?1",
            params![message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?1, ?2)",
            params![mid, text],
        )
        .unwrap();
}

/// Finding 1: every direct DB consumer must localize while a
/// scoped delete is unrecovered — legacy `search_messages`
/// excludes the fenced session, search `context` and inflight
/// recovery (which appends through `append_record`, bypassing
/// `append_message`'s fence) fail closed for that session.
#[test]
fn legacy_search_context_and_inflight_are_fenced_until_recovery() {
    let db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    let inflight = msg("inflight1", "assistant", "inflightterm reply", &ts(20));
    assert!(save_inflight_message(&db, &sid, None, &inflight).unwrap());
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_recovery BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected recovery failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).is_err());
    assert!(
        search_messages(&db, "zebradiscarded", 10)
            .unwrap()
            .is_empty(),
        "legacy search must exclude the fenced session while fenced (localized), never serve it stale"
    );
    assert!(
        crate::session_search::context(&db, &sid, "u1", "around", "first").is_err(),
        "search context must fail closed while fenced"
    );
    assert!(
        recover_inflight_message(&db, &sid, true).is_err(),
        "inflight recovery must not write while fenced"
    );
    assert!(!transcript_text(&db, &sid).contains("inflightterm"));
    assert!(!index_rows(&db, &sid)
        .iter()
        .any(|(id, _, _)| id == "inflight1"));
    db.conn()
        .execute_batch("DROP TRIGGER fail_recovery;")
        .unwrap();
    let recovered = recover_inflight_message(&db, &sid, true).unwrap();
    assert!(recovered.is_some());
    let ids = detail_ids(&db, &sid);
    assert!(ids.contains(&"inflight1".to_string()), "{ids:?}");
    assert!(!ids.contains(&"u2".to_string()), "{ids:?}");
    assert!(search_messages(&db, "zebradiscarded", 10)
        .unwrap()
        .is_empty());
}

/// Finding 2: pending knowledge without a durable intent file (the
/// unavailable-platform shape) must reconcile strictly against the
/// live file, never dissolve the fence into stale service.
#[test]
fn missing_intent_with_pending_knowledge_reconciles_strictly() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let capture = capture_scoped_full(&db, &sid).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    assert!(publish_prepared_scoped_full(db.data_dir(), &sid, &prepared)
        .unwrap()
        .is_some());
    // Simulate an unavailable intent: publish landed, no durable file,
    // but this connection knows the publish is uncommitted.
    std::fs::remove_file(intent_file_path(&db, &sid)).unwrap();
    db.mark_pending_intent(&sid, None);
    db.fence_session(&sid);
    assert!(
        !search_session_ids(&db, "zebradiscarded").contains(&sid),
        "pending-without-file must strictly reconcile, not serve stale rows"
    );
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Finding 2: an over-bound intent payload is an explicit
/// pre-publication error on a supported platform, never a silent
/// legacy publish without crash coverage.
#[test]
fn over_bound_intent_is_explicit_error_not_silent_skip() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let roots: Vec<String> = (0..100_001).map(|i| format!("root{i}")).collect();
    let payload = scoped_intent_payload(None, &["u1".to_string()], &[], &roots);
    assert!(
        transcripts::scoped_intent::write_intent(db.data_dir(), &sid, &payload).is_err(),
        "over-bound intent must refuse before publication"
    );
    assert!(!intent_file_path(&db, &sid).exists());
}

/// Finding 3: a directory-sync failure after the owner rename in the
/// full-rewrite funnel propagates, retains the intent, and recovers.
#[test]
fn dir_sync_failure_after_owner_rename_retains_intent_and_recovers() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let capture = capture_scoped_full(&db, &sid).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    assert!(!fragment.is_empty());
    // Skip the intent write's sync; fail the sync after owner rename.
    transcripts::child_pack::arm_dir_sync_failure_after_for_test(&fragment, 1);
    assert!(
        publish_prepared_scoped_full(db.data_dir(), &sid, &prepared).is_err(),
        "checked dir sync failure after rename must propagate"
    );
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));
    assert!(
        index_rows(&db, &sid).iter().any(|(id, _, _)| id == "u2"),
        "index must still be pre-delete until recovery"
    );
    assert!(intent_file_path(&db, &sid).exists(), "intent retained");
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid));
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Finding 4: suffix replay (newer append present on both sides)
/// must still validate survivor contents against the current file;
/// an external survivor edit must not be certified stale.
#[test]
fn suffix_replay_with_survivor_edit_reconciles_instead_of_certifying_stale_text() {
    let mut db = test_db();
    let (sid, turn1, _, turn3) = three_turn_session(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None);
    }));
    assert!(crashed.is_err());
    let created = session_created_at(&db, &sid).unwrap();
    let (record, text) = ui_to_record(&msg("u4", "user", "externalnewerterm question", &ts(10)));
    transcripts::append_message(db.data_dir(), &sid, &created, &record).unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages (session_id, id, seq, role, text, created_at) VALUES (?1, 'u4', 6, 'user', ?2, 10000)",
            params![sid, text],
        )
        .unwrap();
    // External survivor edit after the crash.
    let path = transcripts::transcript_path(db.data_dir(), &sid).unwrap();
    let edited = std::fs::read_to_string(&path)
        .unwrap()
        .replace("giraffesurvivor answer", "editedsurvivorterm answer");
    std::fs::write(&path, edited).unwrap();
    let reopened = db.reopen();
    assert_eq!(
        stored_text(reopened, "a3").as_deref(),
        Some("editedsurvivorterm answer"),
        "suffix replay must validate survivors or strictly reseat"
    );
    assert!(search_session_ids(reopened, "editedsurvivorterm").contains(&sid));
    assert!(!search_session_ids(reopened, "giraffesurvivor").contains(&sid));
    assert!(search_session_ids(reopened, "externalnewerterm").contains(&sid));
    let rows = index_rows(reopened, &sid);
    assert_eq!(rows[0].2.as_deref(), Some(turn1.as_str()));
    assert_eq!(rows[2].2.as_deref(), Some(turn3.as_str()));
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3", "u4"]
    );
}

/// Probe only: the bundled SQLite answers the FTS5 external-content
/// rank-1 integrity check (plain/rank-0 checks miss a
/// shadow-deleted entry). Production ordinary deletes, replay, and
/// tail cuts never run this check — direct shadow writes are out
/// of contract — so this pins bundled capability, not a production
/// path (the candidate that gated every delete on it measured a
/// 20x cold regression and was removed).
#[test]
fn fts_rank1_integrity_gate_detects_shadow_delete_on_bundled_sqlite() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let gate = |db: &Database| {
        db.conn().execute(
            "INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)",
            [],
        )
    };
    assert!(gate(&db).is_ok(), "healthy FTS must pass rank-1 check");
    shadow_delete_fts_entry(&db, "a4");
    assert!(
        gate(&db).is_err(),
        "rank-1 check must detect shadow deletion"
    );
    db.conn()
        .execute(
            "INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')",
            [],
        )
        .unwrap();
    assert!(gate(&db).is_ok());
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Out-of-contract premise: FTS corruption predating the first
/// certificate is NOT repaired by the first ordinary delete (no
/// global integrity-check/rebuild gate exists). The delete still
/// applies exactly to rows and file, runs no global FTS work, and
/// the survivor's stored text stays intact; only its shadow FTS
/// entry remains absent, as the baseline trigger invariant has
/// always left out-of-contract shadow writes.
#[test]
fn fts_corruption_before_first_delete_runs_no_global_fts_work() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    shadow_delete_fts_entry(&db, "a4");
    assert!(!search_session_ids(&db, "ottersurvivorterm").contains(&sid));
    let (result, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap()
    });
    assert_eq!(result.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "first delete must run no integrity-check/rebuild/checkpoint: {sqls:?}"
    );
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));
}

/// Finding 5: an unrelated write invalidates the certificate but
/// must not rebuild a healthy FTS index.
#[test]
fn unrelated_write_invalidates_without_rebuilding_healthy_fts() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    let other = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &other.id,
        &msg("ox1", "user", "unrelatedterm question", &ts(30)),
        None,
    )
    .unwrap();
    let (second, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap()
    });
    assert_eq!(second.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    assert!(
        !sqls.iter().any(|sql| is_fts_rebuild(sql)),
        "healthy FTS must not be rebuilt on benign invalidation: {sqls:?}"
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
    assert!(search_session_ids(&db, "unrelatedterm").contains(&other.id));
}

fn prepared_delete(db: &Database, sid: &str, anchor: &str) -> PreparedCommit<DeleteMessagesResult> {
    let capture = capture_scoped_splice(db, sid).unwrap();
    let prepared = prepare_scoped_splice(db, db.data_dir(), sid, anchor, "turn", &capture)
        .unwrap()
        .unwrap();
    commit_prepared_scoped_splice(db, sid, prepared).unwrap()
}

/// Finding 8: the production prepared-splice pair's second delete
/// does zero survivor TEXT reads and no FTS rebuild/reseat inserts.
#[test]
fn prepared_pair_second_delete_zero_text_no_rebuild_no_reseat() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    match prepared_delete(&db, &sid, "u2") {
        PreparedCommit::Applied(result) => {
            assert_eq!(result.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
        }
        _ => panic!("first prepared delete must apply"),
    }
    let capture = capture_scoped_splice(&db, &sid).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &sid, "u3", "turn", &capture)
        .unwrap()
        .unwrap();
    let (outcome, sqls) = trace_sqls(&db, || commit_prepared_scoped_splice(&db, &sid, prepared));
    match outcome.unwrap() {
        PreparedCommit::Applied(result) => {
            assert_eq!(result.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
        }
        _ => panic!("second prepared delete must apply"),
    }
    let text_scans: Vec<&String> = sqls
        .iter()
        .filter(|sql| is_survivor_text_scan(sql))
        .collect();
    assert!(
        text_scans.is_empty(),
        "certified prepared delete read survivor text: {text_scans:?}"
    );
    assert!(
        !sqls
            .iter()
            .any(|sql| is_fts_rebuild(sql) || is_reseat_insert(sql)),
        "certified prepared delete rebuilt/reseated FTS: {sqls:?}"
    );
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u4", "a4"]);
}

/// Finding 8: an external unrelated commit may invalidate but must
/// not rebuild a healthy FTS index.
#[test]
fn external_unrelated_commit_invalidates_without_rebuild() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let other = create_session(&db, None, None, None, None, None).unwrap();
    match prepared_delete(&db, &sid, "u2") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("first prepared delete must apply"),
    }
    let external = Database::open(&db.data_dir().join("test.sqlite")).unwrap();
    external
        .conn()
        .execute(
            "UPDATE sessions SET title = 'unrelatedtitle' WHERE id = ?1",
            params![other.id],
        )
        .unwrap();
    drop(external);
    let capture = capture_scoped_splice(&db, &sid).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &sid, "u3", "turn", &capture)
        .unwrap()
        .unwrap();
    let (outcome, sqls) = trace_sqls(&db, || commit_prepared_scoped_splice(&db, &sid, prepared));
    match outcome.unwrap() {
        PreparedCommit::Applied(_) => {}
        _ => panic!("second prepared delete must apply"),
    }
    assert!(
        !sqls.iter().any(|sql| is_fts_rebuild(sql)),
        "external unrelated commit must not rebuild healthy FTS: {sqls:?}"
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Finding 6: a same-connection survivor write landing after
/// validation but before the splice transaction must be caught by
/// in-transaction revalidation and repaired, never certified.
#[test]
fn precommit_same_conn_poison_is_revalidated_in_transaction() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    arm_cert_race_for_test(&sid, CertRaceStage::PreCommit, "same_conn", "a4");
    match prepared_delete(&db, &sid, "u2") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("prepared delete must apply (via strict repair)"),
    }
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "race poison must be repaired, not certified"
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
}

/// Finding 6: an external survivor write in the same window must be
/// caught too (data_version revalidation around the write tx).
#[test]
fn precommit_external_poison_is_revalidated_in_transaction() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    arm_cert_race_for_test(&sid, CertRaceStage::PreCommit, "external", "a4");
    match prepared_delete(&db, &sid, "u2") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("prepared delete must apply (via strict repair)"),
    }
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "external race poison must be repaired, not certified"
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
}

/// Findings 6/7: an external DB write after the splice commit but
/// before planting must refuse the plant (expected in-tx counter
/// token no longer matches); the next delete repairs strictly.
#[test]
fn postcommit_external_poison_refuses_plant_and_next_delete_repairs() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    arm_cert_race_for_test(&sid, CertRaceStage::PostCommit, "external", "a4");
    match prepared_delete(&db, &sid, "u3") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("prepared delete must apply"),
    }
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("racepoisonterm"),
        "precondition: external poison landed after commit"
    );
    delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).unwrap();
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "refused plant must leave the next delete strict"
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
}

/// Same-connection counterpart: a write on this connection after
/// the splice commit but before planting moves `total_changes()`,
/// so exact-equality planting must refuse (no tolerated flush
/// delta may absorb it); the next delete repairs strictly.
#[test]
fn postcommit_same_conn_poison_refuses_plant_and_next_delete_repairs() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    arm_cert_race_for_test(&sid, CertRaceStage::PostCommit, "same_conn", "a4");
    match prepared_delete(&db, &sid, "u3") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("prepared delete must apply"),
    }
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("racepoisonterm"),
        "precondition: same-connection poison landed after commit"
    );
    delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).unwrap();
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "refused plant must leave the next delete strict"
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
}

/// Finding 7: a file append between commit and plant must refuse
/// the plant (expected post-transition stamp no longer live); the
/// next delete revalidates strictly and preserves the append.
#[test]
fn postcommit_file_append_refuses_plant() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    arm_cert_race_for_test(
        &sid,
        CertRaceStage::PostCommit,
        "append_file",
        "u9postcommit",
    );
    match prepared_delete(&db, &sid, "u3") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("prepared delete must apply"),
    }
    let capture = capture_scoped_splice(&db, &sid).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &sid, "u1", "turn", &capture)
        .unwrap()
        .unwrap();
    let (outcome, sqls) = trace_sqls(&db, || commit_prepared_scoped_splice(&db, &sid, prepared));
    assert!(
        sqls.iter().any(|sql| is_survivor_text_scan(sql)),
        "refused plant must force strict survivor validation next delete: {sqls:?}"
    );
    match outcome.unwrap() {
        PreparedCommit::Fallback => {}
        PreparedCommit::Applied(_) => {
            // A strict repair applying is also acceptable only if the
            // scan above ran; the trace assertion is the contract.
        }
        PreparedCommit::Retry => panic!("unexpected retry"),
    }
    delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).unwrap();
    let ids = detail_ids(&db, &sid);
    assert!(
        ids.contains(&"u9postcommit".to_string()),
        "append preserved: {ids:?}"
    );
    assert!(!ids.contains(&"u1".to_string()), "{ids:?}");
}

/// Pre-publication Stale must not leak this attempt's pending
/// mark: the `PreCommit` seam appends after every earlier stamp
/// fence, so `commit_splice_discard` itself returns `Stale`
/// (nothing renamed, no intent written). The attempt's evidence
/// must be gone afterwards — a leaked mark would be replayed as
/// a stale plan by later entrypoints.
#[test]
fn prepared_splice_prepublication_stale_clears_own_pending_mark() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    arm_cert_race_for_test(
        &sid,
        CertRaceStage::PreCommit,
        "append_file",
        "u9postcommit",
    );
    match prepared_delete(&db, &sid, "u3") {
        PreparedCommit::Retry => {}
        _ => panic!("moved source must retry at the splice commit"),
    }
    assert!(
        transcript_text(&db, &sid).contains("u9postcommit"),
        "precondition: the append truly moved the stamp before the splice commit"
    );
    assert!(
        !intent_file_path(&db, &sid).exists(),
        "Stale publishes no intent file"
    );
    assert!(
        !db.session_has_pending_intent(&sid),
        "Stale must clear this attempt's pending mark"
    );
    assert_eq!(
        index_rows(&db, &sid)
            .into_iter()
            .map(|(id, _, _)| id)
            .collect::<Vec<_>>(),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"],
        "Stale mutates no index rows"
    );
}

/// Locked splice Stale falls through to the full rewrite: the
/// fallthrough's own intent evidence must replace (not be blocked
/// by) the stale splice attempt's mark. Forcing the fallthrough
/// commit to abort leaves both the disk intent and the pending
/// evidence; they must describe the same (fallthrough) operation.
#[test]
fn locked_splice_stale_fallthrough_evidence_matches_disk_intent() {
    let db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    arm_cert_race_for_test(
        &sid,
        CertRaceStage::AfterValidation,
        "append_file",
        "u9postcommit",
    );
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_locked_fallthrough BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected fallthrough failure'); END;",
        )
        .unwrap();
    let error = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap_err();
    db.conn()
        .execute_batch("DROP TRIGGER fail_locked_fallthrough;")
        .unwrap();
    assert!(
        error.to_string().contains("injected fallthrough failure"),
        "{error}"
    );
    let loaded = transcripts::scoped_intent::load_intent(db.data_dir(), &sid)
        .unwrap()
        .expect("fallthrough intent must be durable");
    let evidence = db
        .pending_intent_evidence(&sid)
        .expect("pending evidence retained after aborted fallthrough");
    assert_eq!(
        evidence.discarded, loaded.discarded,
        "evidence must be the fallthrough attempt's, not the stale splice's"
    );
    assert_eq!(evidence.pre_digest, loaded.pre_digest);
    assert_eq!(evidence.post_digest, loaded.post_digest);
    assert!(
        loaded.discarded.iter().any(|(id, _)| id == "u2"),
        "fallthrough intent discards the turn: {loaded:?}"
    );
}

/// Ownership undo semantics: undoing an install that filled an
/// older payload-less tracked slot restores that slot (the older
/// mark is not lost); undoing a non-owned install (foreign
/// evidence already present) touches nothing.
#[test]
fn pending_mark_ownership_undo_preserves_older_and_foreign_marks() {
    let db = test_db();
    let sid = create_session(&db, None, None, None, None, None)
        .unwrap()
        .id;
    let payload_a = scoped_intent_payload(
        None,
        &["m1".to_string(), "m2".to_string()],
        &["m2".to_string()],
        &[],
    );
    // Empty slot: older payload-less mark survives the undo.
    db.mark_pending_intent(&sid, None);
    assert!(db.session_has_pending_intent(&sid));
    assert!(db.pending_intent_evidence(&sid).is_none());
    let owned = db.mark_pending_intent_evidence(&sid, &payload_a);
    assert!(db.pending_intent_evidence(&sid).is_some());
    db.undo_pending_intent_mark(&sid, &owned);
    assert!(
        db.session_has_pending_intent(&sid),
        "older payload-less mark must be restored, not deleted"
    );
    assert!(
        db.pending_intent_evidence(&sid).is_none(),
        "this attempt's evidence must be removed"
    );
    db.clear_pending_intent(&sid);
    // New entry: undo removes the entry entirely.
    let owned = db.mark_pending_intent_evidence(&sid, &payload_a);
    db.undo_pending_intent_mark(&sid, &owned);
    assert!(!db.session_has_pending_intent(&sid));
    // Foreign evidence: a second install owns nothing; its undo
    // leaves the first install intact, whose own undo then clears.
    let owned_a = db.mark_pending_intent_evidence(&sid, &payload_a);
    let payload_b = scoped_intent_payload(
        None,
        &["m1".to_string(), "m3".to_string()],
        &["m3".to_string()],
        &[],
    );
    let owned_b = db.mark_pending_intent_evidence(&sid, &payload_b);
    db.undo_pending_intent_mark(&sid, &owned_b);
    assert_eq!(
        db.pending_intent_evidence(&sid),
        Some(payload_a.clone().into_loaded(&sid)),
        "foreign evidence must survive a non-owner undo"
    );
    db.undo_pending_intent_mark(&sid, &owned_a);
    assert!(!db.session_has_pending_intent(&sid));
}

/// A direct FTS shadow write landing immediately after the
/// validation decision must not be absorbed into the baseline:
/// the shadow write moves `total_changes()`, so the committing
/// transaction's revalidation of the pre-decision token misses
/// into the strict repair path (never certifying the poisoned
/// counter state). No global FTS check/rebuild runs; the
/// out-of-contract shadow hole itself is not guaranteed repaired.
#[test]
fn after_validation_shadow_poison_prepared_runs_no_global_fts_work() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    arm_cert_race_for_test(&sid, CertRaceStage::AfterValidation, "shadow", "a4");
    let capture = capture_scoped_splice(&db, &sid).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &sid, "u3", "turn", &capture)
        .unwrap()
        .unwrap();
    let (outcome, sqls) = trace_sqls(&db, || commit_prepared_scoped_splice(&db, &sid, prepared));
    match outcome.unwrap() {
        PreparedCommit::Applied(_) => {}
        PreparedCommit::Fallback => {
            delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).unwrap();
        }
        PreparedCommit::Retry => panic!("unexpected retry"),
    }
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "after-validation shadow poison must trigger no global FTS work: {sqls:?}"
    );
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
}

/// Finding 1: a same-connection survivor text write landing
/// immediately after the validation decision must be caught by the
/// pre-decision bound token in the committing transaction.
#[test]
fn after_validation_same_conn_poison_prepared_is_repaired_not_certified() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    arm_cert_race_for_test(&sid, CertRaceStage::AfterValidation, "same_conn", "a4");
    match prepared_delete(&db, &sid, "u3") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("prepared delete must apply (via strict repair)"),
    }
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "after-validation poison must be repaired, not certified"
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
}

/// Finding 1 (locked splice): the same after-validation window on
/// the locked path must not absorb the poison into its baseline.
#[test]
fn after_validation_poison_locked_splice_is_repaired_not_certified() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    arm_cert_race_for_test(&sid, CertRaceStage::AfterValidation, "same_conn", "a4");
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "locked-splice after-validation poison must be repaired, not certified"
    );
    assert!(!search_session_ids(&db, "racepoisonterm").contains(&sid));
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
}

/// Finding 2: a file-only append between the prepared-full publish
/// and the reseat/caller stamp capture must refuse the plant — the
/// expected stamp is the protected publish result, never a resample
/// that adopts the appended whole-file state.
#[test]
fn prepared_full_publish_then_file_append_refuses_plant() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let capture = capture_scoped_full(&db, &sid).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    let published_stamp = publish_prepared_scoped_full(db.data_dir(), &sid, &prepared)
        .unwrap()
        .expect("publish landed; protected stamp carried to reseat");
    // Lock-only/file-only append after publish returned.
    let created = session_created_at(&db, &sid).unwrap();
    let (record, _) = ui_to_record(&msg(
        "u9afterpublish",
        "user",
        "afterpublishterm question",
        &ts(20),
    ));
    transcripts::append_message(db.data_dir(), &sid, &created, &record).unwrap();
    reseat_prepared_scoped_full(&db, &sid, &prepared, Some(published_stamp)).unwrap();
    let capture = capture_scoped_splice(&db, &sid).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &sid, "u3", "turn", &capture)
        .unwrap()
        .unwrap();
    let (outcome, sqls) = trace_sqls(&db, || commit_prepared_scoped_splice(&db, &sid, prepared));
    assert!(
        sqls.iter().any(|sql| is_survivor_text_scan(sql)),
        "append after publish must refuse the plant and force strict validation: {sqls:?}"
    );
    match outcome.unwrap() {
        PreparedCommit::Fallback | PreparedCommit::Applied(_) => {}
        PreparedCommit::Retry => panic!("unexpected retry"),
    }
}

/// First-ever delete: no certificate exists, so the strict path
/// validates survivors — and the healthy splice applies directly
/// (no reseat, no rebuild, no integrity-check, no WAL checkpoint).
/// This is the exact shape whose global-gate version measured the
/// 20x cold regression (127ms -> 2610ms cold on 128MiB): the gate
/// made every first delete pay a full FTS rank-1 scan.
#[test]
fn first_delete_runs_no_integrity_check_rebuild_or_checkpoint() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let (outcome, sqls) = trace_sqls(&db, || prepared_delete(&db, &sid, "u2"));
    assert!(
        matches!(outcome, PreparedCommit::Applied(_)),
        "healthy first delete must apply directly"
    );
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "first delete must run no integrity-check/rebuild/wal_checkpoint: {sqls:?}"
    );
    assert!(
        !sqls.iter().any(|sql| is_reseat_insert(sql)),
        "healthy first delete must not reseat: {sqls:?}"
    );
}

/// A BUSY splice transaction (held external writer) propagates
/// with no FTS rebuild/integrity-check/checkpoint SQL; the
/// already-published file is then reconciled by targeted replay
/// (the intent is retained), so the delete lands exactly once and
/// the connection stays usable.
#[test]
fn busy_splice_tx_propagates_without_rebuild_and_recovers_on_replay() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let holder = Database::open(&db.data_dir().join("test.sqlite")).unwrap();
    holder.conn().execute_batch("BEGIN IMMEDIATE").unwrap();
    holder
        .conn()
        .execute(
            "UPDATE sessions SET title = 'heldwriter' WHERE id = ?1",
            params![sid],
        )
        .unwrap();
    db.conn().execute_batch("PRAGMA busy_timeout = 0").unwrap();
    let (result, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u2", Some("turn"), None)
    });
    assert!(
        result.is_err(),
        "busy splice transaction must propagate, got {result:?}"
    );
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "busy error must trigger no FTS rebuild/checkpoint: {sqls:?}"
    );
    assert_eq!(
        synchronous_mode(&db),
        1,
        "prior synchronous mode must be restored even when BEGIN IMMEDIATE is refused"
    );
    drop(holder);
    db.conn()
        .execute_batch("PRAGMA busy_timeout = 5000")
        .unwrap();
    // Targeted read replays the retained intent: the published
    // delete (u2 turn) reconciles instead of applying twice.
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
    assert!(!intent_file_path(&db, &sid).exists());
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));
}

/// Finding 5: pending evidence must carry the intent's retired
/// roots so a missing-on-disk intent still retires exactly the
/// deleted turn's revision family (guarded by the published
/// source), while survivor families stay activatable.
#[test]
fn missing_intent_with_pending_evidence_retires_revision_family() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    seed_two_version_family(&db, &sid, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &sid,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &msg("u2", "user", "second question", "2026-01-01T00:00:04Z"),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg("a9", "assistant", "second answer", "2026-01-01T00:00:05Z"),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_rewrite_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected rewrite failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).is_err());
    db.conn()
        .execute_batch("DROP TRIGGER fail_rewrite_commit")
        .unwrap();
    assert!(!transcript_text(&db, &sid).contains("\"a1second\""));
    // The durable intent is lost; this connection's pending evidence
    // is the only carrier of the retired root.
    std::fs::remove_file(intent_file_path(&db, &sid)).unwrap();
    assert!(
        search_session_ids(&db, "second").contains(&sid)
            || !search_session_ids(&db, "second").is_empty()
    );
    assert_eq!(detail_ids(&db, &sid), vec!["u0", "r0b", "u2", "a9"]);
    assert!(
        list_message_revisions(&db, &sid, "u1").unwrap().is_empty(),
        "pending evidence must retire the deleted turn's family even without the intent file"
    );
    assert_eq!(list_message_revisions(&db, &sid, "u0").unwrap().len(), 2);
    let restored = activate_message_revision(&db, &sid, "u0", 1, &[]).unwrap();
    assert_eq!(restored[1].content, "first");
}

/// Narrowed crash guard: when the intent's durable post-stamp
/// refinement failed (empty post_stamp), id-sequence digests alone
/// must not certify same-id survivor content edits — replay must
/// independently validate against the live file or reseat.
#[test]
fn empty_post_stamp_intent_replay_validates_survivor_content() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let capture = capture_scoped_full(&db, &sid).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    // Fail the owner-rename sync: publish reports Err and the
    // intent keeps its empty pre-refinement post_stamp.
    transcripts::child_pack::arm_dir_sync_failure_after_for_test(&fragment, 1);
    assert!(publish_prepared_scoped_full(db.data_dir(), &sid, &prepared).is_err());
    // Same-id survivor content edit after the crash.
    let path = transcripts::transcript_path(db.data_dir(), &sid).unwrap();
    let edited = std::fs::read_to_string(&path)
        .unwrap()
        .replace("ottersurvivorterm answer", "editedsurvivorterm answer");
    std::fs::write(&path, edited).unwrap();
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid));
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("editedsurvivorterm answer"),
        "empty post_stamp replay must validate survivor content, not trust ids"
    );
    assert!(search_session_ids(&db, "editedsurvivorterm").contains(&sid));
    assert!(!search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Revision/history writes must obey the same before-next-writes
/// fence: a still-fenced scoped delete replays before a revision
/// activation can revive the deleted family or archive over the
/// unreconciled index.
#[test]
fn revision_activation_recovers_pending_delete_before_reviving_family() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    seed_two_version_family(
        &db,
        &sid,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &msg("u2", "user", "second question", "2026-01-01T00:00:04Z"),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg("a9", "assistant", "second answer", "2026-01-01T00:00:05Z"),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    // Scoped delete publishes the file, then its DB commit aborts:
    // the session is fenced with the delete unreconciled.
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_rewrite_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected rewrite failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).is_err());
    db.conn()
        .execute_batch("DROP TRIGGER fail_rewrite_commit")
        .unwrap();
    assert!(!transcript_text(&db, &sid).contains("\"a1second\""));
    // The first post-crash entrypoint is a revision activation of the
    // deleted family: recovery must retire it before activation can
    // read revision metadata — activation must refuse, not revive.
    let error = activate_message_revision(&db, &sid, "u1", 1, &[]).unwrap_err();
    assert!(
        error.to_string().contains("revision not found"),
        "activation must not revive a retired family: {error}"
    );
    assert!(list_message_revisions(&db, &sid, "u1").unwrap().is_empty());
    assert_eq!(detail_ids(&db, &sid), vec!["u2", "a9"]);
    // Saving a revision for a surviving root still works afterwards.
    let branch = vec![msg("u2", "user", "second question", "2026-01-01T00:00:04Z")];
    save_message_revision(&db, &sid, "u2", &branch, false).unwrap();
}

/// Proof-lifetime (a): a planted certificate invalidated by BOTH a
/// source move (owner append) and a direct FTS shadow deletion is
/// the Invalid shape: the next delete misses the certificate and
/// revalidates strictly. It runs no global FTS integrity-check or
/// rebuild (the out-of-contract shadow hole is not its contract);
/// the delete applies exactly and stored survivor text is intact.
#[test]
fn invalid_nondrift_shadow_poison_runs_no_global_fts_work() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap();
    // Owner-only append: source stamp and counters both move.
    append_message(
        &db,
        &sid,
        &msg("u5", "user", "later question", &ts(20)),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg("a5", "assistant", "later answer", &ts(21)),
        None,
    )
    .unwrap();
    shadow_delete_fts_entry(&db, "a4");
    assert!(
        !search_session_ids(&db, "ottersurvivorterm").contains(&sid),
        "precondition: shadow deletion hides the survivor"
    );
    let (result, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).unwrap()
    });
    assert_eq!(result.deleted_ids, vec!["u3".to_string(), "a3".to_string()]);
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "Invalid-shape delete must run no global FTS work: {sqls:?}"
    );
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u4", "a4", "u5", "a5"]
    );
}

/// Proof-lifetime (b): inside the splice commit transaction —
/// which holds BEGIN IMMEDIATE across the counter revalidation —
/// an external writer (busy_timeout=0) must be refused, so the
/// revalidation sample can never absorb a write landing after the
/// decision. Deterministic hook at the in-transaction seam; no
/// sleeps, no global FTS gate involved.
#[test]
fn splice_tx_write_lock_blocks_external_write_during_counter_revalidation() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    arm_cert_race_for_test(
        &sid,
        CertRaceStage::InSpliceTx,
        "external_write_attempt",
        "a4",
    );
    match prepared_delete(&db, &sid, "u2") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("healthy first delete must apply"),
    }
    let probe = take_gate_write_probe_for_test(&sid);
    assert!(
        matches!(probe, Some(Err(_))),
        "external write attempt inside the splice tx must be BUSY-refused, got {probe:?}"
    );
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer"),
        "blocked external write must not land"
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid));
}

/// Proof-lifetime (c): prepared-full strict fallback — an FTS
/// shadow deletion landing after publish but before the reseat
/// transaction runs no global integrity-check/rebuild in the
/// reseat (out-of-contract shadow writes have no repair guarantee
/// on any ordinary path), while the reseat itself applies exactly:
/// ids correct, survivor stored text intact.
#[test]
fn prepared_full_reseat_runs_no_global_fts_work_after_publish_shadow_poison() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    let capture = capture_scoped_full(&db, &sid).unwrap();
    let prepared = prepare_scoped_full(db.data_dir(), &sid, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    match validate_prepared_scoped_full(&db, &sid, &prepared).unwrap() {
        PreparedCommit::Applied(()) => {}
        _ => panic!("prepared full must validate"),
    }
    let published_stamp = publish_prepared_scoped_full(db.data_dir(), &sid, &prepared)
        .unwrap()
        .expect("publish landed");
    shadow_delete_fts_entry(&db, "a4");
    assert!(
        !search_session_ids(&db, "ottersurvivorterm").contains(&sid),
        "precondition: poison landed between publish and reseat"
    );
    let (reseated, sqls) = trace_sqls(&db, || {
        reseat_prepared_scoped_full(&db, &sid, &prepared, Some(published_stamp)).unwrap()
    });
    let _ = reseated;
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "reseat must run no global FTS work: {sqls:?}"
    );
    assert_eq!(
        stored_text(&db, "a4").as_deref(),
        Some("ottersurvivorterm answer")
    );
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u3", "a3", "u4", "a4"]
    );
}

/// Before-next-writes (prepared commit): a previous delete whose DB
/// commit aborted after publish retains its intent (pending +
/// fenced, file post-delete, DB pre-delete). The next PREPARED
/// delete must resolve that intent before it marks/publishes its
/// own — otherwise the second publication overwrites the only
/// durable proof of the first retirement. The production prepared
/// entrypoint resolves prior intents at its entry (before capture,
/// and again at commit entry); a probe at the PreCommit seam
/// (after every guard, before mark/publish) records intent state:
/// both the durable file and the pending knowledge must already
/// be resolved. (Prepared splice shapes fall back on dropped
/// family roots by design, so the second anchor is a plain turn;
/// the first turn's separate revision root must stay retired and
/// the survivor roots intact.)
#[test]
fn prepared_commit_resolves_prior_intent_before_publishing_next() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    seed_two_version_family(&db, &sid, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &sid,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &msg(
            "u2",
            "user",
            "zebradiscarded question",
            "2026-01-01T00:00:04Z",
        ),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg(
            "a2",
            "assistant",
            "zebradiscarded answer",
            "2026-01-01T00:00:05Z",
        ),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    seed_two_version_family(
        &db,
        &sid,
        "u3",
        "a3first",
        "a3second",
        "2026-01-01T00:00:06Z",
    );
    // Abort the first delete's DB commit after its publish: the
    // intent file and pending/fence knowledge remain (the scoped
    // FULL commit is the durability barrier now; no checkpoint
    // retention mechanism exists to hold). Replay at the next
    // entrypoint retires u1 exactly once.
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_first_resolves_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected first-delete failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).is_err());
    db.conn()
        .execute_batch("DROP TRIGGER fail_first_resolves_commit")
        .unwrap();
    assert!(
        intent_file_path(&db, &sid).exists(),
        "precondition: aborted first commit retained the first intent"
    );
    assert!(
        db.pending_intent_ids().contains(&sid),
        "precondition: first delete still pending knowledge"
    );
    // Entrypoint resolution (as in the production prepared-delete
    // RPC path, which ensures before capture): replay retires the
    // first turn exactly once before the second capture reads a
    // consistent DB/file pair.
    ensure_scoped_delete_recovered(&db, &sid).unwrap();
    assert!(
        list_message_revisions(&db, &sid, "u1").unwrap().is_empty(),
        "precondition: entrypoint replay retired root u1"
    );
    arm_cert_race_for_test(&sid, CertRaceStage::PreCommit, "record_intent_state", "");
    match prepared_delete(&db, &sid, "u2") {
        PreparedCommit::Applied(_) => {}
        _ => panic!("second prepared delete must apply after resolving the first intent"),
    }
    let probe = take_intent_state_probe_for_test(&sid);
    assert_eq!(
        probe,
        Some((false, false)),
        "first intent must be resolved before the second publication seam"
    );
    assert!(
        list_message_revisions(&db, &sid, "u1").unwrap().is_empty(),
        "first retirement retained"
    );
    assert_eq!(
        list_message_revisions(&db, &sid, "u0").unwrap().len(),
        2,
        "survivor root u0 intact"
    );
    assert_eq!(
        list_message_revisions(&db, &sid, "u3").unwrap().len(),
        2,
        "survivor root u3 intact"
    );
    assert_eq!(detail_ids(&db, &sid), vec!["u0", "r0b", "u3", "a3second"]);
    assert!(!intent_file_path(&db, &sid).exists());
}

/// Correction 1: `list_sessions` (the `session.list` RPC) must run
/// the recovery fence before indexed reads, like every other
/// consumer. A pending-but-fenced scoped delete whose commit
/// aborted must be repaired (or the call must Err) — it must never
/// serve the stale pre-delete `message_count`.
#[test]
fn list_sessions_recovers_pending_delete_before_serving_counts() {
    let db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    // Deterministic pending/fenced failed scoped commit: the file
    // publish lands, the index transaction aborts, the intent and
    // fence remain.
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_list_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected list failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).is_err());
    db.conn()
        .execute_batch("DROP TRIGGER fail_list_commit;")
        .unwrap();
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));
    assert_eq!(
        index_rows(&db, &sid).len(),
        6,
        "precondition: index is still pre-delete until recovery runs"
    );
    match list_sessions(&db) {
        Ok(list) => {
            let summary = list
                .iter()
                .find(|summary| summary.id == sid)
                .expect("session must be listed");
            assert_eq!(
                summary.message_count, 4,
                "list_sessions must repair the pending delete before serving counts"
            );
        }
        Err(_) => {
            // Failing closed is acceptable; serving a stale count is not.
        }
    }
    assert_eq!(index_rows(&db, &sid).len(), 4);
    assert_eq!(last_seq(&db, &sid), 4);
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid.to_string()));
}

/// Plain locked tail (`set_len` branch: revisions present, no
/// packed children) must journal its intent BEFORE truncating the
/// file. With the index commit aborted after the truncate, a cold
/// reopen (new `Database`, no in-process marks) replays the intent
/// to the exact retained prefix — never stale pre-delete rows.
#[test]
fn plain_locked_tail_post_truncate_crash_replays_on_cold_reopen() {
    let mut db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    // Retained revision family: forces `has_revisions`, so the
    // splice is declined and the plain truncation branch runs.
    seed_two_version_family(&db, &sid, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    append_message(
        &db,
        &sid,
        &msg(
            "u2",
            "user",
            "taildiscardedterm question",
            "2026-01-01T00:00:04Z",
        ),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg(
            "a2",
            "assistant",
            "taildiscardedterm answer",
            "2026-01-01T00:00:05Z",
        ),
        None,
    )
    .unwrap();
    assert_eq!(last_seq(&db, &sid), 4);

    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_tail_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected tail failure'); END;",
        )
        .unwrap();
    let error = delete_tail_from(&db, &sid, "u2").unwrap_err();
    assert!(
        error.to_string().contains("injected tail failure"),
        "{error}"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_tail_commit;")
        .unwrap();
    // Preconditions: file already truncated, intent journaled, and
    // the index still pre-delete (the aborted commit rolled back).
    assert!(
        !transcript_text(&db, &sid).contains("taildiscardedterm"),
        "file must already be truncated before the failed commit"
    );
    assert!(
        intent_file_path(&db, &sid).exists(),
        "plain tail must journal its intent before truncating"
    );
    assert_eq!(
        index_rows(&db, &sid)
            .into_iter()
            .map(|(id, _, _)| id)
            .collect::<Vec<_>>(),
        vec![
            "u0".to_string(),
            "r0b".to_string(),
            "u2".to_string(),
            "a2".to_string()
        ],
        "index stays pre-delete until replay"
    );

    // Cold process: open-time replay alone reconciles.
    let intent_path = intent_file_path(&db, &sid);
    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["u0", "r0b"]);
    assert_eq!(last_seq(reopened, &sid), 2);
    assert!(!intent_path.exists(), "replay clears the journaled intent");
    assert_eq!(
        list_message_revisions(reopened, &sid, "u0").unwrap().len(),
        2,
        "retained revision family survives plain tail replay"
    );
    assert!(!search_session_ids(reopened, "taildiscardedterm").contains(&sid));
}

/// Journal-before-truncate ordering, failure side: when the
/// intent publish itself fails, the plain tail must refuse BEFORE
/// touching the file — transcript, index, and fence state all stay
/// exactly as they were, and the cut succeeds once publishing works.
#[test]
fn plain_locked_tail_intent_failure_leaves_file_and_index_untouched() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    seed_two_version_family(&db, &sid, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    append_message(
        &db,
        &sid,
        &msg(
            "u2",
            "user",
            "tailkeepterm question",
            "2026-01-01T00:00:04Z",
        ),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg(
            "a2",
            "assistant",
            "tailkeepterm answer",
            "2026-01-01T00:00:05Z",
        ),
        None,
    )
    .unwrap();
    let file_before = transcript_text(&db, &sid);
    // Block the intent publish: a directory at the intent path
    // makes the temp-file rename fail before any truncation.
    let blocked = intent_file_path(&db, &sid);
    std::fs::create_dir(&blocked).unwrap();
    let result = delete_tail_from(&db, &sid, "u2");
    assert!(result.is_err(), "intent failure must refuse the cut");
    assert_eq!(
        transcript_text(&db, &sid),
        file_before,
        "file must be untouched when the journal cannot publish"
    );
    assert_eq!(last_seq(&db, &sid), 4, "index must be untouched");
    // (The entrypoint fences the unreadable intent path fail-closed;
    // that is the pre-existing corrupt-intent behavior, and it clears
    // once the blocking directory is removed, below.)
    std::fs::remove_dir(&blocked).unwrap();
    let result = delete_tail_from(&db, &sid, "u2").unwrap();
    assert_eq!(result.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert_eq!(detail_ids(&db, &sid), vec!["u0", "r0b"]);
}

/// Four plain turns; `a1` carries the unique survivor term the
/// tail-certificate regressions shadow-delete from FTS.
fn tail_poison_session(db: &Database) -> String {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    for (index, (user, assistant, user_text, assistant_text)) in [
        ("u0", "a0", "zero question", "zero answer"),
        ("u1", "a1", "one question", "alphasurvivorterm answer"),
        (
            "u2",
            "a2",
            "zebradiscarded question",
            "zebradiscarded answer",
        ),
        ("u3", "a3", "three question", "three answer"),
    ]
    .into_iter()
    .enumerate()
    {
        append_message(
            db,
            &sid,
            &msg(user, "user", user_text, &ts(index * 2)),
            None,
        )
        .unwrap();
        append_message(
            db,
            &sid,
            &msg(assistant, "assistant", assistant_text, &ts(index * 2 + 1)),
            None,
        )
        .unwrap();
    }
    sid
}

/// Correction 2 shared scenario: FTS shadow corruption predates a
/// tail cut. Out-of-contract premise: neither the tail cut nor the
/// next ordinary delete runs a global FTS integrity-check/rebuild
/// or repairs the shadow hole; both apply exactly to rows/file,
/// stored survivor text stays intact, and the tail path plants no
/// certificate (it runs no survivor validation).
fn tail_poison_then_ordinary_delete_repairs(db: &Database, sid: &str, prepared: bool) {
    shadow_delete_fts_entry(db, "a1");
    assert_eq!(
        stored_text(db, "a1").as_deref(),
        Some("alphasurvivorterm answer"),
        "precondition: index text intact, only the FTS entry is gone"
    );
    assert!(
        !search_session_ids(db, "alphasurvivorterm").contains(&sid.to_string()),
        "precondition: shadow-deleted survivor is unsearchable"
    );
    if prepared {
        let prepared = prepare_tail_splice(db.data_dir(), sid, "u2")
            .unwrap()
            .unwrap();
        match commit_prepared_tail_splice(db, sid, prepared).unwrap() {
            PreparedCommit::Applied(result) => {
                assert!(result.deleted_ids.contains(&"u2".to_string()));
                assert!(result.deleted_ids.contains(&"a3".to_string()));
            }
            _ => panic!("prepared tail splice must apply"),
        }
    } else {
        let result = delete_tail_from(db, sid, "u2").unwrap();
        assert!(result.deleted_ids.contains(&"u2".to_string()));
        assert!(result.deleted_ids.contains(&"a3".to_string()));
    }
    assert_eq!(detail_ids(db, sid), vec!["u0", "a0", "u1", "a1"]);
    assert!(
        !search_session_ids(db, "alphasurvivorterm").contains(&sid.to_string()),
        "precondition: the tail cut does not repair the pre-existing FTS hole"
    );
    let (result, sqls) = trace_sqls(db, || {
        delete_messages_scoped(db, sid, "u0", Some("turn"), None).unwrap()
    });
    assert_eq!(result.deleted_ids, vec!["u0".to_string(), "a0".to_string()]);
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "ordinary delete after tail must run no global FTS work: {sqls:?}"
    );
    assert_eq!(detail_ids(db, sid), vec!["u1", "a1"]);
    assert_eq!(
        stored_text(db, "a1").as_deref(),
        Some("alphasurvivorterm answer")
    );
}

/// Correction 2 (prepared tail splice commit): no global FTS work
/// and no certificate planting over pre-existing corruption.
#[test]
fn prepared_tail_splice_runs_no_global_fts_work_over_preexisting_corruption() {
    let db = test_db();
    let sid = tail_poison_session(&db);
    tail_poison_then_ordinary_delete_repairs(&db, &sid, true);
}

/// Correction 2 (locked tail cut): no global FTS work and no
/// certificate planting over pre-existing corruption.
#[test]
fn delete_tail_from_runs_no_global_fts_work_over_preexisting_corruption() {
    let db = test_db();
    let sid = tail_poison_session(&db);
    tail_poison_then_ordinary_delete_repairs(&db, &sid, false);
}

/// Replay durability ordering: a crash after the owner rename but
/// before the publish's directory sync succeeded (or an outright
/// returned dir-sync error after the rename) leaves the post-owner
/// namespace only OS-cached. Recovery must re-sync the session
/// directory (checked on Unix) BEFORE committing the replay DB
/// transaction (scoped synchronous=FULL) and unlinking the
/// intent; a failed re-sync keeps the intent and the fence,
/// catalog search excludes the session locally, and the next
/// attempt replays cleanly.
#[test]
fn recovery_namespace_sync_failure_retains_intent_and_fence() {
    let db = test_db();
    let (sid, _, _, _) = three_turn_session(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None);
    }));
    assert!(crashed.is_err());
    assert!(!transcript_text(&db, &sid).contains("zebradiscarded"));
    assert_eq!(
        index_rows(&db, &sid).len(),
        6,
        "precondition: DB still pre-delete, intent pending"
    );
    assert!(intent_file_path(&db, &sid).exists());
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    assert!(!fragment.is_empty());
    // Fail the recovery-time checked namespace sync.
    transcripts::child_pack::arm_dir_sync_failure_for_test(&fragment);
    let hits = crate::session_search::search(&db, "giraffesurvivor", 0, 30).unwrap();
    assert!(
        !hits.hits.iter().any(|hit| hit.session.id == sid),
        "failed namespace re-sync must exclude the session from catalog hits (localized), never serve it stale"
    );
    assert!(
        intent_file_path(&db, &sid).exists(),
        "intent must survive a failed recovery namespace sync"
    );
    assert_eq!(
        index_rows(&db, &sid).len(),
        6,
        "DB replay must not retire the intent before the namespace is durable"
    );
    // Successful retry: replay completes, intent retires.
    assert!(search_session_ids(&db, "giraffesurvivor").contains(&sid));
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid));
    assert!(!intent_file_path(&db, &sid).exists());
    assert_eq!(index_rows(&db, &sid).len(), 4);
}

/// Scoped FULL durability: the prior `synchronous` mode is restored
/// exactly after a successful intent-carrying delete AND after an
/// aborted one — including a non-default prior (OFF) — and the
/// connection remains usable for the replay/dedup follow-up. No
/// global WAL checkpoint runs in either case.
#[test]
fn synchronous_mode_restored_exactly_after_success_and_abort() {
    let db = test_db();
    let sid = plain_four_turn_session(&db);
    db.conn().execute_batch("PRAGMA synchronous = OFF").unwrap();
    assert_eq!(synchronous_mode(&db), 0, "precondition: prior mode OFF");
    let (first, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid, "u2", Some("turn"), None).unwrap()
    });
    assert_eq!(first.deleted_ids, vec!["u2".to_string(), "a2".to_string()]);
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "scoped FULL commit replaces any global checkpoint: {sqls:?}"
    );
    assert_eq!(
        synchronous_mode(&db),
        0,
        "prior OFF mode must be restored exactly after commit"
    );

    db.conn()
        .execute_batch("PRAGMA synchronous = NORMAL")
        .unwrap();
    assert_eq!(synchronous_mode(&db), 1, "precondition: prior mode NORMAL");
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_sync_restore BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected sync-restore failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u3", Some("turn"), None).is_err());
    assert_eq!(
        synchronous_mode(&db),
        1,
        "prior NORMAL mode must be restored exactly after abort/rollback"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_sync_restore")
        .unwrap();
    // Connection reusable: targeted replay reconciles the aborted
    // delete exactly once, then a further delete proceeds.
    assert_eq!(detail_ids(&db, &sid), vec!["u1", "a1", "u4", "a4"]);
    delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["u4", "a4"]);
    assert_eq!(synchronous_mode(&db), 1);
}

/// Locality: a corrupt intent for session B (written after open)
/// fences only B. Session A's deletes, searches, list entry, and
/// appends keep working with no global FTS/checkpoint work; B is
/// excluded from catalog hits and fails targeted operations until
/// the corrupt file is removed — but B stays discoverable in the
/// session list with its last committed count (never a fabricated
/// zero), and whole-session deletion still works while it is fenced.
#[test]
fn corrupt_intent_localizes_to_affected_session_only() {
    let db = test_db();
    let sid_a = plain_four_turn_session(&db);
    let session_b = create_session(&db, None, None, None, None, None).unwrap();
    let sid_b = session_b.id.clone();
    append_message(
        &db,
        &sid_b,
        &msg("bu1", "user", "bterm question", &ts(30)),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &sid_b,
        &msg("ba1", "assistant", "bterm answer", &ts(31)),
        None,
    )
    .unwrap();
    std::fs::write(intent_file_path(&db, &sid_b), b"not json at all").unwrap();

    // A is untouched by B's corrupt intent.
    let (deleted, sqls) = trace_sqls(&db, || {
        delete_messages_scoped(&db, &sid_a, "u2", Some("turn"), None).unwrap()
    });
    assert_eq!(
        deleted.deleted_ids,
        vec!["u2".to_string(), "a2".to_string()]
    );
    assert!(
        !sqls.iter().any(|sql| is_global_fts_work(sql)),
        "A's delete must run no global FTS work: {sqls:?}"
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid_a));
    let b_hits = crate::session_search::search(&db, "bterm", 0, 30).unwrap();
    assert!(
        !b_hits.hits.iter().any(|hit| hit.session.id == sid_b),
        "B must be excluded from catalog hits, not served stale: {b_hits:?}"
    );
    assert!(search_session_ids(&db, "ottersurvivorterm").contains(&sid_a));
    let listed = list_sessions(&db).unwrap();
    assert!(
        listed.iter().any(|summary| summary.id == sid_a),
        "A must stay listed with reconciled counts"
    );
    let b_summary = listed
        .iter()
        .find(|summary| summary.id == sid_b)
        .expect("fenced B must stay discoverable in the session list");
    assert_eq!(
        b_summary.message_count, 2,
        "fenced B keeps its actual committed count (never a fabricated zero)"
    );
    assert!(
        !b_summary.title.is_empty(),
        "B's sessions-row title remains safe to show"
    );

    // Targeted B entrypoints fail closed.
    assert!(
        get_session(&db, &sid_b).is_err(),
        "targeted read must fence B"
    );
    assert!(
        append_message(
            &db,
            &sid_b,
            &msg("bu2", "user", "bafter question", &ts(32)),
            None
        )
        .is_err(),
        "targeted append must fence B"
    );
    assert!(
        delete_messages_scoped(&db, &sid_b, "bu1", Some("turn"), None).is_err(),
        "targeted delete must fence B"
    );
    // A still appends fine.
    append_message(
        &db,
        &sid_a,
        &msg("u5", "user", "alater question", &ts(12)),
        None,
    )
    .unwrap();

    // Removing B's corrupt file unfences B via strict reconciliation.
    std::fs::remove_file(intent_file_path(&db, &sid_b)).unwrap();
    append_message(
        &db,
        &sid_b,
        &msg("bu2", "user", "bafter question", &ts(32)),
        None,
    )
    .unwrap();
    assert_eq!(detail_ids(&db, &sid_b), vec!["bu1", "ba1", "bu2"]);

    // While corrupt/fenced again, B remains listed (last committed count)
    // and whole-session deletion stays reachable and complete.
    std::fs::write(intent_file_path(&db, &sid_b), b"not json at all").unwrap();
    assert!(get_session(&db, &sid_b).is_err(), "B fences again");
    let listed = list_sessions(&db).unwrap();
    let b_summary = listed
        .iter()
        .find(|summary| summary.id == sid_b)
        .expect("fenced B stays listed for deletion");
    assert_eq!(b_summary.message_count, 3);
    assert!(delete_session(&db, &sid_b).unwrap(), "whole-session delete");
    assert!(
        !list_sessions(&db)
            .unwrap()
            .iter()
            .any(|summary| summary.id == sid_b),
        "deleted B leaves the list"
    );
    assert!(list_sessions(&db).unwrap().iter().any(|s| s.id == sid_a));
}

/// Replay preserves actual turn metadata: survivors keep their
/// owning turns across replay, and an append landing through the
/// targeted entrypoint after the crash carries its turn, with
/// `last_seq` matching the reconciled sequence.
#[test]
fn replay_preserves_turn_metadata_and_post_replay_append() {
    let db = test_db();
    let (sid, turn1, _turn2, turn3) = three_turn_session(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None);
    }));
    assert!(crashed.is_err());
    // Targeted append replays first, then lands owned by turn3.
    append_message(
        &db,
        &sid,
        &msg("u4", "user", "newappendterm question", &ts(10)),
        Some(&turn3),
    )
    .unwrap();
    assert_eq!(
        index_rows(&db, &sid),
        vec![
            ("u1".to_string(), 0, Some(turn1.clone())),
            ("a1".to_string(), 1, Some(turn1.clone())),
            ("u3".to_string(), 2, Some(turn3.clone())),
            ("a3".to_string(), 3, Some(turn3.clone())),
            ("u4".to_string(), 4, Some(turn3.clone())),
        ],
        "survivor and appended turn ownership must survive replay exactly"
    );
    assert_eq!(last_seq(&db, &sid), 5);
    assert!(search_session_ids(&db, "newappendterm").contains(&sid));
    assert!(!search_session_ids(&db, "zebradiscarded").contains(&sid));
}

/// A tampered intent (valid self-check, wrong discarded positions
/// whose folded pre-digest cannot match the live DB pre-sequence)
/// must never be applied by-id: replay falls through to strict
/// live-file reconciliation, applying the file's survivor edit and
/// preserving turn ownership.
#[test]
fn tampered_intent_positions_replay_reseats_to_live_file() {
    let mut db = test_db();
    let (sid, turn1, _turn2, turn3) = three_turn_session(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = delete_messages_scoped(&db, &sid, "u2", Some("turn"), None);
    }));
    assert!(crashed.is_err());
    // Overwrite the intent with wrong discarded positions (u2/a2 at
    // the head instead of positions 2/3), self-check valid.
    let tampered = transcripts::scoped_intent::Payload::new(
        String::new(),
        vec![("u2".to_string(), 0), ("a2".to_string(), 1)],
        vec![
            "u1".to_string(),
            "a1".to_string(),
            "u3".to_string(),
            "a3".to_string(),
        ],
        vec![],
    );
    transcripts::scoped_intent::write_intent(db.data_dir(), &sid, &tampered).unwrap();
    // Survivor edit in the live file after the crash.
    let path = transcripts::transcript_path(db.data_dir(), &sid).unwrap();
    let edited = std::fs::read_to_string(&path)
        .unwrap()
        .replace("giraffesurvivor answer", "editedsurvivorterm answer");
    std::fs::write(&path, edited).unwrap();
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u1", "a1", "u3", "a3"],
        "tampered intent must not resurrect or misapply the discarded turn"
    );
    assert_eq!(
        stored_text(reopened, "a3").as_deref(),
        Some("editedsurvivorterm answer"),
        "reseat must apply the live survivor edit, not the stale plan"
    );
    let rows = index_rows(reopened, &sid);
    assert_eq!(rows[0].2.as_deref(), Some(turn1.as_str()));
    assert_eq!(rows[2].2.as_deref(), Some(turn3.as_str()));
    assert!(search_session_ids(reopened, "editedsurvivorterm").contains(&sid));
    assert!(!search_session_ids(reopened, "zebradiscarded").contains(&sid));
    assert!(!intent_file_path(reopened, &sid).exists());
}

/// A retired root revived in the live file must not be retired by
/// the reseat replay branch: only roots absent from the live file
/// retire. The revived family stays activatable-listable (its
/// revision rows survive), while the deleted turn's rows are gone.
#[test]
fn reseat_replay_does_not_retire_revived_root() {
    let mut db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    seed_two_version_family(&db, &sid, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &sid,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &msg("u2", "user", "second question", "2026-01-01T00:00:04Z"),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &sid,
        &msg("a9", "assistant", "second answer", "2026-01-01T00:00:05Z"),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    // Abort the DB commit after publish (the family shape takes the
    // full rewrite path, not the splice post-swap seam).
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_revived_root_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected revived-root failure'); END;",
        )
        .unwrap();
    assert!(delete_messages_scoped(&db, &sid, "u1", Some("turn"), None).is_err());
    db.conn()
        .execute_batch("DROP TRIGGER fail_revived_root_commit")
        .unwrap();
    assert!(intent_file_path(&db, &sid).exists());
    // Revive root u1 in the live file (new content) and edit a
    // survivor so replay takes the strict reseat branch.
    let created = session_created_at(&db, &sid).unwrap();
    let (record, _) = ui_to_record(&msg("u1", "user", "revivedterm question", &ts(20)));
    transcripts::append_message(db.data_dir(), &sid, &created, &record).unwrap();
    let path = transcripts::transcript_path(db.data_dir(), &sid).unwrap();
    let edited = std::fs::read_to_string(&path)
        .unwrap()
        .replace("second answer", "editedsecond answer");
    std::fs::write(&path, edited).unwrap();
    let reopened = db.reopen();
    assert_eq!(
        detail_ids(reopened, &sid),
        vec!["u0", "r0b", "u2", "a9", "u1"],
        "revived u1 row must survive reseat; deleted a1second must not"
    );
    assert_eq!(
        stored_text(reopened, "u1").as_deref(),
        Some("revivedterm question")
    );
    assert_eq!(
        stored_text(reopened, "a9").as_deref(),
        Some("editedsecond answer")
    );
    assert_eq!(
        list_message_revisions(reopened, &sid, "u1").unwrap().len(),
        2,
        "root present in the live file must not be retired by reseat replay"
    );
    assert!(!intent_file_path(reopened, &sid).exists());
}
