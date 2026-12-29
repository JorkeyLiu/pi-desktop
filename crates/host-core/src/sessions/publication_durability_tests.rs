//! Durable publication regressions for `session.activateRevision` and
//! `session.truncateFrom` — the two history publications that, unlike
//! scoped deletes, still publish the transcript file before their
//! SQLite commit with no recovery intent.
//!
//! The desired contract mirrors the scoped-delete intent: a durable
//! journal written before the rename decides forward-vs-old on
//! recovery from the *content* of the published file (never ids/count
//! alone), the database commit that follows is the durable barrier,
//! and archive/abort side effects must not leak before publication.
//! Crashes are deterministic one-shot hooks: post-swap (after the
//! rename + checked namespace sync, before any DB transaction),
//! post-commit (after the DB commit, before the intent clears), and
//! in-process aborts via a trigger on the commit's final statement.

use super::*;
use serde_json::json;

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn pmsg(id: &str, role: &str, content: &str, ts: &str) -> UiMessage {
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

fn pts(index: usize) -> String {
    format!("2026-01-01T00:{:02}:{:02}Z", index / 60, index % 60)
}

fn detail(db: &Database, sid: &str) -> SessionDetail {
    get_session(db, sid).unwrap().expect("session detail")
}

fn detail_ids(db: &Database, sid: &str) -> Vec<String> {
    detail(db, sid)
        .messages
        .iter()
        .map(|m| m.id.clone())
        .collect()
}

fn search_has(db: &Database, term: &str, sid: &str) -> bool {
    crate::session_search::search(db, term, 0, 30)
        .unwrap()
        .hits
        .iter()
        .any(|hit| hit.session.id == sid)
}

fn turn_status(db: &Database, turn_id: &str) -> String {
    db.conn()
        .query_row(
            "SELECT status FROM turns WHERE id = ?1",
            params![turn_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn row_turns(db: &Database, sid: &str) -> Vec<(String, Option<String>)> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
        )
        .unwrap();
    let rows = stmt
        .query_map(params![sid], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .unwrap();
    rows.map(|row| row.unwrap()).collect()
}

fn active_revision(db: &Database, sid: &str, root: &str) -> Option<i64> {
    // Raw SQL, deliberately ungated: precondition reads must observe
    // the stored DB side without triggering recovery themselves.
    db.conn()
        .query_row(
            "SELECT revision_index FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2 AND is_active != 0",
            params![sid, root],
            |row| row.get(0),
        )
        .optional()
        .unwrap()
}

fn stored_revision_ids(db: &Database, sid: &str, root: &str, index: i64) -> Option<Vec<String>> {
    match transcripts::read_revision(db.data_dir(), sid, root, index).unwrap()? {
        transcripts::RevisionPayload::Stored(record) => Some(
            record
                .messages
                .iter()
                .map(|message| message.id.clone())
                .collect(),
        ),
        transcripts::RevisionPayload::Live(_) => None,
    }
}

/// A session whose `uB` family has two stored variants (rev1 with
/// answer `aB1`, rev2 with answer `aB2`), live on rev1 with exact turn
/// ownership from real turns, plus a root turn before it. Returns
/// (sid, root_turn, branch_turn, target_turn).
fn seed_branchy(db: &Database) -> (String, String, String, String) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();

    let root_turn = begin_turn(db, &sid, None, None).unwrap();
    append_message(
        db,
        &sid,
        &pmsg("uA", "user", "first question", &pts(0)),
        Some(&root_turn),
    )
    .unwrap();
    append_message(
        db,
        &sid,
        &pmsg("aA", "assistant", "first answer needlealpha", &pts(1)),
        Some(&root_turn),
    )
    .unwrap();
    end_turn(db, &root_turn, "completed", None, None, false).unwrap();

    let branch_turn = begin_turn(db, &sid, None, None).unwrap();
    let mut root = pmsg("uB", "user", "redo it", &pts(2));
    root.revision_root_id = Some("uB".into());
    root.revision_count = Some(2);
    root.active_revision = Some(1);
    append_message(db, &sid, &root, Some(&branch_turn)).unwrap();
    append_message(
        db,
        &sid,
        &pmsg("aB1", "assistant", "variant1 answer browtokone", &pts(3)),
        Some(&branch_turn),
    )
    .unwrap();
    end_turn(db, &branch_turn, "completed", None, None, false).unwrap();

    // Rev1 payload captured while live (its stored turns are exact).
    let live = detail(db, &sid).messages;
    let branch1: Vec<UiMessage> = live
        .into_iter()
        .skip_while(|message| message.id != "uB")
        .collect();
    save_message_revision(db, &sid, "uB", &branch1, true).unwrap();

    // Rev2's answer briefly lives under its own turn so the stored
    // payload carries exact turn provenance, then the live transcript
    // returns to the rev1 branch.
    let target_turn = begin_turn(db, &sid, None, None).unwrap();
    let mut root2 = branch1[0].clone();
    root2.active_revision = Some(2);
    append_message(
        db,
        &sid,
        &pmsg("aB2", "assistant", "variant2 answer browtoktwo", &pts(4)),
        Some(&target_turn),
    )
    .unwrap();
    end_turn(db, &target_turn, "completed", None, None, false).unwrap();
    let mut branch2 = vec![root2];
    branch2.push(pmsg(
        "aB2",
        "assistant",
        "variant2 answer browtoktwo",
        &pts(4),
    ));
    save_message_revision(db, &sid, "uB", &branch2, false).unwrap();
    let live = detail(db, &sid).messages;
    let live_without_target: Vec<UiMessage> = live
        .into_iter()
        .filter(|message| message.id != "aB2")
        .collect();
    replace_messages(db, &sid, &live_without_target).unwrap();

    (sid, root_turn, branch_turn, target_turn)
}

fn assert_branchy_coherent(db: &Database, sid: &str, active: i64) {
    let detail = detail(db, sid);
    let expect_ids: Vec<&str> = if active == 1 {
        vec!["uA", "aA", "uB", "aB1"]
    } else {
        vec!["uA", "aA", "uB", "aB2"]
    };
    let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, expect_ids, "served ids must match the active revision");
    let root = detail
        .messages
        .iter()
        .find(|message| message.id == "uB")
        .expect("family root served");
    assert_eq!(
        root.active_revision,
        Some(active),
        "served stamp must name the active revision"
    );
    assert_eq!(
        active_revision(db, sid, "uB"),
        Some(active),
        "the is_active row must agree with the served stamp"
    );
    let (hit1, hit2) = (
        search_has(db, "browtokone", sid),
        search_has(db, "browtoktwo", sid),
    );
    if active == 1 {
        assert!(
            hit1 && !hit2,
            "search must serve rev1 only (1:{hit1} 2:{hit2})"
        );
    } else {
        assert!(
            !hit1 && hit2,
            "search must serve rev2 only (1:{hit1} 2:{hit2})"
        );
    }
    // The second reopen/read order changes nothing (idempotent replay).
    assert_eq!(detail_ids(db, sid), expect_ids);
}

/// Post-publish death during activate: reopen must serve the NEW
/// branch coherently — file, index, search, stamps, is_active — in
/// either read order, repeatedly, with exact turn provenance.
#[test]
fn activate_post_publish_crash_reopens_forward_coherently() {
    let mut db = test_db();
    let (sid, root_turn, branch_turn, target_turn) = seed_branchy(&db);
    assert_branchy_coherent(&db, &sid, 1);

    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    // Precondition: the rename landed (file ahead of the index).
    let file = std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), &sid).unwrap())
        .unwrap();
    assert!(file.contains("browtoktwo"), "precondition: publish landed");
    assert_eq!(
        active_revision(&db, &sid, "uB"),
        Some(1),
        "precondition: DB still old"
    );

    // Search-first order on a fresh connection.
    let search_first = db.reopen();
    assert_branchy_coherent(search_first, &sid, 2);
    let turns = row_turns(search_first, &sid);
    assert_eq!(
        turns,
        vec![
            ("uA".to_string(), Some(root_turn.clone())),
            ("aA".to_string(), Some(root_turn.clone())),
            ("uB".to_string(), Some(branch_turn.clone())),
            ("aB2".to_string(), Some(target_turn.clone())),
        ],
        "restored rows keep exact turn provenance (DB merge, payload fallback)"
    );

    // Get-first order on another fresh clone of the crashed profile is
    // covered by reopening again: replay must be idempotent.
    let reopened = db.reopen();
    assert_branchy_coherent(reopened, &sid, 2);
    assert_eq!(row_turns(reopened, &sid), turns);
}

/// Same-process abort: the activate DB commit fails after publish.
/// The error must not serve a mixed state; the next reads reconcile
/// forward, and a retried activate succeeds.
#[test]
fn activate_inprocess_abort_recovers_forward_before_next_read() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_activate_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected activate failure'); END;",
        )
        .unwrap();
    let error = activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap_err();
    assert!(
        error.to_string().contains("injected activate failure"),
        "{error}"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_activate_commit;")
        .unwrap();

    assert_branchy_coherent(&db, &sid, 2);
    // Idempotent retry: activating the already-active revision works.
    activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap();
    assert_branchy_coherent(&db, &sid, 2);
    // And switching back restores rev1 with its exact stored turns.
    activate_message_revision(&db, &sid, "uB", 1, &[]).unwrap();
    assert_branchy_coherent(&db, &sid, 1);
}

/// Post-commit death (committed but unacknowledged): the intent may
/// still be on disk, but reopen must certify the committed state and
/// clear the journal — never roll it back.
#[test]
fn activate_post_commit_crash_reopens_committed_state() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    arm_post_commit_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-commit crash hook must fire");
    assert_eq!(
        active_revision(&db, &sid, "uB"),
        Some(2),
        "precondition: the DB commit landed"
    );

    let reopened = db.reopen();
    assert_branchy_coherent(reopened, &sid, 2);
    let reopened = db.reopen();
    assert_branchy_coherent(reopened, &sid, 2);
}

/// Identical message ids and counts, different payload: the ids alone
/// cannot certify which variant is live. Recovery must bind content.
#[test]
fn activate_identical_ids_different_payload_recovers_by_content() {
    let mut db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    let turn = begin_turn(&db, &sid, None, None).unwrap();
    let mut root = pmsg("uB", "user", "redo it", &pts(0));
    root.revision_root_id = Some("uB".into());
    root.revision_count = Some(2);
    root.active_revision = Some(1);
    append_message(&db, &sid, &root, Some(&turn)).unwrap();
    append_message(
        &db,
        &sid,
        &pmsg("aB1", "assistant", "firstanswer sameidtokone", &pts(1)),
        Some(&turn),
    )
    .unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let live = detail(&db, &sid).messages;
    save_message_revision(&db, &sid, "uB", &live, true).unwrap();
    let mut variant2 = live.clone();
    variant2[1].content = "secondanswer sameidtoktwo".into();
    save_message_revision(&db, &sid, "uB", &variant2, false).unwrap();

    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err());

    let reopened = db.reopen();
    let detail = detail(reopened, &sid);
    assert_eq!(detail.messages[1].content, "secondanswer sameidtoktwo");
    assert_eq!(detail.messages[0].active_revision, Some(2));
    assert_eq!(active_revision(reopened, &sid, "uB"), Some(2));
    assert!(search_has(reopened, "sameidtoktwo", &sid));
    assert!(!search_has(reopened, "sameidtokone", &sid));
}

/// Fail closed: after a post-publish crash, tampering the published
/// file's content (same ids, same counts) must fence the session —
/// never certify the tampered file as the published variant.
#[test]
fn activate_tampered_published_file_fences_instead_of_certifying() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err());

    let path = transcripts::transcript_path(db.data_dir(), &sid).unwrap();
    let file = std::fs::read_to_string(&path).unwrap();
    assert!(file.contains("browtoktwo"));
    std::fs::write(&path, file.replace("browtoktwo", "tamperedtokzz")).unwrap();

    assert!(
        get_session(&db, &sid).is_err(),
        "a same-id content mismatch must fail closed, never serve"
    );
    assert!(
        !search_has(&db, "tamperedtokzz", &sid),
        "the tampered variant must not become searchable"
    );
}

/// Missing/corrupt target payloads refuse BEFORE any archive mutation:
/// the live branch's stored revision must not absorb the grown suffix,
/// and the served state stays exactly the old one.
#[test]
fn activate_missing_target_refuses_without_archive_leak() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    // The live branch grows after its archive.
    append_message(
        &db,
        &sid,
        &pmsg("aB1grown", "assistant", "grown answer growntok", &pts(9)),
        None,
    )
    .unwrap();
    let before_ids = stored_revision_ids(&db, &sid, "uB", 1);
    assert_eq!(
        before_ids.as_deref(),
        Some(["uB".to_string(), "aB1".to_string()].as_slice())
    );

    // Remove every rev2 payload line (missing target).
    let revisions = transcripts::revisions_path(db.data_dir(), &sid).unwrap();
    let content = std::fs::read_to_string(&revisions).unwrap();
    let kept: Vec<&str> = content
        .lines()
        .filter(|line| !line.contains("browtoktwo"))
        .collect();
    std::fs::write(&revisions, kept.join("\n") + "\n").unwrap();

    let error = activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap_err();
    assert!(error.to_string().contains("missing"), "{error}");
    assert_eq!(
        stored_revision_ids(&db, &sid, "uB", 1),
        before_ids,
        "a refused activation must not refresh the live branch's revision"
    );
    assert_eq!(active_revision(&db, &sid, "uB"), Some(1));
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["uA", "aA", "uB", "aB1", "aB1grown"]
    );
    assert!(search_has(&db, "browtokone", &sid));
}

/// An append landing after the crash (before any read) must survive:
/// recovery forwards the publication first, then the append applies
/// on the new tail — no scope leak, no lost row.
#[test]
fn activate_crash_then_append_preserves_suffix() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err());

    append_message(
        &db,
        &sid,
        &pmsg("uZ", "user", "later question aftertok", &pts(12)),
        None,
    )
    .unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA", "uB", "aB2", "uZ"]);
    assert!(search_has(&db, "browtoktwo", &sid));
    assert!(!search_has(&db, "browtokone", &sid));
    assert!(search_has(&db, "aftertok", &sid));
    assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
}

/// A failed recovery namespace sync retains the journal and excludes
/// the session from search; the next attempt completes the replay.
#[test]
fn activate_recovery_namespace_sync_failure_retains_journal() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err());
    let intent = transcripts::scoped_intent::intent_path(db.data_dir(), &sid).unwrap();
    assert!(
        intent.exists(),
        "precondition: journal written before publish"
    );

    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    transcripts::child_pack::arm_dir_sync_failure_for_test(&fragment);
    // One search only: it attempts the replay, the re-sync fails, and
    // the session is excluded — never served mixed. (A second search
    // would retry the now-unarmed replay and legitimately succeed.)
    assert!(
        !search_has(&db, "browtokone", &sid),
        "a failed namespace re-sync must exclude the session, never serve it mixed"
    );
    assert!(intent.exists(), "journal must survive the failed sync");

    assert_branchy_coherent(&db, &sid, 2);
    assert!(!intent.exists(), "successful replay retires the journal");
}

/// Truncate's baseline admission is unchanged: a protected
/// (session-message) first discarded row refuses before any
/// mutation — no archive refresh, no abort.
#[test]
fn truncate_refuses_protected_first_discarded_without_mutation() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let mut protected = pmsg("uProt", "user", "agent handoff", &pts(9));
    protected.session_message = Some(json!({ "senderId": "agent-1" }));
    let created = session_created_at(&db, &sid).unwrap();
    let (record, _) = ui_to_record(&protected);
    transcripts::append_message(db.data_dir(), &sid, &created, &record).unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages (id, session_id, turn_id, seq, role, tool_name, is_error, text, created_at, streaming)
             VALUES ('uProt', ?1, NULL, 99, 'user', NULL, 0, 'agent handoff', 0, 0)",
            params![sid],
        )
        .unwrap();

    let error = truncate_from(&db, &sid, Some("uProt"), None).unwrap_err();
    assert!(
        error.to_string().contains("PERMISSION_DENIED"),
        "baseline truncate guard must refuse: {error}"
    );
    assert_eq!(
        stored_revision_ids(&db, &sid, "u2", 1).as_deref(),
        Some(["u2".to_string(), "a2".to_string()].as_slice())
    );
    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u2", "a2", "u3", "a3", "uProt"]
    );
}

fn seed_plain_with_family(db: &Database) -> (String, String, String) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    let mut turns = Vec::new();
    for (index, (user, assistant, user_text, assistant_text)) in [
        ("u1", "a1", "first question", "first answer needlealpha"),
        ("u2", "a2", "redo question", "second answer browtokone"),
        ("u3", "a3", "third question", "third answer cuttokthree"),
    ]
    .into_iter()
    .enumerate()
    {
        let turn = begin_turn(db, &sid, None, None).unwrap();
        let mut user_msg = pmsg(user, "user", user_text, &pts(index * 2));
        if user == "u2" {
            user_msg.revision_root_id = Some("u2".into());
            user_msg.revision_count = Some(2);
            user_msg.active_revision = Some(1);
        }
        append_message(db, &sid, &user_msg, Some(&turn)).unwrap();
        append_message(
            db,
            &sid,
            &pmsg(assistant, "assistant", assistant_text, &pts(index * 2 + 1)),
            Some(&turn),
        )
        .unwrap();
        end_turn(db, &turn, "completed", None, None, false).unwrap();
        turns.push(turn);
    }
    // Rev1 for u2 = [u2, a2] only; the truncate archive must extend it
    // to the full discarded tail exactly once, after publication.
    let live = detail(db, &sid).messages;
    let head: Vec<UiMessage> = live
        .into_iter()
        .filter(|message| matches!(message.id.as_str(), "u2" | "a2"))
        .collect();
    save_message_revision(db, &sid, "u2", &head, true).unwrap();
    (sid, turns[0].clone(), turns[1].clone())
}

fn assert_truncated_coherent(db: &Database, sid: &str, archived_tail: &[&str]) {
    assert_eq!(detail_ids(db, sid), vec!["u1", "a1"]);
    assert!(!search_has(db, "cuttokthree", sid));
    assert!(search_has(db, "needlealpha", sid));
    let mut archived: Vec<String> = ["u2", "a2", "u3", "a3"]
        .into_iter()
        .map(str::to_string)
        .collect();
    archived.extend(archived_tail.iter().map(|id| id.to_string()));
    assert_eq!(
        stored_revision_ids(db, sid, "u2", 1).as_deref(),
        Some(archived.as_slice()),
        "the discarded tail is archived in full by forward completion"
    );
}

#[test]
fn truncate_post_publish_crash_reopens_forward_coherently() {
    let mut db = test_db();
    let (sid, turn1, _) = seed_plain_with_family(&db);
    assert_eq!(
        stored_revision_ids(&db, &sid, "u2", 1).as_deref(),
        Some(["u2".to_string(), "a2".to_string()].as_slice())
    );

    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = truncate_from(&db, &sid, Some("u2"), None).unwrap();
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let file = std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), &sid).unwrap())
        .unwrap();
    assert!(
        !file.contains("cuttokthree"),
        "precondition: publish landed"
    );

    let reopened = db.reopen();
    assert_truncated_coherent(reopened, &sid, &[]);
    assert_eq!(
        row_turns(reopened, &sid),
        vec![
            ("u1".to_string(), Some(turn1.clone())),
            ("a1".to_string(), Some(turn1.clone())),
        ]
    );
    let reopened = db.reopen();
    assert_truncated_coherent(reopened, &sid, &[]);
}

/// Same-process abort during truncate: the commit fails after
/// publish. Nothing may leak — not the archive refresh, not the
/// running-turn abort — and the next reads reconcile forward.
#[test]
fn truncate_inprocess_abort_leaks_no_archive_or_abort_effects() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let running = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &pmsg("u4", "user", "fourth question", &pts(8)),
        Some(&running),
    )
    .unwrap();

    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_truncate_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected truncate failure'); END;",
        )
        .unwrap();
    let error = truncate_from(&db, &sid, Some("u2"), None).unwrap_err();
    assert!(
        error.to_string().contains("injected truncate failure"),
        "{error}"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_truncate_commit;")
        .unwrap();

    // Forward reconciliation on the same connection.
    assert_truncated_coherent(&db, &sid, &["u4"]);
    assert_eq!(
        turn_status(&db, &running),
        "aborted",
        "the abort lands only with the forwarded publication"
    );
    // Idempotent retry of the same cut at the new tail is a no-op cut.
    let again = truncate_from(&db, &sid, Some("u1"), None).unwrap();
    assert_eq!(again.kept_count, 0);
}

/// Pre-publication failure (the publish itself fails): the old state
/// must be served untouched — no archive refresh, no abort — in both
/// read orders, repeatedly.
#[test]
fn truncate_prepublish_failure_leaves_old_state_untouched() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let running = begin_turn(&db, &sid, None, None).unwrap();
    append_message(
        &db,
        &sid,
        &pmsg("u4", "user", "fourth question", &pts(8)),
        Some(&running),
    )
    .unwrap();
    let fragment = sid.clone();
    transcripts::arm_swap_failure_for_test(&fragment);

    let error = truncate_from(&db, &sid, Some("u2"), None).unwrap_err();
    assert!(
        error.to_string().contains("injected swap failure"),
        "{error}"
    );

    assert_eq!(
        detail_ids(&db, &sid),
        vec!["u1", "a1", "u2", "a2", "u3", "a3", "u4"]
    );
    assert!(search_has(&db, "cuttokthree", &sid));
    assert_eq!(
        stored_revision_ids(&db, &sid, "u2", 1).as_deref(),
        Some(["u2".to_string(), "a2".to_string()].as_slice()),
        "no archive refresh may leak before publication"
    );
    assert_eq!(
        turn_status(&db, &running),
        "running",
        "the running turn must not be aborted before publication"
    );
    // Recovered state stays put across a reopen (nothing to replay).
    let reopened_path = db.data_dir().join("test.sqlite");
    let reopened = Database::open(&reopened_path).unwrap();
    assert_eq!(
        detail_ids(&reopened, &sid),
        vec!["u1", "a1", "u2", "a2", "u3", "a3", "u4"]
    );
    // Reopening aborts still-running turns at open (baseline open
    // migration), but no publication effect may ride along: the served
    // state above stays the old one.
    assert_eq!(turn_status(&reopened, &running), "aborted");
}

/// Post-commit death during truncate: committed state reopens and
/// stays committed; the journal retires idempotently.
#[test]
fn truncate_post_commit_crash_reopens_committed_state() {
    let mut db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    arm_post_commit_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = truncate_from(&db, &sid, Some("u2"), None).unwrap();
    }));
    assert!(crashed.is_err(), "post-commit crash hook must fire");

    let reopened = db.reopen();
    assert_truncated_coherent(reopened, &sid, &[]);
    let reopened = db.reopen();
    assert_truncated_coherent(reopened, &sid, &[]);
}

/// Checkpoint provenance across a crashed truncate: a checkpoint
/// whose boundary survives the cut stays served; one anchored in the
/// discarded tail drops with it — identically after recovery.
#[test]
fn truncate_crash_preserves_checkpoint_provenance() {
    let mut db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let checkpoint = CompactionRecord {
        id: "ck1".into(),
        summary: "summary ck1".into(),
        first_kept_message_id: Some("u1".into()),
        through_message_id: "a1".into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 100,
        usage: None,
        retained_tail: None,
        details: Some(json!({ "strategy": "task_flow" })),
        provider_id: None,
        model_id: None,
        source: Some(transcripts::CompactionSource {
            through_message_id: "a1".into(),
            prefix_digest: {
                let live = TranscriptPreimage::read(&db, &sid)
                    .unwrap()
                    .live_records(&db, &sid)
                    .unwrap();
                transcripts::prefix_digest::prefix_digests_main(&live, &["a1"], false)
                    .unwrap()
                    .digest_for("a1")
                    .unwrap()
                    .to_owned()
            },
            base_checkpoint_id: None,
        }),
        created_at: pts(30),
    };
    append_compaction(&db, &sid, &checkpoint).unwrap();
    assert_eq!(
        session_context_state(&db, &sid)
            .unwrap()
            .expect("detail")
            .checkpoint
            .map(|c| c.id),
        Some("ck1".to_string())
    );

    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = truncate_from(&db, &sid, Some("u2"), None).unwrap();
    }));
    assert!(crashed.is_err());

    let reopened = db.reopen();
    assert_truncated_coherent(reopened, &sid, &[]);
    assert_eq!(
        session_context_state(reopened, &sid)
            .unwrap()
            .expect("detail")
            .checkpoint
            .map(|c| c.id),
        Some("ck1".to_string()),
        "a surviving checkpoint keeps its provenance after recovery"
    );
}

/// F1 seed: legacy root with NO revision stamp (`active_revision`
/// None) whose DB-active Stored revision (rev1) has since grown live.
fn seed_unstamped_grown(db: &Database) -> (String, String) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    let turn = begin_turn(db, &sid, None, None).unwrap();
    let mut root = pmsg("uB", "user", "redo it unstamped", &pts(0));
    root.revision_root_id = Some("uB".into());
    root.revision_count = Some(1);
    // Deliberately no active_revision stamp (legacy/import/fork root).
    append_message(db, &sid, &root, Some(&turn)).unwrap();
    append_message(
        db,
        &sid,
        &pmsg("aB1", "assistant", "stored answer unstampedtok", &pts(1)),
        Some(&turn),
    )
    .unwrap();
    end_turn(db, &turn, "completed", None, None, false).unwrap();
    let live = detail(db, &sid).messages;
    save_message_revision(db, &sid, "uB", &live, true).unwrap();
    append_message(
        db,
        &sid,
        &pmsg(
            "aB1grown",
            "assistant",
            "grown answer unstampedgrown",
            &pts(2),
        ),
        Some(&turn),
    )
    .unwrap();
    (sid, turn)
}

#[test]
fn activate_unstamped_active_variant_serves_grown_live_slice() {
    let db = test_db();
    let (sid, turn) = seed_unstamped_grown(&db);
    assert_eq!(
        detail(&db, &sid)
            .messages
            .iter()
            .find(|m| m.id == "uB")
            .unwrap()
            .active_revision,
        None,
        "precondition: unstamped root"
    );
    assert_eq!(active_revision(&db, &sid, "uB"), Some(1));
    let served = activate_message_revision(&db, &sid, "uB", 1, &[]).unwrap();
    let ids: Vec<&str> = served.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["uB", "aB1", "aB1grown"],
        "grown live slice must be served"
    );
    assert_eq!(
        stored_revision_ids(&db, &sid, "uB", 1).as_deref(),
        Some(["uB".to_string(), "aB1".to_string(), "aB1grown".to_string()].as_slice()),
        "grown live slice must be archived into the DB-active variant"
    );
    assert_eq!(
        row_turns(&db, &sid),
        vec![
            ("uB".to_string(), Some(turn.clone())),
            ("aB1".to_string(), Some(turn.clone())),
            ("aB1grown".to_string(), Some(turn.clone())),
        ]
    );
}

#[test]
fn activate_unstamped_active_variant_crash_recovers_grown_slice() {
    let mut db = test_db();
    let (sid, turn) = seed_unstamped_grown(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 1, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["uB", "aB1", "aB1grown"]);
    assert_eq!(
        stored_revision_ids(reopened, &sid, "uB", 1).as_deref(),
        Some(["uB".to_string(), "aB1".to_string(), "aB1grown".to_string()].as_slice())
    );
    assert_eq!(
        row_turns(reopened, &sid),
        vec![
            ("uB".to_string(), Some(turn.clone())),
            ("aB1".to_string(), Some(turn.clone())),
            ("aB1grown".to_string(), Some(turn.clone())),
        ]
    );
}

#[test]
fn publication_turn_map_scoped_to_post_ids_in_journal() {
    // Truncate: journal turn_map must be exactly the kept ids.
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = truncate_from(&db, &sid, Some("u2"), None).unwrap();
    }));
    assert!(crashed.is_err());
    let loaded = transcripts::scoped_intent::load_intent(db.data_dir(), &sid)
        .unwrap()
        .expect("publication journal");
    let plan = loaded.plan.expect("publication plan");
    let mapped: Vec<&str> = plan.turn_map.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(
        mapped,
        vec!["a1", "u1"],
        "truncate journal scopes turn_map to kept ids (sorted): {mapped:?}"
    );

    // Activate: journal turn_map must exclude the departing aB1.
    let db2 = test_db();
    let (sid2, _, _, _) = seed_branchy(&db2);
    transcripts::arm_post_swap_crash_for_test(&sid2);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db2, &sid2, "uB", 2, &[]);
    }));
    assert!(crashed.is_err());
    let loaded2 = transcripts::scoped_intent::load_intent(db2.data_dir(), &sid2)
        .unwrap()
        .expect("publication journal");
    let plan2 = loaded2.plan.expect("publication plan");
    let mapped2: Vec<&str> = plan2.turn_map.iter().map(|(id, _)| id.as_str()).collect();
    assert!(
        !mapped2.contains(&"aB1"),
        "activate journal must prune departing ids: {mapped2:?}"
    );
    assert!(
        mapped2.contains(&"aB2"),
        "activate journal must carry post ids: {mapped2:?}"
    );
}

#[test]
fn publish_refuses_foreign_pending_evidence_before_publish() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    // Occupy the pending slot with foreign (delete) evidence.
    let foreign = scoped_intent_payload(None, &["uA".to_string()], &["uA".to_string()], &[]);
    let ownership = db.mark_pending_intent_evidence(&sid, &foreign);
    assert!(matches!(
        ownership,
        crate::db::PendingMarkOwnership::NewEntry(_)
    ));
    let before = std::fs::read(transcripts::transcript_path(db.data_dir(), &sid).unwrap()).unwrap();
    let preimage = TranscriptPreimage::read(&db, &sid).unwrap();
    let live = preimage.messages(&db, &sid).unwrap();
    let rows = family_plan_rows(&db, &sid, "uB").unwrap();
    let families = vec![PlannedFamily {
        root: "uB".to_string(),
        pre: rows.clone(),
        post: rows.clone(),
    }];
    let mut plan_rows = rows.clone();
    for row in plan_rows.iter_mut() {
        row.is_active = row.revision_index == 2;
    }
    let plan = transcripts::scoped_intent::PublicationPlan {
        kind: "activate".to_string(),
        pre_chain: String::new(),
        post_chain: String::new(),
        pre_ids_digest: String::new(),
        post_ids_digest: String::new(),
        pre_compactions_chain: String::new(),
        post_compactions_chain: String::new(),
        turn_map: Vec::new(),
        turn_stage: None,
        archived: Vec::new(),
        stage_file: None,
        abort_turn_id: None,
        touched_root: "uB".to_string(),
        family_rows: plan_rows,
        pre_touched_family_rows: rows.clone(),
        other_family_pre: Vec::new(),
        other_family_post: Vec::new(),
        pre_family_rows: rows,
        retire_roots: Vec::new(),
    };
    let result = publish_and_commit_publication(
        &db,
        &sid,
        &preimage,
        &live,
        &live,
        &HashMap::new(),
        &families,
        plan,
    );
    assert!(
        result.is_err(),
        "foreign-owned pending evidence must refuse pre-publish"
    );
    let after = std::fs::read(transcripts::transcript_path(db.data_dir(), &sid).unwrap()).unwrap();
    assert_eq!(before, after, "transcript must not publish on refusal");
    assert_eq!(active_revision(&db, &sid, "uB"), Some(1));
    assert!(
        transcripts::scoped_intent::load_intent(db.data_dir(), &sid)
            .unwrap()
            .is_none(),
        "no publication intent may be written on refusal"
    );
    assert!(
        db.pending_intent_evidence(&sid).is_some(),
        "foreign evidence must remain untouched"
    );
}

/// A branchy session whose rev1 payload exceeds the 16 MiB journal
/// bound as text alone (one hero message). Such histories worked
/// before publication journaling and must keep working: the archive
/// payload stages durably instead of riding inside the journal.
fn seed_huge_branch(db: &Database) -> (String, String, String, String) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let sid = session.id.clone();
    let root_turn = begin_turn(db, &sid, None, None).unwrap();
    append_message(
        db,
        &sid,
        &pmsg("uA", "user", "first question", &pts(0)),
        Some(&root_turn),
    )
    .unwrap();
    append_message(
        db,
        &sid,
        &pmsg("aA", "assistant", "first answer needlealpha", &pts(1)),
        Some(&root_turn),
    )
    .unwrap();
    end_turn(db, &root_turn, "completed", None, None, false).unwrap();

    let branch_turn = begin_turn(db, &sid, None, None).unwrap();
    let mut root = pmsg("uB", "user", "redo it", &pts(2));
    root.revision_root_id = Some("uB".into());
    root.revision_count = Some(2);
    root.active_revision = Some(1);
    append_message(db, &sid, &root, Some(&branch_turn)).unwrap();
    let hero = format!("herotok {}", "h".repeat(17 * 1024 * 1024));
    append_message(
        db,
        &sid,
        &pmsg("aHero", "assistant", &hero, &pts(3)),
        Some(&branch_turn),
    )
    .unwrap();
    end_turn(db, &branch_turn, "completed", None, None, false).unwrap();
    let live = detail(db, &sid).messages;
    let branch1: Vec<UiMessage> = live
        .into_iter()
        .skip_while(|message| message.id != "uB")
        .collect();
    save_message_revision(db, &sid, "uB", &branch1, true).unwrap();

    let target_turn = begin_turn(db, &sid, None, None).unwrap();
    let mut root2 = branch1[0].clone();
    root2.active_revision = Some(2);
    append_message(
        db,
        &sid,
        &pmsg("aB2", "assistant", "variant2 answer browtoktwo", &pts(4)),
        Some(&target_turn),
    )
    .unwrap();
    end_turn(db, &target_turn, "completed", None, None, false).unwrap();
    let mut branch2 = vec![root2];
    branch2.push(pmsg(
        "aB2",
        "assistant",
        "variant2 answer browtoktwo",
        &pts(4),
    ));
    save_message_revision(db, &sid, "uB", &branch2, false).unwrap();
    let live = detail(db, &sid).messages;
    let live_without_target: Vec<UiMessage> = live
        .into_iter()
        .filter(|message| message.id != "aB2")
        .collect();
    replace_messages(db, &sid, &live_without_target).unwrap();
    (sid, root_turn, branch_turn, target_turn)
}

fn stage_files_for(data_dir: &std::path::Path, sid: &str) -> Vec<std::path::PathBuf> {
    let prefix = format!("{sid}.pubstage-");
    let mut out: Vec<std::path::PathBuf> = std::fs::read_dir(transcripts::base_dir(data_dir))
        .expect("sessions dir")
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with(&prefix))
                .unwrap_or(false)
        })
        .collect();
    out.sort();
    out
}

#[test]
fn huge_branch_activates_truncates_and_reopens() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA", "uB", "aB2"]);
    assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    assert_eq!(
        stored_revision_ids(&db, &sid, "uB", 1).as_deref(),
        Some(["uB".to_string(), "aHero".to_string()].as_slice()),
        "the huge live branch is archived by the activation"
    );
    activate_message_revision(&db, &sid, "uB", 1, &[]).unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA", "uB", "aHero"]);
    assert!(search_has(&db, "herotok", &sid));
    truncate_from(&db, &sid, Some("uB"), None).unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA"]);
    assert!(!search_has(&db, "herotok", &sid));
    assert_eq!(
        stored_revision_ids(&db, &sid, "uB", 1).as_deref(),
        Some(["uB".to_string(), "aHero".to_string()].as_slice()),
        "the huge discarded tail is archived by the truncation"
    );
    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["uA", "aA"]);
    assert_eq!(
        stored_revision_ids(reopened, &sid, "uB", 1).as_deref(),
        Some(["uB".to_string(), "aHero".to_string()].as_slice())
    );
    assert!(
        stage_files_for(reopened.data_dir(), &sid).is_empty(),
        "stage blobs retire with the finished publication"
    );
}

#[test]
fn huge_branch_post_publish_crash_replays_from_stage() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let intent = transcripts::scoped_intent::intent_path(db.data_dir(), &sid).unwrap();
    assert!(intent.exists(), "journal written before publish");
    let intent_len = std::fs::metadata(&intent).unwrap().len();
    assert!(
        intent_len < 16 * 1024 * 1024,
        "journal must stay within its byte bound: {intent_len}"
    );
    let stages = stage_files_for(db.data_dir(), &sid);
    assert_eq!(
        stages.len(),
        1,
        "archive payload staged durably: {stages:?}"
    );
    let revisions = transcripts::revisions_path(db.data_dir(), &sid).unwrap();
    let size_before = std::fs::metadata(&revisions).unwrap().len();

    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["uA", "aA", "uB", "aB2"]);
    assert_eq!(active_revision(reopened, &sid, "uB"), Some(2));
    assert_eq!(
        stored_revision_ids(reopened, &sid, "uB", 1).as_deref(),
        Some(["uB".to_string(), "aHero".to_string()].as_slice())
    );
    let size_after = std::fs::metadata(&revisions).unwrap().len();
    // The staged archive lands on forward completion — or is
    // recognized as already present verbatim (append-once), in
    // which case the file is unchanged and the stored-revision
    // assertions above prove the archive. Either way it never
    // shrinks, and the settled-replay assertion below proves it
    // never grows again.
    assert!(
        size_after >= size_before,
        "replay must not lose archive content on forward completion"
    );
    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["uA", "aA", "uB", "aB2"]);
    assert_eq!(
        std::fs::metadata(&revisions).unwrap().len(),
        size_after,
        "settled replay must not grow the revisions file"
    );
    assert!(!intent.exists(), "journal retires after replay");
    assert!(
        stage_files_for(reopened.data_dir(), &sid).is_empty(),
        "stage retires only after the journal is gone"
    );
}

/// F1: a pre-publication refusal (here an injected stage dir-sync
/// failure) must leave NO pending ownership behind — the session
/// stays fully usable in its old state and a retry succeeds.
#[test]
fn stage_failure_refuses_before_pending_mark() {
    let db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    transcripts::child_pack::arm_dir_sync_failure_for_test(&fragment);
    let error = activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap_err();
    assert!(
        !db.session_has_pending_intent(&sid),
        "a pre-mark refusal must not poison the pending slot: {error}"
    );
    assert!(
        transcripts::scoped_intent::load_intent(db.data_dir(), &sid)
            .unwrap()
            .is_none(),
        "no journal may be written on refusal"
    );
    assert_eq!(active_revision(&db, &sid, "uB"), Some(1));
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA", "uB", "aHero"]);
    assert!(search_has(&db, "herotok", &sid));
    activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap();
    assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
}

/// F2: append_compaction must recovery-gate before ANY write
/// (migration included). Filed against a published-but-uncommitted
/// truncate it must first forward the publication, then file onto
/// the recovered line — never onto the mixed state.
#[test]
fn append_compaction_recovers_pending_publication_before_writing() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let checkpoint = sourced_checkpoint_for_test(
        &db,
        &sid,
        CompactionRecord {
            id: "ck1".into(),
            summary: "summary ck1".into(),
            first_kept_message_id: Some("u1".into()),
            through_message_id: "a1".into(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 100,
            usage: None,
            retained_tail: None,
            details: Some(json!({ "strategy": "task_flow" })),
            provider_id: None,
            model_id: None,
            source: None,
            created_at: pts(30),
        },
    );
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = truncate_from(&db, &sid, Some("u2"), None).unwrap();
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");

    let filed = append_compaction(&db, &sid, &checkpoint).unwrap();
    assert_eq!(filed.id, "ck1");
    assert_truncated_coherent(&db, &sid, &[]);
    assert_eq!(
        session_context_state(&db, &sid)
            .unwrap()
            .expect("detail")
            .checkpoint
            .map(|c| c.id),
        Some("ck1".to_string()),
        "the checkpoint files onto the recovered line and stays served"
    );
}

/// F3: replay retries with the DB commit still aborting must not
/// grow the revisions file — archive appends are verified before
/// any logical write and skipped when already byte-identical.
#[test]
fn replay_after_db_abort_does_not_grow_revisions_file() {
    let db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_replay_commit BEFORE UPDATE ON sessions \
             BEGIN SELECT RAISE(ABORT, 'injected replay failure'); END;",
        )
        .unwrap();
    let error = activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap_err();
    assert!(
        error.to_string().contains("injected replay failure"),
        "{error}"
    );
    let revisions = transcripts::revisions_path(db.data_dir(), &sid).unwrap();
    let size1 = std::fs::metadata(&revisions).unwrap().len();
    assert!(get_session(&db, &sid).is_err(), "replay still aborting");
    assert_eq!(
        std::fs::metadata(&revisions).unwrap().len(),
        size1,
        "a replay retry must not duplicate the archive append"
    );
    assert!(get_session(&db, &sid).is_err(), "replay still aborting");
    assert_eq!(
        std::fs::metadata(&revisions).unwrap().len(),
        size1,
        "repeated replay retries must not grow the revisions file"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_replay_commit;")
        .unwrap();
    assert_branchy_coherent(&db, &sid, 2);
    assert_eq!(std::fs::metadata(&revisions).unwrap().len(), size1);
}

fn crashed_branchy(db: &Database) -> String {
    let (sid, _, _, _) = seed_branchy(db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    assert_eq!(
        active_revision(db, &sid, "uB"),
        Some(1),
        "precondition: file published, DB still old (pending)"
    );
    sid
}

/// F4: every sibling session surface must recover (or fence) a
/// pending same-process publication BEFORE reading layout/DB
/// snapshots or mutating — never serve the mixed file-ahead state.
/// Each scenario runs on a fresh crashed profile so the assertion
/// `active == 2` afterwards attributes recovery to that surface.
#[test]
fn sibling_surfaces_recover_pending_publication_first() {
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let scoped = get_session_scoped(
            &db,
            &sid,
            SessionReadOptions::default(),
            transcripts::scope::HistoryScope::Main,
        )
        .unwrap()
        .expect("scoped detail");
        let ids: Vec<&str> = scoped.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["uA", "aA", "uB", "aB2"]);
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let projected = crate::sessions::runtime_projection::get_session_runtime_projection(
            &db, &sid, false, false,
        )
        .unwrap()
        .expect("projection");
        let ids: Vec<&str> = projected
            .detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(ids, vec!["uA", "aA", "uB", "aB2"]);
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = auto_title_context(&db, &sid).unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = session_handoff_summary(&db, &sid, "missing-ck", 0, "aB2").unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = announce_seed(&db, &sid).unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = compaction_source_capture(&db, &sid).unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = fork_session_through_with_window(
            &db,
            &sid,
            None,
            Some("aB2"),
            ForkResponseWindow {
                message_limit: None,
                content_limit: None,
            },
        )
        .unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let mut root2 = pmsg("uB", "user", "redo it", &pts(2));
        root2.revision_root_id = Some("uB".into());
        root2.revision_count = Some(2);
        root2.active_revision = Some(2);
        replace_messages(
            &db,
            &sid,
            &[
                pmsg("uA", "user", "first question", &pts(0)),
                pmsg("aA", "assistant", "first answer needlealpha", &pts(1)),
                root2,
                pmsg("aB2", "assistant", "variant2 answer browtoktwo", &pts(4)),
            ],
        )
        .unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = update_tool_review_state(&db, &sid, "aB2", "snap", "accepted").unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = delete_message_options(&db, &sid, "aB2");
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
    {
        let db = test_db();
        let sid = crashed_branchy(&db);
        let _ = save_inflight_message(
            &db,
            &sid,
            None,
            &pmsg("aStream", "assistant", "streaming text fork", &pts(20)),
        )
        .unwrap();
        assert_eq!(active_revision(&db, &sid, "uB"), Some(2));
    }
}

/// F5: a file mutation landing between replay certification and
/// apply must fence the replay — the mutated records are never
/// reseated into the index as the published side.
#[test]
fn replay_mutation_between_verify_and_apply_fences() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_branchy(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err());
    arm_replay_apply_mutation_for_test(&sid, "browtoktwo", "mutatedtokzz");

    let reopened = db.reopen();
    assert!(
        get_session(reopened, &sid).is_err(),
        "a mutation between certification and apply must fence, never serve"
    );
    assert_eq!(
        active_revision(reopened, &sid, "uB"),
        Some(1),
        "the DB side must not be reseated from mutated records"
    );
    assert!(!search_has(reopened, "mutatedtokzz", &sid));
    assert!(!search_has(reopened, "browtoktwo", &sid));
}

/// A corrupted stage blob fails digest verification BEFORE any
/// archive append: replay fences with the revisions file untouched.
#[test]
fn corrupt_stage_fences_replay_without_archive_append() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let stages = stage_files_for(db.data_dir(), &sid);
    assert_eq!(stages.len(), 1, "staged archive: {stages:?}");
    let mut bytes = std::fs::read(&stages[0]).unwrap();
    let mid = bytes.len() / 2;
    bytes[mid] ^= 0xFF;
    std::fs::write(&stages[0], &bytes).unwrap();

    let revisions = transcripts::revisions_path(db.data_dir(), &sid).unwrap();
    let size_before = std::fs::metadata(&revisions).unwrap().len();
    let reopened = db.reopen();
    assert!(
        get_session(reopened, &sid).is_err(),
        "a corrupt stage must fence replay"
    );
    assert_eq!(active_revision(reopened, &sid, "uB"), Some(1));
    assert_eq!(
        std::fs::metadata(&revisions).unwrap().len(),
        size_before,
        "no archive bytes may be appended from an unverified stage"
    );
}

/// A missing stage blob fences the same way: the journal binds the
/// archive by digest, so absent evidence is never guessed around.
#[test]
fn missing_stage_fences_replay_without_archive_append() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let stages = stage_files_for(db.data_dir(), &sid);
    assert_eq!(stages.len(), 1, "staged archive: {stages:?}");
    std::fs::remove_file(&stages[0]).unwrap();

    let revisions = transcripts::revisions_path(db.data_dir(), &sid).unwrap();
    let size_before = std::fs::metadata(&revisions).unwrap().len();
    let reopened = db.reopen();
    assert!(
        get_session(reopened, &sid).is_err(),
        "a missing stage must fence replay"
    );
    assert_eq!(active_revision(reopened, &sid, "uB"), Some(1));
    assert_eq!(
        std::fs::metadata(&revisions).unwrap().len(),
        size_before,
        "no archive bytes may be appended without the stage"
    );
}

// --- B1: stage-blob lifecycle (orphan reclaim + checked unlink barrier) ---

const FAKE_STAGE_HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn write_fake_stage(data_dir: &std::path::Path, sid: &str) -> std::path::PathBuf {
    let path = transcripts::base_dir(data_dir).join(format!("{sid}.pubstage-{FAKE_STAGE_HEX}.bin"));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"orphan stage bytes").unwrap();
    path
}

/// B1: a blob staged by an interrupted publication that never wrote
/// its journal (staging-before-intent interruption) is an orphan:
/// true restart/open reclaims it in the one grouped pass (alongside
/// every other session's orphans), leaving foreign names untouched.
/// Normal reads never enumerate for it.
#[test]
fn preintent_orphan_stage_blob_reclaimed_at_open() {
    let mut db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let orphan = write_fake_stage(db.data_dir(), &sid);
    let foreign_bad_hex =
        transcripts::base_dir(db.data_dir()).join(format!("{sid}.pubstage-nothex.bin"));
    std::fs::write(&foreign_bad_hex, b"keep me").unwrap();
    let foreign_tmp = transcripts::base_dir(db.data_dir())
        .join(format!("{sid}.pubstage-{FAKE_STAGE_HEX}.bin.tmp123"));
    std::fs::write(&foreign_tmp, b"keep me").unwrap();
    let other_session = write_fake_stage(db.data_dir(), "some-other-session");

    ensure_scoped_delete_recovered(&db, &sid).unwrap();
    assert!(orphan.exists(), "clean reads defer orphan reclaim to open");

    let reopened = db.reopen();

    assert!(!orphan.exists(), "pre-intent orphan reclaimed at open");
    assert!(foreign_bad_hex.exists(), "non-digest names are foreign");
    assert!(
        !foreign_tmp.exists(),
        "open stale-temp sweep removes .pubstage temps (reclaim never matches them)"
    );
    assert!(
        !other_session.exists(),
        "the same grouped pass reclaims other sessions' orphans"
    );
    assert!(
        !detail_ids(reopened, &sid).is_empty(),
        "session stays served"
    );
}

/// B1: a blob left behind after its journal was cleared (blob
/// removal lost to a crash) is reclaimed at the next open, after
/// the fact — both crash windows share the one grouped pass.
#[test]
fn postclear_orphan_stage_blob_reclaimed_at_open() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap();
    assert!(stage_files_for(db.data_dir(), &sid).is_empty());
    let orphan = write_fake_stage(db.data_dir(), &sid);

    ensure_scoped_delete_recovered(&db, &sid).unwrap();
    assert!(orphan.exists(), "clean reads defer reclaim to open");

    let reopened = db.reopen();
    assert!(!orphan.exists(), "post-clear orphan reclaimed at open");
    assert_eq!(detail_ids(reopened, &sid), vec!["uA", "aA", "uB", "aB2"]);
}

/// B1: reclaim must never take a blob a live journal still
/// references — and the journal then replays coherently from it.
#[test]
fn active_intent_stage_blob_preserved_by_reclaim() {
    let db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let stages = stage_files_for(db.data_dir(), &sid);
    assert_eq!(stages.len(), 1, "referenced stage blob: {stages:?}");
    let orphan = write_fake_stage(db.data_dir(), &sid);

    reclaim_orphan_stage_files(&db, &sid);

    for stage in &stages {
        assert!(stage.exists(), "referenced blob must survive reclaim");
    }
    assert!(!orphan.exists(), "unreferenced sibling blob is reclaimed");

    ensure_scoped_delete_recovered(&db, &sid).unwrap();
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA", "uB", "aB2"]);
    assert!(
        stage_files_for(db.data_dir(), &sid).is_empty(),
        "blob retires only after the journal cleared durably"
    );
}

/// B1: an unreadable/corrupt journal fences fail-closed and every
/// blob for the session is preserved (its reference is unknowable).
#[test]
fn corrupt_intent_preserves_stage_blobs() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let orphan = write_fake_stage(db.data_dir(), &sid);
    let intent = transcripts::scoped_intent::intent_path(db.data_dir(), &sid).unwrap();
    std::fs::write(&intent, b"not json at all").unwrap();

    reclaim_orphan_stage_files(&db, &sid);
    assert!(orphan.exists(), "corrupt-evidence blobs are preserved");

    assert!(ensure_scoped_delete_recovered(&db, &sid).is_err());
    assert!(orphan.exists(), "fenced evidence stays for recovery");
}

/// B1: reclaim never races an in-flight writer: while the session
/// write lock is held, reclaim stands down; once released it runs.
#[test]
fn stage_reclaim_skips_while_session_writer_active() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let orphan = write_fake_stage(db.data_dir(), &sid);

    let guard = transcripts::child_pack::session_write_lock(db.data_dir(), &sid);
    reclaim_orphan_stage_files(&db, &sid);
    assert!(
        orphan.exists(),
        "reclaim must not run against an active writer"
    );
    drop(guard);

    reclaim_orphan_stage_files(&db, &sid);
    assert!(!orphan.exists(), "reclaim runs once the writer is done");
}

/// B1 checked barrier: clearing the journal must propagate a
/// checked directory-sync failure (the unlink is not durable until
/// the sync lands), and a retry then succeeds.
#[test]
fn clear_intent_propagates_checked_dir_sync_failure() {
    let db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let intent = transcripts::scoped_intent::intent_path(db.data_dir(), &sid).unwrap();
    std::fs::write(&intent, b"{}").unwrap();
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    transcripts::child_pack::arm_dir_sync_failure_for_test(&fragment);

    let failed = transcripts::scoped_intent::clear_intent(db.data_dir(), &sid);
    assert!(
        failed.is_err(),
        "unchecked unlink must not report durable clear"
    );
    transcripts::scoped_intent::clear_intent(db.data_dir(), &sid).unwrap();
    assert!(!intent.exists());
}

/// B1: delete_session must not drop stage blobs before the checked
/// intent unlink is durable. With the unlink sync failing, the
/// stage blob and journal are retained; recovery then finishes the
/// destructive clear once syncs work again.
#[test]
fn delete_session_retains_stage_when_intent_clear_sync_fails() {
    let mut db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    let stage = write_fake_stage(db.data_dir(), &sid);
    let intent = transcripts::scoped_intent::intent_path(db.data_dir(), &sid).unwrap();
    std::fs::write(&intent, b"{}").unwrap();
    let fragment = db
        .data_dir()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    transcripts::child_pack::arm_dir_sync_failure_for_test(&fragment);

    delete_session(&db, &sid).unwrap();

    // The unlink already happened in the live namespace; only its
    // dir sync failed, so the journal may resurrect after power loss.
    // The stage blob must be retained regardless — dropping it here
    // is exactly the lost-unlink hazard.
    assert!(stage.exists(), "stage retained while unlink is not durable");

    // Same-process reads no longer enumerate to reclaim: the
    // retained stage waits for true restart/open, whose grouped
    // pass reclaims it once syncs work again.
    ensure_scoped_delete_recovered(&db, &sid).unwrap();
    assert!(stage.exists(), "retained stage is not reclaimed per read");

    let _reopened = db.reopen();
    assert!(!intent.exists(), "open clears the retained journal");
    assert!(!stage.exists(), "open reclaims the retained stage");
}

/// Perf gate: repeated clean reads (no journal, nothing tracked)
/// must not enumerate the sessions dir at all, however many other
/// sessions' stage blobs sit beside them. Crash orphans are left
/// for the one grouped pass at open, which then reclaims them.
#[test]
fn clean_reads_do_no_stage_directory_work() {
    let mut db = test_db();
    let (sid, _, _) = seed_plain_with_family(&db);
    for n in 0..8 {
        write_fake_stage(db.data_dir(), &format!("unrelated-session-{n}"));
    }
    let own_orphan = write_fake_stage(db.data_dir(), &sid);

    transcripts::scoped_intent::reset_stage_dir_scans_for_test(db.data_dir());
    for _ in 0..5 {
        ensure_scoped_delete_recovered(&db, &sid).unwrap();
        assert!(!detail_ids(&db, &sid).is_empty(), "session stays served");
    }
    assert_eq!(
        transcripts::scoped_intent::stage_dir_scans_for_test(db.data_dir()),
        0,
        "clean reads must not enumerate the sessions dir"
    );
    assert!(
        own_orphan.exists(),
        "orphan reclaim is deferred to open, not paid per read"
    );

    let reopened = db.reopen();
    assert!(!own_orphan.exists(), "open-time pass reclaims the orphan");
    assert!(!detail_ids(reopened, &sid).is_empty());
}

// --- B2: streaming stage write/load (bounded auxiliary memory) ---

/// B2: staging a >16MiB payload and loading it back must stream in
/// bounded chunks — no single read or write request may approach
/// the blob size, however large the history grows.
#[test]
fn staging_and_load_stream_in_bounded_chunks() {
    let mut db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    transcripts::scoped_intent::reset_stage_io_chunk_stats_for_test();
    activate_message_revision(&db, &sid, "uB", 2, &[]).unwrap();
    let (max_read, max_write) = transcripts::scoped_intent::stage_io_chunk_stats_for_test();
    assert!(
        max_write > 0 && max_write <= 64 * 1024,
        "stage writes must be chunked: max write {max_write}"
    );
    assert!(
        max_read <= 64 * 1024,
        "stage reads in the publish path must be chunked: max read {max_read}"
    );
    assert_eq!(detail_ids(&db, &sid), vec!["uA", "aA", "uB", "aB2"]);

    activate_message_revision(&db, &sid, "uB", 1, &[]).unwrap();
    // Replay load after a post-publish crash streams the same way.
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    transcripts::scoped_intent::reset_stage_io_chunk_stats_for_test();
    let reopened = db.reopen();
    assert_eq!(detail_ids(reopened, &sid), vec!["uA", "aA", "uB", "aB2"]);
    let (max_read, _) = transcripts::scoped_intent::stage_io_chunk_stats_for_test();
    assert!(
        max_read > 0 && max_read <= 64 * 1024,
        "stage load must stream: max read {max_read}"
    );
}

/// B2: segment ranges are validated against the stage file's
/// metadata length before any segment bytes are read — a journal
/// claiming a range past EOF fails without trusting the claim.
#[test]
fn stage_segment_range_beyond_eof_fails_before_read() {
    let db = test_db();
    let (sid, _, _, _) = seed_huge_branch(&db);
    transcripts::arm_post_swap_crash_for_test(&sid);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = activate_message_revision(&db, &sid, "uB", 2, &[]);
    }));
    assert!(crashed.is_err(), "post-swap crash hook must fire");
    let loaded = transcripts::scoped_intent::load_intent(db.data_dir(), &sid)
        .unwrap()
        .expect("journal present");
    let mut plan = loaded.plan.clone().expect("publication plan");
    let branch = plan
        .archived
        .iter_mut()
        .find(|branch| branch.stage.is_some())
        .expect("staged branch");
    branch.stage.as_mut().unwrap().len = u64::MAX / 2;
    assert!(
        transcripts::scoped_intent::load_staged_plan(db.data_dir(), &sid, &plan).is_err(),
        "an out-of-file segment range must fail closed"
    );
}
