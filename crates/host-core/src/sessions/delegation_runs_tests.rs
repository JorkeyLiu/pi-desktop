//! `delegationRuns: true` opt-in coverage (ADR 0362): durable per-`Task`-call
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

/// Optional child-row facets for `child_assistant_full` (keeps the
/// helper's argument list bounded).
#[derive(Default)]
struct ChildExtra {
    thinking: Option<&'static str>,
    usage: Option<Value>,
    agent_name: Option<&'static str>,
    error_row: bool,
}

fn child_assistant_full(
    id: &str,
    content: &str,
    parent: &str,
    ts: usize,
    extra: ChildExtra,
) -> UiMessage {
    let mut value = json!({
        "id": id, "role": "assistant", "content": content, "createdAt": stamp(ts),
        "parentToolCallId": parent, "agentName": extra.agent_name.map_or(Value::Null, |name| json!(name)),
    });
    if let Some(thinking) = extra.thinking {
        value["thinking"] = json!(thinking);
    }
    if let Some(usage) = &extra.usage {
        value["usage"] = usage.clone();
    }
    if extra.error_row {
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
            CALL,
            2,
            ChildExtra {
                thinking: Some("worked through it"),
                usage: Some(usage(120, 30)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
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
    runtime_projection::get_session_runtime_projection(db, id, true, false)
        .unwrap()
        .unwrap()
        .detail
}

fn runtime_legacy_read(db: &crate::db::test_support::TestDb, id: &str) -> SessionDetail {
    runtime_projection::get_session_runtime_projection(db, id, false, false)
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

fn pack_file(db: &crate::db::test_support::TestDb, session_id: &str) -> std::path::PathBuf {
    let dir = transcripts::base_dir(db.data_dir());
    std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            let name = path.file_name().unwrap().to_str().unwrap().to_string();
            name.starts_with(&format!("{session_id}.children.gen")) && name.ends_with(".pack")
        })
        .expect("packed child file present")
}

fn preexisting_messages(status: &str) -> Vec<UiMessage> {
    vec![
        user_message("root-user", 0),
        task_message(status, 1),
        child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                thinking: Some("worked through it"),
                usage: Some(usage(120, 30)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
        child_tool("child-read", "Read", 3, CALL),
        ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(4) }),
        ),
    ]
}

/// An imported/older v2 history written directly through the transcript:
/// packed children, no delegation-run files at all.
fn import_v2_session(messages: Vec<UiMessage>) -> (crate::db::test_support::TestDb, String) {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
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
    (db, session.id)
}

/// Drop every stamped `childFactsHint` from the owner refs (the pre-hint
/// v2 shape); the pack frames are untouched.
fn strip_child_hints(db: &crate::db::test_support::TestDb, id: &str) {
    let owner = run_file(db, id, ".jsonl");
    let text = std::fs::read_to_string(&owner).unwrap();
    let mut out = String::new();
    for line in text.lines() {
        let mut value: Value = serde_json::from_str(line).unwrap();
        if let Some(object) = value.as_object_mut() {
            object.remove("childFactsHint");
        }
        out.push_str(&value.to_string());
        out.push('\n');
    }
    std::fs::write(&owner, out).unwrap();
    transcripts::layout::invalidate(db.data_dir(), id);
}

fn ensure_runs(
    db: &crate::db::test_support::TestDb,
    id: &str,
    wanted: &[&str],
) -> Option<Box<transcripts::delegation_runs::RunsView>> {
    let layout = transcripts::layout::session_layout(db.data_dir(), id).unwrap();
    let wanted: Vec<String> = wanted.iter().map(|call| (*call).to_string()).collect();
    transcripts::delegation_runs::ensure_preexisting_runs(db.data_dir(), id, &layout, &wanted)
        .unwrap()
}

/// Settle the imported running Task row through the snapshot sidecar only
/// (the base row stays `running` in the owner file), exactly like a
/// runtime settlement snapshot arriving for an imported session.
fn settle_via_snapshot(db: &crate::db::test_support::TestDb, id: &str, ts: usize) {
    let layout = transcripts::layout::session_layout(db.data_dir(), id).unwrap();
    let task_index = layout
        .task_calls()
        .iter()
        .find(|task| task.call_id == CALL)
        .map(|task| task.message_index)
        .expect("Task row present");
    let base = transcripts::read_transcript_indices_with_layout(
        db.data_dir(),
        id,
        &layout,
        &[task_index],
        &[],
    )
    .unwrap()
    .messages;
    let incoming = ui_to_record(&task_message("completed", ts)).0;
    transcripts::snapshots::accept(db.data_dir(), id, &base[0], &incoming, &stamp(ts)).unwrap();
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
                        CALL,
                        2,
                        ChildExtra {
                            thinking: Some("thinkinglong"),
                            usage: Some(usage(10, 5)),
                            agent_name: Some(AGENT),
                            ..ChildExtra::default()
                        },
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
                        CALL,
                        2,
                        ChildExtra {
                            thinking: Some("            "),
                            agent_name: Some(AGENT),
                            ..ChildExtra::default()
                        },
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
        &child_assistant_full(
            "c1-early",
            "early report",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-mismatch",
            "mismatch report",
            CALL,
            3,
            ChildExtra {
                agent_name: Some("other"),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-error",
            "error report",
            CALL,
            4,
            ChildExtra {
                agent_name: Some(AGENT),
                error_row: true,
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-empty",
            "   ",
            CALL,
            5,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c1-final",
            "settled final",
            CALL,
            6,
            ChildExtra {
                usage: Some(usage(7, 3)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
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
        &child_assistant_full(
            "c2-good",
            "will be gated",
            CALL2,
            9,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c2-mismatch",
            "nameless winner",
            CALL2,
            10,
            ChildExtra {
                agent_name: Some("other"),
                ..ChildExtra::default()
            },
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
            CALL3,
            13,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-empty",
            "empty agent final",
            CALL3,
            14,
            ChildExtra {
                agent_name: Some(""),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-noname",
            "final without agent",
            CALL3,
            14,
            ChildExtra {
                agent_name: None,
                ..ChildExtra::default()
            },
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
        &child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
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
        &child_assistant_full(
            "c2-final",
            "second final",
            CALL2,
            12,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(&db, &id, &child_tool("c2-read", "Grep", 13, CALL2));
    append(
        &db,
        &id,
        &task_row("call2-msg", CALL2, "delegation-2", "completed", 14),
    );

    // Record level: `lastRowAt` folds the maximum child timestamp. Under
    // the snapshot-on-read lifecycle the records exist only after an
    // opted-in read builds them (child appends publish nothing).
    let view = ensure_runs(&db, &id, &[CALL, CALL2]).expect("opted-in build serves a view");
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
            CALL,
            8,
            ChildExtra {
                thinking: Some("late thinking"),
                usage: Some(usage(200, 50)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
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
        &child_assistant_full(
            "child-1",
            "first final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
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
            CALL,
            5,
            ChildExtra {
                usage: Some(usage(33, 7)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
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
fn delegation_runs_tampered_head_or_snap_fails_closed() {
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
    let snap_bytes = std::fs::read(&snap_path).unwrap();
    // The snapshot-only format has no tail/journal: no tail file exists
    // to tamper with, and a build never creates one.
    assert!(!run_file(&db, &id, &format!(".delegation-runs.gen{gen}.tail")).exists());

    for target in [&head_path, &snap_path] {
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
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );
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
    // Build the snapshot first (the build itself verifies frames); body
    // corruption landing afterwards is deferred exactly as before.
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );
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
        runtime_projection::get_session_runtime_projection(&db, &id, false, false).is_err(),
        "runtimeProjection alone keeps full integrity"
    );
}

#[test]
fn delegation_runs_missing_records_backfill_on_opted_in_reads() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    // Written directly through the transcript (the pre-records way): no run
    // files exist for this session at all.
    let messages = [
        ui(json!({ "id": "root-user", "role": "user", "content": "root", "createdAt": stamp(0) })),
        task_message("completed", 1),
        child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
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
    assert_eq!(
        delegated.delegation_runs,
        Some(true),
        "missing records backfill on the opted-in read"
    );
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_facts_eq(
        task_facts(&delegated, TASK_MSG),
        task_facts(&legacy, TASK_MSG),
    );

    let runtime = runtime_runs_read(&db, &session.id);
    let runtime_legacy = runtime_legacy_read(&db, &session.id);
    assert_eq!(runtime.delegation_runs, Some(true));
    // The record-served runtime read omits non-final child chatter by
    // design; the legacy runtime read keeps every row.
    assert_eq!(
        ids(&runtime),
        vec!["root-user", "task-msg", "child-final", "main-final"]
    );
    assert!(ids(&runtime_legacy).contains(&"child-read"));
}

#[test]
fn delegation_runs_preexisting_imported_call_backfills() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let id = session.id.clone();
    // An imported/older history: Task + children already durable before this
    // build ever appended anything (so the call predates any record seeding).
    let messages = [
        ui(json!({ "id": "root-user", "role": "user", "content": "root", "createdAt": stamp(0) })),
        task_message("completed", 1),
        child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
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
        delegated.delegation_runs,
        Some(true),
        "a settled preexisting call backfills and is record-served"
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
        &child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            3,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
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

#[test]
fn delegation_runs_preexisting_v2_backfills_on_opted_in_reads() {
    let (mut db, id) = import_v2_session(preexisting_messages("completed"));
    let owner_before = std::fs::read(run_file(&db, &id, ".jsonl")).unwrap();
    let pack_before = std::fs::read(pack_file(&db, &id)).unwrap();

    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(delegated.delegation_runs, Some(true));
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_facts_eq(
        task_facts(&delegated, TASK_MSG),
        task_facts(&legacy, TASK_MSG),
    );
    assert_eq!(
        std::fs::read(run_file(&db, &id, ".jsonl")).unwrap(),
        owner_before
    );
    assert_eq!(std::fs::read(pack_file(&db, &id)).unwrap(), pack_before);
    assert!(run_file(&db, &id, ".delegation-runs.head").exists());

    transcripts::read_stats::reset();
    let again = display_read(&db, &id, true, None);
    assert_eq!(again.delegation_runs, Some(true));
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    assert_eq!(transcripts::read_stats::pack_record_deserializes(), 0);

    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["child-final"]);
    let entry = history_entry(&runtime, CALL).expect("history entry for backfilled call");
    assert_eq!(entry.child_count, 2);
    assert_eq!(entry.read_files, vec!["src/lib.rs".to_string()]);
    assert_eq!(entry.read_line_count, 2);

    db.reopen();
    transcripts::delegation_runs::reset_cache_for_tests();
    transcripts::layout::invalidate(db.data_dir(), &id);
    transcripts::read_stats::reset();
    let reopened = display_read(&db, &id, true, None);
    assert_eq!(reopened.delegation_runs, Some(true));
    assert_eq!(transcripts::read_stats::pack_record_deserializes(), 0);
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["child-final"]);
}

#[test]
fn delegation_runs_preexisting_without_hints_and_snapshot_settlement_backfills() {
    let (db, id) = import_v2_session(preexisting_messages("running"));
    strip_child_hints(&db, &id);
    assert_eq!(display_read(&db, &id, true, None).delegation_runs, None);
    settle_via_snapshot(&db, &id, 5);

    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(delegated.delegation_runs, Some(true));
    assert_eq!(ids(&delegated), ids(&legacy));
    // Exact facts parity: the backfilled record attaches the same facts
    // the legacy fold derives from the materialized children.
    assert_facts_eq(
        task_facts(&delegated, TASK_MSG),
        task_facts(&legacy, TASK_MSG),
    );
}

#[test]
fn delegation_runs_still_active_preexisting_falls_back_until_settled() {
    let (db, id) = import_v2_session(preexisting_messages("running"));
    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(delegated.delegation_runs, None);
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_facts_eq(
        task_facts(&delegated, TASK_MSG),
        task_facts(&legacy, TASK_MSG),
    );
    assert_eq!(runtime_runs_read(&db, &id).delegation_runs, None);

    append(
        &db,
        &id,
        &child_assistant_full(
            "child-late",
            "late final",
            CALL,
            6,
            ChildExtra {
                thinking: Some("late thinking"),
                usage: Some(usage(200, 50)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    settle_via_snapshot(&db, &id, 7);
    let settled = display_read(&db, &id, true, None);
    assert_eq!(settled.delegation_runs, Some(true));
    assert_eq!(
        task_facts(&settled, TASK_MSG)
            .latest_usage
            .as_ref()
            .unwrap()
            .input_tokens,
        200
    );
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["child-late"]);
}

#[test]
fn delegation_runs_terminal_ineligible_preexisting_is_cheap_to_revisit() {
    let mut messages = preexisting_messages("completed");
    messages.insert(
        2,
        ui(json!({
            "id": "child-attach", "role": "assistant", "content": "see attachment",
            "createdAt": stamp(2), "parentToolCallId": CALL, "agentName": AGENT,
            "attachments": [{ "kind": "image", "name": "x.png", "ref": "blob:1" }],
        })),
    );
    let (db, id) = import_v2_session(messages);

    let view = ensure_runs(&db, &id, &[CALL]).expect("backfill publishes a view");
    let record = &view.by_call[CALL];
    assert!(!record.eligible);
    assert_eq!(record.reason.as_deref(), Some("unsupported-shape"));
    assert_eq!(display_read(&db, &id, true, None).delegation_runs, None);

    transcripts::read_stats::reset();
    let again = ensure_runs(&db, &id, &[CALL]).expect("view still served");
    assert!(!again.by_call[CALL].eligible);
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    assert_eq!(transcripts::read_stats::pack_record_deserializes(), 0);
}

#[test]
fn delegation_runs_stale_source_rebuilds_once_from_live_source() {
    let (db, id) = import_v2_session(preexisting_messages("completed"));
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );
    let head_before = std::fs::read(run_file(&db, &id, ".delegation-runs.head")).unwrap();

    let owner = run_file(&db, &id, ".jsonl");
    let mut text = std::fs::read_to_string(&owner).unwrap();
    let at = text.find("\"done\"").expect("main-final content present");
    text.replace_range(at..at + 6, "\"dome\"");
    std::fs::write(&owner, &text).unwrap();

    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    // The same-length edit fences the snapshot stale (owner stamp): the
    // stale facts are never served. The opted-in read rebuilds once from
    // the live (edited) source under the locks and serves the fresh
    // facts, equal to the legacy answer over the same source.
    assert_eq!(delegated.delegation_runs, Some(true), "stale rebuilds once");
    assert_eq!(ids(&delegated), ids(&legacy));
    assert_eq!(
        find(&delegated, "main-final").content,
        find(&legacy, "main-final").content,
        "served content is the live edited content, not the stale snapshot"
    );
    assert_ne!(
        std::fs::read(run_file(&db, &id, ".delegation-runs.head")).unwrap(),
        head_before,
        "the stale generation was replaced exactly once"
    );
    assert_eq!(runtime_runs_read(&db, &id).delegation_runs, Some(true));
}

#[test]
fn delegation_runs_tampered_backfilled_records_fail_closed() {
    let (db, id) = import_v2_session(preexisting_messages("completed"));
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );

    flip_hex_digit_in_field(&run_file(&db, &id, ".delegation-runs.head"), "snapPay");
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
        "tampered backfilled records fail closed, got: {error}"
    );
    assert_eq!(display_read(&db, &id, false, None).delegation_runs, None);
    assert!(get_session(&db, &id).unwrap().unwrap().messages.len() > 1);
}

#[test]
fn delegation_runs_concurrent_backfills_and_append_stay_consistent() {
    let (db, id) = import_v2_session(preexisting_messages("completed"));
    let data_dir = db.data_dir().to_path_buf();
    std::thread::scope(|scope| {
        for _ in 0..4 {
            let dir = data_dir.clone();
            let sid = id.clone();
            scope.spawn(move || {
                let layout = transcripts::layout::session_layout(&dir, &sid).unwrap();
                transcripts::delegation_runs::ensure_preexisting_runs(
                    &dir,
                    &sid,
                    &layout,
                    &[CALL.to_string()],
                )
                .unwrap();
            });
        }
    });

    append(
        &db,
        &id,
        &child_assistant_full(
            "child-late",
            "late final",
            CALL,
            8,
            ChildExtra {
                usage: Some(usage(200, 50)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    let delegated = display_read(&db, &id, true, None);
    assert_eq!(delegated.delegation_runs, Some(true));
    assert_eq!(
        task_facts(&delegated, TASK_MSG)
            .latest_usage
            .as_ref()
            .unwrap()
            .input_tokens,
        200
    );
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(work_session_run_ids(&runtime, CALL), vec!["child-late"]);
}

#[test]
fn delegation_runs_foreign_child_row_is_never_attributed() {
    let (db, id) = import_v2_session(vec![
        user_message("root-user", 0),
        task_message("completed", 1),
        child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
        ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(3) }),
        ),
    ]);
    let layout = transcripts::layout::session_layout(db.data_dir(), &id).unwrap();
    let index = (0..layout.message_count())
        .find(|&i| {
            layout
                .child_ref(i)
                .is_some_and(|meta| meta.id == "child-final")
        })
        .expect("child-final is packed");
    let meta = layout.child_ref(index).unwrap().clone();
    let pack = pack_file(&db, &id);
    let mut bytes = std::fs::read(&pack).unwrap();
    let start = meta.off as usize;
    let end = start + meta.len as usize;
    let frame = String::from_utf8(bytes[start..end].to_vec()).unwrap();
    let tampered = frame.replacen(CALL, "call-9", 1);
    assert_eq!(tampered.len(), frame.len());
    bytes[start..end].copy_from_slice(tampered.as_bytes());
    std::fs::write(&pack, &bytes).unwrap();
    let new_pay = transcripts::child_pack::sha256_hex(tampered.as_bytes());
    let owner = run_file(&db, &id, ".jsonl");
    let text = std::fs::read_to_string(&owner).unwrap();
    let text = text.replacen(&meta.pay, &new_pay, 1);
    std::fs::write(&owner, &text).unwrap();
    transcripts::layout::invalidate(db.data_dir(), &id);
    transcripts::delegation_runs::reset_cache_for_tests();

    let view = ensure_runs(&db, &id, &[CALL]).expect("a view is published");
    let record = &view.by_call[CALL];
    assert!(
        !record.eligible,
        "foreign row must not fold, got {record:?}"
    );
    assert!(
        record.final_assistant.as_ref().map(|row| row.id.as_str()) != Some("child-final"),
        "the foreign final is never attributed to CALL"
    );
    assert_eq!(display_read(&db, &id, true, None).delegation_runs, None);
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, None);
    assert!(
        ids(&runtime).contains(&"child-final"),
        "legacy keeps the row"
    );
}

#[test]
fn delegation_runs_child_appends_write_no_run_files_until_opted_in_read() {
    // ABBA regression guard: the write path (child appends + settlement
    // snapshots) must not publish run state per child. 100 child appends
    // create no run files at all; one opted-in read builds the snapshot
    // exactly once; further appends touch nothing until the next read.
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(&db, &id, &task_message("running", 1));
    for n in 0..100 {
        append(
            &db,
            &id,
            &child_assistant_full(
                &format!("child-{n}"),
                "chatter",
                CALL,
                10 + n,
                ChildExtra {
                    agent_name: Some(AGENT),
                    ..ChildExtra::default()
                },
            ),
        );
    }
    let base = transcripts::base_dir(db.data_dir());
    let run_files: Vec<_> = std::fs::read_dir(&base)
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.contains(".delegation-runs."))
        })
        .collect();
    assert!(
        run_files.is_empty(),
        "child appends published run files: {run_files:?}"
    );

    append(&db, &id, &task_message("completed", 200));
    let delegated = display_read(&db, &id, true, None);
    assert_eq!(delegated.delegation_runs, Some(true));
    let head = run_file(&db, &id, ".delegation-runs.head");
    let head_bytes = std::fs::read(&head).unwrap();
    // A second opted-in read with no source movement rebuilds nothing.
    let again = display_read(&db, &id, true, None);
    assert_eq!(again.delegation_runs, Some(true));
    assert_eq!(std::fs::read(&head).unwrap(), head_bytes);

    // Late appends again write nothing; the next opted-in read rebuilds.
    append(
        &db,
        &id,
        &child_assistant_full(
            "child-late",
            "late",
            CALL,
            201,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    assert_eq!(std::fs::read(&head).unwrap(), head_bytes);
    let rebuilt = display_read(&db, &id, true, None);
    assert_eq!(rebuilt.delegation_runs, Some(true));
    assert_ne!(
        std::fs::read(&head).unwrap(),
        head_bytes,
        "stale fence rebuilt once"
    );
}

#[test]
fn delegation_runs_mixed_settled_and_running_page_equals_legacy() {
    // Per-call composition: call-2 settled (record-served), call-3 still
    // running with children (legacy-folded). The opted-in MAIN page must
    // equal the non-opted-in page for BOTH calls — ids and facts — with
    // the echo on (103-vs-100 E2E root: unserved calls were dropped).
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(
        &db,
        &id,
        &task_row("task-2", CALL2, "delegation-2", "running", 1),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c2-final",
            "settled two",
            CALL2,
            2,
            ChildExtra {
                thinking: Some("thinking two"),
                usage: Some(usage(50, 10)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &task_row("task-2", CALL2, "delegation-2", "completed", 3),
    );
    append(
        &db,
        &id,
        &task_row("task-3", CALL3, "delegation-3", "running", 4),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-a",
            "running a",
            CALL3,
            5,
            ChildExtra {
                usage: Some(usage(11, 1)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "c3-b",
            "running b",
            CALL3,
            6,
            ChildExtra {
                usage: Some(usage(22, 2)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(&db, &id, &child_tool("c3-c", "Read", 7, CALL3));
    append(
        &db,
        &id,
        &ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(8) }),
        ),
    );

    let delegated = display_read(&db, &id, true, None);
    let legacy = display_read(&db, &id, false, None);
    assert_eq!(
        delegated.delegation_runs,
        Some(true),
        "one served call echoes"
    );
    assert_eq!(ids(&delegated), ids(&legacy), "mixed page ids equal legacy");
    assert_facts_opt_eq(&delegated, &legacy, "task-2");
    assert_facts_opt_eq(&delegated, &legacy, "task-3");
    assert!(ids(&delegated).contains(&"c3-a") == ids(&legacy).contains(&"c3-a"));
}

#[test]
fn delegation_runs_dispatch_refused_task_emits_no_summary() {
    // A Task row with no delegation id never dispatched (refused): no
    // chain, no replayable identity. It must not appear in
    // delegationRunHistory (the strict boot refuses unknown calls), while
    // a real settled call beside it still serves + summarizes.
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    // Refused task: details.agent present but NO delegationId, error result.
    append(
        &db,
        &id,
        &ui(json!({
            "id": "task-refused", "role": "tool", "content": "", "createdAt": stamp(1),
            "toolName": "Task", "toolCallId": "f13b-ptask-nexus", "toolStatus": "error",
            "toolArgs": { "agent": "nexus", "task": "inspect" },
            "toolResult": { "details": { "agent": "Nexus", "status": "failed" } },
        })),
    );
    standard_flow(&db, &id);
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(runtime.delegation_runs, Some(true));
    assert!(
        ids(&runtime).contains(&"task-refused"),
        "refused Task row stays served as a parent row"
    );
    assert!(
        history_entry(&runtime, CALL).is_some(),
        "real call summarized"
    );
    assert!(
        history_entry(&runtime, "f13b-ptask-nexus").is_none(),
        "dispatch-refused call must not emit a summary"
    );
}

#[test]
fn delegation_runs_delete_under_build_lock_leaves_no_resurrected_files() {
    // Deletion safety: invalidate serializes behind an in-flight build
    // (per-session build lock), so a build that started before the
    // delete cannot resurrect sensitive run files afterwards.
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );
    delete_session(&db, &id).unwrap();
    let base = transcripts::base_dir(db.data_dir());
    let leftovers: Vec<_> = std::fs::read_dir(&base)
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.starts_with(&format!("{id}.delegation-runs.")))
        })
        .collect();
    assert!(
        leftovers.is_empty(),
        "run files resurrected after delete: {leftovers:?}"
    );
    assert!(!run_file(&db, &id, ".jsonl").exists());
}

#[test]
fn delegation_runs_unrelated_child_append_reuses_stable_prior_run() {
    // Task A settled and recorded; a later child append for Task B must
    // not force Task A's covered pack rows to be re-read when A is
    // opened again (the snapshot fence advances by proven reuse).
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );

    // Task B launches and gains a packed child (append-only suffix).
    append(
        &db,
        &id,
        &task_row("task-msg-2", CALL2, "delegation-2", "running", 7),
    );
    append(
        &db,
        &id,
        &child_assistant_full(
            "child-b-final",
            "b final",
            CALL2,
            8,
            ChildExtra {
                usage: Some(usage(10, 5)),
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );

    transcripts::read_stats::reset();
    let view = ensure_runs(&db, &id, &[CALL]).expect("Task A view served");
    let record = &view.by_call[CALL];
    assert!(
        record.eligible,
        "Task A run reused eligible: {:?}",
        record.reason
    );
    assert!(
        record
            .covered_digest
            .as_deref()
            .is_some_and(|d| !d.is_empty()),
        "reused run carries its compact covered digest"
    );
    assert_eq!(
        transcripts::read_stats::pack_record_deserializes(),
        0,
        "Task A covered pack rows must not be re-read for reuse"
    );
    // The fence advanced: a repeated open is Ready with zero pack IO.
    transcripts::read_stats::reset();
    let again = ensure_runs(&db, &id, &[CALL]).expect("Task A view served again");
    assert!(again.by_call[CALL].eligible);
    assert_eq!(transcripts::read_stats::pack_record_deserializes(), 0);
}

/// The published snapshot stays compact as covered children grow:
/// one fixed-size `coveredDigest` per `Task` call, no per-child
/// entries. With the call count fixed and >=1000 child bodies, the
/// snapshot grows only through the folded facts themselves (here
/// the retained final row is absent — tool rows only — so every
/// per-call line is fixed-size and the whole snapshot must stay
/// within a small constant bound independent of child count).
#[test]
fn delegation_runs_snapshot_footprint_is_fixed_per_call() {
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(&db, &id, &task_message("running", 1));
    for i in 0..1200usize {
        append(
            &db,
            &id,
            &child_tool(&format!("scale-child-{i}"), "Read", 2 + i % 50, CALL),
        );
    }
    append(&db, &id, &task_message("completed", 60));
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true),
        "many-child call still serves from records"
    );
    let snap_path = if run_file(&db, &id, ".delegation-runs.gen1.snap").exists() {
        run_file(&db, &id, ".delegation-runs.gen1.snap")
    } else {
        run_file(&db, &id, ".delegation-runs.gen0.snap")
    };
    let snap = std::fs::read_to_string(&snap_path).unwrap();
    assert!(
        !snap.contains("coveredChildren"),
        "no per-child covered entries in the snapshot"
    );
    assert!(
        snap.contains("coveredDigest"),
        "one compact covered digest per call: {snap}"
    );
    // Header + one fixed-size record line: a generous constant bound
    // that a per-child list (1200 entries) would blow past many times
    // over, independent of the child count.
    assert!(
        snap.len() < 4096,
        "snapshot footprint must not scale with child bodies: {} bytes",
        snap.len()
    );
    let view = ensure_runs(&db, &id, &[CALL]).expect("record view served");
    let record = &view.by_call[CALL];
    assert_eq!(record.child_count, 1200);
    assert!(
        record
            .covered_digest
            .as_deref()
            .is_some_and(|d| d.len() == 64),
        "one 64-hex digest covers all children"
    );
}

/// A covered ref altered after publication must reject stale-reuse:
/// the digest recomputed from the altered fresh layout no longer
/// matches, so Task A refolds from the live source instead of
/// serving the prior run — and the rebuilt record digests the
/// altered refs. The alteration (stripping the stamped child hints)
/// passes the stamp/pack-gen gate once an unrelated append grows
/// the owner past the published length, and a hintless ref still
/// folds from the derived hint, so the digest mismatch is the sole
/// rejector of reuse.
#[test]
fn delegation_runs_altered_covered_ref_rejects_reuse() {
    let (db, id) = fresh_session();
    standard_flow(&db, &id);
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true)
    );
    let before = ensure_runs(&db, &id, &[CALL]).expect("initial view");
    let digest_before = before.by_call[CALL].covered_digest.clone().expect("digest");
    drop(before);
    // Alter the covered refs in place: drop every stamped hint.
    strip_child_hints(&db, &id);
    // Unrelated append so the rebuild runs under a moved fence.
    append(
        &db,
        &id,
        &task_row("task-msg-2", CALL2, "delegation-2", "running", 7),
    );
    let view = ensure_runs(&db, &id, &[CALL]).expect("Task A view after alteration");
    let record = &view.by_call[CALL];
    assert!(
        record.eligible,
        "refolded run eligible: {:?}",
        record.reason
    );
    assert_ne!(
        record.covered_digest.as_deref(),
        Some(digest_before.as_str()),
        "altered covered ref must not reuse the prior digest"
    );
}

// ------------------------------------------------------- fold concurrency
//
// The fold gate parks a builder inside the real fold loop. These tests
// pin the lock topology around that region: the fold must not hold the
// session write lock, the global snapshot guard, or the build stripe,
// and a source that moved (or vanished) during the fold must never be
// published over.

#[test]
fn delegation_runs_concurrent_same_session_builders_share_singleflight() {
    let (db, id) = import_v2_session(preexisting_messages("completed"));
    let dir = db.data_dir().to_path_buf();
    use transcripts::delegation_runs::fold_gate as gate;
    // Per-session singleflight: one builder leads the expensive
    // capture/fold (and parks at the gate); the follower waits
    // lock-free before capture, then reloads the winner.
    let (entered, views, entered_total) = std::thread::scope(|scope| {
        let armed_gate = gate::ArmedGate::arm(&dir, &id);
        let mut handles = Vec::new();
        for _ in 0..2 {
            let dir = dir.clone();
            let id = id.clone();
            handles.push(scope.spawn(move || {
                let layout = transcripts::layout::session_layout(&dir, &id).unwrap();
                transcripts::delegation_runs::ensure_preexisting_runs(
                    &dir,
                    &id,
                    &layout,
                    &[CALL.to_string()],
                )
                .unwrap()
            }));
        }
        let leader_entered = gate::wait_entered(&dir, &id, 1, std::time::Duration::from_secs(5));
        armed_gate.open();
        let mut views = Vec::new();
        for handle in handles {
            views.push(handle.join().unwrap());
        }
        let entered_total = gate::entered(&dir, &id);
        (leader_entered, views, entered_total)
    });
    gate::disarm_key(&dir, &id);
    assert!(entered, "the singleflight leader reached the fold");
    assert_eq!(views.len(), 2);
    for view in &views {
        let view = view.as_ref().expect("both builders serve a view");
        assert!(
            view.by_call[CALL].eligible,
            "leader and follower serve the eligible record"
        );
    }
    assert_eq!(
        serde_json::to_value(&views[0].as_ref().unwrap().by_call[CALL]).unwrap(),
        serde_json::to_value(&views[1].as_ref().unwrap().by_call[CALL]).unwrap(),
        "follower serves the winner's identical record"
    );
    assert_eq!(
        entered_total, 1,
        "exactly one builder folded; the follower reused the winner"
    );
    let view = ensure_runs(&db, &id, &[CALL]).expect("view after concurrent build");
    assert!(view.by_call[CALL].eligible, "built record is eligible");
}

#[test]
fn delegation_runs_edit_during_fold_completes_and_never_publishes_stale() {
    let (db, id) = import_v2_session(preexisting_messages("completed"));
    let dir = db.data_dir().to_path_buf();
    use transcripts::delegation_runs::fold_gate as gate;
    let (entered, edit_completed) = std::thread::scope(|scope| {
        let armed_gate = gate::ArmedGate::arm(&dir, &id);
        let dir_builder = dir.clone();
        let id_builder = id.clone();
        let builder = scope.spawn(move || {
            let layout = transcripts::layout::session_layout(&dir_builder, &id_builder).unwrap();
            let _ = transcripts::delegation_runs::ensure_preexisting_runs(
                &dir_builder,
                &id_builder,
                &layout,
                &[CALL.to_string()],
            )
            .unwrap();
        });
        let entered = gate::wait_entered(&dir, &id, 1, std::time::Duration::from_secs(5));
        let (tx, rx) = std::sync::mpsc::channel();
        let dir_edit = dir.clone();
        let id_edit = id.clone();
        let editor = scope.spawn(move || {
            let record = ui_to_record(&child_assistant_full(
                "child-late",
                "late final",
                CALL,
                8,
                ChildExtra {
                    agent_name: Some(AGENT),
                    ..ChildExtra::default()
                },
            ))
            .0;
            let done = transcripts::append_message(&dir_edit, &id_edit, &stamp(0), &record).is_ok();
            let _ = tx.send(done);
        });
        let edit_completed = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap_or(false);
        armed_gate.open();
        let _ = builder.join();
        let _ = editor.join();
        (entered, edit_completed)
    });
    gate::disarm_key(&dir, &id);
    assert!(entered, "builder reached the fold");
    assert!(
        edit_completed,
        "same-session edit must not wait behind the fold"
    );
    // The parked builder must not have published its captured source over
    // the edit: no Ready view fences the pre-edit stamp.
    let layout = transcripts::layout::session_layout(&dir, &id).unwrap();
    assert!(
        !matches!(
            transcripts::delegation_runs::load_runs(&dir, &id, &layout).unwrap(),
            transcripts::delegation_runs::LoadedRuns::Ready(_)
        ),
        "no stale Ready publication after a concurrent edit"
    );
    // The next build sees the late child.
    let view = ensure_runs(&db, &id, &[CALL]).expect("rebuild after edit");
    assert_eq!(
        view.by_call[CALL]
            .final_assistant
            .as_ref()
            .map(|row| row.id.as_str()),
        Some("child-late"),
        "rebuilt record folds the late child"
    );
}

#[test]
fn delegation_runs_delete_during_fold_never_resurrects() {
    let (db, id) = import_v2_session(preexisting_messages("completed"));
    let dir = db.data_dir().to_path_buf();
    use transcripts::delegation_runs::fold_gate as gate;
    let (entered, delete_completed, builder_view) = std::thread::scope(|scope| {
        let armed_gate = gate::ArmedGate::arm(&dir, &id);
        let dir_builder = dir.clone();
        let id_builder = id.clone();
        let builder = scope.spawn(move || {
            let layout = transcripts::layout::session_layout(&dir_builder, &id_builder).unwrap();
            transcripts::delegation_runs::ensure_preexisting_runs(
                &dir_builder,
                &id_builder,
                &layout,
                &[CALL.to_string()],
            )
            .unwrap()
            .map(|view| view.by_call.contains_key(CALL))
        });
        let entered = gate::wait_entered(&dir, &id, 1, std::time::Duration::from_secs(5));
        let (tx, rx) = std::sync::mpsc::channel();
        let dir_delete = dir.clone();
        let id_delete = id.clone();
        let deleter = scope.spawn(move || {
            transcripts::remove_session_files(&dir_delete, &id_delete);
            let _ = tx.send(());
        });
        let delete_completed = rx.recv_timeout(std::time::Duration::from_secs(5)).is_ok();
        armed_gate.open();
        let builder_view = builder.join().unwrap();
        let _ = deleter.join();
        (entered, delete_completed, builder_view)
    });
    gate::disarm_key(&dir, &id);
    assert!(entered, "builder reached the fold");
    assert!(delete_completed, "delete must not wait behind the fold");
    assert_ne!(
        builder_view,
        Some(true),
        "builder serves no record for the deleted source"
    );
    assert!(
        !run_file(&db, &id, ".delegation-runs.head").exists(),
        "no delegation-runs head resurrected after delete"
    );
}

/// A tail-appended same-id `Task` parent replacement (the
/// `update_message` fast path) changes parent-derived record fields
/// (here the persisted agent name) while the owner stamp only grows,
/// so the fence alone cannot reject the published record. The update
/// must invalidate the snapshot like a child splice does.
#[test]
fn delegation_runs_tail_task_parent_update_invalidates_stale_record() {
    let updated_agent = ui(json!({
        "id": TASK_MSG, "role": "tool", "content": "", "createdAt": stamp(9),
        "toolName": "Task", "toolCallId": CALL, "toolStatus": "success",
        "toolArgs": { "agent": AGENT, "task": "do the thing" },
        "toolResult": { "details": {
            "delegationId": "delegation-1", "agent": "reviewer", "status": "completed",
            "startedAt": 1_700_000_000_000i64,
        }},
    }));
    // Physical order puts the Task row last, so `update_message` takes
    // its canonical tail-append fast path for the same-id replacement.
    let (db, id) = import_v2_session(vec![
        user_message("root-user", 0),
        child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
        task_message("completed", 1),
    ]);
    assert_eq!(
        display_read(&db, &id, true, None).delegation_runs,
        Some(true),
        "record serves the first read"
    );
    assert_eq!(
        task_facts(&display_read(&db, &id, true, None), TASK_MSG)
            .first_agent_name
            .as_deref(),
        Some(AGENT)
    );
    let updated =
        transcripts::update_message(db.data_dir(), &id, &ui_to_record(&updated_agent).0).unwrap();
    assert!(updated, "task row updated");
    let after = display_read(&db, &id, true, None);
    // The tail append leaves two physical Task rows for one call, so
    // the fold skips the call (ambiguous attribution) and the read
    // serves legacy from the current source. The one forbidden
    // outcome is the stale published record: it would echo
    // `delegationRuns: true` with parent facts from the pre-edit row.
    assert_eq!(
        after.delegation_runs, None,
        "stale record must not be served after a Task parent replacement"
    );
    assert_eq!(
        task_facts_opt(&after).and_then(|facts| facts.first_agent_name.as_deref()),
        Some(AGENT),
        "legacy facts derive from current rows"
    );
}

/// Splice-path twin of the tail test: the Task row is not the last
/// line, so `update_message` rewrites it in place (one physical Task
/// row remains) and the next build refolds from the updated parent.
/// The parent-derived recovery gate is the observable: the child's
/// agent no longer equals the Task-recorded agent, so the published
/// record must carry no final assistant. A stale record would keep
/// the old gate result.
#[test]
fn delegation_runs_splice_task_parent_update_refolds_parent_facts() {
    let updated_agent = ui(json!({
        "id": TASK_MSG, "role": "tool", "content": "", "createdAt": stamp(9),
        "toolName": "Task", "toolCallId": CALL, "toolStatus": "success",
        "toolArgs": { "agent": AGENT, "task": "do the thing" },
        "toolResult": { "details": {
            "delegationId": "delegation-1", "agent": "reviewer", "status": "completed",
            "startedAt": 1_700_000_000_000i64,
        }},
    }));
    let (db, id) = import_v2_session(vec![
        user_message("root-user", 0),
        task_message("completed", 1),
        child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    ]);
    let before = ensure_runs(&db, &id, &[CALL]).expect("initial view");
    assert_eq!(
        before.by_call[CALL]
            .final_assistant
            .as_ref()
            .map(|row| row.id.as_str()),
        Some("child-final"),
        "initial record recovers the final under the original parent gate"
    );
    let updated =
        transcripts::update_message(db.data_dir(), &id, &ui_to_record(&updated_agent).0).unwrap();
    assert!(updated, "task row updated");
    let after = ensure_runs(&db, &id, &[CALL]).expect("view after splice");
    let record = &after.by_call[CALL];
    assert!(record.eligible, "refolded record stays eligible");
    assert_eq!(
        record.task_agent_name.as_deref(),
        Some("reviewer"),
        "record must bind the updated Task parent"
    );
    assert_eq!(
        record.final_assistant.as_ref().map(|row| row.id.as_str()),
        None,
        "parent-derived recovery gate must use the updated agent name"
    );
}

fn task_facts_opt(detail: &SessionDetail) -> Option<&ChildRunFacts> {
    detail
        .messages
        .iter()
        .find(|message| message.id == TASK_MSG)
        .and_then(|message| message.child_run_facts.as_ref())
}

/// File one main-scheme checkpoint over the current parent slice,
/// through the real append path (stamp exactly as a capture at this
/// instant would).
fn file_main_checkpoint(
    db: &crate::db::test_support::TestDb,
    id: &str,
    through: &str,
    cp_id: &str,
) {
    let (_, live, _) = checkpoint_proof::read_main(db, id).unwrap();
    let digest = crate::transcripts::prefix_digest::prefix_digests_main(&live, &[through], false)
        .unwrap()
        .digest_for(through)
        .unwrap()
        .to_owned();
    let record = CompactionRecord {
        id: cp_id.into(),
        summary: format!("summary {cp_id}"),
        first_kept_message_id: None,
        through_message_id: through.into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 1,
        usage: None,
        retained_tail: None,
        details: None,
        provider_id: None,
        model_id: None,
        source: Some(crate::transcripts::CompactionSource {
            through_message_id: through.into(),
            prefix_digest: digest,
            base_checkpoint_id: None,
        }),
        created_at: stamp(20),
    };
    append_compaction(db, id, &record).unwrap();
}

#[test]
fn delegation_runs_startup_keeps_checkpoint_filed_over_running_launch() {
    // Merge-combination regression twin of the bounded-page case: the
    // delegationRuns startup path resolves the chain over the
    // snapshot-overlaid parent slice, so a checkpoint filed over the
    // still-running Task launch bytes must keep its raw derivation
    // alongside, exactly as the legacy runtime read does. Settlement
    // (a same-id snapshot append) lands after filing.
    let (db, id) = fresh_session();
    append(&db, &id, &user_message("root-user", 0));
    append(&db, &id, &task_message("running", 1));
    append(
        &db,
        &id,
        &child_assistant_full(
            "child-final",
            "settled final",
            CALL,
            2,
            ChildExtra {
                agent_name: Some(AGENT),
                ..ChildExtra::default()
            },
        ),
    );
    append(&db, &id, &user_message("after-task", 3));
    // Filed while the Task row still reads `running`: the proof names
    // the launch bytes (no snapshot installed yet).
    file_main_checkpoint(&db, &id, "after-task", "cp-raw-launch");
    // Settlement, TaskWait and the final parent row land afterwards.
    append(&db, &id, &task_message("completed", 4));
    append(&db, &id, &taskwait_message(5));
    append(
        &db,
        &id,
        &ui(
            json!({ "id": "main-final", "role": "assistant", "content": "done", "createdAt": stamp(6) }),
        ),
    );

    // The legacy (non-runs) runtime read keeps the checkpoint via the
    // raw derivation beside the overlaid live slice.
    let legacy = runtime_legacy_read(&db, &id);
    assert_eq!(
        legacy
            .compactions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec!["cp-raw-launch"],
        "legacy runtime read must keep a checkpoint filed over the running launch row"
    );
    // The delegationRuns startup read must serve the same chain.
    let runtime = runtime_runs_read(&db, &id);
    assert_eq!(
        runtime.delegation_runs,
        Some(true),
        "run records must serve this read for the checkpoint assertion to be meaningful"
    );
    assert_eq!(
        runtime.compactions.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["cp-raw-launch"],
        "delegationRuns startup dropped a checkpoint filed over the running launch row after settlement"
    );
}
