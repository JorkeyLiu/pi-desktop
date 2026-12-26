//! `session.get` `runtimeProjection:true` opt-in coverage.
//!
//! The eligible shape is the sidecar cold-start read: unbounded,
//! unscoped, no window. Everything else — flag absent/false/non-boolean,
//! a present `historyScope`, a bounded window, a content limit,
//! announcement order — must keep the exact pre-existing answer. The
//! runtime answer keeps parent rows and child non-tool rows full,
//! reduces the four read-only child tools to marked shells that keep
//! `toolArgs` and carry `readResultLineCount`, and serves other reduced
//! child tool shells marked from the storage carrier (rpc-design.md).

use super::*;

struct Fixture {
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    _rx: mpsc::UnboundedReceiver<String>,
    _dir: tempfile::TempDir,
    session_id: String,
}

fn ui(value: Value) -> sessions::UiMessage {
    serde_json::from_value(value).unwrap()
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(dir.path()).unwrap();
    app_state.handshook = true;
    let session = sessions::create_session(
        &app_state.db,
        Some("Runtime projection".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap();
    let session_id = session.id.clone();
    let ts = |index: usize| format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60);
    let rows = vec![
        ui(json!({
            "id": "root-user", "role": "user", "content": "root",
            "createdAt": ts(0)
        })),
        ui(json!({
            "id": "task-msg", "role": "tool", "content": "",
            "createdAt": ts(1), "toolName": "Task", "toolCallId": "call-1",
            "toolResult": {"details": {
                "delegationId": "delegation-1", "status": "completed",
                "result": "task report"
            }}
        })),
        ui(json!({
            "id": "child-thought", "role": "assistant", "content": "child final answer",
            "thinking": "child thinking", "createdAt": ts(2),
            "parentToolCallId": "call-1", "agentName": "worker"
        })),
        ui(json!({
            "id": "child-read", "role": "tool", "content": "alpha\nbeta\ngamma",
            "createdAt": ts(3), "parentToolCallId": "call-1", "agentName": "worker",
            "toolName": "Read", "toolCallId": "read-call-1",
            "toolArgs": {"path": "src/lib.rs"},
            "toolResult": "alpha\nbeta\ngamma",
            "toolStatus": "completed"
        })),
        ui(json!({
            "id": "child-bash", "role": "tool", "content": "boom\noutput",
            "createdAt": ts(4), "parentToolCallId": "call-1", "agentName": "worker",
            "toolName": "Bash", "toolCallId": "bash-call-1",
            "toolArgs": {"command": "make it fail loudly"},
            "toolResult": "boom\noutput",
            "toolStatus": "completed"
        })),
        ui(json!({
            "id": "tail-user", "role": "user", "content": "tail",
            "createdAt": ts(5)
        })),
    ];
    for message in &rows {
        sessions::append_message(&app_state.db, &session_id, message, None).unwrap();
    }
    // One legacy (source-less) checkpoint anchored on a child row: the
    // main slice cannot vouch for its anchor, so the runtime read must
    // take the full-validation fallback and still serve it, exactly
    // like the legacy read.
    sessions::append_compaction(
        &app_state.db,
        &session_id,
        &crate::transcripts::CompactionRecord {
            id: "compact-child".into(),
            summary: "legacy summary".into(),
            first_kept_message_id: None,
            through_message_id: "child-thought".into(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 42,
            usage: None,
            retained_tail: None,
            source: None,
            details: None,
            provider_id: None,
            model_id: None,
            created_at: ts(6),
        },
    )
    .unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    Fixture {
        state: Arc::new(Mutex::new(app_state)),
        tx,
        _rx: rx,
        _dir: dir,
        session_id,
    }
}

async fn get(fixture: &Fixture, params: Value) -> Value {
    handle_request(
        fixture.state.clone(),
        "session.get",
        params,
        fixture.tx.clone(),
    )
    .await
    .unwrap()
}

fn messages(answer: &Value) -> &Vec<Value> {
    answer["session"]["messages"].as_array().unwrap()
}

fn message_ids(answer: &Value) -> Vec<&str> {
    messages(answer)
        .iter()
        .map(|message| message["id"].as_str().unwrap())
        .collect()
}

fn find_message<'a>(answer: &'a Value, id: &str) -> &'a Value {
    messages(answer)
        .iter()
        .find(|message| message["id"] == id)
        .unwrap_or_else(|| panic!("message {id} present"))
}

#[tokio::test]
async fn runtime_projection_reduces_child_tools_and_preserves_the_rest() {
    let fixture = fixture();
    let id = fixture.session_id.clone();

    let legacy = get(&fixture, json!({ "id": id })).await;
    assert_eq!(
        message_ids(&legacy),
        vec![
            "root-user",
            "task-msg",
            "child-thought",
            "child-read",
            "child-bash",
            "tail-user"
        ]
    );
    // Legacy keeps every body, unmarked.
    assert_eq!(
        find_message(&legacy, "child-read")["toolResult"],
        json!("alpha\nbeta\ngamma")
    );
    assert!(find_message(&legacy, "child-bash")
        .get("childPayloadSummary")
        .is_none());
    assert!(legacy["session"].get("historyScope").is_none());
    assert!(legacy["session"].get("messageStart").is_none());

    let runtime = get(&fixture, json!({ "id": id, "runtimeProjection": true })).await;
    // Same rows, same physical order; none omitted.
    assert_eq!(message_ids(&runtime), message_ids(&legacy));
    assert!(runtime["session"].get("historyScope").is_none());
    assert!(runtime["session"].get("messageStart").is_none());
    // Parent rows and child non-tool rows stay full.
    assert_eq!(
        find_message(&runtime, "root-user")["content"],
        json!("root")
    );
    assert_eq!(
        find_message(&runtime, "child-thought")["content"],
        json!("child final answer")
    );
    assert_eq!(
        find_message(&runtime, "child-thought")["thinking"],
        json!("child thinking")
    );
    assert!(find_message(&runtime, "child-thought")
        .get("childPayloadSummary")
        .is_none());
    // The structural Task child result stays full.
    assert_eq!(
        find_message(&runtime, "task-msg")["toolResult"]["details"]["result"],
        json!("task report")
    );
    // Read child: result body stripped, target kept, marked, counted
    // with JS split("\n") semantics (3 lines).
    let read = find_message(&runtime, "child-read");
    assert!(
        read.get("toolResult").is_none(),
        "read result stripped: {read}"
    );
    assert_eq!(read["toolArgs"]["path"], json!("src/lib.rs"));
    assert_eq!(read["parentToolCallId"], json!("call-1"));
    assert_eq!(
        read["childPayloadSummary"],
        json!({"hasContent": true, "hasThinking": false, "readResultLineCount": 3})
    );
    // Other child tool shell: marked from the storage carrier, no
    // read count, no bodies.
    let bash = find_message(&runtime, "child-bash");
    assert!(
        bash.get("toolResult").is_none(),
        "bash result stripped: {bash}"
    );
    assert!(bash.get("toolArgs").is_none(), "bash args stripped: {bash}");
    let summary = &bash["childPayloadSummary"];
    assert_eq!(summary["hasContent"], json!(true));
    assert!(summary.get("readResultLineCount").is_none());
    // The child-anchored legacy checkpoint survives via the fallback,
    // identically to the legacy answer.
    assert_eq!(
        runtime["session"]["compaction"]["id"],
        json!("compact-child")
    );
    assert_eq!(
        runtime["session"]["compactions"],
        legacy["session"]["compactions"]
    );

    // Absent, false, and non-boolean flags are the legacy answer.
    for params in [
        json!({ "id": id }),
        json!({ "id": id, "runtimeProjection": false }),
        json!({ "id": id, "runtimeProjection": "true" }),
        json!({ "id": id, "runtimeProjection": 1 }),
        json!({ "id": id, "runtimeProjection": null }),
    ] {
        let answer = get(&fixture, params).await;
        assert_eq!(answer, legacy, "non-eligible flag keeps the legacy answer");
    }
}

#[tokio::test]
async fn runtime_projection_conflicts_keep_the_existing_answers() {
    let fixture = fixture();
    let id = fixture.session_id.clone();

    // A present scope always wins: bounded MAIN keeps its shape (span
    // children full, no reduction marking from this flag).
    let main = get(
        &fixture,
        json!({
            "id": id, "runtimeProjection": true, "messageLimit": 10,
            "historyScope": {"kind": "main"}
        }),
    )
    .await;
    assert_eq!(main["session"]["historyScope"], json!({"kind": "main"}));
    assert_eq!(
        find_message(&main, "child-read")["toolResult"],
        json!("alpha\nbeta\ngamma")
    );
    assert!(find_message(&main, "child-read")
        .get("childPayloadSummary")
        .is_none());

    // A bounded window wins: legacy bounded page, not the runtime read.
    let bounded = get(
        &fixture,
        json!({ "id": id, "runtimeProjection": true, "messageLimit": 2 }),
    )
    .await;
    assert_eq!(messages(&bounded).len(), 2);
    assert!(bounded["session"].get("messageStart").is_some());

    // A content limit wins: uncapped-but-capped legacy read, bodies
    // present (display-capped), never the runtime reduction.
    let capped = get(
        &fixture,
        json!({ "id": id, "runtimeProjection": true, "contentLimit": 1024 }),
    )
    .await;
    assert_eq!(
        find_message(&capped, "child-read")["toolResult"],
        json!("alpha\nbeta\ngamma")
    );
    assert!(find_message(&capped, "child-read")
        .get("childPayloadSummary")
        .is_none());

    // Announcement order wins: legacy physical uncapped answer.
    let legacy = get(&fixture, json!({ "id": id })).await;
    let announced = get(
        &fixture,
        json!({ "id": id, "runtimeProjection": true, "announceOrder": true }),
    )
    .await;
    assert_eq!(announced, legacy);
}

#[tokio::test]
async fn unbounded_delegation_scope_returns_the_full_chain_with_context() {
    let fixture = fixture();
    let id = fixture.session_id.clone();

    // The lazy-resume fetch: no limit, flag absent or (ineffectively)
    // present — full chain children in physical order plus the Task
    // context outside the page budget.
    for params in [
        json!({ "id": id, "historyScope": {"kind": "delegation", "id": "call-1"} }),
        json!({
            "id": id, "runtimeProjection": true,
            "historyScope": {"kind": "delegation", "id": "delegation-1"}
        }),
    ] {
        let answer = get(&fixture, params).await;
        assert_eq!(
            answer["session"]["historyScope"],
            json!({"kind": "delegation", "id": "delegation-1"})
        );
        assert_eq!(
            message_ids(&answer),
            vec!["child-thought", "child-read", "child-bash"],
            "full chain, physical order, bodies intact"
        );
        assert_eq!(
            find_message(&answer, "child-read")["toolResult"],
            json!("alpha\nbeta\ngamma")
        );
        assert_eq!(
            answer["session"]["historyContext"][0]["id"],
            json!("task-msg")
        );
        assert_eq!(
            answer["session"]["historyRuns"][0]["callId"],
            json!("call-1")
        );
        assert_eq!(
            answer["session"]["historyRuns"][0]["taskMessageId"],
            json!("task-msg")
        );
        assert!(answer["session"].get("messageStart").is_none());
    }

    // Unknown chain id: session null, not an empty page or an error.
    let unknown = get(
        &fixture,
        json!({ "id": id, "historyScope": {"kind": "delegation", "id": "nope"} }),
    )
    .await;
    assert_eq!(unknown, json!({ "session": null }));
}

#[tokio::test]
async fn project_child_payloads_path_keeps_original_summary_shape() {
    let fixture = fixture();
    let id = fixture.session_id.clone();

    let answer = get(
        &fixture,
        json!({
            "id": id, "messageLimit": 100,
            "historyScope": {"kind": "main"},
            "projectChildPayloads": true
        }),
    )
    .await;
    // The bounded display path keeps its pre-existing contract
    // exactly: marked summaries carry no readResultLineCount (that
    // field is runtimeProjection-only), and args stay cleared.
    let read = find_message(&answer, "child-read");
    assert_eq!(
        read["childPayloadSummary"],
        json!({"hasContent": true, "hasThinking": false})
    );
    assert!(read.get("toolArgs").is_none());
    assert!(read.get("toolResult").is_none());
    // Non-read reduced rows are marked without a count.
    let bash = find_message(&answer, "child-bash");
    assert!(bash["childPayloadSummary"].is_object());
    assert!(bash["childPayloadSummary"]
        .get("readResultLineCount")
        .is_none());
    // Non-tool child rows are untouched by the count injection: the
    // assistant row keeps its content available to the display path's
    // own rules and carries no read count.
    assert!(find_message(&answer, "child-thought")
        .get("childPayloadSummary")
        .map(|summary| summary.get("readResultLineCount").is_none())
        .unwrap_or(true));
}

/// Fixture whose only child rows are reducible tool rows (Read +
/// Bash): no kept-full child row, no compaction. After first use
/// migrates them into the pack, a runtime cold-start read must be
/// servable from owner refs + inline parents alone.
fn reduced_only_fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(dir.path()).unwrap();
    app_state.handshook = true;
    let session = sessions::create_session(
        &app_state.db,
        Some("Runtime projection reduced only".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap();
    let session_id = session.id.clone();
    let ts = |index: usize| format!("2026-10-11T01:{:02}:{:02}.000Z", index / 60, index % 60);
    let rows = vec![
        ui(json!({
            "id": "root-user", "role": "user", "content": "root",
            "createdAt": ts(0)
        })),
        ui(json!({
            "id": "task-msg", "role": "tool", "content": "",
            "createdAt": ts(1), "toolName": "Task", "toolCallId": "call-1",
            "announceOrder": 40,
            "toolResult": {"details": {
                "delegationId": "delegation-1", "status": "completed",
                "result": "task report"
            }}
        })),
        ui(json!({
            "id": "child-read", "role": "tool", "content": "alpha\nbeta\ngamma",
            "createdAt": ts(2), "parentToolCallId": "call-1", "agentName": "worker",
            "toolName": "Read", "toolCallId": "read-call-1", "announceOrder": 2,
            "toolArgs": {"path": "src/lib.rs"},
            "toolResult": "alpha\nbeta\ngamma",
            "toolStatus": "completed"
        })),
        ui(json!({
            "id": "child-bash", "role": "tool", "content": "boom\noutput",
            "createdAt": ts(3), "parentToolCallId": "call-1", "agentName": "worker",
            "toolName": "Bash", "toolCallId": "bash-call-1", "announceOrder": 3,
            "toolArgs": {"command": "make it fail loudly"},
            "toolResult": "boom\noutput",
            "toolStatus": "completed"
        })),
        ui(json!({
            "id": "tail-user", "role": "user", "content": "tail",
            "createdAt": ts(4), "announceOrder": 50, "contextAnchor": 44
        })),
    ];
    for message in &rows {
        sessions::append_message(&app_state.db, &session_id, message, None).unwrap();
    }
    // A modern v1 main-only checkpoint, captured and filed exactly
    // as production does (append stamps throughCoord from layout).
    let (_, main_records, filed) =
        sessions::checkpoint_proof::read_main(&app_state.db, &session_id).unwrap();
    let source = sessions::checkpoint_proof::capture_source(&main_records, &filed)
        .unwrap()
        .unwrap();
    assert!(source.prefix_digest.starts_with("sha256-main-v1:"));
    sessions::append_compaction(
        &app_state.db,
        &session_id,
        &crate::transcripts::CompactionRecord {
            id: "compact-v1".into(),
            summary: "v1 summary".into(),
            first_kept_message_id: None,
            through_message_id: source.through_message_id.clone(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 7,
            usage: None,
            retained_tail: None,
            source: Some(source),
            details: None,
            provider_id: None,
            model_id: None,
            created_at: ts(5),
        },
    )
    .unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    Fixture {
        state: Arc::new(Mutex::new(app_state)),
        tx,
        _rx: rx,
        _dir: dir,
        session_id,
    }
}

#[tokio::test]
async fn runtime_projection_unknown_and_missing_id_contract() {
    let fixture = fixture();

    let unknown = get(
        &fixture,
        json!({ "id": "no-such-session", "runtimeProjection": true }),
    )
    .await;
    assert_eq!(unknown, json!({ "session": null }));

    for params in [
        json!({ "runtimeProjection": true }),
        json!({ "id": 42, "runtimeProjection": true }),
        json!({ "id": null, "runtimeProjection": true }),
    ] {
        let err = handle_request(
            fixture.state.clone(),
            "session.get",
            params,
            fixture.tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1002);
        assert_eq!(err.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }
}

/// Regression: the coords fast path must hold for a delegated
/// session (children are physical rows too — zipping only the
/// parent indexes guaranteed the full fallback), so a projected
/// cold init over exclusively reduced child tool rows serves
/// without opening the child pack at all. Proven by deleting the
/// pack after migration: any full preimage read would fail here,
/// the runtime projection must still answer.
#[tokio::test]
async fn runtime_projection_delegated_cold_init_avoids_pack_read() {
    let fixture = reduced_only_fixture();
    let id = fixture.session_id.clone();

    // First read migrates inline child rows into the pack + refs and
    // serves the reduced projection.
    let first = get(&fixture, json!({ "id": id, "runtimeProjection": true })).await;
    assert_eq!(
        message_ids(&first),
        vec![
            "root-user",
            "task-msg",
            "child-read",
            "child-bash",
            "tail-user"
        ]
    );
    let read = find_message(&first, "child-read");
    assert_eq!(
        read["childPayloadSummary"],
        json!({"hasContent": true, "hasThinking": false, "readResultLineCount": 3})
    );
    assert_eq!(read["toolArgs"], json!({"path": "src/lib.rs"}));
    assert!(read.get("toolResult").is_none());
    let bash = find_message(&first, "child-bash");
    assert!(bash["childPayloadSummary"].is_object());
    assert!(bash.get("toolArgs").is_none());
    assert!(bash.get("toolResult").is_none());

    // Parity baseline before the pack disappears: the legacy
    // uncapped read (full preimage) serves the stamped line's
    // coordinates and the coord-stamped v1 chain. The projected
    // fast path must reproduce both from layout alone.
    let legacy = get(&fixture, json!({ "id": id })).await;
    let legacy_compactions = legacy["session"]["compactions"].clone();
    assert_eq!(legacy_compactions.as_array().unwrap().len(), 1);
    let filed = &legacy_compactions[0];
    assert!(filed["source"]["prefixDigest"]
        .as_str()
        .unwrap()
        .starts_with("sha256-main-v1:"));
    assert!(
        filed["throughCoord"]
            .as_i64()
            .is_some_and(|coord| coord > 0),
        "modern append stamps a non-zero throughCoord: {filed}"
    );
    let coords_of = |answer: &Value| -> Vec<(String, Value, Value)> {
        messages(answer)
            .iter()
            .map(|m| {
                (
                    m["id"].as_str().unwrap().to_string(),
                    m.get("canonicalCoord").cloned().unwrap_or(Value::Null),
                    m.get("canonicalPosition").cloned().unwrap_or(Value::Null),
                )
            })
            .collect()
    };
    let legacy_coords = coords_of(&legacy);
    assert!(
        legacy_coords
            .iter()
            .any(|(_, coord, _)| coord.as_i64().is_some_and(|c| c > 1)),
        "stamped fixture carries non-trivial coordinates: {legacy_coords:?}"
    );
    assert_eq!(
        coords_of(&first),
        legacy_coords,
        "projected coords match legacy"
    );

    // Make the pack inaccessible: every generation file is removed.
    let data_dir = fixture.state.lock().await.db.data_dir().to_path_buf();
    let gens = crate::transcripts::child_pack::list_gens(&data_dir, &id);
    assert!(!gens.is_empty(), "first read migrated child rows to a pack");
    for gen in gens {
        let pack = crate::transcripts::child_pack::pack_path(&data_dir, &id, gen).unwrap();
        std::fs::remove_file(&pack).unwrap();
        assert!(!pack.exists());
    }

    // Cold init again: parents inline, child tools exclusively
    // reduced — no pack read may happen on this path.
    let second = get(&fixture, json!({ "id": id, "runtimeProjection": true })).await;
    assert_eq!(message_ids(&second), message_ids(&first));
    assert_eq!(
        find_message(&second, "child-read")["childPayloadSummary"],
        json!({"hasContent": true, "hasThinking": false, "readResultLineCount": 3})
    );
    assert_eq!(
        find_message(&second, "child-read")["toolArgs"],
        json!({"path": "src/lib.rs"})
    );
    assert!(find_message(&second, "child-bash")["childPayloadSummary"].is_object());
    assert_eq!(
        find_message(&second, "task-msg")["toolName"],
        json!("Task"),
        "parent Task row stays full without the pack"
    );
    // The coord-stamped v1 chain and stamped coordinates are
    // reproduced from layout alone — no full pack read happened.
    assert_eq!(second["session"]["compactions"], legacy_compactions);
    assert_eq!(coords_of(&second), legacy_coords);
}
