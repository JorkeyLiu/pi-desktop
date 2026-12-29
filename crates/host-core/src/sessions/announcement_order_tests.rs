use super::{
    announce_seed, append_message, create_session, get_session_scoped, get_session_with_options,
    ui_to_record, SessionDetail, SessionReadOptions, UiMessage,
};
use crate::db::Database;
use crate::transcripts::{self, scope::HistoryScope, transcript_path};
use serde_json::{json, Value};

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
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
fn canonical_scoped_reads_reuse_ranks_without_changing_child_order_or_cursors() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Same fixture as canonical_main_counts_top_level_but_returns_span_
    // children_in_rank_order.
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
    let signature = |detail: &SessionDetail| {
        (
            ids(detail)
                .into_iter()
                .map(str::to_owned)
                .collect::<Vec<_>>(),
            detail.message_start,
            detail.message_end,
            detail.has_more_before,
            detail.has_more_after,
            detail
                .history_runs
                .iter()
                .map(|run| {
                    (
                        run.call_id.clone(),
                        run.task_message_id.clone(),
                        run.task_index,
                        run.first_child_index,
                        run.task_rank,
                        run.first_child_rank,
                    )
                })
                .collect::<Vec<_>>(),
            detail
                .messages
                .iter()
                .map(|message| (message.id.clone(), message.canonical_coord))
                .collect::<Vec<_>>(),
        )
    };

    let first = read(&db, &session.id, 2, None, true);
    // Interleave a physical read: it must not disturb canonical reuse.
    let _physical = read(&db, &session.id, 2, None, false);
    let repeated = read(&db, &session.id, 2, None, true);
    assert_eq!(signature(&repeated), signature(&first));
    assert_eq!(ids(&first), vec!["task", "child-b", "child-a", "tail"]);
    assert_eq!(first.message_start, Some(1));
    assert_eq!(first.message_end, Some(5));
    // Child-rank semantics live on the delegation scope, where the Task
    // row is context: repeated reads must carry identical ranks.
    let scoped_read = || {
        get_session_scoped(
            &db,
            &session.id,
            SessionReadOptions {
                message_limit: Some(10),
                announce_order: true,
                ..Default::default()
            },
            HistoryScope::Delegation {
                id: "delegation-call-1".to_owned(),
            },
        )
        .unwrap()
        .unwrap()
    };
    let delegation = scoped_read();
    let repeated_delegation = scoped_read();
    assert_eq!(signature(&repeated_delegation), signature(&delegation));
    assert_eq!(ids(&delegation), vec!["child-b", "child-a"]);
    assert_eq!(delegation.history_runs.len(), 1);
    assert_eq!(delegation.history_runs[0].task_rank, Some(1));
    assert_eq!(delegation.history_runs[0].first_child_rank, Some(2));

    let older = read(&db, &session.id, 2, first.message_start, true);
    let repeated_older = read(&db, &session.id, 2, first.message_start, true);
    assert_eq!(signature(&repeated_older), signature(&older));
    assert_eq!(ids(&older), vec!["root"]);
    assert_eq!(older.message_start, Some(0));
    assert_eq!(older.message_end, Some(1));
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
#[test]
fn legacy_prefix_precedes_overlapping_stamped_suffix_everywhere() {
    use crate::transcripts::CompactionRecord;

    fn coord_of(detail: &SessionDetail, id: &str) -> Option<i64> {
        detail
            .messages
            .iter()
            .find(|message| message.id == id)
            .and_then(|message| message.canonical_coord)
    }

    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut rows: Vec<UiMessage> = (1..=6)
        .map(|n| {
            let mut row = user(&format!("legacy-{n}"), 1);
            row.announce_order = None;
            row
        })
        .collect();
    rows.push(message("prompt", "user", Some(1), json!({})));
    rows.push(message("system", "system", Some(2), json!({})));
    rows.push(message("assistant-1", "assistant", Some(2), json!({})));
    rows.push(message(
        "tool-1",
        "tool",
        Some(3),
        json!({ "toolCallId": "tool-1" }),
    ));
    rows.push(message("assistant-2", "assistant", Some(1025), json!({})));
    rows.push(message("prompt-2", "user", Some(1026), json!({})));
    rows.push(message("assistant-3", "assistant", Some(1027), json!({})));
    write(&db, &session, &rows);

    // Seed clears the normalized range, never reuses an overlapping stamp.
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 1028);

    // Canonical limited pagination walks legacy prefix then stamped suffix,
    // ties in physical order, with no skip or repeat (reload = fresh read).
    let mut before = None;
    let mut pages: Vec<Vec<String>> = Vec::new();
    loop {
        let page = read(&db, &session.id, 4, before, true);
        assert_eq!(page.order.as_deref(), Some("announce"));
        pages.push(page.messages.iter().map(|m| m.id.clone()).collect());
        if page.has_more_before != Some(true) {
            break;
        }
        before = page.message_start;
    }
    pages.reverse();
    let walked: Vec<String> = pages.into_iter().flatten().collect();
    assert_eq!(
        walked,
        vec![
            "legacy-1",
            "legacy-2",
            "legacy-3",
            "legacy-4",
            "legacy-5",
            "legacy-6",
            "prompt",
            "system",
            "assistant-1",
            "tool-1",
            "assistant-2",
            "prompt-2",
            "assistant-3",
        ]
    );

    // Served canonical coords are the normalized ones: legacy identity,
    // stamped suffix shifted by the non-overlapping legacy excess.
    let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert_eq!(coord_of(&full, "legacy-3"), Some(3));
    assert_eq!(coord_of(&full, "legacy-6"), Some(6));
    assert_eq!(coord_of(&full, "prompt"), Some(7));
    assert_eq!(coord_of(&full, "system"), Some(8));
    assert_eq!(coord_of(&full, "assistant-1"), Some(8));
    assert_eq!(coord_of(&full, "assistant-3"), Some(1027));

    // A compaction filed at the last legacy row stamps its normalized coord;
    // a later one at the last stamped row stamps past the whole suffix.
    let mut at_legacy = CompactionRecord {
        id: "cp-legacy".into(),
        summary: "summary".into(),
        first_kept_message_id: None,
        through_message_id: "legacy-6".into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 1,
        usage: None,
        retained_tail: None,
        source: None,
        details: None,
        provider_id: None,
        model_id: None,
        created_at: "2026-10-11T00:00:00.000Z".into(),
    };
    // New filings carry an anchored source (the legacy source-less shape is
    // refused at append now); the stamp assertions below are unchanged.
    let stamped = super::append_compaction(
        &db,
        &session.id,
        &super::sourced_checkpoint_for_test(&db, &session.id, at_legacy.clone()),
    )
    .unwrap();
    assert_eq!(stamped.through_coord, Some(6));
    at_legacy.id = "cp-suffix".into();
    at_legacy.through_message_id = "assistant-3".into();
    let stamped = super::append_compaction(
        &db,
        &session.id,
        &super::sourced_checkpoint_for_test(&db, &session.id, at_legacy.clone()),
    )
    .unwrap();
    assert_eq!(stamped.through_coord, Some(1027));

    // New unstamped appends land after every normalized coord (no double
    // offset on reopen: the seed stays normalized max + 1).
    append_message(
        &db,
        &session.id,
        &message("fresh", "user", None, json!({})),
        None,
    )
    .unwrap();
    assert_eq!(announce_seed(&db, &session.id).unwrap(), 1029);
    let whole = read(&db, &session.id, 3, None, true);
    assert_eq!(ids(&whole), vec!["prompt-2", "assistant-3", "fresh"]);
}
#[test]
fn explicit_seed_append_reload_keeps_effective_coords() {
    fn coord_of(detail: &SessionDetail, id: &str) -> Option<i64> {
        detail
            .messages
            .iter()
            .find(|message| message.id == id)
            .and_then(|message| message.canonical_coord)
    }
    fn reload(db: &Database, session_id: &str) {
        transcripts::layout::invalidate(db.data_dir(), session_id);
    }

    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut rows: Vec<UiMessage> = (1..=6)
        .map(|n| {
            let mut row = user(&format!("legacy-{n}"), 1);
            row.announce_order = None;
            row
        })
        .collect();
    rows.push(message("prompt", "user", Some(1), json!({})));
    rows.push(message("system", "system", Some(2), json!({})));
    rows.push(message("reply", "assistant", Some(2), json!({})));
    rows.push(message("stamp-3", "assistant", Some(3), json!({})));
    write(&db, &session, &rows);

    let mut seed = announce_seed(&db, &session.id).unwrap();
    assert_eq!(seed, 10);

    for round in 1..=3 {
        let id = format!("fresh-{round}");
        append_message(
            &db,
            &session.id,
            &message(&id, "user", Some(seed), json!({})),
            None,
        )
        .unwrap();
        reload(&db, &session.id);
        let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
            .unwrap()
            .unwrap();
        assert_eq!(
            coord_of(&full, &id),
            Some(seed),
            "round {round} served coord"
        );
        assert_eq!(
            coord_of(&full, "stamp-3"),
            Some(9),
            "round {round} suffix stable"
        );
        assert_eq!(
            coord_of(&full, "prompt"),
            Some(7),
            "round {round} prompt stable"
        );
        assert_eq!(announce_seed(&db, &session.id).unwrap(), seed + 1);
        seed += 1;
    }

    append_message(
        &db,
        &session.id,
        &message("fresh-fallback", "user", None, json!({})),
        None,
    )
    .unwrap();
    reload(&db, &session.id);
    let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert_eq!(coord_of(&full, "fresh-fallback"), Some(seed));
    assert_eq!(announce_seed(&db, &session.id).unwrap(), seed + 1);
    seed += 1;

    let raw = ui_to_record(&message("raw-legacy", "user", None, json!({}))).0;
    transcripts::append_message(db.data_dir(), &session.id, &session.created_at, &raw).unwrap();
    reload(&db, &session.id);
    let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    let raw_coord = coord_of(&full, "raw-legacy").unwrap();
    assert!(
        raw_coord >= seed,
        "raw legacy {raw_coord} must not precede stamped rows (seed {seed})"
    );
    assert_eq!(coord_of(&full, "stamp-3"), Some(9));
    assert_eq!(announce_seed(&db, &session.id).unwrap(), raw_coord + 1);
    let tail: Vec<&str> = ids(&full).iter().rev().take(3).copied().collect();
    assert_eq!(tail, vec!["raw-legacy", "fresh-fallback", "fresh-3"]);
}
#[test]
fn filed_stamped_through_coord_reprojects_on_read_when_overlapping() {
    use crate::transcripts::CompactionRecord;

    fn filed(id: &str, through: &str, coord: Option<i64>) -> CompactionRecord {
        CompactionRecord {
            id: id.into(),
            summary: "summary".into(),
            first_kept_message_id: None,
            through_message_id: through.into(),
            through_coord: coord,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 1,
            usage: None,
            retained_tail: None,
            source: None,
            details: None,
            provider_id: None,
            model_id: None,
            created_at: "2026-10-11T00:00:00.000Z".into(),
        }
    }
    fn served(detail: &SessionDetail, id: &str) -> Option<i64> {
        detail
            .compactions
            .iter()
            .find(|record| record.id == id)
            .and_then(|record| record.through_coord)
    }

    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut rows: Vec<UiMessage> = (1..=6)
        .map(|n| {
            let mut row = user(&format!("legacy-{n}"), 1);
            row.announce_order = None;
            row
        })
        .collect();
    rows.push(message("prompt", "user", Some(1), json!({})));
    rows.push(message("reply", "assistant", Some(2), json!({})));
    rows.push(message("stamp-3", "assistant", Some(3), json!({})));
    write(&db, &session, &rows);
    // The reprojection cases are filed source-bearing now (main-scheme
    // digest at each record's own through row, chained in filing order)
    // so they resolve and serve; the ghost-anchor record cannot carry a
    // source at a row that does not exist, so it stays a raw source-less
    // legacy copy and serves inactive (quarantined), and cp-none chains
    // onto the last record that still resolves before it (cp-prompt).
    let stored = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    let main_digest = |through: &str| {
        transcripts::prefix_digest::prefix_digests_main(&stored, &[through], false)
            .unwrap()
            .digest_for(through)
            .unwrap()
            .to_owned()
    };
    let sourced_plain = |id: &str, through: &str, coord: Option<i64>, base: Option<&str>| {
        let mut record = filed(id, through, coord);
        record.source = Some(transcripts::CompactionSource {
            through_message_id: through.into(),
            prefix_digest: main_digest(through),
            base_checkpoint_id: base.map(str::to_owned),
        });
        record
    };
    for record in [
        sourced_plain("cp-stamp3", "stamp-3", Some(3), None),
        sourced_plain("cp-prompt", "prompt", Some(1), Some("cp-stamp3")),
        filed("cp-ghost", "ghost", Some(3)),
        sourced_plain("cp-none", "prompt", None, Some("cp-prompt")),
    ] {
        transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &record)
            .unwrap();
    }
    // A source-bearing record filed at stamp-3 (valid digest over the
    // read-back rows): the scoped/bounded chain resolution serves it by
    // boundary, with its coord reprojected the same way.
    let sourced = sourced_plain("cp-sourced", "stamp-3", Some(3), Some("cp-none"));
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &sourced)
        .unwrap();

    let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert_eq!(served(&full, "cp-stamp3"), Some(9));
    assert_eq!(served(&full, "cp-prompt"), Some(7));
    assert_eq!(
        served(&full, "cp-ghost"),
        None,
        "a source-less copy whose anchor is missing serves inactive, never its filed coord"
    );
    assert_eq!(served(&full, "cp-none"), None, "None coord stays None");

    let bounded = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(4),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(served(&bounded, "cp-stamp3"), Some(9));

    let scoped = read(&db, &session.id, 4, None, true);
    eprintln!(
        "DEBUG scoped compactions={:?}",
        scoped
            .compactions
            .iter()
            .map(|c| c.id.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(served(&scoped, "cp-sourced"), Some(9));

    let snapshot = super::compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        snapshot
            .compactions
            .iter()
            .find(|record| record.id == "cp-sourced")
            .and_then(|record| record.through_coord),
        Some(9)
    );

    let pure = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &pure,
        &[
            message("p1", "user", Some(1), json!({})),
            message("p2", "assistant", Some(2), json!({})),
        ],
    );
    transcripts::append_compaction(
        db.data_dir(),
        &pure.id,
        &pure.created_at,
        &filed("cp-pure", "p2", Some(2)),
    )
    .unwrap();
    let full = get_session_with_options(&db, &pure.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    // cp-pure is a raw source-less legacy copy: it never serves, reprojected
    // or otherwise, though its bytes stay on disk.
    assert_eq!(served(&full, "cp-pure"), None);
}

fn anchored(id: &str, role: &str, order: i64, anchor: i64) -> UiMessage {
    message(id, role, Some(order), json!({ "contextAnchor": anchor }))
}
fn pos_of(detail: &SessionDetail, id: &str) -> Option<crate::transcripts::CanonicalPosition> {
    detail
        .messages
        .iter()
        .find(|m| m.id == id)
        .and_then(|m| m.canonical_position)
}
fn coord_of(detail: &SessionDetail, id: &str) -> Option<i64> {
    detail
        .messages
        .iter()
        .find(|m| m.id == id)
        .and_then(|m| m.canonical_coord)
}

#[test]
fn anchored_tuple_orders_out_of_physical_order_and_serves_position() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Physical: root(1), gen-late(9,a1), steer(3), gen-early(5,a1).
    // Tuple order: root(1,0), gen-early(1,5), gen-late(1,9), steer(3,0).
    write(
        &db,
        &session,
        &[
            user("root", 1),
            anchored("gen-late", "assistant", 9, 1),
            user("steer", 3),
            anchored("gen-early", "assistant", 5, 1),
        ],
    );
    let detail = read(&db, &session.id, 10, None, true);
    assert_eq!(ids(&detail), vec!["root", "gen-early", "gen-late", "steer"]);
    assert_eq!(
        pos_of(&detail, "gen-late"),
        Some(crate::transcripts::CanonicalPosition {
            anchor: 1,
            local: 9
        })
    );
    assert_eq!(
        pos_of(&detail, "root"),
        Some(crate::transcripts::CanonicalPosition {
            anchor: 1,
            local: 0
        })
    );
    // Legacy scalar stays the effective coord (announce-derived), never the anchor.
    assert_eq!(coord_of(&detail, "gen-late"), Some(9));
    assert_eq!(coord_of(&detail, "steer"), Some(3));
    // Reload after layout invalidation keeps tuple order and positions.
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    let again = read(&db, &session.id, 10, None, true);
    assert_eq!(ids(&again), vec!["root", "gen-early", "gen-late", "steer"]);
}

#[test]
fn same_raw_stamp_tie_breaks_by_physical() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            user("root", 1),
            anchored("first", "assistant", 2, 1),
            anchored("second", "assistant", 2, 1),
        ],
    );
    let detail = read(&db, &session.id, 10, None, true);
    assert_eq!(ids(&detail), vec!["root", "first", "second"]);
}

#[test]
fn legacy_frontier_new_anchored_output_sorts_after_legacy_row() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Legacy U10/a11/tool12 (no stamps except physical), then continuation
    // output anchored at 12 with announce 13, then user 14. The anchored row
    // is (12,13): after legacy-12 (12,0), before user-14 (14,0).
    let mut rows: Vec<UiMessage> = (1..=12)
        .map(|n| {
            let mut r = user(&format!("legacy-{n}"), 1);
            r.announce_order = None;
            r
        })
        .collect();
    rows.push(anchored("new-out", "assistant", 13, 12));
    rows.push(user("later", 14));
    write(&db, &session, &rows);
    let detail = read(&db, &session.id, 20, None, true);
    let order = ids(&detail);
    let at = |id: &str| order.iter().position(|x| *x == id).unwrap();
    assert!(at("legacy-12") < at("new-out"), "{order:?}");
    assert!(at("new-out") < at("later"), "{order:?}");
    assert_eq!(
        pos_of(&detail, "new-out"),
        Some(crate::transcripts::CanonicalPosition {
            anchor: 12,
            local: 13
        })
    );
    assert_eq!(
        pos_of(&detail, "legacy-12"),
        Some(crate::transcripts::CanonicalPosition {
            anchor: 12,
            local: 0
        })
    );
}

#[test]
fn main_span_and_delegation_page_carry_anchored_children_in_tuple_order() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // task stamp 2; children anchored at 2 with announces 4 then 3 physically.
    write(
        &db,
        &session,
        &[
            user("root", 1),
            task("task", 2, "call-1", "completed", None),
            message(
                "child-a",
                "assistant",
                Some(4),
                json!({ "parentToolCallId": "call-1", "contextAnchor": 2 }),
            ),
            message(
                "child-b",
                "assistant",
                Some(3),
                json!({ "parentToolCallId": "call-1", "contextAnchor": 2 }),
            ),
            user("tail", 5),
        ],
    );
    let main = read(&db, &session.id, 2, None, true);
    assert_eq!(ids(&main), vec!["task", "child-b", "child-a", "tail"]);
    assert_eq!(
        pos_of(&main, "child-b"),
        Some(crate::transcripts::CanonicalPosition {
            anchor: 2,
            local: 3
        })
    );
    let delegation = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(10),
            announce_order: true,
            ..Default::default()
        },
        HistoryScope::Delegation {
            id: "delegation-call-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&delegation), vec!["child-b", "child-a"]);
}

#[test]
fn context_anchor_is_write_once_per_half() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(&db, &session.id, &anchored("b", "assistant", 3, 1), None).unwrap();
    let path = transcript_path(db.data_dir(), &session.id).unwrap();
    let last = || {
        serde_json::from_str::<Value>(
            std::fs::read_to_string(&path)
                .unwrap()
                .lines()
                .last()
                .unwrap(),
        )
        .unwrap()
    };
    // Stale replay with different positive announce+anchor: both stored win.
    let stale = ui_to_record(&anchored("b", "assistant", 99, 7)).0;
    assert!(transcripts::update_message(db.data_dir(), &session.id, &stale).unwrap());
    assert_eq!(last()["announceOrder"], 3);
    assert_eq!(last()["contextAnchor"], 1);
    // Replay missing anchor but with own announce: anchor inherited, announce stored wins.
    let mut missing = ui_to_record(&user("b", 42)).0;
    missing.context_anchor = None;
    transcripts::update_message(db.data_dir(), &session.id, &missing).unwrap();
    assert_eq!(last()["announceOrder"], 3);
    assert_eq!(last()["contextAnchor"], 1);
}

#[test]
fn compaction_through_position_projects_by_id_and_coord_stays_effective() {
    use crate::transcripts::CompactionRecord;
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            user("root", 1),
            anchored("gen", "assistant", 9, 1),
            user("tail", 10),
        ],
    );
    let record = CompactionRecord {
        id: "cp1".into(),
        summary: "s".into(),
        first_kept_message_id: None,
        through_message_id: "gen".into(),
        through_coord: Some(999),
        through_position: Some(crate::transcripts::CanonicalPosition {
            anchor: 77,
            local: 77,
        }),
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 1,
        usage: None,
        retained_tail: None,
        source: None,
        details: None,
        provider_id: None,
        model_id: None,
        created_at: "2026-10-11T00:00:00.000Z".into(),
    };
    let stamped = super::append_compaction(
        &db,
        &session.id,
        &super::sourced_checkpoint_for_test(&db, &session.id, record.clone()),
    )
    .unwrap();
    assert_eq!(stamped.through_coord, Some(9));
    assert_eq!(
        stamped.through_position,
        Some(crate::transcripts::CanonicalPosition {
            anchor: 1,
            local: 9
        })
    );
    // Filed bogus through_position is overwritten on read by id projection.
    // The copy is source-bearing (chained on cp1 by the capture) but raw-filed
    // so its bogus filed coord/position survive to the read.
    let mut bogus = record.clone();
    bogus.id = "cp-bogus".into();
    let bogus = super::sourced_checkpoint_for_test(&db, &session.id, bogus);
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &bogus)
        .unwrap();
    let detail = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    let served = detail
        .compactions
        .iter()
        .find(|c| c.id == "cp-bogus")
        .unwrap();
    assert_eq!(
        served.through_position,
        Some(crate::transcripts::CanonicalPosition {
            anchor: 1,
            local: 9
        })
    );
    // Unknown anchor: a source-less copy at a row that does not exist can
    // never carry a source, so it serves inactive rather than fabricating
    // (or keeping) any position.
    let mut ghost = record.clone();
    ghost.id = "cp-ghost".into();
    ghost.through_message_id = "ghost".into();
    ghost.through_position = None;
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &ghost)
        .unwrap();
    let detail = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert!(
        detail.compactions.iter().all(|c| c.id != "cp-ghost"),
        "source-less ghost copy serves inactive"
    );
}

#[test]
fn logical_through_coordinates_stamp_from_host_and_reproject_on_read() {
    use crate::transcripts::{CanonicalPosition, CompactionRecord};

    fn record(
        id: &str,
        through: &str,
        logical: Option<&str>,
        logical_coord: Option<i64>,
        logical_position: Option<CanonicalPosition>,
    ) -> CompactionRecord {
        CompactionRecord {
            id: id.into(),
            summary: "summary".into(),
            first_kept_message_id: None,
            through_message_id: through.into(),
            through_coord: Some(999),
            through_position: Some(CanonicalPosition {
                anchor: 77,
                local: 77,
            }),
            logical_through_message_id: logical.map(str::to_string),
            logical_through_coord: logical_coord,
            logical_through_position: logical_position,
            tokens_before: 1,
            usage: None,
            retained_tail: None,
            source: None,
            details: None,
            provider_id: None,
            model_id: None,
            created_at: "2026-10-11T00:00:00.000Z".into(),
        }
    }
    fn served_compaction<'a>(detail: &'a SessionDetail, id: &str) -> &'a CompactionRecord {
        detail
            .compactions
            .iter()
            .find(|record| record.id == id)
            .unwrap_or_else(|| panic!("compaction {id} served"))
    }

    // Anchored causal tuple: physical filing row is the plain tail row,
    // logical row is the anchored generation row before it.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            user("root", 1),
            anchored("gen", "assistant", 9, 1),
            user("tail", 10),
        ],
    );
    let pos77 = Some(CanonicalPosition {
        anchor: 77,
        local: 77,
    });
    // Caller-supplied logical (and physical) coordinates are never trusted.
    // The filing is source-bearing now (anchored at the physical through
    // row); the stamp assertions are unchanged.
    let stamped = super::append_compaction(
        &db,
        &session.id,
        &super::sourced_checkpoint_for_test(
            &db,
            &session.id,
            record("cp-stamped", "tail", Some("gen"), Some(999), pos77),
        ),
    )
    .unwrap();
    assert_eq!(stamped.through_coord, Some(10));
    assert_eq!(
        stamped.through_position,
        Some(CanonicalPosition {
            anchor: 10,
            local: 0
        })
    );
    assert_eq!(stamped.logical_through_coord, Some(9));
    assert_eq!(
        stamped.logical_through_position,
        Some(CanonicalPosition {
            anchor: 1,
            local: 9
        }),
        "causal tuple of the logical row, not the physical anchor/local"
    );
    // A raw-filed bogus logical coordinate is overwritten on read by id.
    // Each copy below carries the capture source at its physical through
    // row (chained in filing order) so it resolves; raw filing preserves
    // its bogus/missing filed logical fields for the read to reproject.
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &super::sourced_checkpoint_for_test(
            &db,
            &session.id,
            record("cp-bogus", "tail", Some("gen"), Some(999), pos77),
        ),
    )
    .unwrap();
    // Known logical anchor with a missing filed scalar: the read derives
    // the scalar from the id (filed None never wins once the id is known).
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &super::sourced_checkpoint_for_test(
            &db,
            &session.id,
            record("cp-none-filed", "tail", Some("gen"), None, None),
        ),
    )
    .unwrap();
    // Absent logical id with stale filed fields: both serve cleared.
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &super::sourced_checkpoint_for_test(
            &db,
            &session.id,
            record("cp-absent-logical", "tail", None, Some(999), pos77),
        ),
    )
    .unwrap();
    // Unknown logical anchor: no fabricated position is served. The record
    // itself is source-bearing at its physical through row, so it resolves
    // and only its logical projection is empty.
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &super::sourced_checkpoint_for_test(
            &db,
            &session.id,
            record(
                "cp-ghost-logical",
                "tail",
                Some("ghost-row"),
                Some(999),
                pos77,
            ),
        ),
    )
    .unwrap();
    let detail = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    let bogus = served_compaction(&detail, "cp-bogus");
    assert_eq!(bogus.logical_through_coord, Some(9));
    assert_eq!(
        bogus.logical_through_position,
        Some(CanonicalPosition {
            anchor: 1,
            local: 9
        })
    );
    let ghost = served_compaction(&detail, "cp-ghost-logical");
    assert_eq!(
        ghost.logical_through_coord, None,
        "unknown logical anchor serves no scalar (never the stale filed value)"
    );
    assert_eq!(
        ghost.logical_through_position, None,
        "unknown logical anchor serves no position"
    );
    let none_filed = served_compaction(&detail, "cp-none-filed");
    assert_eq!(
        none_filed.logical_through_coord,
        Some(9),
        "known logical id rederives a missing filed scalar"
    );
    assert_eq!(
        none_filed.logical_through_position,
        Some(CanonicalPosition {
            anchor: 1,
            local: 9
        })
    );
    let absent = served_compaction(&detail, "cp-absent-logical");
    assert_eq!(
        absent.logical_through_coord, None,
        "absent logical id clears a stale filed scalar"
    );
    assert_eq!(
        absent.logical_through_position, None,
        "absent logical id clears a stale filed position"
    );
    // The bounded tail read derives the same way (layout fast path).
    let bounded = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(2),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        served_compaction(&bounded, "cp-ghost-logical").logical_through_coord,
        None,
        "bounded: unknown logical anchor serves no scalar"
    );
    assert_eq!(
        served_compaction(&bounded, "cp-none-filed").logical_through_coord,
        Some(9),
        "bounded: known logical id rederives a missing filed scalar"
    );
    let bounded_absent = served_compaction(&bounded, "cp-absent-logical");
    assert_eq!(bounded_absent.logical_through_coord, None);
    assert_eq!(bounded_absent.logical_through_position, None);
    assert_eq!(
        ghost.through_position,
        Some(CanonicalPosition {
            anchor: 10,
            local: 0
        })
    );

    // Overlapping legacy/stamped rows: the logical scalar reprojects into
    // effective currency on overlap, exactly like the physical scalar.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut rows: Vec<UiMessage> = (1..=6)
        .map(|n| {
            let mut row = user(&format!("legacy-{n}"), 1);
            row.announce_order = None;
            row
        })
        .collect();
    rows.push(message("prompt", "user", Some(1), json!({})));
    rows.push(message("reply", "assistant", Some(2), json!({})));
    rows.push(message("stamp-3", "assistant", Some(3), json!({})));
    write(&db, &session, &rows);
    // Source-bearing at its physical boundary (main digest over the stored
    // rows, its own through row) so it resolves; the stale filed logical
    // fields are what the read reprojection assertions exercise.
    let stored_rows = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    let mut overlap = record("cp-overlap", "stamp-3", Some("prompt"), Some(1), pos77);
    overlap.source = Some(transcripts::CompactionSource {
        through_message_id: "stamp-3".into(),
        prefix_digest: transcripts::prefix_digest::prefix_digests_main(
            &stored_rows,
            &["stamp-3"],
            false,
        )
        .unwrap()
        .digest_for("stamp-3")
        .unwrap()
        .to_owned(),
        base_checkpoint_id: None,
    });
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &overlap)
        .unwrap();
    let full = get_session_with_options(&db, &session.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    let served = served_compaction(&full, "cp-overlap");
    assert_eq!(served.through_coord, Some(9));
    assert_eq!(served.logical_through_coord, Some(7));
    assert_eq!(
        served.logical_through_position,
        Some(CanonicalPosition {
            anchor: 7,
            local: 0
        })
    );
    let bounded = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(4),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        served_compaction(&bounded, "cp-overlap").logical_through_coord,
        Some(7),
        "bounded read projects the logical coordinate"
    );
    // Scoped canonical pages re-place source-bearing records by boundary
    // (the busy-rebuild shape), so file the scoped variant with a source
    // proof on its physical boundary and read its logical projection.
    let stored = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    let mut scoped_record = record(
        "cp-overlap-scoped",
        "stamp-3",
        Some("prompt"),
        Some(1),
        pos77,
    );
    scoped_record.source = Some(transcripts::CompactionSource {
        through_message_id: "stamp-3".into(),
        prefix_digest: transcripts::prefix_digest::prefix_digests_main(
            &stored,
            &["stamp-3"],
            false,
        )
        .unwrap()
        .digest_for("stamp-3")
        .unwrap()
        .to_owned(),
        base_checkpoint_id: Some("cp-overlap".into()),
    });
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &scoped_record,
    )
    .unwrap();
    let scoped = read(&db, &session.id, 4, None, true);
    assert_eq!(
        served_compaction(&scoped, "cp-overlap-scoped").logical_through_coord,
        Some(7),
        "scoped read projects the logical coordinate"
    );
    let snapshot = super::compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap();
    let snap = snapshot
        .compactions
        .iter()
        .find(|record| record.id == "cp-overlap")
        .unwrap();
    assert_eq!(
        snap.logical_through_coord,
        Some(7),
        "snapshot projects it too"
    );
    assert_eq!(
        snap.logical_through_position,
        Some(CanonicalPosition {
            anchor: 7,
            local: 0
        })
    );
}

#[test]
fn bounded_page_places_source_divider_by_its_logical_row() {
    use crate::transcripts::{CanonicalPosition, CompactionRecord};
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let rows: Vec<UiMessage> = (1..=6).map(|n| user(&format!("r{n}"), n)).collect();
    write(&db, &session, &rows);
    let stored = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    // Physical filing boundary r5 (source proof rides there, unchanged);
    // logical cut r3 is where the divider belongs.
    let mut filed = CompactionRecord {
        id: "cp-logical".into(),
        summary: "summary".into(),
        first_kept_message_id: None,
        through_message_id: "r5".into(),
        through_coord: Some(999),
        through_position: Some(CanonicalPosition {
            anchor: 77,
            local: 77,
        }),
        logical_through_message_id: Some("r3".into()),
        logical_through_coord: Some(999),
        logical_through_position: Some(CanonicalPosition {
            anchor: 77,
            local: 77,
        }),
        tokens_before: 1,
        usage: None,
        retained_tail: None,
        source: Some(transcripts::CompactionSource {
            through_message_id: "r5".into(),
            prefix_digest: transcripts::prefix_digest(&stored, "r5").unwrap().unwrap(),
            base_checkpoint_id: None,
        }),
        details: None,
        provider_id: None,
        model_id: None,
        created_at: "2026-10-11T00:00:00.000Z".into(),
    };
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &filed)
        .unwrap();
    let _ = &mut filed;

    // Page holding the logical row but not the physical filing row: the
    // divider is inside it, with host-projected logical coordinates.
    let page = read(&db, &session.id, 2, Some(4), true);
    assert_eq!(ids(&page), vec!["r3", "r4"]);
    let served = page
        .compactions
        .iter()
        .find(|record| record.id == "cp-logical")
        .expect("divider belongs to the page holding its logical row");
    assert_eq!(served.logical_through_coord, Some(3));
    assert_eq!(
        served.logical_through_position,
        Some(CanonicalPosition {
            anchor: 3,
            local: 0
        })
    );
    // The next page starts after the logical row: divider is in force there.
    let tail = read(&db, &session.id, 2, None, true);
    assert_eq!(ids(&tail), vec!["r5", "r6"]);
    assert!(
        tail.compactions
            .iter()
            .any(|record| record.id == "cp-logical"),
        "divider in force on the page after its logical row"
    );
    // An older page ending before the logical row gains no divider.
    let older = read(&db, &session.id, 2, Some(2), true);
    assert_eq!(ids(&older), vec!["r1", "r2"]);
    assert!(
        older
            .compactions
            .iter()
            .all(|record| record.id != "cp-logical"),
        "no divider before its logical row"
    );
}

#[test]
fn fork_preserves_anchor_and_reprojects_position_on_child_read() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    write(
        &db,
        &session,
        &[
            user("root", 1),
            anchored("gen", "assistant", 9, 1),
            user("tail", 10),
        ],
    );
    let super_result = super::fork_session_through(&db, &session.id, None, None).unwrap();
    let child_id = match &super_result {
        super::ForkSessionResult::Created(detail) => detail.summary.id.clone(),
        _ => panic!("expected created fork"),
    };
    let _ = super_result;
    let detail = get_session_with_options(&db, &child_id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert_eq!(ids(&detail).len(), 3);
    let gen = detail
        .messages
        .iter()
        .find(|m| m.context_anchor == Some(1))
        .expect("anchored row survives fork");
    assert_eq!(
        gen.canonical_position,
        Some(crate::transcripts::CanonicalPosition {
            anchor: 1,
            local: 9
        })
    );
    assert_eq!(gen.canonical_coord, Some(9));
}
