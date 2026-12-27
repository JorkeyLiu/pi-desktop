//! `delegationRuns: true` opt-in coverage (ADR 0360): durable per-`Task`-call
//! run records serve the bounded MAIN display read and the unbounded runtime
//! cold-start read, echoing `delegationRuns: true` only when a run-record
//! path actually served the answer.
//!
//! Every test writes through the real `append_message` flow — main user row,
//! assistant `Task` call launched `running`, packed child rows, same-id
//! `Task` progress/settlement snapshots, `TaskWait`, final main assistant,
//! and (where the scenario needs it) a late child append — never hand-built
//! run files, mirroring `history_scope_tests.rs` fixtures.
//!
//! Wiring this file needs (main implementer): in `sessions.rs` near the other
//! `#[cfg(test)] mod …_tests;` lines (around line 8036),
//! `#[cfg(test)] mod delegation_runs_tests;`, plus the production surface the
//! helpers below call: `SessionReadOptions::delegation_runs: bool`,
//! `SessionDetail::delegation_runs: Option<bool>` and
//! `SessionDetail::delegation_run_history:
//! Option<Vec<DelegationRunHistoryEntry>>` (both serde camelCase, skipped
//! when `None`; history only on the runtime read), the scoped/legacy reads
//! honouring the flag, and `runtime_projection::
//! get_session_runtime_projection(db, id, delegation_runs: bool)`.
//!
//! Recovery semantics pinned here follow
//! `packages/agent-runtime/src/delegation-recovery.ts`: the served final row
//! per call is the last assistant child row that is not an error row and has
//! trimmed-non-empty content (lines 351-359), kept only when its `agentName`
//! exactly equals the name the `Task` row recorded via the shared persisted
//! identity (lines 367-370); `lastRowAt` is the newest `createdAt` over ALL
//! child rows of the call, trailing non-assistant rows included (lines
//! 347-350).

use super::*;
use crate::transcripts::scope::HistoryScope;
use serde_json::{json, Value};

const CALL: &str = "call-1";
const CALL2: &str = "call-2";
const CALL3: &str = "call-3";
const TASK_MSG: &str = "task-msg";
const AGENT: &str = "worker";

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ui(value: Value) -> UiMessage {
    serde_json::from_value(value).unwrap()
}

fn stamp(index: usize) -> String {
    format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
}

fn user_message(id: &str, ts: usize) -> UiMessage {
    ui(json!({ "id": id, "role": "user", "content": id, "createdAt": stamp(ts) }))
}

/// A `Task` tool row for `CALL` at the shared launched message id. Settlement
/// and progress refreshes reuse the same id, exactly like the runtime's
/// snapshot appends: `append_message` routes them to the snapshot sidecar.
fn task_message(status: &str, ts: usize) -> UiMessage {
    task_row(TASK_MSG, CALL, "delegation-1", status, ts)
}

fn task_row(id: &str, call: &str, delegation: &str, status: &str, ts: usize) -> UiMessage {
    ui(json!({
        "id": id, "role": "tool", "content": "", "createdAt": stamp(ts),
        "toolName": "Task", "toolCallId": call, "toolStatus": "success",
        "toolArgs": { "agent": AGENT, "task": "do the thing" },
        "toolResult": { "details": {
            "delegationId": delegation, "agent": AGENT, "status": status,
            "startedAt": 1_700_000_000_000i64,
        }},
    }))
}

fn taskwait_message(ts: usize) -> UiMessage {
    ui(json!({
        "id": "taskwait-msg", "role": "tool", "content": "", "createdAt": stamp(ts),
        "toolName": "TaskWait", "toolCallId": "wait-1", "toolStatus": "success",
        "toolResult": { "details": { "delegations": [
            { "delegationId": "delegation-1", "status": "completed", "report": "settled final" },
        ]}},
    }))
}

fn child_assistant(id: &str, content: &str, ts: usize, parent: &str) -> UiMessage {
    child_assistant_full(id, content, None, None, Some(AGENT), parent, ts, false)
}

fn child_assistant_full(
    id: &str,
    content: &str,
    thinking: Option<&str>,
    usage: Option<Value>,
    agent_name: Option<&str>,
    parent: &str,
    ts: usize,
    error_row: bool,
) -> UiMessage {
    let mut value = json!({
        "id": id, "role": "assistant", "content": content, "createdAt": stamp(ts),
        "parentToolCallId": parent, "agentName": agent_name,
    });
    if let Some(thinking) = thinking {
        value["thinking"] = json!(thinking);
    }
    if let Some(usage) = usage {
        value["usage"] = usage;
    }
    if error_row {
        value["status"] = json!("error");
        value["error"] = json!({ "code": "provider", "message": "boom" });
    }
    ui(value)
}

fn usage(input: i64, output: i64) -> Value {
    json!({ "inputTokens": input, "outputTokens": output, "totalTokens": input + output })
}

fn child_tool(id: &str, tool: &str, ts: usize, parent: &str) -> UiMessage {
    ui(json!({
        "id": id, "role": "tool", "content": "tool output", "createdAt": stamp(ts),
        "parentToolCallId": parent, "agentName": AGENT,
        "toolName": tool, "toolCallId": format!("{id}-call"),
        "toolArgs": { "path": "src/lib.rs" }, "toolResult": "alpha\nbeta",
        "toolStatus": "completed",
    }))
}

fn append(db: &crate::db::test_support::TestDb, session_id: &str, message: &UiMessage) {
    append_message(db, session_id, message, None).unwrap();
}

fn ids(detail: &SessionDetail) -> Vec<&str> {
    detail.messages.iter().map(|m| m.id.as_str()).collect()
}

fn find<'a>(detail: &'a SessionDetail, id: &str) -> &'a UiMessage {
    detail
        .messages
        .iter()
        .find(|m| m.id == id)
        .unwrap_or_else(|| panic!("message {id} present in {:?}", ids(detail)))
}

/// The ordinary eligible flow: root user, `Task` launched running, child
/// thinking+text+usage, child `Read` tool, same-id settlement snapshot,
/// `TaskWait`, final main assistant.
fn standard_flow(db: &crate::db::test_support::TestDb, session_id: &str) {
    append(db, session_id, &user_message("root-user", 0));
    append(db, session_id, &task_message("running", 1));
    append(
        db,
        session_id,
        &child_assistant_full(
            "child-final",
            "settled final",
            Some("worked through it"),
            Some(usage(120, 30)),
            Some(AGENT),
            CALL,
            2,
            false,
        ),
    );
    append(db, session_id, &child_tool("child-read", "Read", 3, CALL));
    append(db, session_id, &task_message("completed", 4));
    append(db, session_id, &taskwait_message(5));
    append(
        db,
        session_id,
        &ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(6) }),
        ),
    );
}

fn fresh_session() -> (crate::db::test_support::TestDb, String) {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    (db, session.id)
}

fn display_read(
    db: &crate::db::test_support::TestDb,
    id: &str,
    delegation_runs: bool,
    content_limit: Option<usize>,
) -> SessionDetail {
    get_session_scoped(
        db,
        id,
        SessionReadOptions {
            message_limit: Some(50),
            content_limit,
            project_child_facts: true,
            delegation_runs,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap()
}

/// The runtime (`runtimeProjection` + `delegationRuns`) cold read.
/// Assumed seam (runtime/RPC specialist): `get_session_runtime_`
/// projection(db, id, delegation_runs)` serving `delegationRuns: true`
/// plus one `delegationRunHistory` entry per record-served call on the
/// returned `SessionDetail`. Retarget here only if that lands elsewhere.
fn runtime_runs_read(db: &crate::db::test_support::TestDb, id: &str) -> SessionDetail {
    runtime_projection::get_session_runtime_projection(db, id, true)
        .unwrap()
        .unwrap()
        .detail
}

fn runtime_legacy_read(db: &crate::db::test_support::TestDb, id: &str) -> SessionDetail {
    runtime_projection::get_session_runtime_projection(db, id, false)
        .unwrap()
        .unwrap()
        .detail
}

/// The `delegationRunHistory` entry for one call, when history is served.
fn history_entry<'a>(
    detail: &'a SessionDetail,
    call: &str,
) -> Option<&'a DelegationRunHistoryEntry> {
    detail
        .delegation_run_history
        .as_deref()
        .and_then(|entries| entries.iter().find(|entry| entry.call_id == call))
}

fn assert_facts_eq(actual: &ChildRunFacts, expected: &ChildRunFacts) {
    assert_eq!(
        actual.first_agent_name, expected.first_agent_name,
        "firstAgentName"
    );
    assert_eq!(actual.has_run_facts, expected.has_run_facts, "hasRunFacts");
    assert_eq!(actual.has_answer, expected.has_answer, "hasAnswer");
    assert_eq!(actual.latest_usage, expected.latest_usage, "latestUsage");
}

/// Facts may be absent on both sides together (a projection that folded
/// nothing omits the field rather than serving an all-empty object).
fn assert_facts_opt_eq(actual: &SessionDetail, expected: &SessionDetail, task_id: &str) {
    match (
        find(actual, task_id).child_run_facts.as_ref(),
        find(expected, task_id).child_run_facts.as_ref(),
    ) {
        (Some(a), Some(e)) => assert_facts_eq(a, e),
        (None, None) => {}
        (a, e) => panic!("facts presence differs: delegated {a:?} vs legacy {e:?}"),
    }
}

fn task_facts<'a>(detail: &'a SessionDetail, task_id: &str) -> &'a ChildRunFacts {
    find(detail, task_id)
        .child_run_facts
        .as_ref()
        .unwrap_or_else(|| panic!("{task_id} carries childRunFacts"))
}

fn run_file(
    db: &crate::db::test_support::TestDb,
    session_id: &str,
    suffix: &str,
) -> std::path::PathBuf {
    transcripts::base_dir(db.data_dir()).join(format!("{session_id}{suffix}"))
}

/// Flip the first hex digit inside one named JSON string field's value.
/// The head's leading `v` is a version number, not a digest: flipping it
/// exercises the unsupported-version path, not head tampering.
fn flip_hex_digit_in_field(path: &std::path::Path, field: &str) {
    let mut text = std::fs::read_to_string(path).unwrap();
    let marker = format!("\"{field}\":\"");
    let field_at = text.find(&marker).expect("field present");
    let value_at = field_at + marker.len();
    let at = value_at
        + text[value_at..]
            .find(|c: char| c.is_ascii_hexdigit())
            .expect("hex digit in field value");
    let replacement = if text.as_bytes()[at] == b'0' {
        "1"
    } else {
        "0"
    };
    text.replace_range(at..at + 1, replacement);
    std::fs::write(path, text).unwrap();
}

fn work_session_run_ids<'a>(detail: &'a SessionDetail, parent: &str) -> Vec<&'a str> {
    detail
        .messages
        .iter()
        .filter(|m| m.parent_tool_call_id.as_deref() == Some(parent))
        .map(|m| m.id.as_str())
        .collect()
}

#[test]
fn delegation_runs_display_echoes_and_matches_legacy_facts() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);

    let delegated = display_read(&db, &id, true, None);
    assert_eq!(
        delegated.delegation_runs,
        Some(true),
        "actually served by run records"
    );
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(legacy.delegation_runs, None, "legacy read never echoes");
    // History metadata rides only the runtime read, never display.
    assert_eq!(delegated.delegation_run_history, None);
    assert_eq!(legacy.delegation_run_history, None);

    // Same page shape: structural Task row kept, cold children omitted.
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_eq!(
        ids(&delegated),
        vec!["root-user", TASK_MSG, "taskwait-msg", "main-final"]
    );

    let facts = task_facts(&delegated, TASK_MSG);
    assert_facts_eq(facts, task_facts(&legacy, TASK_MSG));
    assert_eq!(facts.first_agent_name.as_deref(), Some(AGENT));
    assert!(facts.has_run_facts && facts.has_answer);
    assert_eq!(facts.latest_usage.as_ref().unwrap().input_tokens, 120);
}

#[test]
fn delegation_runs_display_matches_legacy_at_content_limits_incl_below_three_and_whitespace() {
    // Long child text/thinking: past the cap the served text is the truncation
    // marker (trimmed-non-empty exactly when limit >= 3); whitespace-only
    // long text is empty until the cap itself manufactures the marker.
    for (make, label) in [
        (
            (|db: &crate::db::test_support::TestDb, id: &str| {
                append(db, id, &user_message("root-user", 0));
                append(db, id, &task_message("running", 1));
                append(
                    db,
                    id,
                    &child_assistant_full(
                        "child-long",
                        "abcdefgh",
                        Some("thinkinglong"),
                        Some(usage(10, 5)),
                        Some(AGENT),
                        CALL,
                        2,
                        false,
                    ),
                );
                append(db, id, &task_message("completed", 3));
            }) as fn(&crate::db::test_support::TestDb, &str),
            "long",
        ),
        (
            (|db: &crate::db::test_support::TestDb, id: &str| {
                append(db, id, &user_message("root-user", 0));
                append(db, id, &task_message("running", 1));
                append(
                    db,
                    id,
                    &child_assistant_full(
                        "child-ws",
                        "          ",
                        Some("            "),
                        None,
                        Some(AGENT),
                        CALL,
                        2,
                        false,
                    ),
                );
                append(db, id, &task_message("completed", 3));
            }) as fn(&crate::db::test_support::TestDb, &str),
            "whitespace",
        ),
    ] {
        let (db, id) = fresh_session();
        make(&db, &id);
        for limit in [
            Some(0),
            Some(1),
            Some(2),
            Some(3),
            Some(4),
            Some(8),
            Some(10),
            None,
        ] {
            let delegated = display_read(&db, &id, true, limit);
            assert_eq!(
                delegated.delegation_runs,
                Some(true),
                "{label} limit {limit:?} must be served by run records"
            );
            let legacy = display_read(&db, &id, false, limit);
            assert_facts_opt_eq(&delegated, &legacy, TASK_MSG);
        }
        // This fixture's only child sits at physical index 2, outside the
        // counted page span (root user + Task row), so records attach no
        // facts at ANY cap — the <3 bite is pinned by the equivalence loop
        // above (both sides absent), not by a served facts object here.
        if label == "long" {
            for limit in [Some(2), Some(3)] {
                assert!(
                    find(&display_read(&db, &id, true, limit), TASK_MSG)
                        .child_run_facts
                        .is_none(),
                    "limit {limit:?}: trailing child outside span serves no facts"
                );
            }
        }
    }
}

#[test]
fn delegation_runs_runtime_keeps_structure_final_row_and_omits_chatter() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);

    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    // One history entry for the shortened call: retained final counts as a
    // child; the Read is counted in the read stats but omitted as a row.
    let history = runtime
        .delegation_run_history
        .as_ref()
        .expect("history served");
    assert_eq!(history.len(), 1);
    let entry = history_entry(&runtime, CALL).expect("call-1 history");
    assert_eq!(entry.child_count, 2);
    assert_eq!(entry.read_files, vec!["src/lib.rs".to_string()]);
    assert_eq!(entry.read_line_count, 2);
    assert_eq!(
        entry.last_row_at,
        Some(crate::db::ts_to_ms(&stamp(3)) as u64)
    );
    // Parent chronology + structural Task/TaskWait rows, ordinary child
    // chatter (the Read tool row) omitted entirely, final assistant kept.
    assert_eq!(
        ids(&runtime),
        vec![
            "root-user",
            TASK_MSG,
            "child-final",
            "taskwait-msg",
            "main-final"
        ]
    );
    let final_row = find(&runtime, "child-final");
    assert_eq!(final_row.content, "settled final");
    assert_eq!(final_row.thinking.as_deref(), Some("worked through it"));
    assert_eq!(final_row.usage.as_ref().unwrap().total_tokens, 150);
    assert_eq!(final_row.agent_name.as_deref(), Some(AGENT));
    assert_eq!(final_row.parent_tool_call_id.as_deref(), Some(CALL));
    // The TaskWait batch that delivered the report stays structural.
    let wait = find(&runtime, "taskwait-msg");
    assert_eq!(wait.tool_name.as_deref(), Some("TaskWait"));

    // Legacy runtime alone keeps shells and never echoes.
    let legacy = runtime_legacy_read(&db, &id);
    assert_eq!(legacy.delegation_runs, None);
    assert_eq!(legacy.delegation_run_history, None);
    assert!(
        ids(&legacy).contains(&"child-read"),
        "legacy runtime shells the Read row"
    );
}

#[test]
fn delegation_runs_runtime_final_is_settled_assistant_per_call_per_recovery_gate() {
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));

    // Call 1: an early match, a mismatched-agent row, an error row and a
    // whitespace row after it — none of those overwrite the recovery
    // candidate; the last qualifying row is the settled final.
    append(
        &db,
        &id,
        &task_row("call1-msg", CALL, "delegation-1", "running", 1),
    );
    append(
        &db,
        &id,
        &child_assistant("c1-early", "early report", 2, CALL),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-mismatch",
            "mismatch report",
            None,
            None,
            Some("other"),
            CALL,
            3,
            false,
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-error",
            "error report",
            None,
            None,
            Some(AGENT),
            CALL,
            4,
            true,
        ),
    );
    append(&db, &id, &child_assistant("c1-empty", "   ", 5, CALL));
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-final",
            "settled final",
            None,
            Some(usage(7, 3)),
            Some(AGENT),
            CALL,
            6,
            false,
        ),
    );
    append(
        &db,
        &id,
        &task_row("call1-msg", CALL, "delegation-1", "completed", 7),
    );

    // Call 2: the last qualifying row carries another agent's name. Recovery
    // overwrites its candidate with that row and then gates it out by exact
    // agentName equality, so no final row is served for this call.
    append(
        &db,
        &id,
        &task_row("call2-msg", CALL2, "delegation-2", "running", 8),
    );
    append(
        &db,
        &id,
        &child_assistant("c2-good", "will be gated", 9, CALL2),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c2-mismatch",
            "nameless winner",
            None,
            None,
            Some("other"),
            CALL2,
            10,
            false,
        ),
    );
    append(
        &db,
        &id,
        &task_row("call2-msg", CALL2, "delegation-2", "completed", 11),
    );

    // Call 3: the last qualifying row has no agentName at all (and an earlier
    // row has an empty one) — presence is required, so again no final row.
    append(
        &db,
        &id,
        &task_row("call3-msg", CALL3, "delegation-3", "running", 12),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-named",
            "will be gated",
            None,
            None,
            Some(AGENT),
            CALL3,
            13,
            false,
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-empty",
            "empty agent final",
            None,
            None,
            Some(""),
            CALL3,
            14,
            false,
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-noname",
            "final without agent",
            None,
            None,
            None,
            CALL3,
            14,
            false,
        ),
    );
    append(
        &db,
        &id,
        &task_row("call3-msg", CALL3, "delegation-3", "completed", 15),
    );

    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["c1-final"]);
    let settled = find(&runtime, "c1-final");
    assert_eq!(settled.content, "settled final");
    assert_eq!(settled.usage.as_ref().unwrap().total_tokens, 10);
    assert!(
        work_session_run_ids(&runtime, CALL2).is_empty(),
        "mismatch-gated call serves no final row"
    );
    assert!(
        work_session_run_ids(&runtime, CALL3).is_empty(),
        "agentless final serves no row"
    );
    // Structural Task rows for every call survive regardless.
    for task in ["call1-msg", "call2-msg", "call3-msg"] {
        assert!(ids(&runtime).contains(&task), "{task} retained");
    }
}

#[test]
fn delegation_runs_runtime_history_last_row_at_is_max_and_read_stats_dedup_per_call() {
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(&db, &id, &task_message("running", 1));
    append(
        &db,
        &id,
        &child_assistant("child-final", "settled final", 2, CALL),
    );
    // Trailing reads after the final assistant. The second appends with an
    // EARLIER createdAt than the first, so `lastRowAt` (max epoch ms over
    // ALL children, not last-appended) is still stamp(9). Same target path:
    // deduped in `readFiles`, line counts summed (2 + 1).
    append(&db, &id, &child_tool("child-read-tail", "Read", 9, CALL));
    append(
        &db,
        &id,
        &ui(json!({
            "id": "child-read-again", "role": "tool", "content": "tool output",
            "createdAt": stamp(8), "parentToolCallId": CALL, "agentName": AGENT,
            "toolName": "Read", "toolCallId": "child-read-again-call",
            "toolArgs": { "path": "src/lib.rs" }, "toolResult": "gamma",
            "toolStatus": "completed",
        })),
    );
    append(&db, &id, &task_message("completed", 10));
    // A second shortened call carries its own entry (its Grep is a read tool).
    append(
        &db,
        &id,
        &task_row("call2-msg", CALL2, "delegation-2", "running", 11),
    );
    append(
        &db,
        &id,
        &child_assistant("c2-final", "second final", 12, CALL2),
    );
    append(&db, &id, &child_tool("c2-read", "Grep", 13, CALL2));
    append(
        &db,
        &id,
        &task_row("call2-msg", CALL2, "delegation-2", "completed", 14),
    );

    // Record level: `lastRowAt` folds the maximum child timestamp.
    let layout = transcripts::layout::session_layout(db.data_dir(), &id).unwrap();
    let view = match transcripts::delegation_runs::load_runs(db.data_dir(), &id, &layout).unwrap() {
        transcripts::delegation_runs::LoadedRuns::Ready(view) => view,
        transcripts::delegation_runs::LoadedRuns::Absent => panic!("no run records recorded"),
        transcripts::delegation_runs::LoadedRuns::Stale => panic!("run view is stale"),
    };
    let record = view.by_call.get(CALL).expect("call-1 record");
    assert_eq!(
        record.last_row_at_ms,
        Some(crate::db::ts_to_ms(&stamp(9)) as u64)
    );
    assert_eq!(record.final_assistant.as_ref().unwrap().id, "child-final");

    // Runtime metadata, not a synthetic child row: one entry per call.
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    let history = runtime
        .delegation_run_history
        .as_ref()
        .expect("history served");
    assert_eq!(history.len(), 2);
    let entry = history_entry(&runtime, CALL).expect("call-1 history");
    assert_eq!(entry.child_count, 3);
    assert_eq!(entry.read_files, vec!["src/lib.rs".to_string()]);
    assert_eq!(entry.read_line_count, 3);
    assert_eq!(
        entry.last_row_at,
        Some(crate::db::ts_to_ms(&stamp(9)) as u64)
    );
    let entry2 = history_entry(&runtime, CALL2).expect("call-2 history");
    assert_eq!(entry2.child_count, 2);
    assert_eq!(entry2.read_files, vec!["src/lib.rs".to_string()]);
    assert_eq!(entry2.read_line_count, 2);
    assert_eq!(
        entry2.last_row_at,
        Some(crate::db::ts_to_ms(&stamp(13)) as u64)
    );
}

#[test]
fn delegation_runs_late_child_append_after_settlement_updates_final_and_usage() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    let before = runtime_runs_read(&db, &id);
    assert_eq!(work_session_run_ids(&before, CALL), vec!["child-final"]);

    // A late child lands after the run settled (and after TaskWait filed).
    append(
        &db,
        &id,
        &child_assistant_full(
            "child-late",
            "late final",
            Some("late thinking"),
            Some(usage(200, 50)),
            Some(AGENT),
            CALL,
            8,
            false,
        ),
    );

    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["child-late"]);
    assert_eq!(find(&runtime, "child-late").content, "late final");
    let late_display = display_read(&db, &id, true, None);
    let facts = task_facts(&late_display, TASK_MSG);
    assert_eq!(facts.latest_usage.as_ref().unwrap().input_tokens, 200);
}

#[test]
fn delegation_runs_same_id_settlement_snapshot_after_restart_stays_eligible() {
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(&db, &id, &task_message("running", 1));
    append(
        &db,
        &id,
        &child_assistant("child-1", "first final", 2, CALL),
    );

    // Restart: drop the in-process run cache, then the normal same-id
    // progress + settlement snapshot appends arrive through append_message.
    transcripts::delegation_runs::reset_cache_for_tests();
    append(&db, &id, &task_message("running", 3));
    append(&db, &id, &task_message("completed", 4));
    append(
        &db,
        &id,
        &child_assistant_full(
            "child-2",
            "post-restart final",
            None,
            Some(usage(33, 7)),
            Some(AGENT),
            CALL,
            5,
            false,
        ),
    );
    append(
        &db,
        &id,
        &ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(6) }),
        ),
    );

    // Exactly one Task row, settled, and the run remains record-served.
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    let task_occurrences = ids(&runtime).iter().filter(|&&row| row == TASK_MSG).count();
    assert_eq!(task_occurrences, 1);
    assert_eq!(
        find(&runtime, TASK_MSG).tool_result.as_ref().unwrap()["details"]["status"],
        json!("completed")
    );
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["child-2"]);
    let post_restart = display_read(&db, &id, true, None);
    let facts = task_facts(&post_restart, TASK_MSG);
    assert_eq!(facts.latest_usage.as_ref().unwrap().total_tokens, 40);
}

#[test]
fn delegation_runs_tampered_head_snap_or_tail_fails_closed() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );

    let head_path = run_file(&db, &id, ".delegation-runs.head");
    let head_text = std::fs::read_to_string(&head_path).unwrap();
    let gen: u64 = serde_json::from_str::<Value>(&head_text).unwrap()["gen"]
        .as_u64()
        .unwrap();
    let snap_path = run_file(&db, &id, &format!(".delegation-runs.gen{gen}.snap"));
    let tail_path = run_file(&db, &id, &format!(".delegation-runs.gen{gen}.tail"));
    let snap_bytes = std::fs::read(&snap_path).unwrap();
    let tail_bytes = std::fs::read(&tail_path).unwrap();

    for target in [&head_path, &snap_path, &tail_path] {
        if target == &head_path {
            // Tamper the head's own digest bind, not its version field.
            flip_hex_digit_in_field(target, "snapPay");
        } else {
            // Snap header and tail lines bind via their `pay` digests.
            flip_hex_digit_in_field(target, "pay");
        }
        let error = get_session_scoped(
            &db,
            &id,
            SessionReadOptions {
                message_limit: Some(50),
                project_child_facts: true,
                delegation_runs: true,
                ..SessionReadOptions::default()
            },
            HistoryScope::Main,
        )
        .unwrap_err();
        assert!(
            error.to_string().contains("delegation-runs"),
            "tampered {} must fail closed, got: {error}",
            target.display()
        );
        // The legacy facts read does not consult run files and still answers.
        assert_eq!(display_read(&db, &id, false, None).delegation_runs, None);
        // Restore the pristine bytes for the next target.
        std::fs::write(&head_path, &head_text).unwrap();
        std::fs::write(&snap_path, &snap_bytes).unwrap();
        std::fs::write(&tail_path, &tail_bytes).unwrap();
    }
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );
}

#[test]
fn delegation_runs_unsupported_head_version_fails_closed_not_fallback() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    let head_path = run_file(&db, &id, ".delegation-runs.head");
    let mut head: Value =
        serde_json::from_str(&std::fs::read_to_string(&head_path).unwrap()).unwrap();
    head["v"] = json!(999);
    std::fs::write(&head_path, format!("{head}\n")).unwrap();

    let result = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(50),
            project_child_facts: true,
            delegation_runs: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    );
    assert!(
        result.is_err(),
        "a present but unsupported head is invalid, never legacy"
    );
    // Legacy paths are unaffected by the foreign run files.
    assert!(display_read(&db, &id, false, None).messages.len() > 1);
}

fn corrupt_pack_body(db: &crate::db::test_support::TestDb, session_id: &str) {
    let dir = transcripts::base_dir(db.data_dir());
    let pack = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            let name = path.file_name().unwrap().to_str().unwrap().to_string();
            name.starts_with(&format!("{session_id}.children.gen")) && name.ends_with(".pack")
        })
        .expect("packed child file present");
    let mut bytes = std::fs::read(&pack).unwrap();
    // Flip a byte inside the recorded body text when visible (same length,
    // still well-formed) so only the frame checksum can catch it.
    let needle = b"settled final";
    if let Some(at) = bytes.windows(needle.len()).position(|w| w == needle) {
        bytes[at] ^= 0x01;
    } else {
        let at = bytes.len() / 2;
        bytes[at] ^= 0x01;
    }
    std::fs::write(&pack, bytes).unwrap();
}

#[test]
fn delegation_runs_body_only_corruption_is_deferred_then_caught_by_full_detail() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    corrupt_pack_body(&db, &id);

    // The run-record reads never open child bodies: both shapes still serve.
    let display = display_read(&db, &id, true, None);
    assert_eq!(display.delegation_runs, Some(true));
    assert_eq!(
        task_facts(&display, TASK_MSG)
            .latest_usage
            .as_ref()
            .unwrap()
            .total_tokens,
        150
    );
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    assert_eq!(find(&runtime, "child-final").content, "settled final");

    // A canonical/detail read that actually opens the body fails closed.
    assert!(
        get_session(&db, &id).is_err(),
        "full detail must catch body corruption"
    );
}

#[test]
fn delegation_runs_standalone_flags_keep_legacy_full_integrity() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    // Healthy: standalone flags answer legacy-shaped, with no echo.
    assert_eq!(display_read(&db, &id, false, None).delegation_runs, None);
    assert_eq!(runtime_legacy_read(&db, &id).delegation_runs, None);

    corrupt_pack_body(&db, &id);
    // Without the opt-in the legacy integrity rules are untouched: reads that
    // resolve child bodies fail on the corrupt frame.
    assert!(
        get_session(&db, &id).is_err(),
        "full read keeps full integrity"
    );
    assert!(
        runtime_projection::get_session_runtime_projection(&db, &id, false).is_err(),
        "runtimeProjection alone keeps full integrity"
    );
}

#[test]
fn delegation_runs_missing_records_fall_back_to_exact_legacy() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Written directly through the transcript (the pre-records way): no run
    // files exist for this session at all.
    let messages = vec![
        ui(json!({ "id": "root-user", "role": "user", "content": "root", "createdAt": stamp(0) })),
        task_message("completed", 1),
        child_assistant("child-final", "settled final", 2, CALL),
        child_tool("child-read", "Read", 3, CALL),
        ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(4) }),
        ),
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
    assert!(!run_file(&db, &session.id, ".delegation-runs.head").exists());

    let delegated = display_read(&db, &session.id, true, None);
    let legacy = display_read(&db, &session.id, false, None);
    assert_eq!(delegated.delegation_runs, None, "no records, no echo");
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_facts_eq(
        task_facts(&delegated, TASK_MSG),
        task_facts(&legacy, TASK_MSG),
    );

    let runtime = runtime_runs_read(&db, &session.id);
    let runtime_legacy = runtime_legacy_read(&db, &session.id);
    assert_eq!(runtime.delegation_runs, None);
    assert_eq!(ids(&runtime), ids(&runtime_legacy));
}

#[test]
fn delegation_runs_preexisting_imported_call_falls_back() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let id = session.id.clone();
    // An imported/older history: Task + children already durable before this
    // build ever appended anything (so the call predates any record seeding).
    let messages = vec![
        ui(json!({ "id": "root-user", "role": "user", "content": "root", "createdAt": stamp(0) })),
        task_message("completed", 1),
        child_assistant("child-final", "settled final", 2, CALL),
    ];
    let records: Vec<MessageRecord> = messages.iter().map(|m| ui_to_record(m).0).collect();
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    // Life goes on: a new main turn appends through the real flow.
    append(
        &db,
        &id,
        &ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(3) }),
        ),
    );

    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(
        delegated.delegation_runs, None,
        "a preexisting call is never record-served"
    );
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_facts_eq(
        task_facts(&delegated, TASK_MSG),
        task_facts(&legacy, TASK_MSG),
    );
}

#[test]
fn delegation_runs_unsupported_child_shape_falls_back_to_legacy_facts() {
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(&db, &id, &task_message("running", 1));
    // An attachment-carrying child is outside the omissible/recordable shapes.
    append(
        &db,
        &id,
        &ui(json!({
            "id": "child-attach", "role": "assistant", "content": "see attachment",
            "createdAt": stamp(2), "parentToolCallId": CALL, "agentName": AGENT,
            "attachments": [{ "kind": "image", "name": "x.png", "ref": "blob:1" }],
        })),
    );
    append(
        &db,
        &id,
        &child_assistant("child-final", "settled final", 3, CALL),
    );
    append(&db, &id, &task_message("completed", 4));

    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(
        delegated.delegation_runs, None,
        "unsupported shape is legacy-served, no echo"
    );
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_facts_opt_eq(&delegated, &legacy, TASK_MSG);
}

#[test]
fn delegation_runs_echo_only_on_actual_path_ineligible_shapes_stay_legacy() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);

    // The runtime shape is the dedicated `get_session_runtime_`
    // projection` entry (see `runtime_runs_read`); the sessions-level
    // flag alone on the unscoped legacy read is a caller bug the RPC
    // layer never produces: exact legacy answer, kept rows, no echo.
    let bare = get_session_with_options(
        &db,
        &id,
        SessionReadOptions {
            delegation_runs: true,
            ..SessionReadOptions::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(bare.delegation_runs, None);
    assert_eq!(bare.delegation_run_history, None);
    assert!(
        ids(&bare).contains(&"child-read"),
        "legacy read keeps every row"
    );

    // Scoped MAIN without the bounded latest page: not a display shape.
    let unbounded = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            project_child_facts: true,
            delegation_runs: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Main,
    )
    .unwrap()
    .unwrap();
    assert_eq!(unbounded.delegation_runs, None);
    assert_eq!(unbounded.delegation_run_history, None);

    // Delegation scope never takes the opt-in.
    let scoped = get_session_scoped(
        &db,
        &id,
        SessionReadOptions {
            message_limit: Some(50),
            project_child_facts: true,
            delegation_runs: true,
            ..SessionReadOptions::default()
        },
        HistoryScope::Delegation {
            id: "delegation-1".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(scoped.delegation_runs, None);
}
