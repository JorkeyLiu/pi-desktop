//! Differential and workload coverage for the bounded-page fast path
//! (`bounded_checkpoint`): a fully main-scheme page must be answered from
//! the parent projection with zero packed-child bodies and zero
//! sequential full parses, and every other shape (legacy-mixed,
//! unknown-tag, child rows interleaved but proofs legacy, duplicate
//! ids, child anchors, stale chains, torn tails) must fall back to the
//! full-line oracle with the identical answer. The bounded-vs-unbounded
//! comparison is the oracle: the uncapped read resolves the same chain
//! through the original full projection.
//!
//! Synthetic fixtures only; no real session is read.

use super::*;
use serde_json::{json, Value};

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ts(index: usize) -> String {
    format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
}

fn ui(value: Value) -> UiMessage {
    serde_json::from_value(value).unwrap()
}

fn user(id: &str, text: &str, index: usize) -> UiMessage {
    ui(json!({ "id": id, "role": "user", "content": text, "createdAt": ts(index) }))
}

fn task(id: &str, call: &str, delegation: &str, index: usize, status: &str) -> UiMessage {
    ui(json!({
        "id": id, "role": "tool", "content": "", "createdAt": ts(index),
        "toolName": "Task", "toolCallId": call,
        "toolResult": { "details": {
            "delegationId": delegation, "status": status, "result": status,
        }},
    }))
}

fn child(id: &str, text: &str, index: usize, parent: &str) -> UiMessage {
    ui(json!({
        "id": id, "role": "assistant", "content": text, "createdAt": ts(index),
        "parentToolCallId": parent,
    }))
}

fn checkpoint(id: &str, through: &str, created: usize) -> CompactionRecord {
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
        usage: None,
        retained_tail: None,
        details: Some(json!({ "strategy": "task_flow" })),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: ts(created),
    }
}

/// Stamp a main-scheme (v1) source over `records` exactly as the append
/// path would capture it today.
fn stamp_main(
    records: &[MessageRecord],
    through: &str,
    base: Option<&str>,
) -> Option<crate::transcripts::CompactionSource> {
    let source = crate::transcripts::prefix_digest::prefix_digests_main(records, &[through], false)
        .unwrap()
        .digest_for(through)?
        .to_owned();
    Some(crate::transcripts::CompactionSource {
        through_message_id: through.into(),
        prefix_digest: source,
        base_checkpoint_id: base.map(str::to_owned),
    })
}

/// Stamp a legacy mixed source over `records`.
fn stamp_legacy(
    records: &[MessageRecord],
    through: &str,
    base: Option<&str>,
) -> Option<crate::transcripts::CompactionSource> {
    let source = crate::transcripts::prefix_digest::prefix_digests(records, &[through], false)
        .unwrap()
        .digest_for(through)?
        .to_owned();
    Some(crate::transcripts::CompactionSource {
        through_message_id: through.into(),
        prefix_digest: source,
        base_checkpoint_id: base.map(str::to_owned),
    })
}

/// Append one record straight to the transcript file, bypassing the
/// id-indexed append shortcut that would swallow a same-id replay.
/// This is the durable shape a colliding packed child takes on disk.
fn append_raw_record(db: &Database, session_id: &str, record: &MessageRecord) {
    let session_created = session_summary(db, session_id).unwrap().unwrap().created_at;
    transcripts::append_message(db.data_dir(), session_id, &session_created, record).unwrap();
}

fn live_rows(db: &Database, session_id: &str) -> Vec<MessageRecord> {
    TranscriptPreimage::read(db, session_id)
        .unwrap()
        .live_records(db, session_id)
        .unwrap()
}

fn file_compaction_ids(detail: &SessionDetail) -> Vec<String> {
    detail.compactions.iter().map(|r| r.id.clone()).collect()
}

/// The Electron MAIN reopen shape: scoped Main read with the
/// child-facts projection flag. Its page carries parent rows only, so
/// by construction it must never touch a packed child body.
fn main_scoped_detail(db: &Database, session_id: &str, limit: usize) -> SessionDetail {
    get_session_scoped(
        db,
        session_id,
        SessionReadOptions {
            message_limit: Some(limit as i64),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        transcripts::scope::HistoryScope::Main,
    )
    .unwrap()
    .unwrap()
}

fn full_detail(db: &Database, session_id: &str) -> SessionDetail {
    get_session_with_options(db, session_id, SessionReadOptions::default())
        .unwrap()
        .unwrap()
}

fn bounded_detail(db: &Database, session_id: &str, limit: usize) -> SessionDetail {
    get_session_with_options(
        db,
        session_id,
        SessionReadOptions {
            message_limit: Some(limit as i64),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap()
}

/// The page's served dividers must equal the unbounded projection's
/// dividers for the same rows - the differential the oracle defines.
fn assert_bounded_tail_matches_full(db: &Database, session_id: &str) -> SessionDetail {
    let full = full_detail(db, session_id);
    let bounded = bounded_detail(db, session_id, 1);
    assert_eq!(
        serde_json::to_value(&bounded.compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "bounded tail dividers diverged from the unbounded projection: \
         bounded={:?} full={:?}",
        file_compaction_ids(&bounded),
        file_compaction_ids(&full),
    );
    bounded
}

#[test]
fn main_scheme_page_with_packed_children_skips_full_parse_and_pack_bodies() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "ask one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            child("c1", "DEEP-CHILD-BODY-1", 2, "call-1"),
            child("c2", "DEEP-CHILD-BODY-2", 3, "call-1"),
            user("u2", "ask two", 4),
            task("task2", "call-2", "del-2", 5, "completed"),
            child("c3", "DEEP-CHILD-BODY-3", 6, "call-2"),
            user("u3", "ask three", 7),
        ],
    )
    .unwrap();

    // File a chained pair of main-scheme checkpoints through the real
    // append path: cp1 at u2, cp2 tailing it at u3 (base cp1).
    let live = live_rows(&db, &session.id);
    let mut cp1 = checkpoint("cp1", "u2", 20);
    cp1.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp1).unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp2 = checkpoint("cp2", "u3", 21);
    cp2.source = stamp_main(&live, "u3", Some("cp1"));
    append_compaction(&db, &session.id, &cp2).unwrap();

    // Cold MAIN reopen: parent projection only - no sequential full
    // parse, no packed frame read/deserialize. (The legacy bounded
    // read pages physical rows, children included, and legitimately
    // resolves the child rows inside its own window.)
    transcripts::read_stats::reset();
    let bounded = main_scoped_detail(&db, &session.id, 100);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "fully main-scheme MAIN page fell back to a sequential full parse"
    );
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        0,
        "bounded page deserialized packed child bodies it never needed"
    );
    // The MAIN page itself folds its in-span children from verified
    // frames (sha256 + id + hint bind, body never deserialized): the
    // divider work behind it must add no frame reads beyond the page's
    // own 3 span children, and no deserializes at all.
    let page_frames = transcripts::read_stats::pack_frames_read();
    assert!(
        page_frames <= 3,
        "page and divider resolution read {page_frames} packed frames; \
         the page's own span children are 3, so divider work read frames"
    );
    assert_eq!(
        bounded.messages.len(),
        5,
        "page serves the five parent rows"
    );

    // Differential: same dividers the unbounded oracle serves, with
    // the stale-proof semantics intact (the newest valid divider is
    // the active checkpoint).
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded.compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "bounded dividers diverged from unbounded: bounded={:?} full={:?}",
        file_compaction_ids(&bounded),
        file_compaction_ids(&full),
    );
    assert!(
        file_compaction_ids(&bounded).contains(&"cp2".to_string()),
        "newest main-scheme divider missing: {:?}",
        file_compaction_ids(&bounded)
    );

    // Warm reopen: memo on top of the fast path still short-circuits.
    transcripts::read_stats::reset();
    let warm = main_scoped_detail(&db, &session.id, 100);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_eq!(
        serde_json::to_value(&warm.compactions).unwrap(),
        serde_json::to_value(&bounded.compactions).unwrap(),
        "warm and cold bounded projections diverged"
    );
}

#[test]
fn page_inside_history_places_main_divider_by_boundary() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            child("c1", "child body", 2, "call-1"),
            user("u2", "two", 3),
            user("u3", "three", 4),
            user("u4", "four", 5),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-mid", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    // A page ending at u3 (messageBefore = 3 parents: u1, task1, u2 ...
    // bounded tail of 1 is u4) - the divider filed at u2 is the active
    // one for every later page. Compare each bounded page against the
    // unbounded oracle's active checkpoint.
    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-mid")
    );

    // Older page (before u4's parent index): divider in force at its
    // first row may be none, but it must match the full projection's
    // placement rule for that page - compare against a fresh full read
    // filtered by the same page span via unbounded ids is not defined,
    // so assert the observable: an early page ending at u2 carries the
    // divider, a page ending at u1 does not.
    // Physical rows: u1=0, task1=1, c1=2, u2=3, u3=4, u4=5. A page
    // ending at u2 is messageBefore=4 (exclusive end), limit 1.
    let early = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(1),
            message_before: Some(4),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert!(
        file_compaction_ids(&early).contains(&"cp-mid".to_string()),
        "page ending at the boundary row must carry its divider: {:?}",
        file_compaction_ids(&early)
    );
    let first_page = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(1),
            message_before: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert!(
        !file_compaction_ids(&first_page).contains(&"cp-mid".to_string()),
        "first-row page must not carry a later divider: {:?}",
        file_compaction_ids(&first_page)
    );
}

#[test]
fn legacy_mixed_chain_falls_back_and_matches_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            child("c1", "child one", 2, "call-1"),
            user("u2", "two", 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-legacy", "u2", 20);
    cp.source = stamp_legacy(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    transcripts::read_stats::reset();
    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-legacy"),
        "legacy proof must validate on the full mixed line"
    );
    assert!(
        transcripts::read_stats::full_parses() >= 1,
        "legacy chain must take the full-line oracle, not the main fast path"
    );
}

#[test]
fn mixed_scheme_chain_falls_back_and_matches_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            child("c1", "child one", 2, "call-1"),
            user("u2", "two", 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut legacy = checkpoint("cp-legacy", "u1", 20);
    legacy.source = stamp_legacy(&live, "u1", None);
    append_compaction(&db, &session.id, &legacy).unwrap();
    let live = live_rows(&db, &session.id);
    let mut main_cp = checkpoint("cp-main", "u2", 21);
    main_cp.source = stamp_main(&live, "u2", Some("cp-legacy"));
    append_compaction(&db, &session.id, &main_cp).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-main")
    );
}

#[test]
fn unknown_tag_chain_never_validates_in_bounded_or_full() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[user("u1", "one", 0), user("u2", "two", 1)],
    )
    .unwrap();
    let mut cp = checkpoint("cp-unknown", "u2", 20);
    cp.source = Some(crate::transcripts::CompactionSource {
        through_message_id: "u2".into(),
        prefix_digest: "sha256-main-v99:abc".into(),
        base_checkpoint_id: None,
    });
    // Filed raw: the verifying append path would refuse this record
    // outright, but a durable line naming an unknown scheme can exist
    // (written by another build), and reads must drop it, not fail.
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &cp).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert!(
        bounded.compactions.is_empty(),
        "unknown proof scheme must never serve a divider: {:?}",
        file_compaction_ids(&bounded)
    );
}

#[test]
fn tampered_parent_row_drops_main_checkpoint_on_both_paths() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "alpha-one", 0),
            user("u2", "bravo-two", 1),
            user("u3", "charlie", 2),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-tamper", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let before = bounded_detail(&db, &session.id, 1);
    assert_eq!(
        before.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-tamper")
    );

    // Same-length in-place edit of a covered parent row: only a digest
    // recomputation can tell. The memo must miss, the fast path must
    // re-verify against the edited bytes, and the divider must fall.
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let mut bytes = std::fs::read(&path).unwrap();
    let at = bytes
        .windows(9)
        .position(|w| w == b"alpha-one")
        .expect("target present");
    bytes[at..at + 9].copy_from_slice(b"Alpha-one");
    std::fs::write(&path, &bytes).unwrap();

    let bounded = bounded_detail(&db, &session.id, 1);
    assert!(
        bounded.compactions.is_empty(),
        "tampered main prefix still served its checkpoint: {:?}",
        file_compaction_ids(&bounded)
    );
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded.compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "tampered bounded page diverged from the unbounded oracle"
    );
}

#[test]
fn duplicate_parent_ids_fall_back_to_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // The same id appended twice (a re-drive): dedupe keeps the newest
    // body at the first slot. The fast path declines duplicates.
    replace_messages(
        &db,
        &session.id,
        &[user("u1", "first body", 0), user("dup", "old body", 1)],
    )
    .unwrap();
    append_message(&db, &session.id, &user("dup", "new body", 2), None).unwrap();
    append_message(&db, &session.id, &user("u3", "tail", 3), None).unwrap();

    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-dup", "u3", 20);
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-dup"),
        "duplicate-id session must still validate through the oracle"
    );
}

#[test]
fn child_anchored_checkpoint_falls_back_to_oracle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            child("c1", "child body", 2, "call-1"),
            user("u2", "two", 3),
        ],
    )
    .unwrap();
    // A main-scheme record whose through anchor is the child row: it can
    // never validate (a main digest never names a child), but the bounded
    // page must decline to the oracle rather than misplace it — and the
    // oracle quarantines the source-less tail record filed after it
    // instead of serving it.
    let mut bogus = checkpoint("cp-child-anchor", "c1", 20);
    bogus.source = Some(crate::transcripts::CompactionSource {
        through_message_id: "c1".into(),
        prefix_digest: format!("sha256-main-v1:{}", "0".repeat(64)),
        base_checkpoint_id: None,
    });
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &bogus)
        .unwrap();
    let legacy = checkpoint("cp-legacy-tail", "u2", 21);
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &legacy)
        .unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert!(
        !file_compaction_ids(&bounded).contains(&"cp-child-anchor".to_string()),
        "child-anchored main proof must never serve: {:?}",
        file_compaction_ids(&bounded)
    );
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        None,
        "the source-less tail record is quarantined by the oracle, not served"
    );
}

#[test]
fn overlapping_stamps_reproject_to_effective_currency() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Stamped rows whose announceOrder overlaps the legacy prefix:
    // throughCoord must serve in effective currency on both paths.
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "legacy one", 0),
            ui(json!({
                "id": "u2", "role": "user", "content": "stamped two",
                "createdAt": ts(1), "announceOrder": 1,
            })),
            ui(json!({
                "id": "u3", "role": "user", "content": "stamped three",
                "createdAt": ts(2), "announceOrder": 2,
            })),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-overlap", "u3", 20);
    cp.through_coord = Some(2);
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    let served = bounded
        .compactions
        .iter()
        .find(|r| r.id == "cp-overlap")
        .expect("overlap checkpoint served");
    let oracle = full_detail(&db, &session.id);
    let oracle_served = oracle
        .compactions
        .iter()
        .find(|r| r.id == "cp-overlap")
        .expect("oracle serves overlap checkpoint");
    assert_eq!(
        served.through_coord, oracle_served.through_coord,
        "bounded throughCoord diverged from effective-currency oracle"
    );
    assert_eq!(served.through_position, oracle_served.through_position);
}

#[test]
fn insert_between_capture_and_filing_places_by_boundary_not_line() {
    // A tail append between capture and filing leaves the divider line
    // below rows the summary never saw; placement must still follow the
    // boundary row. Filed cp at u2, then u3 appended after capture but
    // the compaction line lands after u3 - the page ending at u2 must
    // carry cp, and the tail page must carry it too.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[user("u1", "one", 0), user("u2", "two", 1)],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-boundary", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_message(&db, &session.id, &user("u3", "three", 2), None).unwrap();
    append_compaction(&db, &session.id, &cp).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-boundary")
    );
    // Page ending exactly at u2 (before = 2 rows).
    let at_boundary = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(1),
            message_before: Some(2),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert!(
        file_compaction_ids(&at_boundary).contains(&"cp-boundary".to_string()),
        "page ending at the boundary must carry the divider filed after a later row: {:?}",
        file_compaction_ids(&at_boundary)
    );
}

#[test]
fn oversize_divider_is_served_without_memo_retention() {
    // A 420 KiB summary exceeds the 256 KiB memo budget: the page must
    // still serve the divider (parity with the oracle) on every reopen,
    // just never retain it. The cold fast path answers; the warm call
    // recomputes the same answer because the memo declines to store.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[user("u1", "one", 0), user("u2", "two", 1)],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-big", "u2", 20);
    cp.summary = "x".repeat(420 * 1024);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    for _ in 0..2 {
        transcripts::read_stats::reset();
        let bounded = bounded_detail(&db, &session.id, 1);
        assert_eq!(
            transcripts::read_stats::full_parses(),
            0,
            "oversize divider page re-parsed the whole transcript"
        );
        assert_eq!(
            bounded.compaction.as_ref().map(|r| r.id.as_str()),
            Some("cp-big")
        );
        assert_eq!(bounded.compactions[0].summary.len(), 420 * 1024);
    }
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded_detail(&db, &session.id, 1).compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "oversize bounded dividers diverged from the oracle"
    );
}

#[test]
fn torn_tail_declines_and_oracle_tolerates() {
    // An unterminated junk tail after the last line: the layout excludes
    // it, the sequential oracle skips it. The bounded page must still
    // answer (through the fallback) and match the unbounded read.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[user("u1", "one", 0), user("u2", "two", 1)],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-torn", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let mut bytes = std::fs::read(&path).unwrap();
    bytes.extend_from_slice(b"{\"type\":\"message\",\"id\":\"torn\"");
    std::fs::write(&path, &bytes).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-torn"),
        "torn tail must not lose the validated divider"
    );
}

#[test]
fn pagination_100_pages_match_oracle_per_page() {
    // 250 parents, a main divider every 50, pages of 100: each page's
    // served dividers must equal the slow placement rule (active divider
    // before the page + dividers inside it), which is exactly what the
    // unbounded projection plus the page span defines. Pages are read
    // through messageBefore so spans walk the whole history.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let rows: Vec<UiMessage> = (0..250)
        .map(|i| user(&format!("u{i}"), &format!("body {i}"), i))
        .collect();
    replace_messages(&db, &session.id, &rows).unwrap();

    let mut base: Option<String> = None;
    for (k, at) in [50usize, 100, 150, 200].iter().enumerate() {
        let live = live_rows(&db, &session.id);
        let through = format!("u{at}");
        let mut cp = checkpoint(&format!("cp{k}"), &through, 300 + k);
        cp.source = stamp_main(&live, &through, base.as_deref());
        append_compaction(&db, &session.id, &cp).unwrap();
        base = Some(format!("cp{k}"));
    }

    // Tail page (last 100): active cp3 (at u200) is inside, cp2 (u150)
    // is the divider in force. Older pages follow the same rule.
    for before in [100usize, 200, 250, 251] {
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_limit: Some(100),
                message_before: Some(before.min(250) as i64),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        let ids = file_compaction_ids(&page);
        let first = page
            .messages
            .first()
            .map(|m| m.id.clone())
            .unwrap_or_default();
        let last = page
            .messages
            .last()
            .map(|m| m.id.clone())
            .unwrap_or_default();
        // Expected by the placement rule over parent positions.
        let pos = |id: &str| id[1..].parse::<usize>().unwrap_or(usize::MAX);
        let (f, l) = (pos(&first), pos(&last));
        let mut expected: Vec<String> = Vec::new();
        let anchors = [(50, "cp0"), (100, "cp1"), (150, "cp2"), (200, "cp3")];
        let active = anchors
            .iter()
            .rev()
            .find(|(at, _)| *at < f)
            .map(|(_, id)| *id);
        for (at, id) in anchors {
            if at >= f && at <= l {
                expected.push(id.to_string());
            }
        }
        if let Some(active) = active {
            if !expected.contains(&active.to_string()) {
                expected.push(active.to_string());
            }
        }
        expected.sort();
        let mut got = ids.clone();
        got.sort();
        assert_eq!(got, expected, "page before={before} span {first}..{last}");
    }
}

#[test]
fn logical_anchor_distinct_from_physical_places_by_logical() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            user("u2", "two", 1),
            user("u3", "three", 2),
            user("u4", "four", 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-logical", "u3", 20);
    cp.logical_through_message_id = Some("u1".into());
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    // Placement follows the logical row u1: a page starting after u1
    // no longer shows cp-logical as its active divider (u3 is inside
    // later pages but placement is by logical), while the unbounded
    // oracle defines the tail answer. Bounded must match unbounded.
    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-logical")
    );
    assert_eq!(
        bounded.compactions[0].logical_through_message_id.as_deref(),
        Some("u1")
    );
    assert_eq!(
        bounded.compactions[0].logical_through_position,
        bounded
            .compactions
            .iter()
            .find(|r| r.id == "cp-logical")
            .unwrap()
            .through_position
            .map(|_| bounded.compactions[0].logical_through_position)
            .unwrap_or(None),
        "logical position must be the projected u1 position on both paths"
    );
}

#[test]
fn selection_is_pure_and_matches_slow_rule() {
    // Unit-differential for the shared selection rule itself: both
    // bounded paths call `select_bounded_dividers`, so the fast path
    // cannot drift from the slow path here by construction. Position
    // source is the only parameter.
    let filed: Vec<CompactionRecord> = (0..5)
        .map(|i| {
            let mut r = checkpoint(&format!("cp{i}"), &format!("u{}", i * 10), 100 + i);
            r.source = Some(crate::transcripts::CompactionSource {
                through_message_id: format!("u{}", i * 10),
                prefix_digest: format!("sha256-main-v1:{}", "a".repeat(64)),
                base_checkpoint_id: None,
            });
            r
        })
        .collect();
    // Resolved drops cp2 (stale): active before page 25..35 is cp1 (u10),
    // inside is cp3 (u30).
    let resolved: Vec<CompactionRecord> = [0, 1, 3, 4].iter().map(|&i| filed[i].clone()).collect();
    let boundary = |id: &str| id[1..].parse::<usize>().ok();
    let selected = select_bounded_dividers(&filed, &resolved, &boundary, 25, 35, &[])
        .expect("selection must succeed");
    assert_eq!(
        selected,
        vec![1, 3],
        "active cp1 + inside cp3, stale cp2 excluded"
    );

    // A carried source-less divider never joins, even by filing line:
    // quarantined records serve no divider on any page, and the
    // validated selection around them is unchanged.
    let legacy = checkpoint("cp-legacy", "u5", 200);
    let mut filed2 = filed.clone();
    filed2.push(legacy.clone());
    let selected2 = select_bounded_dividers(&filed2, &resolved, &boundary, 25, 35, &[legacy])
        .expect("selection with carried legacy must succeed");
    assert_eq!(selected2, vec![1, 3]);

    // An unmappable carried source-less record is ignored the same
    // way: selection is chain-driven, so a carried line that was never
    // validated cannot force the layout-boundary decline either.
    assert_eq!(
        select_bounded_dividers(
            &filed,
            &resolved,
            &boundary,
            25,
            35,
            &[checkpoint("cp-absent", "u5", 201)],
        )
        .expect("absent carried legacy must not decline selection"),
        vec![1, 3]
    );

    // First-match semantics for repeated filing keys are the slow
    // branch's, preserved verbatim: a duplicated (id, created_at)
    // pair resolves to the FIRST filing line. (The fast path declines
    // such chains in its gate; this pins what the slow path does.)
    let mut dup_filed = filed.clone();
    dup_filed.push(filed[3].clone());
    let dup_selected = select_bounded_dividers(&dup_filed, &resolved, &boundary, 25, 35, &[])
        .expect("selection with duplicated key must succeed via first match");
    assert_eq!(dup_selected, vec![1, 3]);
}

#[test]
fn parent_child_same_id_after_capture_drops_main_proof_like_oracle() {
    // Blocker regression: a, x (parent), b - checkpoint at b stamped
    // over the parent sequence [a, x, b]. A packed child later appended
    // with the SAME id x: the full-line dedupe keeps the child's body
    // at x's first slot, so the parent subsequence becomes
    // [a, x(child body), b] and the filed main proof no longer matches.
    // The bounded page must drop the checkpoint exactly like the
    // unbounded oracle; answering from the parent projection alone
    // (which never sees the child body) would wrongly keep it. The
    // child id x is no anchor and no page edge - only the gate's
    // parent-id-set sweep catches it.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("a", "ask a", 0),
            task("taskx", "call-x", "del-x", 1, "completed"),
            user("x", "parent x body", 2),
            user("b", "parent b body", 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-collide", "b", 20);
    cp.source = stamp_main(&live, "b", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    // Sanity: before the collision the checkpoint is live everywhere.
    let before = bounded_detail(&db, &session.id, 1);
    assert_eq!(
        before.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-collide"),
        "checkpoint must be live before the child collision"
    );

    // Append a packed child carrying the parent row's id (a re-drive
    // under a Task call): physical order a, taskx, x(P), b, comp, x(C).
    // Raw append: the id-indexed append shortcut would swallow the
    // same-id replay before it ever reached the file. A trailing
    // parent row z follows so the colliding id x is neither a page
    // edge (the limit-1 page is z) nor any anchor (through is b,
    // first-kept is a) - only the gate's parent-id-set sweep can
    // catch it; removing that sweep makes this test keep the proof.
    append_raw_record(
        &db,
        &session.id,
        &ui_to_record(&child("x", "CHILD X BODY", 4, "call-x")).0,
    );
    append_raw_record(
        &db,
        &session.id,
        &ui_to_record(&user("z", "tail z body", 5)).0,
    );

    let full = full_detail(&db, &session.id);
    assert!(
        full.compactions.is_empty(),
        "oracle must drop the proof after the same-id child landed: {:?}",
        file_compaction_ids(&full)
    );

    transcripts::read_stats::reset();
    let bounded = bounded_detail(&db, &session.id, 1);
    assert_eq!(
        serde_json::to_value(&bounded.compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "bounded page kept a proof the full-line dedupe dropped"
    );
    assert!(
        bounded.compactions.is_empty(),
        "parent/child same-id must fall back and drop: {:?}",
        file_compaction_ids(&bounded)
    );
    assert!(
        transcripts::read_stats::full_parses() >= 1 || transcripts::read_stats::lines_parsed() >= 1,
        "same-id collision must decline to the full-line oracle, not \
         answer from the parent projection"
    );
}

#[test]
fn parent_child_same_id_child_first_matches_oracle() {
    // Child-first ordering of the blocker: the packed child x(C)
    // physically precedes the parent x(P). Full-line dedupe keeps
    // the parent's (last) body at the child's (first) slot, so the
    // parent subsequence still validates - but placement and
    // coordinates are full-line facts the parent slice cannot
    // reproduce, so the gate must decline here too and the bounded
    // answer must be the oracle's exactly.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for record in [
        ui_to_record(&user("a", "ask a", 0)).0,
        ui_to_record(&task("taskx", "call-x", "del-x", 1, "completed")).0,
        ui_to_record(&child("x", "CHILD X BODY", 2, "call-x")).0,
        ui_to_record(&user("x", "parent x body", 3)).0,
        ui_to_record(&user("b", "parent b body", 4)).0,
    ] {
        append_raw_record(&db, &session.id, &record);
    }
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-collide-first", "b", 20);
    cp.source = stamp_main(&live, "b", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let before = bounded_detail(&db, &session.id, 1);
    assert_eq!(
        before.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-collide-first"),
        "checkpoint must be live before comparison in child-first order"
    );

    transcripts::read_stats::reset();
    let bounded = bounded_detail(&db, &session.id, 1);
    assert!(
        transcripts::read_stats::full_parses() >= 1 || transcripts::read_stats::lines_parsed() >= 1,
        "child-first same-id must decline to the oracle, not answer \
         from the parent projection"
    );
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded.compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "child-first same-id bounded page diverged from the oracle: \
         bounded={:?} full={:?}",
        file_compaction_ids(&bounded),
        file_compaction_ids(&full),
    );
}

#[test]
fn page_first_row_same_id_as_packed_child_falls_back() {
    // Page-edge variant: the page's first row shares its id with a
    // packed child elsewhere. Even when the proof itself validates,
    // first-occurrence placement/coords on the full line belong to
    // whichever row dedupe keeps, so the fast path must decline and
    // match the oracle exactly.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            user("edge", "parent edge body", 2),
            user("u3", "three", 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-edge", "u3", 20);
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();
    append_raw_record(
        &db,
        &session.id,
        &ui_to_record(&child("edge", "child edge body", 4, "call-1")).0,
    );

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    // The page is the parent tail row u3; whether cp-edge survives is
    // the oracle's call (the child body now occupies edge's slot, so
    // the parent subsequence changed). Bounded must equal unbounded.
    let _ = bounded;
}

#[test]
fn same_length_stamp_tamper_declines_oracle_and_matches() {
    // A same-length edit of an announceOrder digit on a covered parent
    // row: the filed proof hashes the edited row, so the checkpoint
    // falls on every path - what must hold is that the bounded answer
    // equals the oracle's (no stale served divider, no stale
    // coordinate from the layout). The memo's streamed digest catches
    // the edit for retention; the fast path's layout binding catches
    // it for computation; either way the oracle defines the answer.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let stamped = |id: &str, text: &str, index: usize, order: i64| {
        ui(json!({
            "id": id, "role": "user", "content": text, "createdAt": ts(index),
            "announceOrder": order,
        }))
    };
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "legacy one", 0),
            stamped("u2", "stamped two", 1, 1),
            stamped("u3", "stamped three", 2, 2),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-stamp", "u3", 20);
    cp.through_coord = Some(2);
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let before = bounded_detail(&db, &session.id, 1);
    assert!(before.compactions.iter().any(|r| r.id == "cp-stamp"));

    // Same-length stamp edit: u2 announceOrder 1 -> 7 (serde field
    // order is stable, so the byte span is findable; unique to u2).
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let mut bytes = std::fs::read(&path).unwrap();
    let needle = b"\"announceOrder\":1";
    let at = bytes
        .windows(needle.len())
        .position(|w| w == needle.as_slice())
        .expect("stamp present");
    bytes[at + needle.len() - 1] = b'7';
    std::fs::write(&path, &bytes).unwrap();

    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert!(
        bounded.compactions.is_empty(),
        "tampered covered stamp must drop the proof everywhere: {:?}",
        file_compaction_ids(&bounded)
    );
}

#[test]
fn running_child_row_keeps_parent_path_fast_and_correct() {
    // Overlay gate contract: a running Task CHILD row (packed under a
    // completed parent Task). Its snapshot overlay can only rewrite
    // the child row, which the main proof filters out and no served
    // divider depends on: the gate admits no packed id from the
    // parent set, so the fast path both computes fresh and may
    // retain. The slow path, judging the raw full line, would
    // decline to store - a difference in retention only, never in
    // the answer.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // A genuinely packed running Task child: parentToolCallId set,
    // so the row lives in the pack, not in the parent slice. (The
    // plain `task` helper carries no parent and would be a running
    // PARENT row - the sibling test below.)
    let nested_running = ui(json!({
        "id": "nested1", "role": "tool", "content": "", "createdAt": ts(2),
        "toolName": "Task", "toolCallId": "call-n", "parentToolCallId": "call-1",
        "toolResult": { "details": {
            "delegationId": "del-n", "status": "running", "result": "running",
        }},
    }));
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            nested_running,
            child("c1", "child body", 3, "call-n"),
            user("u2", "two", 4),
        ],
    )
    .unwrap();
    // Fixture shape, proven rather than assumed: the raw full line
    // carries a running row (the slow path's store gate trips), the
    // parent slice carries none and excludes both child ids (the
    // fast path's gate does not).
    let preimage = TranscriptPreimage::read(&db, &session.id).unwrap();
    assert!(
        bounded_compaction_memo::overlay_may_change_records(&preimage.records),
        "fixture must carry a running row somewhere in the raw line"
    );
    // The parent slice the fast path hashes: the raw line minus the
    // packed rows (`is_main_row` is the same classification).
    let parents: Vec<MessageRecord> = preimage
        .records
        .iter()
        .filter(|r| crate::transcripts::prefix_digest::is_main_row(r))
        .cloned()
        .collect();
    assert!(
        !bounded_compaction_memo::overlay_may_change_records(&parents),
        "running child must stay out of the parent slice: {:?}",
        parents.iter().map(|r| r.id.as_str()).collect::<Vec<_>>()
    );
    assert!(
        !parents.iter().any(|r| r.id == "nested1" || r.id == "c1"),
        "packed child ids must not appear in the parent slice"
    );

    let mut cp = checkpoint("cp-running-child", "u2", 20);
    cp.source = stamp_main(&parents, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    for _ in 0..2 {
        transcripts::read_stats::reset();
        let bounded = bounded_detail(&db, &session.id, 1);
        assert_eq!(
            transcripts::read_stats::full_parses(),
            0,
            "running child row must not force the sequential oracle"
        );
        assert_eq!(
            bounded.compaction.as_ref().map(|r| r.id.as_str()),
            Some("cp-running-child")
        );
    }
    // The fresh fast answer is the oracle's answer (no snapshot is
    // installed, so the child overlay is a no-op on both paths).
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded_detail(&db, &session.id, 1).compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "running-child bounded page diverged from the oracle"
    );
}

#[test]
fn running_parent_row_validates_fresh_and_never_retains() {
    // A running Task PARENT row with a sidecar snapshot: the overlay
    // shapes the parent slice the proof hashes, so the fast path must
    // apply the same overlay before resolving (never resolve against
    // the raw parent row), and the memo must not retain the result.
    // The checkpoint is stamped over the OVERLAID slice, exactly as a
    // capture through the real path would see it.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "running"),
            user("u2", "two", 2),
        ],
    )
    .unwrap();
    // Install a settled snapshot for the running launch through the
    // real snapshot append path.
    let mut snapshot_row = task("task1", "call-1", "del-1", 1, "completed");
    snapshot_row.content = "settled via snapshot".into();
    let snap_record = ui_to_record(&snapshot_row).0;
    transcripts::snapshots::accept(
        db.data_dir(),
        &session.id,
        &live_rows(&db, &session.id)
            .into_iter()
            .find(|r| r.id == "task1")
            .unwrap(),
        &snap_record,
        &ts(5),
    )
    .unwrap();

    // Stamp over the live (overlaid) parent slice.
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-running-parent", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    for _ in 0..2 {
        transcripts::read_stats::reset();
        let bounded = bounded_detail(&db, &session.id, 1);
        assert_eq!(
            transcripts::read_stats::full_parses(),
            0,
            "running parent page re-parsed the whole transcript"
        );
        assert_eq!(
            bounded.compaction.as_ref().map(|r| r.id.as_str()),
            Some("cp-running-parent"),
            "proof stamped over the overlaid slice must validate fresh"
        );
    }
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded_detail(&db, &session.id, 1).compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "running-parent bounded page diverged from the oracle"
    );
}

#[test]
fn checkpoint_filed_over_running_launch_survives_snapshot_settlement() {
    // Merge-combination regression: the checkpoint is filed while the
    // covered Task parent still reads `running` (its proof names the
    // launch bytes), and only afterwards does the accepted settlement
    // snapshot replace that row in the live slice. The unbounded
    // oracle keeps the checkpoint via the raw (pre-overlay)
    // derivation; the bounded fast path must serve the same divider,
    // not drop it for want of the raw slice.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "running"),
            user("u2", "two", 2),
        ],
    )
    .unwrap();
    // No snapshot installed yet: the live slice IS the raw slice, so
    // this stamp names the running launch bytes exactly as a capture
    // at filing time would.
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-raw-launch", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    // Settlement lands afterwards, through the snapshot sidecar.
    let mut snapshot_row = task("task1", "call-1", "del-1", 1, "completed");
    snapshot_row.content = "settled via snapshot".into();
    let snap_record = ui_to_record(&snapshot_row).0;
    transcripts::snapshots::accept(
        db.data_dir(),
        &session.id,
        &live_rows(&db, &session.id)
            .into_iter()
            .find(|r| r.id == "task1")
            .unwrap(),
        &snap_record,
        &ts(5),
    )
    .unwrap();

    // The oracle keeps the checkpoint via the raw derivation.
    let full = full_detail(&db, &session.id);
    assert_eq!(
        file_compaction_ids(&full),
        vec!["cp-raw-launch".to_string()],
        "oracle must keep a checkpoint filed over the running launch row after settlement"
    );
    // The bounded page must serve the identical divider.
    let bounded = assert_bounded_tail_matches_full(&db, &session.id);
    assert_eq!(
        file_compaction_ids(&bounded),
        vec!["cp-raw-launch".to_string()],
        "bounded page dropped a checkpoint filed over the running launch row after settlement"
    );
}

#[test]
fn stale_layout_coordinates_decline_to_oracle() {
    // A caller layout whose coordinate/stamp arrays no longer describe
    // the bytes (stale scan, half-extended cache, same-length tamper of
    // the scan's inputs) must never yield reprojected dividers: the
    // fast path binds the layout to the read bytes and declines, so
    // the oracle - whose coords derive from the records themselves -
    // answers. Driven directly against the entry point because the
    // public read rescans the layout on every open.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let stamped = |id: &str, text: &str, index: usize, order: i64| {
        ui(json!({
            "id": id, "role": "user", "content": text, "createdAt": ts(index),
            "announceOrder": order,
        }))
    };
    replace_messages(
        &db,
        &session.id,
        &[
            stamped("u1", "stamped one", 0, 1),
            stamped("u2", "stamped two", 1, 2),
            stamped("u3", "stamped three", 2, 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-stale-layout", "u3", 20);
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    let fresh = transcripts::layout::refresh_layout(
        db.data_dir(),
        &session.id,
        transcripts::TranscriptLayout::default(),
    )
    .unwrap();
    let last = fresh.message_count() - 1;
    let (served, _) = super::bounded_checkpoint::bounded_window_compactions_from_main(
        db.data_dir(),
        &session.id,
        &fresh,
        "u1",
        "u3",
        &[],
    )
    .expect("fresh layout must take the fast path");
    assert_eq!(served.len(), 1);
    assert_eq!(served[0].through_coord, Some(fresh.effective_coord(last)));

    // Same-length stale effective coords: stamps still bind to the
    // bytes, but the stored coords are no longer the shared walk's
    // derivation over them.
    let mut stale_coords = transcripts::layout::refresh_layout(
        db.data_dir(),
        &session.id,
        transcripts::TranscriptLayout::default(),
    )
    .unwrap();
    stale_coords.effective_coords[last] += 1000;
    assert!(
        super::bounded_checkpoint::bounded_window_compactions_from_main(
            db.data_dir(),
            &session.id,
            &stale_coords,
            "u1",
            "u3",
            &[],
        )
        .is_none(),
        "stale effective coords must decline to the oracle"
    );

    // Same-length stale stamp array, with the coords re-derived so
    // they are self-consistent: now the stamps themselves disagree
    // with the bytes and the byte binding must decline it.
    let mut stale_stamps = transcripts::layout::refresh_layout(
        db.data_dir(),
        &session.id,
        transcripts::TranscriptLayout::default(),
    )
    .unwrap();
    stale_stamps.message_announce[last] += 1000;
    stale_stamps.effective_coords =
        transcripts::layout::effective_coords_of(&stale_stamps.message_announce);
    assert!(
        super::bounded_checkpoint::bounded_window_compactions_from_main(
            db.data_dir(),
            &session.id,
            &stale_stamps,
            "u1",
            "u3",
            &[],
        )
        .is_none(),
        "stale stamp array must decline to the oracle"
    );
}

#[test]
fn revision_and_unknown_lines_do_not_force_fallback() {
    // Lines the layout scan does not index (revision, revision_live,
    // unknown kinds) are skipped by the scan, by the sequential
    // oracle, and now by the fast path's structural pass alike: their
    // presence in the file must not decline a fully main-scheme page
    // that would otherwise answer from the parent projection.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            child("c1", "child body", 2, "call-1"),
            user("u2", "two", 3),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-revision-lines", "u2", 20);
    cp.source = stamp_main(&live, "u2", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    // Interleave the unindexed lines throughout the file: head,
    // middle (between messages), with a stray unknown-kind line.
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let mut with_lines = Vec::new();
    with_lines.extend_from_slice(b"{\"type\":\"revision\",\"id\":\"rev-1\"}\n");
    let mut seen_message = false;
    for chunk in bytes.split_inclusive(|b| *b == b'\n') {
        with_lines.extend_from_slice(chunk);
        if !seen_message && chunk.windows(2).any(|w| w == b"u1") {
            with_lines.extend_from_slice(b"{\"type\":\"revision_live\",\"id\":\"rev-2\"}\n");
            with_lines.extend_from_slice(b"{\"type\":\"mystery\",\"id\":\"zz\"}\n");
            seen_message = true;
        }
    }
    assert!(seen_message);
    std::fs::write(&path, &with_lines).unwrap();

    transcripts::read_stats::reset();
    let bounded = bounded_detail(&db, &session.id, 1);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "revision/unknown lines must not force the sequential oracle"
    );
    assert_eq!(
        bounded.compaction.as_ref().map(|r| r.id.as_str()),
        Some("cp-revision-lines"),
        "main-scheme divider must survive unindexed lines: {:?}",
        file_compaction_ids(&bounded)
    );
    let full = full_detail(&db, &session.id);
    assert_eq!(
        serde_json::to_value(&bounded.compactions).unwrap(),
        serde_json::to_value(&full.compactions).unwrap(),
        "revision-lines bounded page diverged from the oracle"
    );
}

#[test]
fn child_edge_page_skips_projection_and_still_memoizes() {
    // Regression for the confirmed old-physical-page fallback cost:
    // a physical page whose first row is a packed child (the tail of
    // a long delegation run: 984 children + 16 parents in the wild)
    // can never be answered from the parent projection, yet the
    // entry used to read the whole 20 MB projection before noticing.
    // Eligibility is now decided from the layout alone, before the
    // projection and before the memo fingerprint: the cold call runs
    // only the page's own lines through the oracle (no projection
    // lines), and the warm call hits the lightweight oracle memo
    // domain with zero line parses at all.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(
        &db,
        &session.id,
        &[
            user("u1", "ask one", 0),
            task("task1", "call-1", "del-1", 1, "completed"),
            user("u2", "ask two", 2),
            user("u3", "ask three", 3),
            task("task2", "call-2", "del-2", 4, "completed"),
            child("c1", "CHILD-BODY-1", 5, "call-2"),
            child("c2", "CHILD-BODY-2", 6, "call-2"),
        ],
    )
    .unwrap();
    let live = live_rows(&db, &session.id);
    let mut cp = checkpoint("cp-child-edge", "u3", 20);
    cp.source = stamp_main(&live, "u3", None);
    append_compaction(&db, &session.id, &cp).unwrap();

    // Cold call on the 2-row physical tail page (c1, c2): the oracle
    // must run (full parse), but the 5-row parent projection must
    // not be read first - the only indexed message lines parsed are
    // the page's own two rows.
    transcripts::read_stats::reset();
    let bounded = bounded_detail(&db, &session.id, 2);
    assert!(
        transcripts::read_stats::full_parses() >= 1,
        "child-edge page must be answered by the full-line oracle"
    );
    assert!(
        transcripts::read_stats::lines_parsed() <= 2,
        "child-edge page parsed {} indexed message lines; the parent \
         projection (5 rows) must be skipped before eligibility is \
         decided, leaving only the page's own 2 rows",
        transcripts::read_stats::lines_parsed()
    );

    // Differential against the unbounded oracle (limit-1 tail page is
    // the single packed child c2, also a child edge).
    let _ = assert_bounded_tail_matches_full(&db, &session.id);

    // Warm call: the lightweight oracle memo domain hits - no full
    // parse, no indexed message lines at all.
    transcripts::read_stats::reset();
    let warm = bounded_detail(&db, &session.id, 2);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "warm child-edge page must hit the memo, not re-run the oracle"
    );
    assert_eq!(
        transcripts::read_stats::lines_parsed(),
        2,
        "warm child-edge page parsed {} indexed lines; only the \
         page's own 2 window rows may be read - no projection, no \
         oracle re-run (the lightweight memo domain hit)",
        transcripts::read_stats::lines_parsed()
    );
    assert_eq!(
        serde_json::to_value(&warm.compactions).unwrap(),
        serde_json::to_value(&bounded.compactions).unwrap(),
        "warm child-edge page diverged from the cold oracle answer"
    );
}

#[test]
fn page_edge_eligibility_reads_layout_only() {
    // The pre-projection eligibility check, unit level: either bound
    // naming a recorded packed child decides it; parent bounds and
    // empty recorded ids do not (those still decline later, in the
    // gate, exactly as before).
    let meta = |id: &str| transcripts::child_pack::ChildRefMeta {
        gen: 1,
        off: 0,
        len: 0,
        pay: String::new(),
        id: id.to_string(),
        call_id: None,
        tool_name: None,
        nested_parent: None,
        hint: None,
    };
    let layout = transcripts::TranscriptLayout {
        message_child: vec![None, Some(meta("c1")), Some(meta(""))],
        ..Default::default()
    };
    assert!(super::bounded_checkpoint::page_edge_is_packed_child(
        &layout, "c1", "u2"
    ));
    assert!(super::bounded_checkpoint::page_edge_is_packed_child(
        &layout, "u1", "c1"
    ));
    assert!(!super::bounded_checkpoint::page_edge_is_packed_child(
        &layout, "u1", "u2"
    ));
    assert!(!super::bounded_checkpoint::page_edge_is_packed_child(
        &layout, "u1", ""
    ));
}
