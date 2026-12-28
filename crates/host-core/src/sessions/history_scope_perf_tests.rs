//! Isolated before/after measurement of the bounded scoped `session.get`
//! history reads (MAIN page and delegation page).
//!
//! Run with:
//!
//! ```text
//! cargo test -p host-core --bin pi-desktop-host-core -- \
//!   --ignored --nocapture history_scope_perf_fixture_reports_work
//! ```
//!
//! The fixture is purely synthetic: a session is created in a temporary
//! database and its transcript file is written directly. No real session is
//! read and no running desktop instance is touched.
//!
//! Shape (mirrors the renderer page parameters: MAIN limit 100,
//! delegation limit 500, content limit 64 KiB):
//!
//! * 60 top-level rows precede one `Task` row.
//! * 1327 child rows owned by that Task call follow it (every eighth is a
//!   tool row whose 80 KiB `result` payload exceeds the display cap; the
//!   rest are 8 KiB text rows).
//! * 39 top-level rows follow the children.
//! * So MAIN counts 100 top-level rows; its tail page spans the whole Task
//!   block and returns 100 + 1327 rows. The transcript is ~22 MiB.
//! * The delegation page is read with limit 500.
//!
//! The inherited `record_to_ui`/`record_to_ui_for_display` behavior is
//! checked separately by the non-ignored test at the bottom of this file;
//! this measurement fixture only reports work (elapsed / JSON bytes /
//! whole-file parse count) and never asserts a wall-clock threshold.

use super::*;
use crate::transcripts::scope::HistoryScope;
use serde_json::{json, Value};

const CONTENT_LIMIT: usize = 64 * 1024;
const MAIN_LIMIT: i64 = 100;
const DELEGATION_LIMIT: i64 = 500;
const PRE_TASK_TOP: usize = 60;
const CHILDREN: usize = 1327;
const POST_TASK_TOP: usize = 39;
const CHILD_TEXT: usize = 8 * 1024;
const TOP_TEXT: usize = 4 * 1024;
const TASK_CALL: &str = "perf-call-1";
const TASK_DELEGATION: &str = "perf-delegation-1";
const TASK_MSG: &str = "perf-task-1-msg";

fn perf_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ts(index: usize) -> String {
    format!(
        "2026-10-11T00:{:02}:{:02}.000Z",
        (index / 60) % 60,
        index % 60
    )
}

fn text_record(
    id: String,
    role: &str,
    text: String,
    index: usize,
    parent: Option<&str>,
) -> MessageRecord {
    let mut meta = serde_json::Map::new();
    if let Some(parent) = parent {
        meta.insert("parentToolCallId".into(), json!(parent));
        meta.insert("agentName".into(), json!("perf-child"));
    }
    MessageRecord {
        id,
        role: role.into(),
        tool_name: None,
        is_error: false,
        blocks: json!([{ "type": "text", "text": text }]),
        meta: (!meta.is_empty()).then_some(Value::Object(meta)),
        created_at: ts(index),
        announce_order: Some(index as i64 + 1),
        context_anchor: None,
    }
}

fn task_record() -> MessageRecord {
    MessageRecord {
        id: TASK_MSG.into(),
        role: "tool".into(),
        tool_name: Some("Task".into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": TASK_CALL,
            "name": "Task",
            "args": { "prompt": "synthetic delegation" },
            "result": { "details": {
                "delegationId": TASK_DELEGATION,
                "status": "running",
                "result": "running",
            }},
            "status": "running",
            "text": "running",
        }]),
        meta: None,
        created_at: ts(PRE_TASK_TOP),
        announce_order: Some(PRE_TASK_TOP as i64 + 1),
        context_anchor: None,
    }
}

/// A tool child row: its payload rides in the tool_call block's `result`,
/// the field shape the display cap previews.
fn tool_child_record(index: usize, physical: usize) -> MessageRecord {
    let mut meta = serde_json::Map::new();
    meta.insert("parentToolCallId".into(), json!(TASK_CALL));
    MessageRecord {
        id: format!("perf-child-{index:04}"),
        role: "tool".into(),
        tool_name: Some("Read".into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": format!("perf-child-call-{index:04}"),
            "name": "Read",
            "args": { "path": format!("src/file-{index}.rs") },
            "result": { "content": "r".repeat(80 * 1024) },
            "status": "success",
            "text": "read ok",
        }]),
        meta: Some(Value::Object(meta)),
        created_at: ts(physical),
        announce_order: Some(physical as i64 + 1),
        context_anchor: None,
    }
}

/// Seed the synthetic transcript directly (no per-row fsync / index churn).
/// Returns the database, the session id and the transcript file length.
fn seeded_perf_session() -> (crate::db::test_support::TestDb, String, u64) {
    let db = perf_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let child_body = "c".repeat(CHILD_TEXT);
    let top_body = "t".repeat(TOP_TEXT);
    let mut records: Vec<MessageRecord> =
        Vec::with_capacity(PRE_TASK_TOP + 1 + CHILDREN + POST_TASK_TOP);
    for index in 0..PRE_TASK_TOP {
        records.push(text_record(
            format!("perf-top-{index:03}"),
            if index % 2 == 0 { "user" } else { "assistant" },
            format!("top {index} {top_body}"),
            index,
            None,
        ));
    }
    records.push(task_record());
    for index in 0..CHILDREN {
        let physical = PRE_TASK_TOP + 1 + index;
        if index % 8 == 7 {
            records.push(tool_child_record(index, physical));
        } else {
            records.push(text_record(
                format!("perf-child-{index:04}"),
                "assistant",
                format!("child {index} {child_body}"),
                physical,
                Some(TASK_CALL),
            ));
        }
    }
    for index in 0..POST_TASK_TOP {
        let physical = PRE_TASK_TOP + 1 + CHILDREN + index;
        records.push(text_record(
            format!("perf-tail-{index:02}"),
            if index % 2 == 0 { "user" } else { "assistant" },
            format!("tail {index} {top_body}"),
            physical,
            None,
        ));
    }
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    let path = crate::transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let len = std::fs::metadata(&path).unwrap().len();
    (db, session.id, len)
}

fn scoped_options(message_limit: i64) -> SessionReadOptions {
    SessionReadOptions {
        message_around: None,
        message_before: None,
        message_limit: Some(message_limit),
        content_limit: Some(CONTENT_LIMIT),
        announce_order: false,
        project_child_facts: false,
        delegation_runs: false,
    }
}

/// One measured read: elapsed, whole-file parses charged to this thread,
/// returned message count, top-level counted rows, and the actual JSON
/// wire size of the detail (the same serialization the RPC layer performs
/// before `decorate_session`).
fn measure_page(
    db: &Database,
    session_id: &str,
    label: &str,
    options: SessionReadOptions,
    scope: HistoryScope,
) -> SessionDetail {
    transcripts::read_stats::reset();
    let started = std::time::Instant::now();
    let detail = get_session_scoped(db, session_id, options, scope)
        .unwrap()
        .expect("synthetic session exists");
    let elapsed = started.elapsed();
    let json_bytes = serde_json::to_vec(&detail).unwrap().len();
    println!(
        "{label:<44} {:>9.2} ms   messages={:<5} counted_top={:<4} json_bytes={:<10} full_transcript_parses={}",
        elapsed.as_secs_f64() * 1_000.0,
        detail.messages.len(),
        detail
            .history_context
            .iter()
            .chain(detail.messages.iter())
            .filter(|message| message.parent_tool_call_id.is_none())
            .count(),
        json_bytes,
        transcripts::read_stats::full_parses(),
    );
    detail
}

/// Distinct set of ordinary display-cap sentinel strings a preview leaves
/// behind when it runs out of budget. Used by the correctness test below to
/// prove there is exactly one such sentinel per capped container.
const TRUNCATED_SENTINEL: &str = "[truncated for display]";

/// How many times `needle` appears in the serialized form of `value`.
fn sentinel_count(value: &Value, needle: &str) -> usize {
    serde_json::to_string(value)
        .unwrap()
        .matches(needle)
        .count()
}

#[test]
#[ignore = "measurement fixture: run explicitly with --ignored --nocapture"]
fn history_scope_perf_fixture_reports_work() {
    let (db, session_id, transcript_bytes) = seeded_perf_session();
    println!(
        "\n== scoped history fixture: transcript_bytes={transcript_bytes} (~{:.1} MiB) ==",
        transcript_bytes as f64 / (1024.0 * 1024.0)
    );

    // Cold MAIN page: the first read pays the transcript layout scan
    // (and, at ~22 MiB, persists the on-disk layout cache). No snapshot
    // sidecar exists for this synthetic session.
    let cold_main = measure_page(
        &db,
        &session_id,
        "MAIN cold page (limit 100)",
        scoped_options(MAIN_LIMIT),
        HistoryScope::Main,
    );
    // Same page measured repeatedly, then reported as the median of the
    // hot runs: one process on a shared machine makes a single sample
    // meaningless, and the median is what a before/after comparison
    // should read. The first hot run also warms the OS file cache after
    // the cold layout scan.
    let mut hot_main: Option<SessionDetail> = None;
    for _ in 0..3 {
        let _ = measure_page(
            &db,
            &session_id,
            "MAIN hot page (limit 100)",
            scoped_options(MAIN_LIMIT),
            HistoryScope::Main,
        );
    }
    let mut main_samples: Vec<f64> = Vec::with_capacity(5);
    for _ in 0..5 {
        transcripts::read_stats::reset();
        let started = std::time::Instant::now();
        let detail = get_session_scoped(
            &db,
            &session_id,
            scoped_options(MAIN_LIMIT),
            HistoryScope::Main,
        )
        .unwrap()
        .expect("synthetic session exists");
        main_samples.push(started.elapsed().as_secs_f64() * 1_000.0);
        if hot_main.is_none() {
            hot_main = Some(detail);
        }
    }
    main_samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let hot_main = hot_main.expect("hot MAIN detail captured");
    println!(
        "MAIN hot page median of 5                  {:>9.2} ms   min={:.2} max={:.2}",
        main_samples[main_samples.len() / 2],
        main_samples[0],
        main_samples[main_samples.len() - 1],
    );
    // A second hot page (older cursor) for stability of the reading.
    let _older_main = measure_page(
        &db,
        &session_id,
        "MAIN hot older page (before=start-1)",
        SessionReadOptions {
            message_before: hot_main.message_start.map(|start| start - 1),
            ..scoped_options(MAIN_LIMIT)
        },
        HistoryScope::Main,
    );

    // Delegation: cold relative to the snapshot cache is the same process,
    // so this is the first delegation read after the MAIN reads.
    let delegation = measure_page(
        &db,
        &session_id,
        "Delegation page (limit 500)",
        scoped_options(DELEGATION_LIMIT),
        HistoryScope::Delegation {
            id: TASK_DELEGATION.into(),
        },
    );
    let delegation_hot = measure_page(
        &db,
        &session_id,
        "Delegation hot page (limit 500)",
        scoped_options(DELEGATION_LIMIT),
        HistoryScope::Delegation {
            id: TASK_DELEGATION.into(),
        },
    );
    let mut delegation_samples: Vec<f64> = Vec::with_capacity(5);
    for _ in 0..5 {
        let started = std::time::Instant::now();
        let _ = get_session_scoped(
            &db,
            &session_id,
            scoped_options(DELEGATION_LIMIT),
            HistoryScope::Delegation {
                id: TASK_DELEGATION.into(),
            },
        )
        .unwrap()
        .expect("synthetic session exists");
        delegation_samples.push(started.elapsed().as_secs_f64() * 1_000.0);
    }
    delegation_samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "Delegation hot page median of 5            {:>9.2} ms   min={:.2} max={:.2}",
        delegation_samples[delegation_samples.len() / 2],
        delegation_samples[0],
        delegation_samples[delegation_samples.len() - 1],
    );

    // Correctness invariants that must hold on every page (counts, not
    // wall-clock): MAIN counts 100 top-level rows and returns the span
    // children; the delegation page counts the 500 tail children and
    // carries the Task row as context.
    let main_top = cold_main
        .messages
        .iter()
        .filter(|message| message.parent_tool_call_id.is_none())
        .count();
    let main_children = cold_main
        .messages
        .iter()
        .filter(|message| message.parent_tool_call_id.is_some())
        .count();
    assert_eq!(
        main_top,
        PRE_TASK_TOP + POST_TASK_TOP + 1,
        "MAIN counted top-level rows"
    );
    assert_eq!(main_children, CHILDREN, "MAIN span children");
    assert_eq!(
        cold_main.messages.len(),
        PRE_TASK_TOP + 1 + CHILDREN + POST_TASK_TOP,
        "MAIN returned rows"
    );
    assert!(
        cold_main.has_more_before == Some(false),
        "tail page has nothing before it"
    );
    assert!(
        cold_main.has_more_after == Some(false),
        "tail page has nothing after it"
    );

    assert_eq!(
        delegation.messages.len(),
        DELEGATION_LIMIT as usize,
        "delegation page rows"
    );
    assert_eq!(
        delegation
            .messages
            .first()
            .map(|message| message.id.as_str()),
        Some(format!("perf-child-{:04}", CHILDREN as i64 - DELEGATION_LIMIT).as_str()),
        "delegation tail page opens on the right child"
    );
    assert_eq!(delegation.history_context.len(), 1, "one Task context row");
    assert_eq!(delegation.history_context[0].id, TASK_MSG);
    assert_eq!(delegation_hot.messages.len(), DELEGATION_LIMIT as usize);
    assert_eq!(delegation_hot.history_context.len(), 1);
    // The two runs must agree byte for byte on the wire payload.
    assert_eq!(
        serde_json::to_vec(&cold_main).unwrap(),
        serde_json::to_vec(&hot_main).unwrap(),
        "cold and hot MAIN pages must be identical"
    );
    assert_eq!(
        serde_json::to_vec(&delegation).unwrap(),
        serde_json::to_vec(&delegation_hot).unwrap(),
        "cold and hot delegation pages must be identical"
    );
    println!(
        "correctness: MAIN top={main_top} children={main_children} delegation_rows={} context=1",
        delegation.messages.len()
    );
}

/// The display cap must be applied exactly once per field: `preview_value`
/// is idempotent on an input that already fits, so a second pass leaves
/// bytes unchanged, but a first-pass input whose budget was exhausted by
/// scalars-first ordering must not gain a second `_truncated` marker or a
/// second sentinel when the already-trimmed value is previewed again.
/// This test pins the single-pass result; the production path must produce
/// the identical value with one pass (checked indirectly through the
/// existing `record_to_ui_for_display` tests).
#[test]
fn display_cap_applies_once_per_field() {
    // A tool payload far beyond the cap: scalars first, then the bulk
    // array is cut. Exactly one sentinel survives.
    let result = json!({
        "ok": true,
        "details": {
            "status": "modified",
            "hunks": (0..1_200)
                .map(|index| json!({
                    "header": format!("@@ -{index},1 +{index},1 @@"),
                    "lines": [{ "type": "add", "text": "x".repeat(400) }],
                }))
                .collect::<Vec<_>>(),
        }
    });
    let once = preview_value(result, 64 * 1024);
    assert_eq!(once["details"]["status"], json!("modified"));
    assert_eq!(
        sentinel_count(&once, TRUNCATED_SENTINEL),
        1,
        "one preview pass leaves exactly one truncation sentinel"
    );
    // A second pass over the trimmed value must be a fixed point: the wire
    // bytes the renderer receives do not depend on how many times the host
    // previewed the field.
    let twice = preview_value(once.clone(), 64 * 1024);
    trace_bytes("display_cap_applies_once_per_field", &once, &twice);
    assert_eq!(
        serde_json::to_value(&twice).unwrap(),
        serde_json::to_value(&once).unwrap(),
        "previewing an already-capped value changes nothing"
    );
}

/// Byte-exact reference of the pre-change `record_to_ui_for_display`
/// control flow, reconstructed from the original code: cap blocks, build
/// the UI message, then preview tool_args/tool_result a second time.
/// The byte assertions below prove the production path (second preview
/// removed) produces identical JSON. This is deliberately a copy of the
/// old shape, not a call into production code, which would not exercise
/// the removal at all.
fn reference_display_message(mut record: MessageRecord, limit: usize) -> UiMessage {
    cap_record_blocks_for_display(&mut record, limit);
    let mut message = record_to_ui(record);
    let (content, _) = truncate_display_text(message.content, limit);
    message.content = content;
    if let Some(thinking) = message.thinking.take() {
        let (thinking, _) = truncate_display_text(thinking, limit);
        message.thinking = Some(thinking);
    }
    if let Some(args) = message.tool_args.take() {
        message.tool_args = Some(preview_value(args, limit));
    }
    if let Some(result) = message.tool_result.take() {
        message.tool_result = Some(preview_value(result, limit));
    }
    if let Some(error) = message.error.take() {
        message.error = Some(preview_value(error, limit));
    }
    message
}

/// Print one byte-exact comparison line for the equivalence audit.
fn trace_bytes(label: &str, a: &Value, b: &Value) {
    println!(
        "EQUIV {label} bytes_equal={} len_a={} len_b={}",
        serde_json::to_vec(a).unwrap() == serde_json::to_vec(b).unwrap(),
        serde_json::to_vec(a).unwrap().len(),
        serde_json::to_vec(b).unwrap().len()
    );
}

/// Assert the production single-preview result is byte-identical to the
/// double-preview reference for one record at one limit.
fn assert_display_matches_reference(record: MessageRecord, limit: usize, label: &str) {
    let new_value = serde_json::to_value(record_to_ui_for_display(record.clone(), limit)).unwrap();
    let ref_value = serde_json::to_value(reference_display_message(record, limit)).unwrap();
    trace_bytes(label, &new_value, &ref_value);
    assert_eq!(
        serde_json::to_vec(&new_value).unwrap(),
        serde_json::to_vec(&ref_value).unwrap(),
        "{label} (new={new_value}, reference={ref_value})"
    );
}

fn tool_record(id: &str, blocks: Value, meta: Option<Value>) -> MessageRecord {
    MessageRecord {
        id: id.into(),
        role: "tool".into(),
        tool_name: Some("Read".into()),
        is_error: false,
        blocks,
        meta,
        created_at: "2026-10-11T00:00:00Z".into(),
        announce_order: None,
        context_anchor: None,
    }
}

#[test]
fn display_preview_removal_matches_double_preview_reference() {
    // Every case runs at the renderer content limit and at hostile small
    // limits around the marker/truncation boundaries (marker is 72 chars;
    // 31/32/33 and 64/65 bracket the take-prefix path and zero budget,
    // 256 brackets the per-container entry cap).
    let limits = [64 * 1024usize, 0, 1, 31, 32, 33, 64, 65, 100, 256, 512];

    // Per-budget nested shapes: bulk array/object behind scalar identity,
    // >256 entries, budget exhausting exactly at a container boundary,
    // strings sized at/under/over each small limit, number/bool/null
    // leaves, and a pre-existing "_truncated" key.
    let values: Vec<Value> = vec![
        json!({"ok": true, "details": {"status": "modified", "hunks": (0..300).map(|i| json!({"header": format!("h{i}"), "lines": [{"type": "add", "text": "x".repeat(50)}]})).collect::<Vec<_>>()}}),
        json!({"a": "s".repeat(255), "b": "s".repeat(256), "c": "s".repeat(257), "d": "s".repeat(511), "e": "s".repeat(512), "f": "s".repeat(513)}),
        json!({"arr": (0..300).map(|i| json!(i)).collect::<Vec<_>>(), "nested": {"deep": {"deeper": ["y".repeat(600)]}}}),
        json!([["z".repeat(70)], {"k": "v".repeat(70)}, "w".repeat(70), 1, true, null]),
        json!({"scalar": "short", "obj": {"inner": "i".repeat(400)}, "arr": ["j".repeat(400)]}),
        json!("m".repeat(1000)),
        json!(42),
        json!(null),
        json!({"_truncated": "already-here", "real": "r".repeat(600)}),
    ];
    for (index, value) in values.iter().enumerate() {
        for limit in limits {
            let once = preview_value(value.clone(), limit);
            let twice = preview_value(once.clone(), limit);
            assert_eq!(
                serde_json::to_vec(&once).unwrap(),
                serde_json::to_vec(&twice).unwrap(),
                "preview idempotence value#{index} limit={limit} (once={once}, twice={twice})"
            );
        }
    }

    // Unicode: multi-byte chars where byte length and char count diverge,
    // plus combining text; the cap counts chars and the byte-length fast
    // path must not change that.
    let unicode_values: Vec<Value> = vec![
        json!({"emoji": "🙂".repeat(300), "cjk": "界面".repeat(300), "combining": "e\u{301}".repeat(300), "ascii": "a".repeat(300)}),
        json!("é".repeat(200)),
        json!({"mixed": ["🙂界面".repeat(80), {"k": "界".repeat(120)}]}),
    ];
    for (index, value) in unicode_values.iter().enumerate() {
        for limit in limits {
            let once = preview_value(value.clone(), limit);
            let twice = preview_value(once.clone(), limit);
            assert_eq!(
                serde_json::to_vec(&once).unwrap(),
                serde_json::to_vec(&twice).unwrap(),
                "preview idempotence unicode#{index} limit={limit} (once={once}, twice={twice})"
            );
        }
    }

    // Non-standard tool records end to end: multi-block (text + thinking +
    // tool_call), second tool_call block, tool_call without args/result,
    // non-tool role carrying a tool_call block (record_to_ui drops it),
    // non-object blocks, blocks not an array, and a meta error that only
    // the post-pass preview caps.
    let big_args = json!({"path": "src/x.rs", "ops": "a".repeat(5000), "rows": (0..50).map(|i| json!({"i": i, "v": "r".repeat(90)})).collect::<Vec<_>>()});
    let big_result = json!({"ok": true, "details": {"status": "done", "body": "b".repeat(5000), "items": (0..40).map(|_| json!("i".repeat(150))).collect::<Vec<_>>()}});
    let records: Vec<(MessageRecord, &str)> = vec![
        (
            tool_record(
                "t1",
                json!([{"type": "tool_call", "callId": "c1", "name": "Read", "args": big_args.clone(), "result": big_result.clone(), "status": "success", "text": "ok"}]),
                None,
            ),
            "tool single block over cap",
        ),
        (
            tool_record(
                "t2",
                json!([{"type": "tool_call", "callId": "c1", "args": {"small": 1}, "result": "first"}, {"type": "tool_call", "callId": "c2", "args": big_args.clone(), "result": big_result.clone()}]),
                None,
            ),
            "tool two tool_call blocks",
        ),
        (
            tool_record(
                "t3",
                json!([{"type": "tool_call", "callId": "c3", "name": "Read", "text": "no payload"}]),
                None,
            ),
            "tool block without args/result",
        ),
        (
            MessageRecord {
                id: "t4".into(),
                role: "assistant".into(),
                tool_name: None,
                is_error: false,
                blocks: json!([{"type": "text", "text": "hello ".repeat(300)}, {"type": "thinking", "text": "think ".repeat(300)}, {"type": "tool_call", "callId": "c4", "args": big_args.clone(), "result": big_result.clone()}]),
                meta: None,
                created_at: "2026-10-11T00:00:00Z".into(),
                announce_order: None,
                context_anchor: None,
            },
            "assistant multi-block with tool_call",
        ),
        (
            tool_record(
                "t5",
                json!([{"type": "tool_call", "callId": "c5", "args": big_args.clone(), "result": big_result.clone()}]),
                Some(json!({"error": {"message": "e".repeat(5000), "code": 7}})),
            ),
            "tool with meta error",
        ),
        (
            tool_record("t6", json!("not-an-array"), None),
            "tool blocks not an array",
        ),
        (
            tool_record(
                "t7",
                json!([42, "str", null, {"type": "other", "args": big_args.clone()}]),
                None,
            ),
            "tool non-object/other blocks",
        ),
        (
            MessageRecord {
                id: "t8".into(),
                role: "user".into(),
                tool_name: None,
                is_error: false,
                blocks: json!([{"type": "text", "text": "🙂界面".repeat(400)}]),
                meta: None,
                created_at: "2026-10-11T00:00:00Z".into(),
                announce_order: None,
                context_anchor: None,
            },
            "user unicode text",
        ),
    ];
    for (record, label) in &records {
        for limit in limits {
            assert_display_matches_reference(record.clone(), limit, label);
        }
    }
}

/// Anchored announce-order counterpart to the fixture above (which reads
/// with `announce_order: false`): every row carries `context_anchor` and a
/// positive `announce_order`, exactly reversed against physical order, so
/// the canonical tail page observably differs from the physical one.
/// Control: same session/page, `announce_order: false`. No time asserts.
/// Run: `cargo test --release -p host-core --bin pi-desktop-host-core -- --ignored --nocapture history_scope_anchored_announce_perf_reports_work`
const ANCHORED_ROWS: usize = 50_000;

fn anchored_options(announce_order: bool) -> SessionReadOptions {
    let mut options = scoped_options(100);
    options.announce_order = announce_order;
    options
}

fn seeded_anchored_session() -> (crate::db::test_support::TestDb, String, u64) {
    let db = perf_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let body = "a".repeat(128);
    let mut records = Vec::with_capacity(ANCHORED_ROWS);
    for physical in 0..ANCHORED_ROWS {
        let mut record = text_record(
            format!("anchored-{physical:05}"),
            if physical % 2 == 0 {
                "user"
            } else {
                "assistant"
            },
            format!("anchored row {physical} {body}"),
            physical,
            None,
        );
        record.announce_order = Some((ANCHORED_ROWS - physical) as i64);
        record.context_anchor = Some(1);
        records.push(record);
    }
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let len = std::fs::metadata(&path).unwrap().len();
    (db, session.id, len)
}

fn message_ids(detail: &SessionDetail) -> Vec<String> {
    detail.messages.iter().map(|m| m.id.clone()).collect()
}

fn timed_page(db: &Database, session_id: &str, announce: bool) -> (f64, SessionDetail) {
    let started = std::time::Instant::now();
    let detail = get_session_scoped(
        db,
        session_id,
        anchored_options(announce),
        HistoryScope::Main,
    )
    .unwrap()
    .expect("synthetic anchored session exists");
    (started.elapsed().as_secs_f64() * 1_000.0, detail)
}

#[test]
#[ignore = "anchored announce-order measurement fixture: run explicitly with --ignored --nocapture"]
fn history_scope_anchored_announce_perf_reports_work() {
    let (db, session_id, bytes) = seeded_anchored_session();
    println!(
        "\n== anchored fixture: rows={ANCHORED_ROWS} bytes={bytes} page=100 reversed-announce =="
    );
    let cold = measure_page(
        &db,
        &session_id,
        "ANCHORED cold announce page",
        anchored_options(true),
        HistoryScope::Main,
    );
    // Layout is warm by now, so this is a layout-warm first physical sample.
    let physical = measure_page(
        &db,
        &session_id,
        "ANCHORED first physical page",
        anchored_options(false),
        HistoryScope::Main,
    );
    for _ in 0..2 {
        timed_page(&db, &session_id, true);
        timed_page(&db, &session_id, false);
    }
    let (mut announce, mut physical_hot) = (Vec::new(), Vec::new());
    let mut hot = None;
    for _ in 0..9 {
        let (ms, detail) = timed_page(&db, &session_id, true);
        announce.push(ms);
        if hot.is_none() {
            hot = Some(detail);
        }
        physical_hot.push(timed_page(&db, &session_id, false).0);
    }
    let median = |samples: &mut Vec<f64>| {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        samples[samples.len() / 2]
    };
    let (a_med, p_med) = (median(&mut announce), median(&mut physical_hot));
    println!(
        "ANCHORED hot announce median={a_med:.2} ms min={:.2} max={:.2}",
        announce[0],
        announce[announce.len() - 1]
    );
    println!(
        "ANCHORED hot physical median={p_med:.2} ms min={:.2} max={:.2}",
        physical_hot[0],
        physical_hot[physical_hot.len() - 1]
    );
    println!(
        "ANCHORED delta={:+.2} ms samples={announce:?} vs {physical_hot:?}",
        a_med - p_med
    );

    // Correctness, separated from timings: canonical order actually served
    // (order echo + anchored rows), different page than physical, cold==hot ids.
    assert_eq!(cold.order.as_deref(), Some("announce"));
    assert!(cold
        .messages
        .iter()
        .all(|m| m.context_anchor == Some(1) && m.announce_order.is_some_and(|o| o > 0)));
    let expected = |range: std::ops::Range<usize>| {
        range
            .map(|i| format!("anchored-{i:05}"))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        message_ids(&cold),
        expected(0..100).into_iter().rev().collect::<Vec<_>>()
    );
    assert_eq!(
        message_ids(&physical),
        expected(ANCHORED_ROWS - 100..ANCHORED_ROWS)
    );
    assert_ne!(message_ids(&cold), message_ids(&physical));
    assert_eq!(
        message_ids(&cold),
        message_ids(&hot.expect("hot detail captured"))
    );
}

#[cfg(test)]
#[path = "history_scope_top_tool_perf_tests.rs"]
mod top_tool_perf;
