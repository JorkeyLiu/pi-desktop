use super::{
    announce_seed, append_message, create_session, get_session_scoped, get_session_with_options,
    ui_to_record, SessionDetail, SessionReadOptions, UiMessage,
};
use crate::db::Database;
use crate::transcripts::{self, scope::HistoryScope, transcript_path};
use serde_json::{json, Value};
use uuid::Uuid;

fn test_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-announce-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn message(id: &str, role: &str, order: Option<i64>, extra: Value) -> UiMessage {
    let mut value = json!({
        "id": id,
        "role": role,
        "content": id,
        "createdAt": "2026-10-11T00:00:00.000Z",
    });
    if let Some(order) = order {
        value["announceOrder"] = json!(order);
    }
    if let Value::Object(fields) = extra {
        for (key, field) in fields {
            value[key] = field;
        }
    }
    serde_json::from_value(value).unwrap()
}

fn user(id: &str, order: i64) -> UiMessage {
    message(id, "user", Some(order), json!({}))
}

fn child(id: &str, order: i64, parent: &str) -> UiMessage {
    message(
        id,
        "assistant",
        Some(order),
        json!({ "parentToolCallId": parent }),
    )
}

fn task(id: &str, order: i64, call: &str, status: &str, resume: Option<&str>) -> UiMessage {
    let mut extra = json!({
        "toolName": "Task",
        "toolCallId": call,
        "toolResult": {"details": {"delegationId": format!("delegation-{call}"), "status": status}},
    });
    if let Some(resume) = resume {
        extra["toolArgs"] = json!({ "resume": resume });
    }
    message(id, "tool", Some(order), extra)
}

fn write(db: &Database, session: &super::SessionSummary, messages: &[UiMessage]) {
    let records: Vec<_> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
}

fn ids(detail: &SessionDetail) -> Vec<&str> {
    detail
        .messages
        .iter()
        .map(|message| message.id.as_str())
        .collect()
}

fn read(
    db: &Database,
    session_id: &str,
    limit: i64,
    before: Option<i64>,
    announce: bool,
) -> SessionDetail {
    get_session_scoped(
        db,
        session_id,
        SessionReadOptions {
            message_limit: Some(limit),
            message_before: before,
            announce_order: announce,
            ..Default::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap()
}

#[test]
fn parallel_completion_inversion_uses_canonical_order_and_rank_cursors() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Physical file order is root, slow, fast, middle. Completion order is
    // root, fast, middle, slow: a parallel reply that finished late must not
    // be presented as the newest message.
    write(
        &db,
        &session,
        &[
            user("root", 1),
            user("slow", 4),
            user("fast", 2),
            user("middle", 3),
        ],
    );

    let first = read(&db, &session.id, 2, None, true);
    assert_eq!(first.order.as_deref(), Some("announce"));
    assert_eq!(ids(&first), vec!["middle", "slow"]);
    assert_eq!(first.message_start, Some(2));
    assert_eq!(first.message_end, Some(4));
    assert_eq!(first.has_more_before, Some(true));

    let second = read(&db, &session.id, 2, first.message_start, true);
    assert_eq!(second.order.as_deref(), Some("announce"));
    assert_eq!(ids(&second), vec!["root", "fast"]);
    assert_eq!(second.message_start, Some(0));
    assert_eq!(second.message_end, Some(2));
    assert_eq!(second.has_more_after, Some(true));

    let mut walked = second.messages.clone();
    walked.extend(first.messages.clone());
    assert_eq!(
        walked
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        vec!["root", "fast", "middle", "slow"]
    );
}

#[test]
fn rank_cursors_with_gaps_do_not_skip_or_duplicate_across_pages() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            user("a", 1),
            user("b", 3),
            user("c", 5),
            user("d", 7),
            user("e", 9),
        ],
    );

    let mut before = None;
    let mut pages: Vec<Vec<String>> = Vec::new();
    for _ in 0..5 {
        let page = read(&db, &session.id, 2, before, true);
        assert_eq!(page.order.as_deref(), Some("announce"));
        pages.push(
            page.messages
                .iter()
                .map(|message| message.id.clone())
                .collect(),
        );
        if page.has_more_before != Some(true) {
            break;
        }
        before = page.message_start;
    }
    pages.reverse();
    let seen: Vec<String> = pages.into_iter().flatten().collect();
    assert_eq!(
        seen.iter().map(String::as_str).collect::<Vec<_>>(),
        vec!["a", "b", "c", "d", "e"]
    );
}

#[test]
fn canonical_main_counts_top_level_but_returns_span_children_in_rank_order() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Physical: root(o1), task(o2), child-a(o4), child-b(o3), tail(o5).
    // MAIN counting sees top-level [root, task, tail]; limit=2 keeps the
    // rank tail [task, tail], whose physical span [1, 4] also carries both
    // children. Canonical order inside the span is by rank: task, child-b,
    // child-a, tail. Rank cursors stay in rank space as before.
    write(
        &db,
        &session,
        &[
            user("root", 1),
            task("task", 2, "call-1", "completed", None),
            child("child-a", 4, "call-1"),
            child("child-b", 3, "call-1"),
            user("tail", 5),
        ],
    );

    let first = read(&db, &session.id, 2, None, true);
    assert_eq!(first.order.as_deref(), Some("announce"));
    assert_eq!(ids(&first), vec!["task", "child-b", "child-a", "tail"]);
    assert_eq!(first.message_start, Some(1));
    assert_eq!(first.message_end, Some(5));
    assert_eq!(first.has_more_before, Some(true));
    assert_eq!(first.has_more_after, Some(false));

    let older = read(&db, &session.id, 2, first.message_start, true);
    assert_eq!(ids(&older), vec!["root"]);
    assert_eq!(older.message_start, Some(0));
    assert_eq!(older.message_end, Some(1));
    assert_eq!(older.has_more_after, Some(true));
    // The overlap above is the general guarantee, not a fixture accident:
    // see canonical_pages_never_repeat_a_span_child_when_rank_order_inverts_physical_spans.
    let overlap: Vec<&str> = ids(&older)
        .into_iter()
        .filter(|id| ids(&first).contains(id))
        .collect();
    assert!(
        overlap.is_empty(),
        "pages must not repeat rows: {overlap:?}"
    );
}

#[test]
fn repeated_failed_resumes_and_successful_third_run_carry_canonical_ranks() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            task("task-1", 1, "1", "failed", None),
            task("task-2", 2, "2", "failed", Some("delegation-1")),
            task("task-3", 3, "3", "completed", Some("delegation-2")),
            child("child-3", 4, "3"),
        ],
    );
    let detail = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(10),
            announce_order: true,
            ..Default::default()
        },
        HistoryScope::Delegation {
            id: "delegation-3".to_owned(),
        },
    )
    .unwrap()
    .unwrap();

    assert_eq!(detail.order.as_deref(), Some("announce"));
    assert_eq!(ids(&detail), vec!["child-3"]);
    assert_eq!(detail.history_runs.len(), 3);
    assert_eq!(
        detail
            .history_runs
            .iter()
            .map(|run| run.call_id.as_str())
            .collect::<Vec<_>>(),
        vec!["1", "2", "3"]
    );
    assert_eq!(
        detail
            .history_runs
            .iter()
            .map(|run| run.task_rank)
            .collect::<Vec<_>>(),
        vec![Some(0), Some(1), Some(2)]
    );
    assert_eq!(
        detail
            .history_runs
            .iter()
            .map(|run| run.first_child_rank)
            .collect::<Vec<_>>(),
        vec![None, None, Some(3)]
    );
}

#[test]
fn physical_mode_and_legacy_rows_keep_existing_behavior() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(&db, &session, &[user("a", 1), user("b", 4), user("c", 2)]);

    let physical = read(&db, &session.id, 2, None, false);
    assert_eq!(physical.order, None);
    assert_eq!(ids(&physical), vec!["b", "c"]);
    assert_eq!(
        physical
            .messages
            .iter()
            .map(|message| message.announce_order)
            .collect::<Vec<_>>(),
        vec![Some(4), Some(2)]
    );
    let legacy_db = test_db();
    let legacy = create_session(&legacy_db, None, None, None, None, None).unwrap();
    let mut without_coordinates = vec![user("x", 1), user("y", 2), user("z", 3)];
    for row in &mut without_coordinates {
        row.announce_order = None;
    }
    write(&legacy_db, &legacy, &without_coordinates);
    let fallback = read(&legacy_db, &legacy.id, 2, None, true);
    assert_eq!(fallback.order, None);
    assert_eq!(ids(&fallback), vec!["y", "z"]);
}

#[test]
fn reload_rebuilds_coordinates_and_announce_coordinate_is_write_once() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(&db, &session, &[user("a", 1), user("b", 3)]);
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 4);

    // Prime both cache layers, then simulate a fresh host with a rebuilt disk
    // cache after the transcript was replaced.
    let first = read(&db, &session.id, 2, None, true);
    assert_eq!(ids(&first), vec!["a", "b"]);
    write(
        &db,
        &session,
        &[user("a", 1), user("early", 2), user("b", 3)],
    );
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    let reloaded = read(&db, &session.id, 2, None, true);
    assert_eq!(ids(&reloaded), vec!["early", "b"]);

    let original = user("b", 3);
    let mut update = ui_to_record(&original).0;
    update.announce_order = None;
    update.blocks = serde_json::json!([{ "type": "text", "text": "updated" }]);
    transcripts::update_message(db.data_dir(), &session.id, &update).unwrap();
    let path = transcript_path(db.data_dir(), &session.id).unwrap();
    let last = std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .last()
        .unwrap()
        .to_owned();
    let stored: Value = serde_json::from_str(&last).unwrap();
    assert_eq!(stored["id"], "b");
    assert_eq!(stored["announceOrder"], 3);
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 4);
    let _ = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(2),
            ..Default::default()
        },
    )
    .unwrap();
}

/// The append-time fallback is load-bearing for writers that never stamp a
/// coordinate (system rows, inflight recovery promotions, legacy repairs):
/// a `None` row must land at durable max + 1, and the next one right after.
/// This exercises the `append_record` fallback directly, not through a read.
#[test]
fn append_without_coordinate_falls_back_to_max_plus_one() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Preset the durable maximum at N=7 through the direct transcript write.
    write(&db, &session, &[user("seeded", 7)]);
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 8);

    append_message(
        &db,
        &session.id,
        &message("fallback-1", "assistant", None, json!({})),
        None,
    )
    .unwrap();
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 9);
    append_message(
        &db,
        &session.id,
        &message("fallback-2", "assistant", None, json!({})),
        None,
    )
    .unwrap();
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 10);

    let path = transcript_path(db.data_dir(), &session.id).unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    let rows: Vec<Value> = raw
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let by_id = |id: &str| {
        rows.iter()
            .find(|row| row["id"] == id)
            .unwrap_or_else(|| panic!("row {id} missing"))
            .clone()
    };
    assert_eq!(by_id("fallback-1")["announceOrder"], 8);
    assert_eq!(by_id("fallback-2")["announceOrder"], 9);
}

#[test]
fn conflicting_positive_stamps_never_replace_a_stored_coordinate() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(&db, &session.id, &user("early", 2), None).unwrap();
    append_message(&db, &session.id, &user("b", 3), None).unwrap();
    let path = transcript_path(db.data_dir(), &session.id).unwrap();
    let last = || {
        let raw = std::fs::read_to_string(&path).unwrap();
        serde_json::from_str::<Value>(raw.lines().last().unwrap()).unwrap()
    };
    assert_eq!(last()["announceOrder"], 3);

    // A stale replay through the update path carries a different positive
    // coordinate. The stored coordinate remains authoritative.
    let stale = ui_to_record(&user("b", 99)).0;
    assert!(transcripts::update_message(db.data_dir(), &session.id, &stale).unwrap());
    assert_eq!(last()["id"], "b");
    assert_eq!(last()["announceOrder"], 3);

    // An in-flight replay through the append path is idempotent for the same
    // row: it neither duplicates the line nor reassigns the coordinate.
    append_message(&db, &session.id, &user("b", 99), None).unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    assert_eq!(
        raw.lines()
            .filter(|line| line.contains("\"id\":\"b\""))
            .count(),
        1
    );
    assert_eq!(last()["announceOrder"], 3);

    let canonical = read(&db, &session.id, 2, None, true);
    assert_eq!(ids(&canonical), vec!["early", "b"]);
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 4);
}

/// Adjacent canonical pages must never repeat a widened span child when
/// rank order inverts physical order. Physical rows and announce coords:
/// u0(o40) phys0, task(o10) phys1, cx(o50, child of task) phys2,
/// u1(o20) phys3, cy(o30, child of task) phys4, u2(o60) phys5.
/// Ranks: task0, u1 1, cy2, u0 3, cx4, u2 5. Counted top-level ranks are
/// [0,1,3,5]; limit=2 gives tail window ranks [3,6) (physical span [0,5])
/// and older window [0,2) (physical span [1,3]). Under pure physical
/// widening cx (phys2) rides BOTH spans and would repeat; rank-window
/// filtering keeps cx only on the tail page (rank4 in [3,6)) and leaves the
/// older page with its counted rows. cy (rank2) falls in neither page's
/// rank window ∩ physical span, so it is returned by no canonical page —
/// the documented trade-off of intersecting both windows.
#[test]
fn canonical_pages_never_repeat_a_span_child_when_rank_order_inverts_physical_spans() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            user("u0", 40),
            task("task", 10, "call-1", "completed", None),
            child("cx", 50, "call-1"),
            user("u1", 20),
            child("cy", 30, "call-1"),
            user("u2", 60),
        ],
    );

    let tail = read(&db, &session.id, 2, None, true);
    assert_eq!(tail.order.as_deref(), Some("announce"));
    assert_eq!(ids(&tail), vec!["u0", "cx", "u2"]);
    assert_eq!(tail.message_start, Some(3));
    assert_eq!(tail.message_end, Some(6));
    assert_eq!(tail.has_more_before, Some(true));
    assert_eq!(tail.has_more_after, Some(false));

    let older = read(&db, &session.id, 2, tail.message_start, true);
    assert_eq!(ids(&older), vec!["task", "u1"]);
    assert_eq!(older.message_start, Some(0));
    assert_eq!(older.message_end, Some(2));
    assert_eq!(older.has_more_before, Some(false));
    assert_eq!(older.has_more_after, Some(true));

    let overlap: Vec<&str> = ids(&older)
        .into_iter()
        .filter(|id| ids(&tail).contains(id))
        .collect();
    assert!(
        overlap.is_empty(),
        "adjacent canonical pages must not repeat rows: {overlap:?}"
    );
}
