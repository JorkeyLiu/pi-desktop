use super::*;
use crate::transcripts::{scope::HistoryScope, transcript_path};
use serde_json::{json, Value};

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ui(value: Value) -> UiMessage {
    serde_json::from_value(value).unwrap()
}

fn user_message(id: &str, text: &str, ts: &str) -> UiMessage {
    ui(json!({
        "id": id,
        "role": "user",
        "content": text,
        "createdAt": ts,
    }))
}

fn child_message(id: &str, text: &str, ts: &str, parent: &str) -> UiMessage {
    ui(json!({
        "id": id,
        "role": "assistant",
        "content": text,
        "createdAt": ts,
        "parentToolCallId": parent,
    }))
}

fn task_message(
    id: &str,
    call_id: &str,
    delegation_id: &str,
    status: &str,
    ts: &str,
    resume: Option<&str>,
    parent: Option<&str>,
) -> UiMessage {
    let mut value = json!({
        "id": id,
        "role": "tool",
        "content": "",
        "createdAt": ts,
        "toolName": "Task",
        "toolCallId": call_id,
        "toolResult": {"details": {
            "delegationId": delegation_id,
            "status": status,
            "result": status,
        }},
    });
    if let Some(resume) = resume {
        value["toolArgs"] = json!({ "resume": resume });
    }
    if let Some(parent) = parent {
        value["parentToolCallId"] = json!(parent);
    }
    ui(value)
}

fn timestamp(index: usize) -> String {
    format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
}

const ROOT_USER: &str = "root-user";
const TASK_1: &str = "task-1-msg";
const TASK_2: &str = "task-2-msg";
const TASK_3: &str = "task-3-msg";
const FOLLOW_USER: &str = "follow-user";
const NESTED_TASK: &str = "nested-task-msg";
const NESTED_CHILD: &str = "nested-child";
const FINAL_USER: &str = "final-user";
const CHILD_1_LAST: &str = "child-1-1000";
const CHILD_2_A: &str = "child-2-a";
const CHILD_2_B: &str = "child-2-b";
const CHILD_3_A: &str = "child-3-a";

/// A session whose transcript has a root Task with >1000 children, a resumed
/// Task by delegation id, a resumed Task by bare call id, and an unrelated
/// nested Task. Written directly so the fixture does not fsync 1000 lines.
fn scoped_fixture() -> (crate::db::test_support::TestDb, String) {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut messages = vec![
        user_message(ROOT_USER, "root", &timestamp(0)),
        task_message(
            TASK_1,
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
    ];
    for index in 0..=1000 {
        let id = if index == 1000 {
            CHILD_1_LAST.to_string()
        } else {
            format!("child-1-{index}")
        };
        messages.push(child_message(&id, "child 1", &timestamp(2), "call-1"));
    }
    messages.push(task_message(
        TASK_2,
        "call-2",
        "delegation-2",
        "completed",
        &timestamp(3),
        Some("delegation-1"),
        None,
    ));
    messages.push(child_message(
        CHILD_2_A,
        "child 2a",
        &timestamp(3),
        "call-2",
    ));
    messages.push(child_message(
        CHILD_2_B,
        "child 2b",
        &timestamp(3),
        "call-2",
    ));
    messages.push(user_message(FOLLOW_USER, "follow", &timestamp(4)));
    messages.push(task_message(
        TASK_3,
        "call-3",
        "delegation-3",
        "completed",
        &timestamp(5),
        Some("call-2"),
        None,
    ));
    messages.push(child_message(
        CHILD_3_A,
        "child 3a",
        &timestamp(5),
        "call-3",
    ));
    messages.push(task_message(
        NESTED_TASK,
        "call-nested",
        "delegation-nested",
        "completed",
        &timestamp(6),
        None,
        Some("call-1"),
    ));
    messages.push(child_message(
        NESTED_CHILD,
        "nested child",
        &timestamp(6),
        "call-nested",
    ));
    messages.push(user_message(FINAL_USER, "final", &timestamp(7)));
    let records: Vec<MessageRecord> = messages
        .iter()
        .map(|message| ui_to_record(message).0)
        .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    (db, session.id)
}

fn ids(detail: &SessionDetail) -> Vec<&str> {
    detail
        .messages
        .iter()
        .map(|message| message.id.as_str())
        .collect()
}

fn options() -> SessionReadOptions {
    SessionReadOptions::default()
}

#[test]
fn main_scope_counts_top_level_only_but_returns_span_children() {
    let (db, session_id) = scoped_fixture();
    let detail = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(2),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    // Counting still covers top-level rows only (limit=2 -> TASK_3, FINAL),
    // but the returned window also carries the child rows physically inside
    // the page span [1007, 1011], so a historical Task card can expand on a
    // cold open without a fresh live event. The nested Task row is a child
    // row for this purpose and rides along inside the span.
    assert_eq!(
        ids(&detail),
        vec![TASK_3, CHILD_3_A, NESTED_TASK, NESTED_CHILD, FINAL_USER]
    );
    assert_eq!(detail.message_start, Some(1007));
    assert_eq!(detail.message_end, Some(1012));
    assert_eq!(detail.has_more_before, Some(true));
    assert_eq!(detail.has_more_after, Some(false));
    assert!(detail.history_context.is_empty());
    assert_eq!(detail.history_scope, Some(HistoryScope::Main));

    // Paging before the page start returns the previous counting window plus
    // its span children, with no row repeated from the tail page.
    let older = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_before: detail.message_start,
            message_limit: Some(2),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&older), vec![TASK_2, CHILD_2_A, CHILD_2_B, FOLLOW_USER]);
    assert_eq!(older.message_start, Some(1003));
    assert_eq!(older.message_end, Some(1007));
    assert_eq!(older.has_more_before, Some(true));
    assert_eq!(older.has_more_after, Some(true));
    let overlap: Vec<&str> = ids(&older)
        .into_iter()
        .filter(|id| ids(&detail).contains(id))
        .collect();
    assert!(
        overlap.is_empty(),
        "pages must not repeat rows: {overlap:?}"
    );

    // The absent-scope read keeps its exact physical semantics: the last two
    // message lines include a child row.
    let legacy = get_session_with_options(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(2),
            ..options()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&legacy), vec![NESTED_CHILD, FINAL_USER]);
    assert_eq!(legacy.history_scope, None);
    assert!(legacy.history_context.is_empty());
}

#[test]
fn delegation_scope_counts_distinct_children_and_pages_by_physical_cursor() {
    let (db, session_id) = scoped_fixture();
    let detail = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(3),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&detail), vec![CHILD_2_B, CHILD_3_A, NESTED_TASK]);
    assert_eq!(detail.message_start, Some(1005));
    assert_eq!(detail.message_end, Some(1010));
    assert_eq!(detail.has_more_before, Some(true));
    assert_eq!(detail.has_more_after, Some(false));
    assert_eq!(
        detail.history_scope,
        Some(HistoryScope::Delegation {
            id: "delegation-1".into()
        })
    );
    let context_ids: Vec<&str> = detail
        .history_context
        .iter()
        .map(|message| message.id.as_str())
        .collect();
    assert_eq!(context_ids, vec![TASK_1, TASK_2, TASK_3]);

    // The cursor is physical (messageStart), but the limit counts only the
    // selected records: the Task row at 1003 is skipped, not consumed.
    let older = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_before: detail.message_start,
            message_limit: Some(2),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&older), vec![CHILD_1_LAST, CHILD_2_A]);
    assert_eq!(older.message_start, Some(1002));
    assert_eq!(older.message_end, Some(1005));
    assert_eq!(older.has_more_before, Some(true));
    assert_eq!(older.has_more_after, Some(true));

    // The chain starts above the 1000-child boundary.
    let first = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(1),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&first), vec![NESTED_TASK]);
}

#[test]
fn delegation_history_runs_mark_each_context_call_and_its_first_selected_child() {
    let (db, session_id) = scoped_fixture();
    let detail = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(3),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    // The page is the tail window; the physical runs are chain-global, so a
    // partial window still states each run's own opening without claiming the
    // window reaches it.
    let runs: Vec<(String, String, i64, Option<i64>)> = detail
        .history_runs
        .iter()
        .map(|run| {
            (
                run.call_id.clone(),
                run.task_message_id.clone(),
                run.task_index,
                run.first_child_index,
            )
        })
        .collect();
    assert_eq!(
        runs,
        vec![
            ("call-1".into(), TASK_1.into(), 1, Some(2)),
            ("call-2".into(), TASK_2.into(), 1003, Some(1004)),
            ("call-3".into(), TASK_3.into(), 1007, Some(1008)),
        ],
        "each context Task row states its physical run opening"
    );
    // The nested Task belongs to call-1, not to this chain, so it is no run.
    assert!(!detail
        .history_runs
        .iter()
        .any(|run| run.call_id == "call-nested"));

    // The main scope and the legacy physical read have no per-run metadata.
    let main = get_session_scoped(&db, &session_id, options(), HistoryScope::Main)
        .unwrap()
        .unwrap();
    assert!(main.history_runs.is_empty());
    // An unbounded MAIN read (page=None) is not widened: child rows riding
    // inside a bounded page's physical span stay out, so the returned ids
    // are exactly the top-level counting set.
    assert_eq!(
        ids(&main),
        vec![ROOT_USER, TASK_1, TASK_2, FOLLOW_USER, TASK_3, FINAL_USER],
        "unbounded MAIN returns the pure top-level set, no span children"
    );
    assert_eq!(main.message_start, None);
    assert_eq!(main.message_end, None);
    let legacy = get_session_with_options(&db, &session_id, options())
        .unwrap()
        .unwrap();
    assert!(legacy.history_runs.is_empty());
}

#[test]
fn a_known_chain_with_no_child_rows_still_states_its_run_opening() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages = [
        user_message(ROOT_USER, "root", &timestamp(0)),
        task_message(
            TASK_1,
            "call-1",
            "delegation-1",
            "running",
            &timestamp(1),
            None,
            None,
        ),
    ];
    let records: Vec<MessageRecord> = messages
        .iter()
        .map(|message| ui_to_record(message).0)
        .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    let detail = get_session_scoped(
        &db,
        &session.id,
        options(),
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert!(detail.messages.is_empty());
    assert_eq!(detail.history_context.len(), 1);
    assert_eq!(
        detail
            .history_runs
            .iter()
            .map(|run| (run.call_id.as_str(), run.task_index, run.first_child_index))
            .collect::<Vec<_>>(),
        vec![("call-1", 1, None)],
        "an empty known chain still names its opening, with no fabricated child"
    );
}

#[test]
fn delegation_resume_resolves_by_delegation_id_or_bare_call_id() {
    let (db, session_id) = scoped_fixture();
    let by_delegation = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(50),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    let by_call = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(50),
            ..options()
        },
        HistoryScope::Delegation {
            id: "call-2".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&by_delegation), ids(&by_call));
    assert_eq!(
        by_call.history_scope,
        Some(HistoryScope::Delegation {
            id: "delegation-1".into()
        }),
        "the canonical echo is the earliest chain identity"
    );
}

#[test]
fn main_around_a_nested_target_centres_on_its_owning_root() {
    let (db, session_id) = scoped_fixture();
    let detail = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_around: Some(NESTED_CHILD.into()),
            message_limit: Some(5),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    // The page is a main-scope window centred on the top-level row that owns
    // the searched child. Counting/cursors are unchanged (top-level rows
    // ROOT, TASK_1, TASK_2, FOLLOW with span [0, 1006]), but the returned
    // window now also carries span children. The searched nested child
    // (physical 1010) lies outside this page's span [0, 1006], so it still
    // is not returned; children inside the span (CHILD_2_A at 1004) are.
    // Exact returned ids, not a filtered subsequence: counted top-level
    // [ROOT, TASK_1, TASK_2, FOLLOW] (span [0, 1006]) plus every span child
    // in physical order — call-1's 1001 children, then CHILD_2_A/B. The
    // nested rows at physical 1009/1010 and TASK_3/FINAL beyond the around
    // page are outside both sets and must stay absent.
    let mut expected: Vec<String> = vec![ROOT_USER.into(), TASK_1.into()];
    expected.extend((0..1000).map(|index| format!("child-1-{index}")));
    expected.push(CHILD_1_LAST.into());
    expected.push(TASK_2.into());
    expected.push(CHILD_2_A.into());
    expected.push(CHILD_2_B.into());
    expected.push(FOLLOW_USER.into());
    let actual: Vec<String> = ids(&detail).into_iter().map(str::to_owned).collect();
    assert_eq!(actual, expected, "around page returns span-exact rows");
    assert!(!actual.contains(&NESTED_CHILD.to_string()));
    assert_eq!(detail.message_start, Some(0));
    assert_eq!(detail.message_end, Some(1007));
    assert_eq!(detail.history_scope, Some(HistoryScope::Main));
    let parent = detail
        .navigation_parent
        .as_ref()
        .expect("owning Task")
        .clone();
    assert_eq!(parent.id, NESTED_TASK);

    // Repeated identical retries do not duplicate the page.
    let retry = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_around: Some(NESTED_CHILD.into()),
            message_limit: Some(5),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&retry), ids(&detail));
    assert_eq!(retry.message_start, detail.message_start);
    assert_eq!(retry.message_end, detail.message_end);

    let missing = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_around: Some("no-such-message".into()),
            message_limit: Some(5),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap();
    assert!(
        missing.is_none(),
        "a missing target must not fall back to a physical tail"
    );
}

#[test]
fn delegation_around_uses_the_physical_target_and_keeps_navigation_parent() {
    let (db, session_id) = scoped_fixture();
    let detail = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_around: Some(CHILD_1_LAST.into()),
            message_limit: Some(3),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&detail), vec!["child-1-999", CHILD_1_LAST, CHILD_2_A]);
    assert_eq!(
        detail
            .navigation_parent
            .as_ref()
            .map(|message| message.id.as_str()),
        Some(TASK_1)
    );
}

#[test]
fn open_main_then_read_delegation_then_paginate() {
    let (db, session_id) = scoped_fixture();
    let main = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(50),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    // Exact returned ids: counting covers all 6 top-level rows, whose span
    // is the whole physical transcript [0, 1011], so the return set is every
    // fixture row in physical order — top-level rows, call-1's 1001 children,
    // CHILD_2_A/B, CHILD_3_A, NESTED_TASK and NESTED_CHILD included.
    let mut expected: Vec<String> = vec![ROOT_USER.into(), TASK_1.into()];
    expected.extend((0..1000).map(|index| format!("child-1-{index}")));
    expected.push(CHILD_1_LAST.into());
    expected.push(TASK_2.into());
    expected.push(CHILD_2_A.into());
    expected.push(CHILD_2_B.into());
    expected.push(FOLLOW_USER.into());
    expected.push(TASK_3.into());
    expected.push(CHILD_3_A.into());
    expected.push(NESTED_TASK.into());
    expected.push(NESTED_CHILD.into());
    expected.push(FINAL_USER.into());
    let actual: Vec<String> = ids(&main).into_iter().map(str::to_owned).collect();
    assert_eq!(actual, expected, "full-span MAIN page returns every row");

    let delegation = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(5),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        ids(&delegation),
        vec![CHILD_1_LAST, CHILD_2_A, CHILD_2_B, CHILD_3_A, NESTED_TASK]
    );
    let older = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_before: delegation.message_start,
            message_limit: Some(5),
            ..options()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    let overlap: Vec<&str> = ids(&older)
        .into_iter()
        .filter(|id| ids(&delegation).contains(id))
        .collect();
    assert!(
        overlap.is_empty(),
        "physical cursor must not duplicate rows"
    );
    assert_eq!(
        ids(&older),
        vec![
            "child-1-995",
            "child-1-996",
            "child-1-997",
            "child-1-998",
            "child-1-999"
        ]
    );
}

#[test]
fn snapshots_overlay_scoped_reads_without_moving_the_transcript() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &user_message(ROOT_USER, "root", &ts),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    let path = transcript_path(db.data_dir(), &session.id).unwrap();
    let before = std::fs::read(&path).unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(
            TASK_1,
            "call-1",
            "delegation-1",
            "completed",
            &ts,
            None,
            None,
        ),
        None,
    )
    .unwrap();
    assert_eq!(
        std::fs::read(&path).unwrap(),
        before,
        "an accepted Task snapshot must not rewrite the transcript"
    );
    assert!(snapshots_file(&db, &session.id).exists());

    let full = get_session(&db, &session.id).unwrap().unwrap();
    let task = full
        .messages
        .iter()
        .find(|message| message.id == TASK_1)
        .unwrap();
    assert_eq!(
        task.tool_result.as_ref().unwrap()["details"]["status"],
        "completed"
    );

    let scoped = get_session_scoped(
        &db,
        &session.id,
        options(),
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(scoped.history_context.len(), 1);
    assert_eq!(
        scoped.history_context[0].tool_result.as_ref().unwrap()["details"]["status"],
        "completed"
    );

    // A late progress snapshot cannot reopen the settled delegation.
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    let after = get_session(&db, &session.id).unwrap().unwrap();
    let task = after
        .messages
        .iter()
        .find(|message| message.id == TASK_1)
        .unwrap();
    assert_eq!(
        task.tool_result.as_ref().unwrap()["details"]["status"],
        "completed"
    );
}

#[test]
fn navigation_parent_applies_the_settled_task_overlay() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &user_message(ROOT_USER, "root", &ts),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &child_message("nav-child", "child", &ts, "call-1"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(
            TASK_1,
            "call-1",
            "delegation-1",
            "completed",
            &ts,
            None,
            None,
        ),
        None,
    )
    .unwrap();

    // The plain bounded read is the navigation surface search uses: its
    // `navigationParent` must be the same effective Task row as the page.
    let detail = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_around: Some("nav-child".into()),
            message_limit: Some(5),
            ..options()
        },
    )
    .unwrap()
    .unwrap();
    let parent = detail.navigation_parent.expect("owning Task");
    assert_eq!(parent.id, TASK_1);
    assert_eq!(
        parent.tool_result.as_ref().unwrap()["details"]["status"],
        "completed",
        "the navigation parent must apply the accepted Task snapshot"
    );
}

#[test]
fn a_full_session_read_keeps_the_completed_report_whole() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    let launch = task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None);
    append_message(&db, &session.id, &launch, None).unwrap();

    // The settled report is what the parent reads back from the delegate; a
    // durable Task row must not lose it to a display cap.
    let report = "r".repeat(300_000);
    let mut settled = task_message(
        TASK_1,
        "call-1",
        "delegation-1",
        "completed",
        &ts,
        None,
        None,
    );
    settled.tool_result = Some(json!({
        "details": {"delegationId": "delegation-1", "status": "completed", "result": report}
    }));
    settled.content = report.clone();
    append_message(&db, &session.id, &settled, None).unwrap();

    let full = get_session(&db, &session.id).unwrap().unwrap();
    let task = full
        .messages
        .iter()
        .find(|message| message.id == TASK_1)
        .unwrap();
    assert_eq!(
        task.tool_result.as_ref().unwrap()["details"]["result"]
            .as_str()
            .unwrap()
            .len(),
        300_000,
        "the accepted snapshot must be stored and read without a display cap"
    );

    let preview = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            content_limit: Some(64),
            ..options()
        },
    )
    .unwrap()
    .unwrap();
    let task = preview
        .messages
        .iter()
        .find(|message| message.id == TASK_1)
        .unwrap();
    assert!(
        task.tool_result.as_ref().unwrap()["details"]["result"]
            .as_str()
            .unwrap()
            .len()
            < 300_000,
        "a caller-supplied content limit still previews"
    );
}

fn snapshots_file(db: &Database, session_id: &str) -> std::path::PathBuf {
    transcript_path(db.data_dir(), session_id)
        .unwrap()
        .with_extension("snapshots.jsonl")
}

const MID_USER: &str = "mid-user";

/// Append a settled `Task` row whose report and checkpoint the parent reads back.
fn settle(
    db: &Database,
    session_id: &str,
    id: &str,
    call_id: &str,
    delegation_id: &str,
    report: &str,
    ts: &str,
) {
    let mut settled = task_message(id, call_id, delegation_id, "completed", ts, None, None);
    settled.content = report.to_string();
    settled.tool_result = Some(json!({
        "details": {
            "delegationId": delegation_id,
            "status": "completed",
            "result": report,
            "handoffCheckpoint": {"generation": 1, "summary": "context replaced"},
        }
    }));
    append_message(db, session_id, &settled, None).unwrap();
}

fn find_task<'a>(detail: &'a SessionDetail, id: &str) -> &'a UiMessage {
    detail
        .messages
        .iter()
        .find(|message| message.id == id)
        .unwrap_or_else(|| panic!("{id} must be in the read result"))
}

fn task_details(task: &UiMessage) -> &Value {
    &task
        .tool_result
        .as_ref()
        .expect("Task row carries a result")["details"]
}

#[test]
fn an_unrelated_edit_preserves_the_settled_report_and_checkpoint() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &user_message("u-before", "before", &ts),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_message("u-after", "after", &ts),
        None,
    )
    .unwrap();
    let report = "r".repeat(300_000);
    settle(
        &db,
        &session.id,
        TASK_1,
        "call-1",
        "delegation-1",
        &report,
        &ts,
    );
    assert!(snapshots_file(&db, &session.id).exists());

    // The caller's copy of the Task row still says `running`: it was read
    // before the settlement landed. That row is the original launch row, so the
    // rewrite has to materialize the accepted overlay into the transcript
    // instead of discarding the only authoritative copy of the report.
    let stale = vec![
        user_message("u-before", "edited before", &ts),
        task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        user_message("u-after", "edited after", &ts),
    ];
    replace_messages(&db, &session.id, &stale).unwrap();

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    let task = find_task(&detail, TASK_1);
    let details = task_details(task);
    assert_eq!(details["status"], "completed");
    assert_eq!(
        details["result"].as_str().unwrap().len(),
        300_000,
        "the settled report must survive an unrelated edit byte complete"
    );
    assert_eq!(details["handoffCheckpoint"]["generation"], 1);
    let before = detail
        .messages
        .iter()
        .find(|message| message.id == "u-before")
        .unwrap();
    assert_eq!(before.content, "edited before");
    let after = detail
        .messages
        .iter()
        .find(|message| message.id == "u-after")
        .unwrap();
    assert_eq!(after.content, "edited after");

    let raw =
        std::fs::read_to_string(transcript_path(db.data_dir(), &session.id).unwrap()).unwrap();
    assert!(
        !raw.contains("\"status\":\"running\""),
        "no phantom running Task row may be left behind"
    );
    assert!(
        !snapshots_file(&db, &session.id).exists(),
        "the folded entry must be pruned once the row carries it"
    );

    // A retry that carries the effective rows is a no-op on the same content.
    let retry = detail.messages.clone();
    replace_messages(&db, &session.id, &retry).unwrap();
    let again = get_session(&db, &session.id).unwrap().unwrap();
    let task = find_task(&again, TASK_1);
    assert_eq!(task_details(task)["status"], "completed");
    assert_eq!(
        task_details(task)["result"].as_str().unwrap().len(),
        300_000
    );
    assert!(!snapshots_file(&db, &session.id).exists());
}

#[test]
fn truncate_keeps_a_retained_task_and_drops_a_removed_one() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &user_message(ROOT_USER, "root", &ts),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &child_message(CHILD_2_A, "child a", &timestamp(1), "call-1"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_message(MID_USER, "mid", &timestamp(2)),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(
            TASK_2,
            "call-2",
            "delegation-2",
            "running",
            &timestamp(3),
            None,
            None,
        ),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &child_message(CHILD_2_B, "child b", &timestamp(3), "call-2"),
        None,
    )
    .unwrap();
    settle(
        &db,
        &session.id,
        TASK_1,
        "call-1",
        "delegation-1",
        &"a".repeat(300_000),
        &ts,
    );
    settle(
        &db,
        &session.id,
        TASK_2,
        "call-2",
        "delegation-2",
        &"b".repeat(4_096),
        &timestamp(3),
    );

    truncate_from(&db, &session.id, Some(MID_USER), None).unwrap();

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    let kept = find_task(&detail, TASK_1);
    let details = task_details(kept);
    assert_eq!(details["status"], "completed");
    assert_eq!(
        details["result"].as_str().unwrap().len(),
        300_000,
        "the retained Task keeps its own settled report"
    );
    assert_eq!(details["handoffCheckpoint"]["generation"], 1);
    assert!(
        !detail.messages.iter().any(|message| message.id == TASK_2),
        "the truncated tail's Task row is gone"
    );
    let raw =
        std::fs::read_to_string(transcript_path(db.data_dir(), &session.id).unwrap()).unwrap();
    assert!(!raw.contains("\"status\":\"running\""));

    // The truncated Task's entry cannot be judged by this rewrite, so it stays
    // for the revision copy that can bring the same call back.
    let sidecar = std::fs::read_to_string(snapshots_file(&db, &session.id)).unwrap();
    assert_eq!(sidecar.lines().count(), 1);
    assert!(sidecar.contains("call-2"));
}

#[test]
fn fork_carries_the_effective_task_report() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &user_message(ROOT_USER, "root", &ts),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    settle(
        &db,
        &session.id,
        TASK_1,
        "call-1",
        "delegation-1",
        &"r".repeat(300_000),
        &ts,
    );

    let result = fork_session_through(&db, &session.id, Some("fork"), None).unwrap();
    let ForkSessionResult::Created(forked) = result else {
        panic!("the fork must be created");
    };
    let fork_id = forked.summary.id.clone();
    let task = forked
        .messages
        .iter()
        .find(|message| message.tool_name.as_deref() == Some("Task"))
        .expect("the fork carries the Task row");
    let details = task_details(task);
    assert_eq!(details["status"], "completed");
    assert_eq!(
        details["result"].as_str().unwrap().len(),
        300_000,
        "a fork must carry the effective report, not the launch row"
    );
    assert_eq!(details["handoffCheckpoint"]["generation"], 1);
    let mut read = crate::transcripts::read_transcript(db.data_dir(), &fork_id).unwrap();
    transcripts::snapshots::overlay(db.data_dir(), &fork_id, &mut read).unwrap();
    let record = read
        .iter()
        .find(|record| record.tool_name.as_deref() == Some("Task"))
        .expect("the fork transcript carries the Task row");
    assert_eq!(
        record.blocks[0]["result"]["details"]["result"]
            .as_str()
            .unwrap()
            .len(),
        300_000
    );
    assert!(
        !snapshots_file(&db, &fork_id).exists(),
        "the fork must not depend on a sidecar it does not own"
    );
}

#[test]
fn a_full_session_read_recovers_the_report_for_the_taskwait_catalog() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();
    settle(
        &db,
        &session.id,
        TASK_1,
        "call-1",
        "delegation-1",
        &"r".repeat(300_000),
        &ts,
    );

    // A recovered TaskWait catalog reads the full session through a process
    // that never saw the snapshot appended.
    crate::transcripts::snapshots::reset_cache_for_tests();
    let full = get_session(&db, &session.id).unwrap().unwrap();
    let task = find_task(&full, TASK_1);
    let details = task_details(task);
    assert_eq!(details["status"], "completed");
    assert_eq!(details["result"].as_str().unwrap().len(), 300_000);
    assert_eq!(details["handoffCheckpoint"]["generation"], 1);

    let unbounded = get_session_with_options(&db, &session.id, options())
        .unwrap()
        .unwrap();
    let task = find_task(&unbounded, TASK_1);
    let details = task_details(task);
    assert_eq!(details["status"], "completed");
    assert_eq!(details["result"].as_str().unwrap().len(), 300_000);
    assert_eq!(details["handoffCheckpoint"]["generation"], 1);
}

#[test]
fn a_revision_switch_does_not_resurrect_another_branchs_overlay() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    let root = user_message(ROOT_USER, "root", &ts);
    let task_a = task_message(
        TASK_1,
        "call-1",
        "delegation-1",
        "running",
        &timestamp(1),
        None,
        None,
    );
    let child_a = child_message(CHILD_2_A, "child a", &timestamp(1), "call-1");
    let branch_a = vec![root.clone(), task_a.clone(), child_a.clone()];
    for message in &branch_a {
        append_message(&db, &session.id, message, None).unwrap();
    }
    settle(
        &db,
        &session.id,
        TASK_1,
        "call-1",
        "delegation-1",
        &"a".repeat(1_024),
        &timestamp(1),
    );
    save_message_revision(&db, &session.id, ROOT_USER, &branch_a, true).unwrap();

    // A second branch replaces the live transcript; its Task settles too. The
    // root carries the pager stamp naming revision 2, which is how a live
    // branch tells the archive which variant it is.
    let mut root_b = root.clone();
    root_b.revision_root_id = Some(ROOT_USER.into());
    root_b.revision_count = Some(2);
    root_b.active_revision = Some(2);
    let task_b = task_message(
        TASK_2,
        "call-2",
        "delegation-2",
        "running",
        &timestamp(2),
        None,
        None,
    );
    let child_b = child_message(CHILD_2_B, "child b", &timestamp(2), "call-2");
    replace_messages(
        &db,
        &session.id,
        &[root_b.clone(), task_b.clone(), child_b.clone()],
    )
    .unwrap();
    settle(
        &db,
        &session.id,
        TASK_2,
        "call-2",
        "delegation-2",
        &"b".repeat(2_048),
        &timestamp(2),
    );

    activate_message_revision(&db, &session.id, ROOT_USER, 1, std::slice::from_ref(&root)).unwrap();

    let restored = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(ids(&restored), vec![ROOT_USER, TASK_1, CHILD_2_A]);
    let task = find_task(&restored, TASK_1);
    let details = task_details(task);
    assert_eq!(details["status"], "completed");
    assert_eq!(
        details["result"].as_str().unwrap(),
        "a".repeat(1_024),
        "the restored branch must show its own settled report"
    );

    let again = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(ids(&again), ids(&restored));
    let task = find_task(&again, TASK_1);
    assert_eq!(
        task_details(task)["result"].as_str().unwrap(),
        "a".repeat(1_024)
    );
}

#[test]
fn a_delegation_scope_without_a_known_chain_reports_no_session() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let ts = timestamp(0);
    append_message(
        &db,
        &session.id,
        &user_message(ROOT_USER, "root", &ts),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &task_message(TASK_1, "call-1", "delegation-1", "running", &ts, None, None),
        None,
    )
    .unwrap();

    // A chain whose Task row exists but has produced no child rows yet is a
    // valid, available scope: an empty page with the root Task as context.
    let known = get_session_scoped(
        &db,
        &session.id,
        options(),
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .expect("a known chain is available even with no children");
    assert!(known.messages.is_empty());
    assert_eq!(known.history_context.len(), 1);
    assert_eq!(known.history_context[0].id, TASK_1);
    assert_eq!(
        known.history_scope,
        Some(HistoryScope::Delegation {
            id: "delegation-1".into()
        })
    );

    // Entering by the bare call id names the same chain.
    let by_call = get_session_scoped(
        &db,
        &session.id,
        options(),
        HistoryScope::Delegation {
            id: "call-1".into(),
        },
    )
    .unwrap()
    .expect("a chain resolves by its call id too");
    assert!(by_call.messages.is_empty());
    assert_eq!(by_call.history_context.len(), 1);
    assert_eq!(
        by_call.history_scope,
        Some(HistoryScope::Delegation {
            id: "delegation-1".into()
        })
    );

    // An id that names no Task call at all is an unavailable session, which is
    // distinct from a valid chain that simply has no child rows yet.
    for unknown in ["no-such-delegation", "call-9", "delegation-9"] {
        assert!(
            get_session_scoped(
                &db,
                &session.id,
                options(),
                HistoryScope::Delegation { id: unknown.into() },
            )
            .unwrap()
            .is_none(),
            "{unknown} names no chain and must not read as an empty chain"
        );
    }
}

fn checkpoint(
    id: &str,
    through: &str,
    strategy: Option<&str>,
) -> crate::transcripts::CompactionRecord {
    crate::transcripts::CompactionRecord {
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
        usage: Some(json!({ "input": 100, "output": 20 })),
        retained_tail: None,
        details: strategy.map(|strategy| json!({ "strategy": strategy })),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: timestamp(8),
    }
}

/// Opening a session is a windowed main-scope read. A rebuild files its
/// checkpoint once the turn's last record is written, so the newest checkpoint
/// has no message after it. It still has to reach that read: its summary,
/// usage and undo state are what the session shows, and nothing else in the
/// returned detail carries them.
#[test]
fn main_scope_tail_window_returns_the_checkpoint_filed_after_the_last_message() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let records: Vec<MessageRecord> = [
        user_message(ROOT_USER, "root", &timestamp(0)),
        user_message(FOLLOW_USER, "follow", &timestamp(1)),
    ]
    .iter()
    .map(|message| ui_to_record(message).0)
    .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    append_compaction(
        &db,
        &session.id,
        &sourced_checkpoint_for_test(
            &db,
            &session.id,
            checkpoint("compact-tail", FOLLOW_USER, None),
        ),
    )
    .unwrap();

    let detail = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(100),
            content_limit: Some(64 * 1024),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&detail), [ROOT_USER, FOLLOW_USER]);
    assert_eq!(
        detail
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["compact-tail"],
        "the windowed read must carry the checkpoint filed after the last message"
    );
    assert_eq!(
        detail.compaction.map(|record| record.id),
        Some("compact-tail".to_string()),
        "the active checkpoint is the one the session is reading now"
    );
}

/// A rebuild and its undo are two checkpoints appended after the same last
/// message. The tail read keeps the whole chain in append order, so the active
/// checkpoint is the restore and the rebuild no longer reads as in force.
#[test]
fn main_scope_tail_window_keeps_the_newest_checkpoint_chain_in_append_order() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let records: Vec<MessageRecord> = [
        user_message(ROOT_USER, "root", &timestamp(0)),
        user_message(FOLLOW_USER, "follow", &timestamp(1)),
    ]
    .iter()
    .map(|message| ui_to_record(message).0)
    .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    for (id, strategy) in [("rebuild", "task_flow"), ("restore", "context_restore")] {
        // Sourced filings chained in order; the tail read assertions are
        // about placement/order, not the legacy source-less shape.
        append_compaction(
            &db,
            &session.id,
            &sourced_checkpoint_for_test(
                &db,
                &session.id,
                checkpoint(id, FOLLOW_USER, Some(strategy)),
            ),
        )
        .unwrap();
    }

    let detail = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(100),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        detail
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["rebuild", "restore"],
        "the chain keeps its append order"
    );
    let active = detail.compaction.expect("the newest checkpoint is active");
    assert_eq!(active.id, "restore");
    assert_eq!(
        active
            .details
            .as_ref()
            .and_then(|details| details.get("strategy"))
            .and_then(Value::as_str),
        Some("context_restore"),
        "the undo must read as in force, so no rebuild resurrects its undo button"
    );
    assert!(
        active.usage.is_some(),
        "the restored usage travels with the active checkpoint"
    );
}

/// An older page keeps the partition it had: a checkpoint after its last
/// selected row belongs to the next page, where it is the divider in force. The
/// tail page carries that divider plus the checkpoint filed after the tail.
#[test]
fn an_older_main_page_does_not_carry_the_checkpoint_filed_after_the_tail() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let page: Vec<UiMessage> = [
        user_message(ROOT_USER, "root", &timestamp(0)),
        user_message(FOLLOW_USER, "follow", &timestamp(1)),
    ]
    .into_iter()
    .chain([user_message(FINAL_USER, "final", &timestamp(2))])
    .collect();
    let records: Vec<MessageRecord> = page.iter().map(|message| ui_to_record(message).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    append_compaction(
        &db,
        &session.id,
        &sourced_checkpoint_for_test(
            &db,
            &session.id,
            checkpoint("compact-tail", FINAL_USER, None),
        ),
    )
    .unwrap();

    // The last two top-level rows page carries the divider filed after the tail.
    let tail = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(2),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        tail.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["compact-tail"]
    );

    // Stepping before that page leaves the later checkpoint to it.
    let older = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_before: tail.message_start,
            message_limit: Some(2),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(older.has_more_after, Some(true));
    assert!(
        older.compactions.is_empty(),
        "an older page must not pick up the checkpoint filed after the tail: {:?}",
        older
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>()
    );
    assert!(older.compaction.is_none());
}

/// A source-bearing divider is placed by the boundary it names in a scoped page
/// too, and the page resolves it against the whole durable chain: the newest
/// record went stale against a provisional row that later settled in place, so
/// the valid record it superseded is the one in force at the page.
#[test]
fn a_scoped_page_exposes_the_valid_divider_a_stale_newest_hid() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let rows: Vec<MessageRecord> = [
        user_message("u1", "one", &timestamp(0)),
        user_message("u2", "two", &timestamp(1)),
    ]
    .iter()
    .map(|message| ui_to_record(message).0)
    .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &rows,
        &[],
    )
    .unwrap();
    let live = TranscriptPreimage::read(&db, &session.id)
        .unwrap()
        .live_records(&db, &session.id)
        .unwrap();
    let mut valid = checkpoint("valid", "u2", None);
    valid.source = Some(crate::transcripts::CompactionSource {
        through_message_id: "u2".into(),
        prefix_digest: crate::transcripts::prefix_digest(&live, "u2")
            .unwrap()
            .unwrap(),
        base_checkpoint_id: None,
    });
    append_compaction(&db, &session.id, &valid).unwrap();

    let mut streaming = user_message("a3", "provisional", &timestamp(2));
    streaming.role = "assistant".into();
    streaming.status = Some("streaming".into());
    append_message(&db, &session.id, &streaming, None).unwrap();
    let live = TranscriptPreimage::read(&db, &session.id)
        .unwrap()
        .live_records(&db, &session.id)
        .unwrap();
    let mut stale = checkpoint("stale", "a3", None);
    stale.source = Some(crate::transcripts::CompactionSource {
        through_message_id: "a3".into(),
        prefix_digest: crate::transcripts::prefix_digest(&live, "a3")
            .unwrap()
            .unwrap(),
        base_checkpoint_id: Some("valid".into()),
    });
    append_compaction(&db, &session.id, &stale).unwrap();

    append_message(
        &db,
        &session.id,
        &user_message("u4", "four", &timestamp(4)),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_message("u5", "five", &timestamp(5)),
        None,
    )
    .unwrap();
    // Same id, same position, another body: the settle keeps the row order.
    let mut settled = user_message("a3", "settled reply", &timestamp(2));
    settled.role = "assistant".into();
    settled.status = Some("complete".into());
    append_message(&db, &session.id, &settled, None).unwrap();

    let page = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_before: Some(5),
            message_limit: Some(2),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&page), ["u4", "u5"]);
    assert_eq!(
        page.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["valid"],
        "the stale newest record must expose the valid one it superseded"
    );
    assert_eq!(
        page.compaction.map(|record| record.id),
        Some("valid".into())
    );
}
/// A bounded MAIN page widened with span children must keep the divider
/// partition the counting (top-level) page had: the checkpoint filed after
/// the first counting row is inside the page (`window_compaction_offsets`
/// selects on counting edges), and bounded_window_compactions places it by
/// its named row within page_span(read.messages) — whose edges are still the
/// counting rows because the span ends are counted rows. An older page
/// stepping before the counting edge must not gain it.
#[test]
fn a_widened_main_page_keeps_its_counting_checkpoint_divider() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages: Vec<UiMessage> = vec![
        user_message("u1", "one", &timestamp(0)),
        task_message(
            "task-a",
            "call-a",
            "delegation-a",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        child_message("child-a", "child a", &timestamp(2), "call-a"),
        child_message("child-b", "child b", &timestamp(3), "call-a"),
        user_message("u2", "two", &timestamp(4)),
        user_message("u3", "three", &timestamp(5)),
    ];
    let records: Vec<MessageRecord> = messages
        .iter()
        .map(|message| ui_to_record(message).0)
        .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    // Checkpoint filed after the Task row: inside the tail page whose
    // counting rows are [task-a, u2, u3]; limit=3 counting rows are
    // [task-a, u2, u3], widened return adds child-a/child-b. The checkpoint
    // carries a source + prefix digest (as in the valid/stale fixture
    // above) so `bounded_window_compactions` really re-places it by its
    // named row inside the page span instead of passing `carried` through.
    let live = TranscriptPreimage::read(&db, &session.id)
        .unwrap()
        .live_records(&db, &session.id)
        .unwrap();
    let mut mid = checkpoint("compact-mid", "task-a", None);
    mid.source = Some(crate::transcripts::CompactionSource {
        through_message_id: "task-a".into(),
        prefix_digest: crate::transcripts::prefix_digest(&live, "task-a")
            .unwrap()
            .unwrap(),
        base_checkpoint_id: None,
    });
    append_compaction(&db, &session.id, &mid).unwrap();

    let page = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(3),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        ids(&page),
        vec!["task-a", "child-a", "child-b", "u2", "u3"],
        "widened ids: counting tail plus span children"
    );
    assert_eq!(page.message_start, Some(1));
    assert_eq!(page.message_end, Some(6));
    assert_eq!(
        page.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["compact-mid"],
        "the divider inside the counting page survives widening"
    );
    assert_eq!(
        page.compaction.map(|record| record.id),
        Some("compact-mid".to_string())
    );

    let older = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_before: page.message_start,
            message_limit: Some(3),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&older), vec!["u1"]);
    assert!(
        older.compactions.is_empty(),
        "an older page before the counting edge gains no divider: {:?}",
        older
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>()
    );
    assert!(older.compaction.is_none());
}

/// Shape coverage for the accepted payload amplification: a bounded MAIN
/// page with a 100-row counting budget whose span carries 350 child rows
/// must return every span child in physical order. This pins the form
/// (counting page width 100 << physical span 452), not any performance
/// bound; there is deliberately no row-count cap to assert against.
#[test]
fn a_wide_span_main_page_returns_every_span_child_in_order() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Physical layout: 50 head users (0..49), one Task (50), 350 children
    // (51..400), then 50 tail users (401..450). Top-level total = 101, so
    // limit=100 drops exactly the first head row; the counted span [1, 450]
    // still contains the Task and all 350 children.
    let mut messages: Vec<UiMessage> = (0..50)
        .map(|index| user_message(&format!("head-{index}"), "head", &timestamp(index % 60)))
        .collect();
    messages.push(task_message(
        "task-wide",
        "call-wide",
        "delegation-wide",
        "completed",
        &timestamp(50),
        None,
        None,
    ));
    messages.extend((0..350).map(|index| {
        child_message(
            &format!("wide-child-{index}"),
            "wide child",
            &timestamp(index % 60),
            "call-wide",
        )
    }));
    messages.extend(
        (0..50).map(|index| user_message(&format!("tail-{index}"), "tail", &timestamp(index % 60))),
    );
    let records: Vec<MessageRecord> = messages
        .iter()
        .map(|message| ui_to_record(message).0)
        .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();

    let page = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(100),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(page.message_start, Some(1));
    assert_eq!(page.message_end, Some(451));
    assert_eq!(page.has_more_before, Some(true));
    let mut expected: Vec<String> = (1..50).map(|index| format!("head-{index}")).collect();
    expected.push("task-wide".into());
    expected.extend((0..350).map(|index| format!("wide-child-{index}")));
    expected.extend((0..50).map(|index| format!("tail-{index}")));
    let actual: Vec<String> = ids(&page).into_iter().map(str::to_owned).collect();
    assert_eq!(actual.len(), 450, "100 counted rows + 350 span children");
    assert_eq!(actual, expected, "wide span returns complete and in order");
}

/// The opt-in child payload projection: only direct children of an
/// unambiguous returned top-level Task delegation row lose their display
/// payloads, and only the payload fields. Facts the renderer still needs
/// (ids, parents, timestamps, agent name, usage, errors, tool flags)
/// survive byte-identical; every guarded shape keeps the full row.
#[test]
fn redact_child_payloads_only_direct_children_of_unambiguous_task_rows() {
    let mut messages = vec![
        user_message("top-user", "root prompt", &timestamp(0)),
        task_message(
            "task-1-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        // Ordinary assistant child: content + thinking redacted, the
        // surrounding facts (agent, usage incl. its accounting identity,
        // error, timestamps, parent) untouched.
        ui(json!({
            "id": "child-assistant", "role": "assistant",
            "content": "child answer", "thinking": "child reasoning",
            "createdAt": timestamp(2), "parentToolCallId": "call-1",
            "agentName": "worker",
            "usage": {"inputTokens": 11, "outputTokens": 7, "totalTokens": 18,
                      "operationId": "op-1"},
            "error": {"message": "boom"},
        })),
        // Whitespace-only payloads still redact, with false facts.
        ui(json!({
            "id": "child-whitespace", "role": "assistant",
            "content": "  ", "thinking": " \n ",
            "createdAt": timestamp(3), "parentToolCallId": "call-1",
        })),
        // Ordinary tool child: args/result/text withheld, flags kept.
        ui(json!({
            "id": "child-tool", "role": "tool", "content": "read ok",
            "createdAt": timestamp(4), "parentToolCallId": "call-1",
            "toolName": "Read", "toolCallId": "child-call-1",
            "toolArgs": {"path": "src/main.rs"},
            "toolResult": {"content": "file body"},
            "toolStatus": "success", "isError": true,
            "toolDurationMs": 42,
            "toolCompletedAt": "2026-10-11T00:00:04.000Z",
        })),
        // No payload to withhold: no marker.
        ui(json!({
            "id": "child-empty", "role": "assistant", "content": "",
            "createdAt": timestamp(5), "parentToolCallId": "call-1",
        })),
        // Unknown role: untouched.
        ui(json!({
            "id": "child-user", "role": "user", "content": "steering",
            "createdAt": timestamp(6), "parentToolCallId": "call-1",
        })),
        // Nested-parent shape: untouched.
        ui(json!({
            "id": "child-nested", "role": "assistant", "content": "deep",
            "createdAt": timestamp(7), "parentToolCallId": "call-1",
            "nestedParentToolCallId": "call-nested",
        })),
        // Still streaming: untouched.
        ui(json!({
            "id": "child-streaming", "role": "assistant", "content": "partial",
            "createdAt": timestamp(8), "parentToolCallId": "call-1",
            "status": "streaming",
        })),
        // Attachment payload beyond text: untouched.
        ui(json!({
            "id": "child-attachment", "role": "assistant", "content": "with file",
            "createdAt": timestamp(9), "parentToolCallId": "call-1",
            "attachments": [{"kind": "image", "name": "a.png", "ref": "pasted/a.png"}],
        })),
        // A nested Task child is structural, and so is its own child
        // (whose parent is not a top-level row).
        task_message(
            "nested-task-msg",
            "call-nested",
            "delegation-nested",
            "running",
            &timestamp(10),
            None,
            Some("call-1"),
        ),
        child_message(
            "nested-child",
            "nested child",
            &timestamp(11),
            "call-nested",
        ),
        // An ordinary tool child that owns a returned row is
        // independently relevant and keeps its payload.
        ui(json!({
            "id": "child-owner", "role": "tool", "content": "owner",
            "createdAt": timestamp(12), "parentToolCallId": "call-1",
            "toolName": "Read", "toolCallId": "owner-call",
            "toolResult": {"content": "owner body"},
        })),
        ui(json!({
            "id": "owner-child", "role": "assistant", "content": "inline",
            "createdAt": timestamp(13), "parentToolCallId": "owner-call",
        })),
        // A Task row without a delegation identity starts no qualified
        // run, so its children keep their payloads.
        ui(json!({
            "id": "task-plain-msg", "role": "tool", "content": "",
            "createdAt": timestamp(14),
            "toolName": "Task", "toolCallId": "call-plain",
            "toolResult": {"details": {"status": "running"}},
        })),
        child_message("plain-child", "plain child", &timestamp(15), "call-plain"),
        // Two top-level Task rows sharing one call id are ambiguous.
        task_message(
            "task-dup-a",
            "call-dup",
            "delegation-dup-a",
            "completed",
            &timestamp(16),
            None,
            None,
        ),
        task_message(
            "task-dup-b",
            "call-dup",
            "delegation-dup-b",
            "completed",
            &timestamp(17),
            None,
            None,
        ),
        child_message("dup-child", "dup child", &timestamp(18), "call-dup"),
        // Aliased delegation-start children with NO descendants on the
        // page: the renderer's bare-name rule recognises `functions.Task`
        // and bare `subagent` as starts, and their result details carry
        // the nested delegation identity — both stay fully intact.
        ui(json!({
            "id": "child-alias-task", "role": "tool", "content": "running",
            "createdAt": timestamp(20), "parentToolCallId": "call-1",
            "toolName": "functions.Task", "toolCallId": "call-alias",
            "toolResult": {"details": {
                "delegationId": "delegation-alias", "status": "running",
                "result": "nested report"
            }},
        })),
        ui(json!({
            "id": "child-alias-subagent", "role": "tool", "content": "running",
            "createdAt": timestamp(21), "parentToolCallId": "call-1",
            "toolName": "subagent", "toolCallId": "call-subalias",
            "toolResult": {"details": {
                "delegationId": "delegation-subalias", "status": "running"
            }},
        })),
        // Ordinary-looking tool name, but its result carries a structured
        // delegation identity: structural, kept whole.
        ui(json!({
            "id": "child-structured", "role": "tool", "content": "delegated",
            "createdAt": timestamp(22), "parentToolCallId": "call-1",
            "toolName": "Read", "toolCallId": "call-structured",
            "toolResult": {"details": {"delegationId": "delegation-structured"},
                           "content": "body"},
        })),
        // A merely namespaced ordinary tool still redacts: only the bare
        // task/subagent names and structured identities are preserved.
        ui(json!({
            "id": "child-ns-read", "role": "tool", "content": "read ok",
            "createdAt": timestamp(23), "parentToolCallId": "call-1",
            "toolName": "functions.Read", "toolCallId": "call-ns-read",
            "toolArgs": {"path": "src/lib.rs"},
            "toolResult": {"content": "file body"},
        })),
        user_message("tail-user", "tail", &timestamp(19)),
    ];
    let ids_before: Vec<String> = messages.iter().map(|m| m.id.clone()).collect();
    let task_before = serde_json::to_value(&messages[1]).unwrap();
    let usage_before = messages[2].usage.clone();
    let error_before = messages[2].error.clone();

    redact_child_payloads(&mut messages);

    let ids_after: Vec<String> = messages.iter().map(|m| m.id.clone()).collect();
    assert_eq!(ids_after, ids_before, "row order and count are preserved");
    let by_id = |id: &str| messages.iter().find(|m| m.id == id).unwrap();

    let assistant = by_id("child-assistant");
    assert_eq!(assistant.content, "");
    assert_eq!(assistant.thinking, None);
    assert_eq!(
        assistant.child_payload_summary,
        Some(ChildPayloadSummary {
            has_content: true,
            has_thinking: true,
        })
    );
    assert_eq!(assistant.agent_name.as_deref(), Some("worker"));
    assert_eq!(
        serde_json::to_value(&assistant.usage).unwrap(),
        serde_json::to_value(&usage_before).unwrap()
    );
    assert_eq!(
        assistant.usage.as_ref().unwrap().accounting["operationId"],
        json!("op-1"),
        "usage operation identities survive redaction"
    );
    assert_eq!(assistant.error, error_before);
    assert_eq!(assistant.parent_tool_call_id.as_deref(), Some("call-1"));
    assert_eq!(assistant.created_at, timestamp(2));

    let whitespace = by_id("child-whitespace");
    assert_eq!(whitespace.content, "");
    assert_eq!(
        whitespace.child_payload_summary,
        Some(ChildPayloadSummary {
            has_content: false,
            has_thinking: false,
        })
    );

    let tool = by_id("child-tool");
    assert_eq!(tool.content, "");
    assert_eq!(tool.tool_args, None);
    assert_eq!(tool.tool_result, None);
    assert_eq!(
        tool.child_payload_summary,
        Some(ChildPayloadSummary {
            has_content: true,
            has_thinking: false,
        })
    );
    assert_eq!(tool.tool_name.as_deref(), Some("Read"));
    assert_eq!(tool.tool_call_id.as_deref(), Some("child-call-1"));
    assert_eq!(tool.tool_status.as_deref(), Some("success"));
    assert_eq!(tool.is_error, Some(true));
    assert_eq!(tool.tool_duration_ms, Some(42));
    assert_eq!(
        tool.tool_completed_at.as_deref(),
        Some("2026-10-11T00:00:04.000Z")
    );

    for untouched in [
        "top-user",
        "task-1-msg",
        "child-empty",
        "child-user",
        "child-nested",
        "child-streaming",
        "child-attachment",
        "nested-task-msg",
        "nested-child",
        "child-owner",
        "owner-child",
        "task-plain-msg",
        "plain-child",
        "task-dup-a",
        "task-dup-b",
        "dup-child",
        "child-alias-task",
        "child-alias-subagent",
        "child-structured",
        "tail-user",
    ] {
        assert!(
            by_id(untouched).child_payload_summary.is_none(),
            "{untouched} keeps the full legacy shape"
        );
    }
    assert_eq!(by_id("child-user").content, "steering");
    assert_eq!(by_id("child-owner").content, "owner");
    assert_eq!(
        by_id("child-owner").tool_result,
        Some(json!({"content": "owner body"}))
    );
    assert_eq!(by_id("dup-child").content, "dup child");
    // Aliased starts keep their nested delegation details byte-for-byte.
    let alias = by_id("child-alias-task");
    assert_eq!(alias.content, "running");
    assert_eq!(
        alias.tool_result,
        Some(json!({"details": {
            "delegationId": "delegation-alias", "status": "running",
            "result": "nested report"
        }}))
    );
    assert_eq!(
        alias.tool_result.as_ref().unwrap()["details"]["delegationId"],
        json!("delegation-alias")
    );
    let bare_subagent = by_id("child-alias-subagent");
    assert_eq!(bare_subagent.content, "running");
    assert_eq!(
        bare_subagent.tool_result.as_ref().unwrap()["details"]["delegationId"],
        json!("delegation-subalias")
    );
    let structured = by_id("child-structured");
    assert_eq!(structured.content, "delegated");
    assert_eq!(
        structured.tool_result,
        Some(json!({"details": {"delegationId": "delegation-structured"},
                     "content": "body"}))
    );
    // Namespacing alone does not preserve an ordinary tool.
    let ns_read = by_id("child-ns-read");
    assert_eq!(ns_read.content, "");
    assert_eq!(ns_read.tool_args, None);
    assert_eq!(ns_read.tool_result, None);
    assert_eq!(
        ns_read.child_payload_summary,
        Some(ChildPayloadSummary {
            has_content: true,
            has_thinking: false,
        })
    );
    assert_eq!(
        serde_json::to_value(by_id("task-1-msg")).unwrap(),
        task_before,
        "the Task row itself is byte-identical"
    );
}

/// The marker is additive wire shape only: an unmarked row serializes
/// exactly as the legacy shape (no `childPayloadSummary` key), and a
/// marked row carries precisely `{hasContent, hasThinking}`.
#[test]
fn child_payload_summary_wire_shape_is_additive_only() {
    let plain = user_message("plain", "hello", &timestamp(0));
    let wire = serde_json::to_string(&plain).unwrap();
    assert!(
        !wire.contains("childPayloadSummary"),
        "legacy rows carry no marker: {wire}"
    );
    // Legacy input without the field still parses, and an explicit
    // summary parses back for the writer-side rejection guard.
    let parsed: UiMessage = serde_json::from_value(json!({
        "id": "legacy", "role": "assistant", "content": "x",
        "createdAt": timestamp(1),
    }))
    .unwrap();
    assert_eq!(parsed.child_payload_summary, None);

    let mut messages = vec![
        task_message(
            "task-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(2),
            None,
            None,
        ),
        ui(json!({
            "id": "child", "role": "assistant", "content": "body",
            "thinking": "thought", "createdAt": timestamp(3),
            "parentToolCallId": "call-1",
        })),
    ];
    redact_child_payloads(&mut messages);
    let wire = serde_json::to_value(&messages[1]).unwrap();
    assert_eq!(
        wire["childPayloadSummary"],
        json!({"hasContent": true, "hasThinking": true})
    );
    assert_eq!(wire["content"], json!(""));
    assert!(wire.get("thinking").is_none());
    let task_wire = serde_json::to_value(&messages[0]).unwrap();
    assert!(task_wire.get("childPayloadSummary").is_none());
}

/// Redaction runs on the messages a scoped MAIN read already served, so
/// the page facts around the children (cursors, scope, compaction) are
/// the read's own, untouched by the projection.
#[test]
fn redacting_a_scoped_main_page_preserves_its_facts() {
    let (db, session_id) = scoped_fixture();
    let mut page = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(100),
            content_limit: Some(64 * 1024),
            ..options()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    let (start, end, before, after) = (
        page.message_start,
        page.message_end,
        page.has_more_before,
        page.has_more_after,
    );
    let ids_before: Vec<String> = ids(&page).into_iter().map(str::to_owned).collect();
    let bytes_before = serde_json::to_vec(&page).unwrap().len();
    // The fixture's children are small, so compare fact-by-fact rather
    // than by size here; the large-page byte win is the RPC test's.
    redact_child_payloads(&mut page.messages);
    assert_eq!(
        ids(&page)
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>(),
        ids_before
    );
    assert_eq!(
        (
            page.message_start,
            page.message_end,
            page.has_more_before,
            page.has_more_after
        ),
        (start, end, before, after)
    );
    assert_eq!(page.history_scope, Some(HistoryScope::Main));
    assert!(page.compactions.is_empty());
    let _ = bytes_before;
    let child = page
        .messages
        .iter()
        .find(|m| m.id == "child-1-0")
        .expect("span child returned");
    assert_eq!(child.content, "");
    assert_eq!(
        child.child_payload_summary,
        Some(ChildPayloadSummary {
            has_content: true,
            has_thinking: false,
        })
    );
    let nested_task = page
        .messages
        .iter()
        .find(|m| m.id == NESTED_TASK)
        .expect("nested task returned in span");
    assert!(nested_task.child_payload_summary.is_none());
    let nested_child = page
        .messages
        .iter()
        .find(|m| m.id == NESTED_CHILD)
        .expect("nested child returned in span");
    assert!(nested_child.child_payload_summary.is_none());
    assert_eq!(nested_child.content, "nested child");
}

/// A provider tool call id on a child tool row is payload-adjacent
/// metadata, not a structural shape: it must not stop the bounded-main
/// child-payload projection. The projected row keeps its semantic facts
/// (local call id included) and withholds content, args, result, and the
/// provider id alike, exactly like the same row without the field.
#[test]
fn provider_tool_call_id_does_not_block_child_payload_redaction() {
    let child_with_provider = |id: &str, provider: Option<&str>| {
        let mut value = json!({
            "id": id, "role": "tool", "content": "read ok",
            "createdAt": timestamp(4), "parentToolCallId": "call-1",
            "toolName": "Read", "toolCallId": "child-call-1",
            "toolArgs": {"path": "src/main.rs"},
            "toolResult": {"content": "file body"},
            "toolStatus": "success",
        });
        if let Some(provider) = provider {
            value["providerToolCallId"] = json!(provider);
        }
        ui(value)
    };
    let mut messages = vec![
        task_message(
            "task-1-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        child_with_provider("child-with-provider", Some("provider-call-1")),
        {
            let mut control = child_with_provider("child-control", None);
            control.tool_call_id = Some("child-call-2".into());
            control
        },
    ];
    redact_child_payloads(&mut messages);
    let by_id = |id: &str| messages.iter().find(|m| m.id == id).unwrap();
    for id in ["child-with-provider", "child-control"] {
        let row = by_id(id);
        assert_eq!(
            row.child_payload_summary,
            Some(ChildPayloadSummary {
                has_content: true,
                has_thinking: false,
            }),
            "{id} is projected exactly like a row without providerToolCallId"
        );
        assert_eq!(row.content, "", "{id} content withheld");
        assert_eq!(row.tool_args, None, "{id} args withheld");
        assert_eq!(row.tool_result, None, "{id} result withheld");
        assert_eq!(row.provider_tool_call_id, None, "{id} provider id withheld");
        let wire = serde_json::to_value(row).unwrap();
        assert!(
            wire.get("providerToolCallId").is_none(),
            "{id} wire omits providerToolCallId: {wire}"
        );
        assert_eq!(wire["toolName"], json!("Read"), "{id} keeps tool identity");
        assert_eq!(wire["toolStatus"], json!("success"), "{id} keeps status");
    }
    assert_eq!(
        by_id("child-with-provider").tool_call_id.as_deref(),
        Some("child-call-1")
    );
    assert_eq!(
        by_id("child-control").tool_call_id.as_deref(),
        Some("child-call-2")
    );
    // The Task row itself is untouched.
    assert!(by_id("task-1-msg").child_payload_summary.is_none());
}

/// The projection above is opt-in and in-memory only: full reads and
/// delegation-scoped reads (which never project) keep the provider id,
/// alongside content, args, and result.
#[test]
fn provider_tool_call_id_survives_full_and_delegation_reads() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let rows = vec![
        task_message(
            "task-1-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        ui(json!({
            "id": "child-tool", "role": "tool", "content": "read ok",
            "createdAt": timestamp(2), "parentToolCallId": "call-1",
            "toolName": "Read", "toolCallId": "child-call-1",
            "providerToolCallId": "provider-call-1",
            "toolArgs": {"path": "src/main.rs"},
            "toolResult": {"content": "file body"},
            "toolStatus": "success",
        })),
    ];
    for row in &rows {
        append_message(&db, &session.id, row, None).unwrap();
    }
    let assert_full_row = |row: &UiMessage| {
        assert_eq!(
            row.provider_tool_call_id.as_deref(),
            Some("provider-call-1")
        );
        assert_eq!(row.content, "read ok");
        assert_eq!(row.tool_args, Some(json!({"path": "src/main.rs"})));
        assert_eq!(row.tool_result, Some(json!({"content": "file body"})));
        assert!(row.child_payload_summary.is_none());
    };
    let full = get_session(&db, &session.id).unwrap().unwrap();
    assert_full_row(full.messages.iter().find(|m| m.id == "child-tool").unwrap());
    let delegation = get_session_scoped(
        &db,
        &session.id,
        options(),
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_full_row(
        delegation
            .messages
            .iter()
            .find(|m| m.id == "child-tool")
            .unwrap(),
    );
    // Projecting a cloned full read withholds the fields in that answer
    // only; a fresh full read still returns every value.
    let mut projected = full.messages.clone();
    redact_child_payloads(&mut projected);
    let projected_row = projected
        .iter()
        .find(|m| m.id == "child-tool")
        .unwrap()
        .clone();
    assert_eq!(projected_row.provider_tool_call_id, None);
    assert_eq!(projected_row.content, "");
    assert_eq!(projected_row.tool_args, None);
    assert_eq!(projected_row.tool_result, None);
    assert!(projected_row.child_payload_summary.is_some());
    let reread = get_session(&db, &session.id).unwrap().unwrap();
    assert_full_row(
        reread
            .messages
            .iter()
            .find(|m| m.id == "child-tool")
            .unwrap(),
    );
}

/// The child-run-facts projection: eligible cold children of an unambiguous
/// retained Task are omitted and their canonical facts land on the Task row;
/// structural Task rows stay at every depth, resumed lines stay attached to
/// their own call, handle-less legacy Tasks resolve by call id alone, and
/// ambiguous / unresolved / unsupported rows stay full.
#[test]
fn child_run_facts_projection_omits_eligible_children_and_attaches_facts() {
    let usage_axis = |input: i64, output: i64, total: i64, op: &str| {
        json!({"inputTokens": input, "outputTokens": output, "totalTokens": total,
               "operationId": op,
               "operations": [{"inputTokens": input, "outputTokens": output,
                                 "totalTokens": total, "operationId": op}]})
    };
    let mut messages = vec![
        user_message("top-user", "root prompt", &timestamp(0)),
        // Handle-less legacy Task: no delegationId in its result, so the
        // payload redaction would skip it — the facts projection resolves
        // it by call id alone.
        ui(json!({
            "id": "task-legacy-msg", "role": "tool", "content": "",
            "createdAt": timestamp(1), "toolName": "Task",
            "toolCallId": "call-legacy",
            "toolResult": {"details": {"status": "completed", "result": "legacy report"}},
        })),
        ui(json!({
            "id": "legacy-child-answer", "role": "assistant",
            "content": "legacy answer", "thinking": "legacy reasoning",
            "createdAt": timestamp(2), "parentToolCallId": "call-legacy",
            "agentName": "worker",
            "usage": usage_axis(11, 7, 18, "op-legacy"),
        })),
        ui(json!({
            "id": "legacy-child-tool", "role": "tool", "content": "read ok",
            "createdAt": timestamp(3), "parentToolCallId": "call-legacy",
            "agentName": "worker", "toolName": "Read",
            "toolCallId": "legacy-read-call",
            "toolArgs": {"path": "src/main.rs"},
            "toolResult": {"content": "file body"}, "toolStatus": "success",
        })),
        ui(json!({
            "id": "legacy-child-steer", "role": "user", "content": "steer",
            "createdAt": timestamp(4), "parentToolCallId": "call-legacy",
        })),
        ui(json!({
            "id": "legacy-child-zero", "role": "assistant", "content": "",
            "createdAt": timestamp(5), "parentToolCallId": "call-legacy",
            "usage": usage_axis(0, 0, 0, "op-zero"),
        })),
        // Modern Task with a nested Task whose own child stays.
        task_message(
            "task-1-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(6),
            None,
            None,
        ),
        ui(json!({
            "id": "child-thinking-only", "role": "assistant", "content": "",
            "thinking": "only thinking",
            "createdAt": timestamp(7), "parentToolCallId": "call-1",
            "agentName": "scout",
            "usage": usage_axis(5, 3, 8, "op-thinking"),
        })),
        ui(json!({
            "id": "child-no-usage", "role": "assistant",
            "content": "answer without usage",
            "createdAt": timestamp(8), "parentToolCallId": "call-1",
            "agentName": "scout",
        })),
        task_message(
            "nested-task-msg",
            "call-nested",
            "delegation-nested",
            "running",
            &timestamp(9),
            None,
            Some("call-1"),
        ),
        child_message(
            "nested-child",
            "nested child",
            &timestamp(10),
            "call-nested",
        ),
        // Aliased structural child keeps its identity details.
        ui(json!({
            "id": "child-alias-task", "role": "tool", "content": "running",
            "createdAt": timestamp(11), "parentToolCallId": "call-1",
            "toolName": "functions.Task", "toolCallId": "call-alias",
            "toolResult": {"details": {
                "delegationId": "delegation-alias", "status": "running",
                "result": "nested report"
            }},
        })),
        child_message("alias-child", "alias child", &timestamp(12), "call-alias"),
        // A resume run of the same chain: its own call, its own facts.
        task_message(
            "task-resume-msg",
            "call-resume",
            "delegation-1",
            "completed",
            &timestamp(13),
            Some("delegation-1"),
            None,
        ),
        ui(json!({
            "id": "resume-child", "role": "assistant", "content": "resumed answer",
            "createdAt": timestamp(14), "parentToolCallId": "call-resume",
            "agentName": "worker",
            "usage": usage_axis(20, 4, 24, "op-resume"),
        })),
        // Unsupported shapes stay full: attachment, streaming, nestedParent.
        ui(json!({
            "id": "child-attachment", "role": "assistant", "content": "with file",
            "createdAt": timestamp(15), "parentToolCallId": "call-1",
            "attachments": [{"kind": "image", "name": "a.png", "ref": "pasted/a.png"}],
        })),
        ui(json!({
            "id": "child-streaming", "role": "assistant", "content": "partial",
            "createdAt": timestamp(16), "parentToolCallId": "call-1",
            "status": "streaming",
        })),
        ui(json!({
            "id": "child-nested-parent", "role": "assistant", "content": "deep",
            "createdAt": timestamp(17), "parentToolCallId": "call-1",
            "nestedParentToolCallId": "call-nested",
        })),
        // Unresolved parent: stays.
        child_message("orphan-child", "orphan", &timestamp(18), "call-missing"),
        // Duplicated Task call id: ambiguous,Task + child stay.
        task_message(
            "task-dup-a",
            "call-dup",
            "delegation-dup-a",
            "completed",
            &timestamp(19),
            None,
            None,
        ),
        task_message(
            "task-dup-b",
            "call-dup",
            "delegation-dup-b",
            "completed",
            &timestamp(20),
            None,
            None,
        ),
        child_message("dup-child", "dup child", &timestamp(21), "call-dup"),
        // A Task with no children on the page carries no facts field.
        task_message(
            "task-empty-msg",
            "call-empty",
            "delegation-empty",
            "running",
            &timestamp(22),
            None,
            None,
        ),
        user_message("tail-user", "tail", &timestamp(23)),
    ];
    let legacy_task_before = serde_json::to_value(&messages[1]).unwrap();
    let resume_task_before =
        serde_json::to_value(messages.iter().find(|m| m.id == "task-resume-msg").unwrap()).unwrap();

    assert!(child_facts::apply_child_run_facts_projection(&mut messages));

    let remaining: Vec<String> = messages.iter().map(|m| m.id.clone()).collect();
    assert_eq!(
        remaining,
        [
            "top-user",
            "task-legacy-msg",
            "task-1-msg",
            "nested-task-msg",
            "child-alias-task",
            "task-resume-msg",
            "child-attachment",
            "child-streaming",
            "child-nested-parent",
            "orphan-child",
            "task-dup-a",
            "task-dup-b",
            "dup-child",
            "task-empty-msg",
            "tail-user",
        ],
        "only eligible cold children are omitted, order preserved"
    );
    let by_id = |id: &str| messages.iter().find(|m| m.id == id).unwrap();

    // Handle-less legacy Task: facts attached, row otherwise unchanged.
    let legacy_facts = by_id("task-legacy-msg").child_run_facts.as_ref().unwrap();
    assert_eq!(legacy_facts.first_agent_name.as_deref(), Some("worker"));
    assert!(legacy_facts.has_run_facts);
    assert!(legacy_facts.has_answer);
    let legacy_usage = legacy_facts.latest_usage.as_ref().unwrap();
    assert_eq!(
        legacy_usage.accounting.get("operationId"),
        Some(&json!("op-legacy"))
    );
    assert_eq!(
        legacy_usage
            .accounting
            .get("operations")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(1),
        "operation ledger preserved verbatim"
    );
    let mut legacy_after = serde_json::to_value(by_id("task-legacy-msg")).unwrap();
    legacy_after
        .as_object_mut()
        .unwrap()
        .remove("childRunFacts");
    assert_eq!(
        legacy_after, legacy_task_before,
        "Task row unchanged besides facts"
    );

    // Modern Task: thinking-only child contributes run facts but no answer;
    // the answer child has no usage, so latestUsage is the thinking child's.
    let facts1 = by_id("task-1-msg").child_run_facts.as_ref().unwrap();
    assert_eq!(facts1.first_agent_name.as_deref(), Some("scout"));
    assert!(facts1.has_run_facts);
    assert!(facts1.has_answer);
    assert_eq!(
        facts1
            .latest_usage
            .as_ref()
            .and_then(|u| u.accounting.get("operationId")),
        Some(&json!("op-thinking"))
    );

    // Resume run facts stay on the resume call, not the root.
    let resume_facts = by_id("task-resume-msg").child_run_facts.as_ref().unwrap();
    assert!(resume_facts.has_answer);
    assert_eq!(
        resume_facts
            .latest_usage
            .as_ref()
            .and_then(|u| u.accounting.get("operationId")),
        Some(&json!("op-resume"))
    );
    let mut resume_after = serde_json::to_value(by_id("task-resume-msg")).unwrap();
    resume_after
        .as_object_mut()
        .unwrap()
        .remove("childRunFacts");
    assert_eq!(
        resume_after, resume_task_before,
        "resume Task unchanged besides facts"
    );

    // Nested structural Tasks carry their own omitted children's facts.
    let nested_facts = by_id("nested-task-msg").child_run_facts.as_ref().unwrap();
    assert!(nested_facts.has_run_facts);
    assert!(nested_facts.has_answer);
    assert!(nested_facts.first_agent_name.is_none());
    let alias_facts = by_id("child-alias-task").child_run_facts.as_ref().unwrap();
    assert!(alias_facts.has_answer);
    assert_eq!(
        serde_json::to_value(by_id("child-alias-task")).unwrap()["toolResult"]["details"]
            ["delegationId"],
        json!("delegation-alias"),
        "aliased structural Task keeps its identity details"
    );

    // Structural and unsupported rows carry no facts and stayed full.
    for id in [
        "task-dup-a",
        "task-dup-b",
        "task-empty-msg",
        "top-user",
        "tail-user",
    ] {
        assert!(by_id(id).child_run_facts.is_none(), "{id} carries no facts");
    }
    assert_eq!(by_id("orphan-child").content, "orphan");
    assert_eq!(by_id("dup-child").content, "dup child");
    assert!(by_id("child-attachment").attachments.is_some());

    // Ordinary reads never serialize the field.
    let wire = serde_json::to_value(by_id("task-empty-msg")).unwrap();
    assert!(wire.get("childRunFacts").is_none());
}

/// A page with no eligible child row is left untouched and reports no
/// omission, so no discriminant is marked.
#[test]
fn child_run_facts_projection_without_eligible_rows_is_a_noop() {
    let mut messages = vec![
        user_message("top-user", "root", &timestamp(0)),
        task_message(
            "task-empty-msg",
            "call-empty",
            "delegation-empty",
            "running",
            &timestamp(1),
            None,
            None,
        ),
        child_message("orphan-child", "orphan", &timestamp(2), "call-missing"),
    ];
    let before = serde_json::to_value(&messages).unwrap();
    assert!(!child_facts::apply_child_run_facts_projection(
        &mut messages
    ));
    assert_eq!(serde_json::to_value(&messages).unwrap(), before);
}

/// Occupancy-table parity for the usage validity rule: zero-occupancy and
/// cache-only usages classify exactly as the renderer does.
#[test]
fn child_run_facts_usage_validity_matches_renderer_occupancy() {
    let usage = |input: i64, output: i64, cache_read: Option<i64>, total: i64| {
        let mut value = json!({"inputTokens": input, "outputTokens": output,
                               "totalTokens": total, "operationId": "op"});
        if let Some(cache_read) = cache_read {
            value["cacheReadTokens"] = json!(cache_read);
        }
        value
    };
    let mut messages = vec![
        task_message(
            "task-1-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(0),
            None,
            None,
        ),
        ui(json!({
            "id": "child-cache-only", "role": "assistant", "content": "",
            "createdAt": timestamp(1), "parentToolCallId": "call-1",
            "usage": usage(0, 0, Some(9), 0),
        })),
        ui(json!({
            "id": "child-total-only", "role": "assistant", "content": "",
            "createdAt": timestamp(2), "parentToolCallId": "call-1",
            "usage": usage(0, 0, None, 42),
        })),
        ui(json!({
            "id": "child-zero", "role": "assistant", "content": "",
            "createdAt": timestamp(3), "parentToolCallId": "call-1",
            "usage": usage(0, 0, None, 0),
        })),
    ];
    assert!(child_facts::apply_child_run_facts_projection(&mut messages));
    let facts = messages[0].child_run_facts.as_ref().unwrap();
    assert_eq!(
        facts.latest_usage.as_ref().map(|u| u.total_tokens),
        Some(42),
        "latest valid usage is the total-only report; zero-occupancy never wins"
    );
    assert!(
        !facts.has_run_facts,
        "empty content/thinking rows carry no run facts"
    );
    assert!(!facts.has_answer);
}

/// Scale parity: a 100-row page whose single Task span carries 100, 1,000 or
/// 10,000 children keeps exactly the 100 counted rows, and the folded facts
/// are identical at every scale (latest usage wins from the last child).
#[test]
fn child_run_facts_projection_bounds_the_page_at_every_child_scale() {
    for child_count in [100usize, 1_000, 10_000] {
        let mut messages = vec![user_message("top-0", "root", &timestamp(0))];
        messages.push(task_message(
            "task-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ));
        for index in 0..child_count {
            let mut child = json!({
                "id": format!("child-{index}"), "role": "assistant",
                "content": "answer", "createdAt": timestamp(2),
                "parentToolCallId": "call-1", "agentName": "worker",
            });
            if index == child_count - 1 {
                child["usage"] = json!({
                    "inputTokens": 11, "outputTokens": 7, "totalTokens": 18,
                    "operationId": "op-last",
                });
            }
            messages.push(ui(child));
        }
        for index in 1..98 {
            messages.push(user_message(
                &format!("top-{index}"),
                "filler",
                &timestamp(3),
            ));
        }
        messages.push(user_message("top-99", "tail", &timestamp(4)));
        assert_eq!(messages.len(), 100 + child_count, "fixture shape");

        assert!(child_facts::apply_child_run_facts_projection(&mut messages));
        assert_eq!(
            messages.len(),
            100,
            "{child_count} children: only the counted rows remain"
        );
        assert_eq!(messages[0].id, "top-0");
        assert_eq!(messages[1].id, "task-msg");
        assert_eq!(messages[99].id, "top-99");
        let facts = messages[1].child_run_facts.as_ref().unwrap();
        assert_eq!(facts.first_agent_name.as_deref(), Some("worker"));
        assert!(facts.has_run_facts);
        assert!(facts.has_answer);
        assert_eq!(
            facts
                .latest_usage
                .as_ref()
                .and_then(|u| u.accounting.get("operationId")),
            Some(&json!("op-last")),
            "{child_count} children: latest valid usage is scale-invariant"
        );
    }
}

/// Omission savings regression: a bounded MAIN page whose Task span
/// carries many eligible packed children must not DESERIALIZE their
/// pack frames — the stored hints fold without materializing the
/// bodies. Frames are still read and verified on that read
/// (pack frames read == omitted count), and corrupt frames fail
/// closed (see the corruption test below).
#[test]
fn child_facts_main_read_omits_without_deserializing_eligible_children() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut messages = vec![
        user_message("root", "root prompt", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
    ];
    for index in 0..40 {
        messages.push(ui(json!({
            "id": format!("child-{index}"), "role": "assistant",
            "content": "answer", "createdAt": timestamp(2),
            "parentToolCallId": "call-1", "agentName": "worker",
            "usage": {"inputTokens": 11, "outputTokens": 7, "totalTokens": 18,
                      "operationId": format!("op-{index}")},
        })));
    }
    messages.push(user_message("tail", "tail", &timestamp(3)));
    let records: Vec<MessageRecord> = messages
        .iter()
        .map(|message| ui_to_record(message).0)
        .collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();

    transcripts::read_stats::reset();
    let detail = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(100),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        0,
        "no eligible child body may be deserialized from the pack"
    );
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        40,
        "every omitted frame is still read and SHA-verified"
    );
    assert_eq!(
        detail.main_display_projection.as_deref(),
        Some("childRunFacts")
    );
    assert_eq!(detail.messages.len(), 3, "root, Task, tail remain");
    let facts = detail.messages[1].child_run_facts.as_ref().unwrap();
    assert_eq!(facts.first_agent_name.as_deref(), Some("worker"));
    assert!(facts.has_run_facts && facts.has_answer);
    assert_eq!(
        facts
            .latest_usage
            .as_ref()
            .and_then(|usage| usage.accounting.get("operationId")),
        Some(&json!("op-39"))
    );

    // Differential: legacy materialize-then-project yields identical wire.
    let mut legacy = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert!(child_facts::apply_child_run_facts_projection(
        &mut legacy.messages
    ));
    assert_eq!(
        serde_json::to_value(&detail.messages).unwrap(),
        serde_json::to_value(&legacy.messages).unwrap(),
        "optimized and legacy projections must be byte-identical"
    );
}

fn child_facts_fixture(db: &crate::db::test_support::TestDb, count: usize) -> (String, String) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let mut messages = vec![
        user_message("root", "root prompt", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "delegation-1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
    ];
    for index in 0..count {
        let mut value = json!({
            "id": format!("child-{index}"), "role": "assistant",
            "content": format!("answer {index}"), "createdAt": timestamp(2),
            "parentToolCallId": "call-1", "agentName": "worker",
            "usage": {"inputTokens": 11, "outputTokens": 7, "totalTokens": 18,
                      "operationId": format!("op-{index}")},
        });
        if index % 2 == 1 {
            value["thinking"] = json!(format!("thought {index}"));
        }
        messages.push(ui(value));
    }
    messages.push(user_message("tail", "tail", &timestamp(3)));
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    (session.id, session.created_at)
}

fn optimized_read(db: &crate::db::test_support::TestDb, id: &str) -> SessionDetail {
    get_session_scoped(
        db,
        id,
        SessionReadOptions {
            message_limit: Some(100000),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap()
}

fn legacy_projected(db: &crate::db::test_support::TestDb, id: &str) -> SessionDetail {
    let mut detail = get_session_scoped(
        db,
        id,
        SessionReadOptions {
            message_limit: Some(100000),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    child_facts::apply_child_run_facts_projection(&mut detail.messages);
    detail
}

fn assert_differential(optimized: &SessionDetail, legacy: &SessionDetail) {
    assert_eq!(
        serde_json::to_value(&optimized.messages).unwrap(),
        serde_json::to_value(&legacy.messages).unwrap()
    );
}

#[test]
fn child_facts_optimized_scaling_omits_all_without_deserializing() {
    for count in [100usize, 1000, 10000] {
        let db = test_db();
        let (id, _created) = child_facts_fixture(&db, count);
        // First read exactly: new refs carry hints from the writer, so
        // zero bodies deserialize while every frame is still verified.
        transcripts::read_stats::reset();
        let optimized = optimized_read(&db, &id);
        assert_eq!(
            transcripts::read_stats::pack_record_deserializes(),
            0,
            "count={count}: first optimized read must deserialize no pack frames"
        );
        assert_eq!(
            transcripts::read_stats::pack_frames_read(),
            count,
            "count={count}: every omitted frame is read and SHA-verified"
        );
        assert_eq!(optimized.messages.len(), 3, "count={count}");
        assert_eq!(
            optimized.main_display_projection.as_deref(),
            Some("childRunFacts")
        );
        let legacy = legacy_projected(&db, &id);
        assert_differential(&optimized, &legacy);
        // Repeat read: identical, still zero deserializations.
        transcripts::read_stats::reset();
        let again = optimized_read(&db, &id);
        assert_eq!(
            transcripts::read_stats::pack_record_deserializes(),
            0,
            "count={count} repeat"
        );
        assert_differential(&again, &legacy);
    }
}

#[test]
fn child_facts_appended_child_carries_hint_from_writer() {
    let db = test_db();
    let (id, created) = child_facts_fixture(&db, 20);
    let legacy = legacy_projected(&db, &id);
    // Append one packed child via the live writer path; build_ref stamps
    // its hint, so the next optimized read omits it without a deserialize.
    let extra = ui(
        json!({"id": "child-extra", "role": "assistant", "content": "extra", "createdAt": timestamp(4), "parentToolCallId": "call-1", "agentName": "worker", "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5, "operationId": "op-extra"}}),
    );
    transcripts::append_message(db.data_dir(), &id, &created, &ui_to_record(&extra).0).unwrap();
    let tail2 = user_message("tail2", "tail2", &timestamp(5));
    transcripts::append_message(db.data_dir(), &id, &created, &ui_to_record(&tail2).0).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &id);
    transcripts::read_stats::reset();
    let after_append = optimized_read(&db, &id);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        0,
        "appended child carries a writer-stamped hint"
    );
    assert_differential(&after_append, &legacy_projected(&db, &id));
    let _ = legacy;
}

#[test]
fn child_facts_rewrite_repack_and_corrupt_frame_fails_closed() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let records = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        child_message("child-0", "a", &timestamp(2), "call-1"),
        child_message("child-1", "b", &timestamp(2), "call-1"),
        user_message("tail", "t", &timestamp(3)),
    ]
    .iter()
    .map(|m| ui_to_record(m).0)
    .collect::<Vec<_>>();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    // Rewrite/repack: changed child content, same ids. New refs stamp
    // fresh hints for the new frames.
    let rewritten = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        child_message("child-0", "changed0", &timestamp(2), "call-1"),
        child_message("child-1", "changed1", &timestamp(2), "call-1"),
        user_message("tail", "t", &timestamp(3)),
    ]
    .iter()
    .map(|m| ui_to_record(m).0)
    .collect::<Vec<_>>();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &rewritten,
        &[],
    )
    .unwrap();
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    transcripts::read_stats::reset();
    let optimized = optimized_read(&db, &session.id);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        0,
        "rewrite stamps hints for the new frames"
    );
    assert_differential(&optimized, &legacy_projected(&db, &session.id));
    // Corrupt a hinted frame after a successful projected read. The next
    // projected read verifies the frame on every read and MUST fail
    // closed — the hint is never trusted over the current bytes.
    let gens = crate::transcripts::child_pack::list_gens(db.data_dir(), &session.id);
    let pack =
        crate::transcripts::child_pack::pack_path(db.data_dir(), &session.id, gens[0]).unwrap();
    let mut bytes = std::fs::read(&pack).unwrap();
    bytes[10] ^= 0xff;
    std::fs::write(&pack, bytes).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &session.id);
    let result = get_session_scoped(
        &db,
        &session.id,
        SessionReadOptions {
            message_limit: Some(100),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    );
    assert!(
        result.is_err(),
        "corrupt hinted frame must fail closed on the projected read"
    );
    assert!(
        transcripts::read_transcript_with_compactions(db.data_dir(), &session.id).is_err(),
        "full read fails closed on corrupt frame"
    );
}

#[test]
fn child_facts_old_refs_without_hint_materialize_and_new_refs_survive_restart() {
    let db = test_db();
    let (id, created) = child_facts_fixture(&db, 3);
    // Simulate an older corpus: strip the hint from the first child_ref
    // line (serde default on read). That row must materialize normally
    // and fold identically; the hinted rows still skip deserialization.
    let path = transcript_path(db.data_dir(), &id).unwrap();
    let mut lines: Vec<String> = std::fs::read_to_string(&path)
        .unwrap()
        .lines()
        .map(|line| line.to_string())
        .collect();
    let mut stripped = false;
    for line in lines.iter_mut() {
        if line.contains("\"child_facts_hint\"") || line.contains("childFactsHint") {
            if let Ok(mut value) = serde_json::from_str::<Value>(line) {
                if value.get("type").and_then(Value::as_str) == Some("child_ref") {
                    value.as_object_mut().unwrap().remove("childFactsHint");
                    *line = serde_json::to_string(&value).unwrap();
                    stripped = true;
                    break;
                }
            }
        }
    }
    assert!(stripped, "fixture refs must carry hints to strip");
    std::fs::write(&path, lines.join("\n") + "\n").unwrap();
    transcripts::layout::invalidate(db.data_dir(), &id);
    transcripts::read_stats::reset();
    let mixed = optimized_read(&db, &id);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        1,
        "only the hintless older row materializes"
    );
    assert_differential(&mixed, &legacy_projected(&db, &id));

    // Restart: hints live on the ref lines, not in process memory. Drop
    // every in-process layout and read again — the hinted refs left in
    // the file still omit without deserializing. (Fixture above strips
    // one; rebuild a fully hinted corpus for the restart assertion.)
    let db2 = test_db();
    let (id2, created2) = child_facts_fixture(&db2, 3);
    let _ = created2;
    transcripts::layout::invalidate(db2.data_dir(), &id2);
    transcripts::read_stats::reset();
    let after_restart = optimized_read(&db2, &id2);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        0,
        "new refs loaded after restart still omit from stored hints"
    );
    assert_differential(&after_restart, &legacy_projected(&db2, &id2));
    let _ = created;
}

#[test]
fn child_facts_owner_line_corruption_fails_closed() {
    let db = test_db();
    let (id, _created) = child_facts_fixture(&db, 3);
    // Corrupt the first child_ref owner line's id field in place
    // (same-length replacement keeps offsets valid). The projected read
    // verifies the frame id against the ref id on every read, so this
    // must error — never silently omit from foreign facts.
    let path = transcript_path(db.data_dir(), &id).unwrap();
    let mut text = std::fs::read_to_string(&path).unwrap();
    let at = text.find("child-0").unwrap();
    text.replace_range(at..at + 7, "child-X");
    std::fs::write(&path, text).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &id);
    let result = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    );
    assert!(
        result.is_err(),
        "owner id corruption must fail closed, got ok"
    );
}

fn tamper_first_child_ref_hint(
    db: &crate::db::test_support::TestDb,
    id: &str,
    tamper: impl Fn(&mut Value),
) {
    let path = transcript_path(db.data_dir(), id).unwrap();
    let mut lines: Vec<String> = std::fs::read_to_string(&path)
        .unwrap()
        .lines()
        .map(|line| line.to_string())
        .collect();
    let mut done = false;
    for line in lines.iter_mut() {
        if let Ok(mut value) = serde_json::from_str::<Value>(line) {
            if value.get("type").and_then(Value::as_str) == Some("child_ref")
                && value.get("childFactsHint").is_some()
            {
                tamper(&mut value);
                *line = serde_json::to_string(&value).unwrap();
                done = true;
                break;
            }
        }
    }
    assert!(done, "fixture ref must carry a hint to tamper");
    std::fs::write(&path, lines.join("\n") + "\n").unwrap();
    transcripts::layout::invalidate(db.data_dir(), id);
}

fn optimized_read_result(
    db: &crate::db::test_support::TestDb,
    id: &str,
) -> Result<Option<SessionDetail>, anyhow::Error> {
    get_session_scoped(
        db,
        id,
        SessionReadOptions {
            message_limit: Some(100),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
}

#[test]
fn child_facts_hint_only_tamper_fails_closed_on_every_read() {
    // Editing only the owner hint (usage name, verdicts, or parent)
    // must fail closed even though the frame itself is untouched and
    // was verified by a prior read: the frame carries a bind over the
    // hint plus this ref's identity, checked on every projected read.
    for tamper in [
        (|hint: &mut Value| {
            hint["validUsage"]["accounting"]["operationId"] = json!("op-forged");
        }) as fn(&mut Value),
        (|hint: &mut Value| {
            hint["firstAgentName"] = json!("forged-agent");
        }) as fn(&mut Value),
        (|hint: &mut Value| {
            hint["hasContent"] = json!(false);
            hint["errorPresent"] = json!(true);
        }) as fn(&mut Value),
    ] {
        let db = test_db();
        let (id, _created) = child_facts_fixture(&db, 3);
        optimized_read(&db, &id);
        tamper_first_child_ref_hint(&db, &id, |value| {
            let hint = value.get_mut("childFactsHint").unwrap().clone();
            let mut hint = hint;
            tamper(&mut hint);
            value["childFactsHint"] = hint;
        });
        assert!(
            optimized_read_result(&db, &id).is_err(),
            "hint-only tamper must fail closed"
        );
    }
    // Parent tamper: the bind covers the ref's parent call too. Tamper
    // toward a second qualified Task so the forged parent still plans
    // an omission and the bind check (not materialization) decides.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let child = |id: &str, parent: &str| {
        ui(json!({
            "id": id, "role": "assistant", "content": "answer",
            "createdAt": timestamp(2), "parentToolCallId": parent,
            "agentName": "worker",
            "usage": {"inputTokens": 11, "outputTokens": 7, "totalTokens": 18,
                      "operationId": "op-1"},
        }))
    };
    let messages = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-1",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        task_message(
            "task-2",
            "call-2",
            "d2",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        child("child-a", "call-1"),
        child("child-b", "call-2"),
        user_message("tail", "t", &timestamp(3)),
    ];
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    optimized_read(&db, &session.id);
    tamper_first_child_ref_hint(&db, &session.id, |value| {
        value["parentToolCallId"] = json!("call-2");
    });
    assert!(
        optimized_read_result(&db, &session.id).is_err(),
        "parent tamper against the bind must fail closed"
    );
}

#[test]
fn child_facts_hint_transplanted_to_unstamped_frame_fails_closed() {
    // A hint copied onto an older, unstamped frame (no bind field)
    // must not fold: the projected read finds no bind and errors.
    // The same row without the hint materializes normally.
    let db = test_db();
    let (id, _created) = child_facts_fixture(&db, 3);
    let path = transcript_path(db.data_dir(), &id).unwrap();
    let owner = std::fs::read_to_string(&path).unwrap();
    // Pack frames are concatenated with no separator; slice by ref.
    let refs: Vec<Value> = owner
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|v| v.get("type").and_then(Value::as_str) == Some("child_ref"))
        .collect();
    assert!(!refs.is_empty(), "fixture carries child refs");
    let hints: Vec<Value> = refs.iter().map(|r| r["childFactsHint"].clone()).collect();
    let gens = crate::transcripts::child_pack::list_gens(db.data_dir(), &id);
    let pack = crate::transcripts::child_pack::pack_path(db.data_dir(), &id, gens[0]).unwrap();
    let pack_bytes = std::fs::read(&pack).unwrap();
    let mut frames: Vec<Value> = refs
        .iter()
        .map(|reference| {
            let off = reference["off"].as_u64().unwrap() as usize;
            let len = reference["len"].as_u64().unwrap() as usize;
            let mut frame: Value = serde_json::from_slice(&pack_bytes[off..off + len]).unwrap();
            frame
                .as_object_mut()
                .unwrap()
                .remove(crate::transcripts::child_pack::HINT_BIND_KEY);
            frame
        })
        .collect();
    // Unstamped frames back-to-back, exactly like the real pack layout.
    let frame_texts: Vec<String> = frames
        .iter_mut()
        .map(|frame| serde_json::to_string(frame).unwrap())
        .collect();
    let unstamped: Vec<u8> = frame_texts.concat().into_bytes();
    let mut offs: Vec<u64> = Vec::new();
    let mut acc = 0u64;
    for text in &frame_texts {
        offs.push(acc);
        acc += text.len() as u64;
    }
    let mut frame_index = 0usize;
    let lines: Vec<String> = owner
        .lines()
        .map(|line| {
            let mut value: Value = serde_json::from_str(line).unwrap();
            if value.get("type").and_then(Value::as_str) == Some("child_ref") {
                let frame_len = frame_texts[frame_index].len() as u64;
                if let Some(object) = value.as_object_mut() {
                    object.insert("off".into(), json!(offs[frame_index]));
                    object.insert("len".into(), json!(frame_len));
                    object.insert(
                        "pay".into(),
                        json!(crate::transcripts::child_pack::sha256_hex(
                            frame_texts[frame_index].as_bytes()
                        )),
                    );
                    object.insert("childFactsHint".into(), hints[frame_index].clone());
                }
                frame_index += 1;
            }
            serde_json::to_string(&value).unwrap()
        })
        .collect();
    std::fs::write(&pack, &unstamped).unwrap();
    std::fs::write(&path, lines.join("\n") + "\n").unwrap();
    transcripts::layout::invalidate(db.data_dir(), &id);
    assert!(
        optimized_read_result(&db, &id).is_err(),
        "a hint on an unstamped frame must fail closed, never fold"
    );
}

#[test]
fn child_facts_empty_nested_parent_never_folds() {
    // SOME("") nested lineage blocks folding exactly like a non-empty
    // one, on both the packed plan and the legacy fold: the row stays
    // full and a Task parent carrying SOME("") is never a facts target.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut empty_nested_child = ui(json!({
        "id": "child-empty-nested", "role": "assistant", "content": "nested answer",
        "createdAt": timestamp(2), "parentToolCallId": "call-1",
        "agentName": "nested-worker",
        "nestedParentToolCallId": "",
    }));
    empty_nested_child.nested_parent_tool_call_id = Some(String::new());
    let mut empty_nested_task = task_message(
        "task-empty",
        "call-2",
        "d2",
        "completed",
        &timestamp(2),
        None,
        None,
    );
    empty_nested_task.nested_parent_tool_call_id = Some(String::new());
    let mut child_of_empty_task = child_message("child-of-empty", "x", &timestamp(2), "call-2");
    child_of_empty_task.agent_name = Some("w2".to_string());
    let messages = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        empty_nested_child,
        child_message("child-plain", "plain", &timestamp(2), "call-1"),
        empty_nested_task,
        child_of_empty_task,
        user_message("tail", "t", &timestamp(3)),
    ];
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    transcripts::read_stats::reset();
    let optimized = optimized_read(&db, &session.id);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        2,
        "the empty-nested child and the empty-nested Task's child materialize"
    );
    assert_differential(&optimized, &legacy_projected(&db, &session.id));
    assert!(
        optimized
            .messages
            .iter()
            .any(|m| m.id == "child-empty-nested"),
        "empty-nested row stays served full"
    );
    assert!(
        optimized.messages.iter().any(|m| m.id == "child-of-empty"),
        "child of an empty-nested Task stays served full"
    );
}

#[test]
fn child_facts_stamped_frame_reads_as_plain_record() {
    // New-writer frames carry the bind as an extra top-level field;
    // readers that never name it (the pre-bind reader shape) still
    // deserialize the identical MessageRecord, and the bind never
    // reaches UiMessage or the digest projection (both hash/serve
    // MessageRecord values, not frame bytes).
    let db = test_db();
    let (id, _created) = child_facts_fixture(&db, 2);
    let owner = std::fs::read_to_string(transcript_path(db.data_dir(), &id).unwrap()).unwrap();
    let first_ref: Value = owner
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|v| v.get("type").and_then(Value::as_str) == Some("child_ref"))
        .expect("fixture carries a child ref");
    let gens = crate::transcripts::child_pack::list_gens(db.data_dir(), &id);
    let pack = crate::transcripts::child_pack::pack_path(db.data_dir(), &id, gens[0]).unwrap();
    let pack_bytes = std::fs::read(&pack).unwrap();
    let off = first_ref["off"].as_u64().unwrap() as usize;
    let len = first_ref["len"].as_u64().unwrap() as usize;
    let frame_text = String::from_utf8(pack_bytes[off..off + len].to_vec()).unwrap();
    let frame_value: Value = serde_json::from_str(&frame_text).unwrap();
    assert!(
        frame_value
            .get(crate::transcripts::child_pack::HINT_BIND_KEY)
            .is_some(),
        "hinted frames carry the bind field"
    );
    let record: MessageRecord = serde_json::from_str(&frame_text).unwrap();
    let digest_with = transcripts::prefix_digest_of(std::slice::from_ref(&record)).unwrap();
    let mut unstamped = frame_value;
    unstamped
        .as_object_mut()
        .unwrap()
        .remove(crate::transcripts::child_pack::HINT_BIND_KEY);
    let plain_text = unstamped.to_string();
    let plain: MessageRecord = serde_json::from_str(&plain_text).unwrap();
    assert_eq!(record.id, plain.id);
    assert_eq!(
        serde_json::to_value(&record).unwrap(),
        serde_json::to_value(&plain).unwrap()
    );
    let digest_without = transcripts::prefix_digest_of(std::slice::from_ref(&plain)).unwrap();
    assert_eq!(
        digest_with, digest_without,
        "bind must not enter the digest projection"
    );
    let ui = record_to_ui(record);
    assert!(ui.child_run_facts.is_none());
    let wire = serde_json::to_string(&ui).unwrap();
    assert!(
        !wire.contains(crate::transcripts::child_pack::HINT_BIND_KEY),
        "bind must never appear in a served message"
    );
}

#[test]
fn child_facts_duplicate_id_does_not_double_fold_or_lose_facts() {
    // A duplicated message id inside one page: keep-last dedupe keeps one
    // slot. The earlier copy must not fold its usage, the kept copy must
    // fold exactly once, and the page's other facts stay exact.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let dup = |op: &str, agent: &str| {
        ui(json!({
            "id": "child-dup", "role": "assistant", "content": "answer",
            "createdAt": timestamp(2), "parentToolCallId": "call-1",
            "agentName": agent,
            "usage": {"inputTokens": 11, "outputTokens": 7, "totalTokens": 18,
                      "operationId": op},
        }))
    };
    let messages = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        dup("op-first", "first-agent"),
        child_message("child-mid", "mid", &timestamp(2), "call-1"),
        dup("op-last", "last-agent"),
        user_message("tail", "t", &timestamp(3)),
    ];
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    transcripts::read_stats::reset();
    let optimized = optimized_read(&db, &session.id);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        2,
        "both copies of the duplicated id materialize (keep-last dedupe)"
    );
    assert_differential(&optimized, &legacy_projected(&db, &session.id));
    let facts = optimized
        .messages
        .iter()
        .find(|m| m.tool_call_id.as_deref() == Some("call-1"))
        .and_then(|m| m.child_run_facts.as_ref())
        .expect("Task row carries folded facts");
    assert_eq!(
        facts
            .latest_usage
            .as_ref()
            .and_then(|usage| usage.accounting.get("operationId")),
        Some(&json!("op-last")),
        "the kept (last) copy folds exactly once and wins latestUsage"
    );
    assert_eq!(
        facts.first_agent_name.as_deref(),
        Some("last-agent"),
        "keep-last dedupe: only the kept copy folds, so its agent wins"
    );
}

#[test]
fn child_facts_nested_children_never_omit() {
    // Nested lineage: a child carrying meta.nestedParentToolCallId keeps
    // its full row (and its parent Task is never a facts target), while a
    // plain sibling still folds. Differential against the legacy fold.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut nested = ui(json!({
        "id": "child-nested", "role": "assistant", "content": "nested answer",
        "createdAt": timestamp(2), "parentToolCallId": "call-1",
        "agentName": "nested-worker",
    }));
    nested.nested_parent_tool_call_id = Some("outer-call".to_string());
    let messages = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        nested,
        child_message("child-plain", "plain", &timestamp(2), "call-1"),
        user_message("tail", "t", &timestamp(3)),
    ];
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    transcripts::read_stats::reset();
    let optimized = optimized_read(&db, &session.id);
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        1,
        "only the nested row materializes"
    );
    assert_differential(&optimized, &legacy_projected(&db, &session.id));
    assert!(
        optimized.messages.iter().any(|m| m.id == "child-nested"),
        "nested row stays served full"
    );
}

#[test]
fn child_facts_content_limit_and_toolcall_block_differential() {
    // Cap matrix (bounded): for each limit, optimized == legacy.
    // A non-tool assistant row carrying a tool_call block is ineligible
    // for a hint under the conservative rule and served full either way.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut child_record = ui_to_record(&child_message(
        "child-tc",
        "visible answer text here",
        &timestamp(2),
        "call-1",
    ))
    .0;
    child_record.blocks = json!([
        {"type": "tool_call", "callId": "inner-1", "text": "budget eater"},
        {"type": "text", "text": "visible answer text here"},
    ]);
    let messages = [
        user_message("root", "r", &timestamp(0)),
        task_message(
            "task-msg",
            "call-1",
            "d1",
            "completed",
            &timestamp(1),
            None,
            None,
        ),
        child_message("child-plain", "plain answer", &timestamp(2), "call-1"),
        user_message("tail", "t", &timestamp(3)),
    ];
    let mut records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    records.insert(2, child_record);
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    for limit in [None, Some(1usize), Some(3), Some(64), Some(65536)] {
        let optimized = get_session_scoped(
            &db,
            &session.id,
            SessionReadOptions {
                message_limit: Some(100),
                content_limit: limit,
                project_child_facts: true,
                ..SessionReadOptions::default()
            },
            HistoryScope::Main,
        )
        .unwrap()
        .unwrap();
        let mut legacy = get_session_scoped(
            &db,
            &session.id,
            SessionReadOptions {
                message_limit: Some(100),
                content_limit: limit,
                ..SessionReadOptions::default()
            },
            HistoryScope::Main,
        )
        .unwrap()
        .unwrap();
        child_facts::apply_child_run_facts_projection(&mut legacy.messages);
        assert_eq!(
            serde_json::to_value(&optimized.messages).unwrap(),
            serde_json::to_value(&legacy.messages).unwrap(),
            "limit={limit:?}"
        );
    }
}

// ---- Bounded cross-page chain title facts (chainDescription) ----

fn ct_ts(n: usize) -> String {
    format!("2026-10-11T01:{:02}:{:02}.000Z", (n / 60) % 60, n % 60)
}

/// One canonical Task row for chain-title fixtures. `del` is the structured
/// delegation id in the result details; `args` is the raw toolArgs value.
fn chain_task(
    id: &str,
    call_id: &str,
    del: Option<&str>,
    args: Value,
    tool_status: Option<&str>,
    parent: Option<&str>,
    ts: usize,
) -> UiMessage {
    let mut details = json!({"status": "completed", "result": "ok"});
    if let Some(del) = del {
        details["delegationId"] = json!(del);
    }
    let mut value = json!({
        "id": id, "role": "tool", "content": "", "createdAt": ct_ts(ts),
        "toolName": "Task", "toolCallId": call_id,
        "toolArgs": args,
        "toolResult": {"details": details},
    });
    if let Some(status) = tool_status {
        value["toolStatus"] = json!(status);
    }
    if let Some(parent) = parent {
        value["parentToolCallId"] = json!(parent);
    }
    ui(value)
}

fn chain_child(id: &str, parent_call: &str, ts: usize) -> UiMessage {
    ui(json!({
        "id": id, "role": "assistant", "content": "child answer",
        "createdAt": ct_ts(ts), "parentToolCallId": parent_call,
        "agentName": "worker",
    }))
}

/// A `chain_task` under an alias tool name the layout scan does not
/// index (it probes the exact `Task` name only).
#[allow(clippy::too_many_arguments)]
fn chain_task_tool(
    id: &str,
    call_id: &str,
    del: Option<&str>,
    args: Value,
    tool_status: Option<&str>,
    parent: Option<&str>,
    ts: usize,
    tool_name: &str,
) -> UiMessage {
    let mut message = chain_task(id, call_id, del, args, tool_status, parent, ts);
    message.tool_name = Some(tool_name.to_string());
    message
}

/// A Task row whose structured result is a verbatim envelope (no
/// `details` wrapper unless the fixture puts one there).
fn chain_task_envelope(
    id: &str,
    call_id: &str,
    args: Value,
    tool_status: Option<&str>,
    ts: usize,
    tool_result: Value,
) -> UiMessage {
    let mut value = json!({
        "id": id, "role": "tool", "content": "", "createdAt": ct_ts(ts),
        "toolName": "Task", "toolCallId": call_id,
        "toolArgs": args,
        "toolResult": tool_result,
    });
    if let Some(status) = tool_status {
        value["toolStatus"] = json!(status);
    }
    ui(value)
}

fn write_chain_fixture(db: &crate::db::test_support::TestDb, messages: Vec<UiMessage>) -> String {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    session.id
}

fn filler_users(start: usize, count: usize, prefix: &str) -> Vec<UiMessage> {
    (0..count)
        .map(|i| user_message(&format!("{prefix}-{i}"), "filler", &ct_ts(start + i)))
        .collect()
}

#[test]
fn chain_title_scoped_main_latest100_crosses_page_and_captured_path() {
    let db = test_db();
    let mut messages = vec![
        user_message("root-user", "root", &ct_ts(0)),
        chain_task(
            "task-1-msg",
            "call-1",
            Some("del-1"),
            json!({"description": "  Root\t title\n  here  ", "agent": "worker"}),
            None,
            None,
            1,
        ),
        chain_child("child-1", "call-1", 2),
    ];
    messages.extend(filler_users(3, 120, "filler"));
    messages.push(chain_task(
        "task-2-msg",
        "call-2",
        Some("del-1"),
        json!({"description": "", "resume": "del-1"}),
        None,
        None,
        200,
    ));
    messages.push(chain_child("child-2", "call-2", 201));
    messages.push(chain_task(
        "task-3-msg",
        "call-3",
        Some("del-1"),
        json!({"description": 42, "resume": "del-1"}),
        None,
        None,
        202,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(203)));
    let id = write_chain_fixture(&db, messages);

    // Bounded latest MAIN page (limit 100): the root Task is outside the
    // page, both resumes inside it still carry the root's normalized title.
    // No projectChildFacts opt-in is sent, so the title fact must not
    // depend on it.
    let page = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert!(
        page.messages.iter().all(|m| m.id != "task-1-msg"),
        "root Task must be outside the latest-100 page"
    );
    assert_eq!(
        find_task(&page, "task-2-msg").chain_description.as_deref(),
        Some("Root title here")
    );
    assert_eq!(
        find_task(&page, "task-3-msg").chain_description.as_deref(),
        Some("Root title here")
    );

    // Hand-derived full-read oracle: earliest non-empty normalized
    // description among the chain's calls in the unbounded read.
    let full = get_session_scoped(&db, &id, SessionReadOptions::default(), HistoryScope::Main)
        .unwrap()
        .unwrap();
    let oracle = full
        .messages
        .iter()
        .filter(|m| {
            matches!(
                m.tool_call_id.as_deref(),
                Some("call-1" | "call-2" | "call-3")
            )
        })
        .filter_map(|m| m.tool_args.as_ref()?.get("description")?.as_str())
        .map(|d| d.split_whitespace().collect::<Vec<_>>().join(" "))
        .find(|d| !d.is_empty());
    assert_eq!(oracle.as_deref(), Some("Root title here"));
    assert_eq!(
        find_task(&page, "task-2-msg").chain_description,
        oracle,
        "bounded fact must equal the full-read oracle title"
    );
    // Unbounded reads stay unstamped (bounded-latest gate).
    assert_eq!(find_task(&full, "task-2-msg").chain_description, None);

    // The off-lock captured production path stamps identically.
    let summary = session_summary(&db, &id).unwrap().unwrap();
    let captured = get_session_scoped_captured(
        db.data_dir(),
        &id,
        summary,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        find_task(&captured, "task-3-msg")
            .chain_description
            .as_deref(),
        Some("Root title here")
    );

    // With projectChildFacts, a row with no folded child facts (task-3 has
    // no child) still carries the chain title.
    let facts_page = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            project_child_facts: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        find_task(&facts_page, "task-3-msg")
            .chain_description
            .as_deref(),
        Some("Root title here")
    );

    // Older pages and announce-ordered reads stay unstamped.
    for options in [
        SessionReadOptions {
            message_limit: Some(100),
            message_before: Some(10),
            ..SessionReadOptions::default()
        },
        SessionReadOptions {
            message_limit: Some(100),
            announce_order: true,
            ..SessionReadOptions::default()
        },
    ] {
        let older = get_session_scoped(&db, &id, options, HistoryScope::Main)
            .unwrap()
            .unwrap();
        assert!(
            older.messages.iter().all(|m| m.chain_description.is_none()),
            "non-latest shapes must carry no chainDescription"
        );
    }
}

#[test]
fn chain_title_edge_cases_scoped_main() {
    let db = test_db();
    let mut messages: Vec<UiMessage> = vec![user_message("root", "root", &ct_ts(0))];
    let push = |m: UiMessage, messages: &mut Vec<UiMessage>| messages.push(m);
    // A: rejected resume (error, no distinct delegation id, no child
    // evidence) neither stamps nor extends the chain; the later accepted
    // resume takes the root title.
    push(
        chain_task(
            "a1",
            "call-a1",
            Some("del-a"),
            json!({"description": "Alpha title"}),
            None,
            None,
            1,
        ),
        &mut messages,
    );
    push(chain_child("a1-child", "call-a1", 2), &mut messages);
    push(
        chain_task(
            "a2",
            "call-a2",
            None,
            json!({"description": "Rejected title", "resume": "del-a"}),
            Some("error"),
            None,
            3,
        ),
        &mut messages,
    );
    push(
        chain_task(
            "a3",
            "call-a3",
            Some("del-a"),
            json!({"description": "", "resume": "del-a"}),
            Some("success"),
            None,
            4,
        ),
        &mut messages,
    );
    push(chain_child("a3-child", "call-a3", 5), &mut messages);
    // B: created-then-failed with a distinct delegation id stays accepted.
    push(
        chain_task(
            "b1",
            "call-b1",
            Some("del-b"),
            json!({"description": "Beta failed"}),
            Some("error"),
            None,
            6,
        ),
        &mut messages,
    );
    // C: non-string root description is skipped; JS whitespace (FEFF,
    // NBSP) normalization applies to the resume's description.
    push(
        chain_task(
            "c1",
            "call-c1",
            Some("del-c"),
            json!({"description": 7}),
            None,
            None,
            7,
        ),
        &mut messages,
    );
    push(
        chain_task(
            "c2",
            "call-c2",
            Some("del-c"),
            json!({"description": "\u{FEFF}  Delta\u{00A0}wave \n", "resume": "del-c"}),
            None,
            None,
            8,
        ),
        &mut messages,
    );
    // D: legacy rows with no delegation id: child evidence accepts the
    // failed root, and a bare call-id resume inherits its title.
    push(
        chain_task(
            "d1",
            "call-d1",
            None,
            json!({"description": "Legacy title"}),
            Some("error"),
            None,
            9,
        ),
        &mut messages,
    );
    push(chain_child("d1-child", "call-d1", 10), &mut messages);
    push(
        chain_task(
            "d2",
            "call-d2",
            None,
            json!({"description": "", "resume": "call-d1"}),
            Some("success"),
            None,
            11,
        ),
        &mut messages,
    );
    // E: nested Tasks keep independent chains.
    push(
        chain_task(
            "e1",
            "call-e1",
            Some("del-e"),
            json!({"description": "Parent title"}),
            None,
            None,
            12,
        ),
        &mut messages,
    );
    push(
        chain_task(
            "e2",
            "call-e2",
            Some("del-e2"),
            json!({"description": "Nested title"}),
            None,
            Some("call-e1"),
            13,
        ),
        &mut messages,
    );
    push(chain_child("e2-child", "call-e2", 14), &mut messages);
    push(
        chain_task(
            "e3",
            "call-e3",
            Some("del-e2"),
            json!({"description": "", "resume": "del-e2"}),
            None,
            Some("call-e1"),
            15,
        ),
        &mut messages,
    );
    // F: duplicate call ids are ambiguous and stay unstamped.
    push(
        chain_task(
            "f1",
            "call-dup",
            Some("del-f1"),
            json!({"description": "Dup one"}),
            None,
            None,
            16,
        ),
        &mut messages,
    );
    push(
        chain_task(
            "f2",
            "call-dup",
            Some("del-f2"),
            json!({"description": "Dup two"}),
            None,
            None,
            17,
        ),
        &mut messages,
    );
    // G: a running call with no delegation id yet is accepted.
    push(
        chain_task(
            "g1",
            "call-g1",
            None,
            json!({"description": "Running title"}),
            Some("running"),
            None,
            18,
        ),
        &mut messages,
    );
    // H: non-object toolArgs carry no description.
    push(
        chain_task(
            "h1",
            "call-h1",
            Some("del-h"),
            json!("not-an-object"),
            None,
            None,
            19,
        ),
        &mut messages,
    );
    push(
        chain_task(
            "h2",
            "call-h2",
            Some("del-h"),
            json!({"description": "Hotel title", "resume": "del-h"}),
            None,
            None,
            20,
        ),
        &mut messages,
    );
    messages.push(user_message("tail", "tail", &ct_ts(21)));
    let id = write_chain_fixture(&db, messages);

    let page = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    let stamp = |mid: &str| find_task(&page, mid).chain_description.clone();
    assert_eq!(stamp("a1").as_deref(), Some("Alpha title"));
    assert_eq!(
        stamp("a2"),
        None,
        "rejected resume neither stamps nor extends"
    );
    assert_eq!(stamp("a3").as_deref(), Some("Alpha title"));
    assert_eq!(stamp("b1").as_deref(), Some("Beta failed"));
    // Title is per alias: c1 answers to del-c, whose earliest described
    // reachable row is c2, so c1 inherits "Delta wave" even though its own
    // description is non-string.
    assert_eq!(stamp("c1").as_deref(), Some("Delta wave"));
    assert_eq!(stamp("c2").as_deref(), Some("Delta wave"));
    assert_eq!(stamp("d1").as_deref(), Some("Legacy title"));
    assert_eq!(stamp("d2").as_deref(), Some("Legacy title"));
    assert_eq!(stamp("e1").as_deref(), Some("Parent title"));
    assert_eq!(stamp("e2").as_deref(), Some("Nested title"));
    assert_eq!(stamp("e3").as_deref(), Some("Nested title"));
    assert_eq!(stamp("f1"), None, "duplicate call id stays unstamped");
    assert_eq!(stamp("f2"), None, "duplicate call id stays unstamped");
    assert_eq!(stamp("g1").as_deref(), Some("Running title"));
    // h1's own toolArgs are non-object (no description of its own), but it
    // answers to del-h, so it inherits h2's alias title.
    assert_eq!(stamp("h1").as_deref(), Some("Hotel title"));
    assert_eq!(stamp("h2").as_deref(), Some("Hotel title"));
}

#[test]
fn chain_title_legacy_bounded_latest_without_scope() {
    let db = test_db();
    let mut messages = vec![
        user_message("root", "root", &ct_ts(0)),
        chain_task(
            "l1",
            "call-l1",
            Some("del-l"),
            json!({"description": "Legacy root"}),
            None,
            None,
            1,
        ),
        chain_child("l1-child", "call-l1", 2),
    ];
    messages.extend(filler_users(3, 120, "lfiller"));
    messages.push(chain_task(
        "l2",
        "call-l2",
        Some("del-l"),
        json!({"description": "", "resume": "del-l"}),
        None,
        None,
        200,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(201)));
    let id = write_chain_fixture(&db, messages);

    let latest = get_session_with_options(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        find_task(&latest, "l2").chain_description.as_deref(),
        Some("Legacy root")
    );

    // An older bounded window and the unbounded read stay unstamped.
    let older = get_session_with_options(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            message_before: Some(10),
            ..SessionReadOptions::default()
        },
    )
    .unwrap()
    .unwrap();
    assert!(older.messages.iter().all(|m| m.chain_description.is_none()));
    let full = get_session_with_options(&db, &id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    assert_eq!(find_task(&full, "l2").chain_description, None);

    // The announce-order bounded shape carries no fact either (same gate
    // as the scoped MAIN read).
    let announced = get_session_with_options(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            announce_order: true,
            ..SessionReadOptions::default()
        },
    )
    .unwrap()
    .unwrap();
    assert!(
        announced
            .messages
            .iter()
            .all(|m| m.chain_description.is_none()),
        "announce-order legacy shape carries no chainDescription"
    );
}

#[test]
fn chain_title_bounded_read_skips_unrelated_task_and_child_bodies() {
    let db = test_db();
    let mut messages = vec![user_message("root", "root", &ct_ts(0))];
    // 200 unrelated Task rows, each with a child body, before the page.
    for i in 0..200usize {
        let call = format!("call-u{i}");
        messages.push(chain_task(
            &format!("u{i}"),
            &call,
            Some(&format!("del-u{i}")),
            json!({"description": "Unrelated title"}),
            None,
            None,
            i % 50,
        ));
        messages.push(chain_child(&format!("u{i}-child"), &call, (i + 1) % 50));
    }
    messages.push(chain_task(
        "r1",
        "call-r",
        Some("del-r"),
        json!({"description": "Bounded root"}),
        None,
        None,
        55,
    ));
    messages.push(chain_child("r1-child", "call-r", 56));
    messages.extend(filler_users(57, 120, "bfiller"));
    messages.push(chain_task(
        "r2",
        "call-r2",
        Some("del-r"),
        json!({"description": "", "resume": "del-r"}),
        None,
        None,
        58,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(59)));
    let id = write_chain_fixture(&db, messages);

    let options = SessionReadOptions {
        message_limit: Some(100),
        ..SessionReadOptions::default()
    };
    // Warm the layout, then measure only the bounded read's line parses.
    let _warm = get_session_scoped(&db, &id, options.clone(), HistoryScope::Main)
        .unwrap()
        .unwrap();
    transcripts::read_stats::reset();
    let page = get_session_scoped(&db, &id, options, HistoryScope::Main)
        .unwrap()
        .unwrap();
    assert_eq!(
        find_task(&page, "r2").chain_description.as_deref(),
        Some("Bounded root")
    );
    let lines = transcripts::read_stats::lines_parsed();
    assert!(
        lines < 150,
        "bounded read parsed {lines} message lines; unrelated Task/child bodies must stay untouched"
    );
    assert_eq!(transcripts::read_stats::pack_record_deserializes(), 0);
}

#[test]
fn chain_title_payload_envelope_semantics() {
    let db = test_db();
    let mut messages: Vec<UiMessage> = vec![user_message("root", "root", &ct_ts(0))];
    // E1: envelope text blocks make the payload the text itself, so the
    // envelope `delegationId` is not a handle; an error row with no
    // distinct id and no child evidence is rejected and unstamped.
    messages.push(chain_task_envelope(
        "e1",
        "call-e1",
        json!({"description": "Envelope text"}),
        Some("error"),
        1,
        json!({"delegationId": "del-env", "content": [{"type": "text", "text": "failed"}]}),
    ));
    // E2: an empty text block still yields a (empty-string) text payload,
    // so the envelope handle is likewise not honored.
    messages.push(chain_task_envelope(
        "e2",
        "call-e2",
        json!({"description": "Empty text"}),
        Some("error"),
        2,
        json!({"delegationId": "del-empty", "content": [{"type": "text", "text": ""}]}),
    ));
    // E3: `details: null` falls through to the text payload; rejected.
    messages.push(chain_task_envelope(
        "e3",
        "call-e3",
        json!({"description": "Null details"}),
        Some("error"),
        3,
        json!({"delegationId": "del-null", "details": null, "content": [{"type": "text", "text": "nope"}]}),
    ));
    // E4: no text blocks at all — the payload is the envelope itself, so
    // its handle is honored and the error row is accepted as distinct.
    messages.push(chain_task_envelope(
        "e4",
        "call-e4",
        json!({"description": "Honored envelope"}),
        Some("error"),
        4,
        json!({"delegationId": "del-honored", "content": [{"type": "image", "data": "x"}]}),
    ));
    // E5: a present details object wins over envelope text.
    messages.push(chain_task_envelope(
        "e5",
        "call-e5",
        json!({"description": "Details wins"}),
        Some("error"),
        5,
        json!({"delegationId": "del-env5", "details": {"delegationId": "del-det5"}, "content": [{"type": "text", "text": "hi"}]}),
    ));
    // B: B2 is accepted through its envelope handle and that handle is
    // its effective alias for its own title query, so B2 joins the
    // `del-b` seed union and inherits B root. (Resume *target* mapping
    // stays details-only; the W chain in the unindexed test pins that.)
    messages.push(chain_task(
        "b1",
        "call-b1",
        Some("del-b"),
        json!({"description": "B root"}),
        None,
        None,
        6,
    ));
    messages.push(chain_task_envelope(
        "b2",
        "call-b2",
        json!({"description": "B own"}),
        Some("error"),
        7,
        json!({"delegationId": "del-b", "content": [{"type": "image", "data": "x"}]}),
    ));
    messages.push(user_message("tail", "tail", &ct_ts(8)));
    let id = write_chain_fixture(&db, messages);
    let page = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    let stamp = |mid: &str| find_task(&page, mid).chain_description.clone();
    assert_eq!(stamp("e1"), None, "envelope text payload carries no handle");
    assert_eq!(stamp("e2"), None, "empty text payload carries no handle");
    assert_eq!(
        stamp("e3"),
        None,
        "details:null falls through to text payload"
    );
    assert_eq!(stamp("e4").as_deref(), Some("Honored envelope"));
    assert_eq!(stamp("e5").as_deref(), Some("Details wins"));
    assert_eq!(stamp("b1").as_deref(), Some("B root"));
    assert_eq!(
        stamp("b2").as_deref(),
        Some("B root"),
        "envelope handle is the effective alias"
    );
}

#[test]
fn chain_title_unindexed_intermediate_omits_downstream() {
    let db = test_db();
    let mut messages: Vec<UiMessage> = vec![user_message("root", "root", &ct_ts(0))];
    // X: root -> functions.Task (unindexed intermediate) -> retained Task.
    // The intermediate is invisible to the layout, so the retained row's
    // resume cannot resolve; it must omit rather than assert its own title.
    messages.push(chain_task(
        "x1",
        "call-x1",
        Some("del-x1"),
        json!({"description": "Root X"}),
        None,
        None,
        1,
    ));
    messages.push(chain_task_tool(
        "x2",
        "call-x2",
        Some("del-x2"),
        json!({"description": "Mid X", "resume": "del-x1"}),
        None,
        None,
        2,
        "functions.Task",
    ));
    messages.push(chain_task(
        "x3",
        "call-x3",
        Some("del-x3"),
        json!({"description": "Later X", "resume": "del-x2"}),
        None,
        None,
        3,
    ));
    // Y: same shape through the `subagent` alias, resumed by bare call id.
    messages.push(chain_task(
        "y1",
        "call-y1",
        Some("del-y1"),
        json!({"description": "Root Y"}),
        None,
        None,
        4,
    ));
    messages.push(chain_task_tool(
        "y2",
        "call-y2",
        Some("del-y2"),
        json!({"description": "Mid Y", "resume": "del-y1"}),
        None,
        None,
        5,
        "subagent",
    ));
    messages.push(chain_task(
        "y3",
        "call-y3",
        Some("del-y3"),
        json!({"description": "Later Y", "resume": "call-y2"}),
        None,
        None,
        6,
    ));
    // Z: a resume naming a delegation that does not exist at all.
    messages.push(chain_task(
        "z1",
        "call-z1",
        Some("del-z1"),
        json!({"description": "Root Z"}),
        None,
        None,
        7,
    ));
    messages.push(chain_task(
        "z2",
        "call-z2",
        Some("del-z2"),
        json!({"description": "Later Z", "resume": "del-ghost"}),
        None,
        None,
        8,
    ));
    // W: the root's handle exists only as an envelope id (no details),
    // so the resume target map (details-only) cannot resolve it; the
    // downstream row omits even though the root itself stamps.
    messages.push(chain_task_envelope(
        "w1",
        "call-w1",
        json!({"description": "Root W"}),
        Some("error"),
        65,
        json!({"delegationId": "del-w", "content": [{"type": "image", "data": "x"}]}),
    ));
    messages.push(chain_task(
        "w2",
        "call-w2",
        Some("del-w2"),
        json!({"description": "Later W", "resume": "del-w"}),
        None,
        None,
        66,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(67)));
    let id = write_chain_fixture(&db, messages);
    let page = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    let stamp = |mid: &str| find_task(&page, mid).chain_description.clone();
    assert_eq!(stamp("w1").as_deref(), Some("Root W"));
    assert_eq!(
        stamp("w2"),
        None,
        "envelope-only handle cannot resolve a resume"
    );
    assert_eq!(stamp("x1").as_deref(), Some("Root X"));
    assert_eq!(stamp("x2"), None, "unindexed intermediate carries no fact");
    assert_eq!(stamp("x3"), None, "unresolvable resume omits downstream");
    assert_eq!(stamp("y1").as_deref(), Some("Root Y"));
    assert_eq!(stamp("y2"), None, "unindexed intermediate carries no fact");
    assert_eq!(
        stamp("y3"),
        None,
        "unresolvable bare resume omits downstream"
    );
    assert_eq!(stamp("z1").as_deref(), Some("Root Z"));
    assert_eq!(
        stamp("z2"),
        None,
        "missing resume evidence omits downstream"
    );
}

#[test]
fn chain_title_undecidable_childof_taints_displaced_next() {
    let db = test_db();
    let mut messages: Vec<UiMessage> = vec![user_message("root", "root", &ct_ts(0))];
    // P -> N1 is the kept childOf link. A later duplicate-call entry
    // (P -> dup) is undecidable from candidate reads; removing the link
    // must taint the displaced N1 as well, or N1 would stamp its own
    // title over a reachability set that no longer includes P.
    messages.push(chain_task(
        "p1",
        "call-p1",
        Some("del-p"),
        json!({"description": "Prior title"}),
        None,
        None,
        1,
    ));
    messages.push(chain_task(
        "n0",
        "call-n0",
        Some("del-n0"),
        json!({"description": "First next", "resume": "del-p"}),
        None,
        None,
        15,
    ));
    messages.push(chain_task(
        "n1",
        "call-n1",
        Some("del-n1"),
        json!({"description": "Next title", "resume": "del-p"}),
        None,
        None,
        2,
    ));
    messages.push(chain_task(
        "n2a",
        "call-n2",
        Some("del-n2"),
        json!({"description": "Dup next", "resume": "del-p"}),
        None,
        None,
        3,
    ));
    messages.push(chain_task(
        "n2b",
        "call-n2",
        Some("del-n2"),
        json!({"description": "Dup next two", "resume": "del-p"}),
        None,
        None,
        4,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(5)));
    let id = write_chain_fixture(&db, messages);
    let page = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    let stamp = |mid: &str| find_task(&page, mid).chain_description.clone();
    assert_eq!(stamp("p1"), None, "undecidable link taints the prior");
    assert_eq!(stamp("n0"), None);
    assert_eq!(
        stamp("n1"),
        None,
        "undecidable link taints the displaced next"
    );
    assert_eq!(stamp("n2a"), None);
    assert_eq!(stamp("n2b"), None);
}

#[test]
fn chain_title_budget_omits_huge_related_alias_component() {
    let db = test_db();
    let mut messages: Vec<UiMessage> = vec![user_message("root", "root", &ct_ts(0))];
    messages.push(chain_task(
        "br",
        "call-br",
        Some("del-br"),
        json!({"description": "Budget root"}),
        None,
        None,
        1,
    ));
    // 80 related resumes sharing the root's delegation id: one giant
    // alias component reachable from the single retained resume.
    for i in 0..80usize {
        messages.push(chain_task(
            &format!("br{i}"),
            &format!("call-br{i}"),
            Some("del-br"),
            json!({"description": "", "resume": "del-br"}),
            None,
            None,
            2 + i,
        ));
    }
    messages.extend(filler_users(200, 120, "bfiller"));
    messages.push(chain_task(
        "br-last",
        "call-br-last",
        Some("del-br"),
        json!({"description": "", "resume": "del-br"}),
        None,
        None,
        400,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(401)));
    let id = write_chain_fixture(&db, messages);
    let options = SessionReadOptions {
        message_limit: Some(100),
        ..SessionReadOptions::default()
    };
    let _warm = get_session_scoped(&db, &id, options.clone(), HistoryScope::Main)
        .unwrap()
        .unwrap();
    transcripts::read_stats::reset();
    let page = get_session_scoped(&db, &id, options, HistoryScope::Main)
        .unwrap()
        .unwrap();
    assert_eq!(
        find_task(&page, "br-last").chain_description,
        None,
        "an over-budget alias component omits the fact instead of unbounded targeted IO"
    );
    let lines = transcripts::read_stats::lines_parsed();
    assert!(
        lines < 150,
        "budget-capped read parsed {lines} lines; the component must not be read"
    );
}

#[test]
fn chain_title_budget_omits_oversized_candidate_payload() {
    let db = test_db();
    let mut messages: Vec<UiMessage> = vec![user_message("root", "root", &ct_ts(0))];
    // One extra candidate row whose line span alone busts the byte
    // budget; the cap must trip on layout spans before any targeted IO.
    messages.push(chain_task(
        "pr",
        "call-pr",
        Some("del-pr"),
        json!({"description": "x".repeat(300_000)}),
        None,
        None,
        1,
    ));
    messages.extend(filler_users(2, 120, "pfiller"));
    messages.push(chain_task(
        "pr-last",
        "call-pr-last",
        Some("del-pr"),
        json!({"description": "", "resume": "del-pr"}),
        None,
        None,
        200,
    ));
    messages.push(user_message("tail", "tail", &ct_ts(201)));
    let id = write_chain_fixture(&db, messages);
    let options = SessionReadOptions {
        message_limit: Some(100),
        ..SessionReadOptions::default()
    };
    let _warm = get_session_scoped(&db, &id, options.clone(), HistoryScope::Main)
        .unwrap()
        .unwrap();
    transcripts::read_stats::reset();
    let page = get_session_scoped(&db, &id, options, HistoryScope::Main)
        .unwrap()
        .unwrap();
    assert_eq!(
        find_task(&page, "pr-last").chain_description,
        None,
        "an over-budget candidate payload omits the fact"
    );
    let lines = transcripts::read_stats::lines_parsed();
    assert!(
        lines < 150,
        "byte-capped read parsed {lines} lines; the oversized row must not be targeted-read"
    );
}

/// A still-`running` launch row: the only shape a snapshot can overlay.
fn chain_running_task(id: &str, call_id: &str, del: &str, args: Value, ts: usize) -> UiMessage {
    ui(json!({
        "id": id, "role": "tool", "content": "", "createdAt": ct_ts(ts),
        "toolName": "Task", "toolCallId": call_id, "toolArgs": args,
        "toolResult": {"details": {
            "delegationId": del, "status": "running", "result": "started",
        }},
    }))
}

/// File an accepted snapshot for one written launch row through the
/// production `accept` path, carrying `payload` as its result/text. The
/// launch row's args (the title evidence) are preserved by `accept`.
fn chain_file_snapshot(
    db: &crate::db::test_support::TestDb,
    id: &str,
    launch_id: &str,
    payload: &str,
) {
    let live = TranscriptPreimage::read(db, id)
        .unwrap()
        .live_records(db, id)
        .unwrap();
    let launch = live.iter().find(|r| r.id == launch_id).unwrap().clone();
    let mut snapshot = launch.clone();
    let block = snapshot
        .blocks
        .as_array_mut()
        .and_then(|blocks| blocks.iter_mut().find(|b| b["type"] == "tool_call"))
        .unwrap();
    block["result"]["details"]["status"] = json!("completed");
    block["result"]["text"] = json!(payload);
    block["text"] = json!(payload);
    transcripts::snapshots::accept(db.data_dir(), id, &launch, &snapshot, &ct_ts(900)).unwrap();
}

fn chain_snapshot_fixture(
    db: &crate::db::test_support::TestDb,
    roots: Vec<UiMessage>,
    root_payloads: &[&str],
) -> String {
    let mut messages = vec![user_message("snap-root-user", "root", &ct_ts(0))];
    messages.extend(roots);
    messages.extend(filler_users(10, 120, "snapfiller"));
    messages.push(chain_task(
        "snap-seed",
        "call-snap-seed",
        Some("del-snap"),
        json!({"description": "", "resume": "del-snap"}),
        None,
        None,
        500,
    ));
    messages.push(user_message("snap-tail", "tail", &ct_ts(501)));
    let id = write_chain_fixture(db, messages);
    let launch_ids: Vec<String> = root_payloads
        .iter()
        .zip(["snap-root-a", "snap-root-b"])
        .map(|(payload, launch_id)| {
            chain_file_snapshot(db, &id, launch_id, payload);
            launch_id.to_string()
        })
        .collect();
    assert_eq!(launch_ids.len(), root_payloads.len());
    id
}

fn chain_snapshot_page(
    db: &crate::db::test_support::TestDb,
    id: &str,
) -> crate::sessions::SessionDetail {
    get_session_scoped(
        db,
        id,
        SessionReadOptions {
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap()
}

#[test]
fn chain_title_huge_snapshot_offpage_candidate_omits_without_title_clone() {
    let db = test_db();
    let payload = "x".repeat(2 * 1024 * 1024);
    let id = chain_snapshot_fixture(
        &db,
        vec![chain_running_task(
            "snap-root-a",
            "call-snap-root-a",
            "del-snap",
            json!({"description": "Snapshot root title"}),
            1,
        )],
        &[&payload],
    );
    // Warm layout + snapshot cache through the page read itself, then
    // measure only the title-attributable work of the next read. The
    // retained seed has no snapshot, so the page overlay clones none.
    let _warm = chain_snapshot_page(&db, &id);
    transcripts::read_stats::reset();
    let clones_before = transcripts::snapshots::overlay_snapshot_clones_for_tests();
    let scans_before = transcripts::snapshots::overlay_full_scans_for_tests(db.data_dir(), &id);
    let page = chain_snapshot_page(&db, &id);
    assert_eq!(
        find_task(&page, "snap-seed").chain_description,
        None,
        "a multi-MiB snapshot for an off-page candidate must omit the optional fact"
    );
    let clones = transcripts::snapshots::overlay_snapshot_clones_for_tests() - clones_before;
    assert_eq!(
        clones, 0,
        "optional title work must not clone the oversized snapshot body before the budget check"
    );
    let scans =
        transcripts::snapshots::overlay_full_scans_for_tests(db.data_dir(), &id) - scans_before;
    assert_eq!(scans, 0, "optional title work must not rescan the sidecar");
    let lines = transcripts::read_stats::lines_parsed();
    assert!(lines < 150, "budget-capped read parsed {lines} lines");
}

#[test]
fn chain_title_small_snapshot_offpage_candidate_still_stamps() {
    let db = test_db();
    let id = chain_snapshot_fixture(
        &db,
        vec![chain_running_task(
            "snap-root-a",
            "call-snap-root-a",
            "del-snap",
            json!({"description": "Snapshot root title"}),
            1,
        )],
        &["settled small report"],
    );
    let _warm = chain_snapshot_page(&db, &id);
    let clones_before = transcripts::snapshots::overlay_snapshot_clones_for_tests();
    let page = chain_snapshot_page(&db, &id);
    assert_eq!(
        find_task(&page, "snap-seed").chain_description.as_deref(),
        Some("Snapshot root title"),
        "a warm resident snapshot under budget still supplies the title"
    );
    let clones = transcripts::snapshots::overlay_snapshot_clones_for_tests() - clones_before;
    assert_eq!(
        clones, 1,
        "exactly the one bounded extra-candidate snapshot is cloned"
    );
}

#[test]
fn chain_title_cumulative_snapshot_spans_over_budget_omit_without_clones() {
    let db = test_db();
    // Each snapshot line is ~160 KiB (payload duplicated in result and
    // text): individually under the 256 KiB budget, cumulatively over.
    let payload_a = "a".repeat(80_000);
    let payload_b = "b".repeat(80_000);
    let id = chain_snapshot_fixture(
        &db,
        vec![
            chain_running_task(
                "snap-root-a",
                "call-snap-root-a",
                "del-snap",
                json!({"description": "Cumulative root A"}),
                1,
            ),
            chain_running_task(
                "snap-root-b",
                "call-snap-root-b",
                "del-snap",
                json!({"description": "Cumulative root B"}),
                2,
            ),
        ],
        &[&payload_a, &payload_b],
    );
    let _warm = chain_snapshot_page(&db, &id);
    let clones_before = transcripts::snapshots::overlay_snapshot_clones_for_tests();
    let page = chain_snapshot_page(&db, &id);
    assert_eq!(
        find_task(&page, "snap-seed").chain_description,
        None,
        "cumulative snapshot spans over the remaining budget omit the fact"
    );
    let clones = transcripts::snapshots::overlay_snapshot_clones_for_tests() - clones_before;
    assert_eq!(
        clones, 0,
        "no candidate snapshot may be cloned once the cumulative span budget is exceeded"
    );
}
