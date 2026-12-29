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
    // One legacy Mixed-scheme checkpoint anchored on a child row: the
    // main slice cannot vouch for its anchor, so the runtime read must
    // take the full-validation fallback and still serve it, exactly
    // like the legacy read. (A source-less copy would be quarantined
    // on every path now, which is not what this fixture exercises.)
    let stored = crate::transcripts::read_transcript(dir.path(), &session_id).unwrap();
    let mixed_digest = crate::transcripts::prefix_digest(&stored, "child-thought")
        .unwrap()
        .unwrap();
    assert!(mixed_digest.starts_with("sha256:"), "legacy mixed scheme");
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
            source: Some(crate::transcripts::CompactionSource {
                through_message_id: "child-thought".into(),
                prefix_digest: mixed_digest,
                base_checkpoint_id: None,
            }),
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
    // The child-anchored legacy Mixed checkpoint survives via the
    // fallback, identically to the legacy answer.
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

/// The opted-in delegated path must preserve the unknown-id contract
/// (`{session: null}`) on BOTH eligible shapes, not only on the legacy
/// under-lock arm the test above exercises.
#[tokio::test]
async fn opted_in_unknown_id_both_shapes_return_null() {
    let fixture = fixture();
    for params in [
        json!({ "id": "no-such-session", "runtimeProjection": true, "delegationRuns": true }),
        json!({
            "id": "no-such-session", "historyScope": { "kind": "main" },
            "messageLimit": 10, "projectChildFacts": true, "delegationRuns": true
        }),
    ] {
        let answer = get(&fixture, params).await;
        assert_eq!(answer, json!({ "session": null }));
    }
}

/// A genuine read error at an unchanged epoch (unreadable transcript
/// file: a directory sits at its path, so every open/read fails while
/// the metadata stamp the epoch capture reads stays constant; nothing
/// is rewritten since capture) must surface as INTERNAL 1000 on BOTH
/// opted-in shapes — before remote decoration, so it can never be
/// masked as INVALID_PARAMS 1002, and never retried as epoch movement.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opted_in_unreadable_transcript_unchanged_epoch_is_internal_1000() {
    let fixture = fixture();
    let id = fixture.session_id.clone();
    let path = crate::transcripts::transcript_path(fixture._dir.path(), &id).unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    for params in [
        json!({ "id": id.clone(), "runtimeProjection": true, "delegationRuns": true }),
        json!({
            "id": id.clone(), "historyScope": { "kind": "main" },
            "messageLimit": 10, "projectChildFacts": true, "delegationRuns": true
        }),
    ] {
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            handle_request(
                fixture.state.clone(),
                "session.get",
                params,
                fixture.tx.clone(),
            ),
        )
        .await
        .expect("unchanged-epoch unreadable read errors promptly, never retries")
        .unwrap_err();
        assert_eq!(err.code, 1000, "genuine read error stays INTERNAL: {err:?}");
        assert_eq!(err.data.unwrap()["errorCode"], "INTERNAL");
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

// ------------------------------------------------- fold concurrency (RPC)
//
// The delegation-runs fold gate parks session A's first opted-in read
// inside the real fold. While parked, an unrelated session B get+append
// and a same-session append must both complete through real
// `handle_request` dispatch — the expensive first generation must not
// hold the global AppState lock or any lock B needs.

async fn make_second_session(fixture: &Fixture) -> String {
    let st = fixture.state.lock().await;
    let session = sessions::create_session(
        &st.db,
        Some("Second".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap();
    let id = session.id.clone();
    sessions::append_message(
        &st.db,
        &id,
        &ui(json!({
            "id": "b-user", "role": "user", "content": "b",
            "createdAt": "2026-10-11T00:00:07.000Z"
        })),
        None,
    )
    .unwrap();
    id
}

fn append_params(session_id: &str, message_id: &str) -> Value {
    json!({
        "sessionId": session_id,
        "message": {
            "id": message_id, "role": "user", "content": message_id,
            "createdAt": "2026-10-11T00:00:08.000Z"
        }
    })
}

/// Drive session A into the gated fold, then prove B (get + append) and
/// a same-session append complete through real RPC dispatch before the
/// fold is released. Returns (A answer, both completed while parked).
async fn fold_overlap(fixture: &Fixture, a_params: Value, b_id: String) -> (Value, bool) {
    use crate::transcripts::delegation_runs::fold_gate as gate;
    let dir = fixture._dir.path().to_path_buf();
    let a_id = fixture.session_id.clone();
    // Serialize parked-leader tests on the process-global permits.
    let _parked_leader = gate::parked_leader_lock().lock().await;
    let mut armed_gate = gate::ArmedGate::arm(&dir, &a_id);
    let a_handle = tokio::spawn(handle_request(
        fixture.state.clone(),
        "session.get",
        a_params,
        fixture.tx.clone(),
    ));
    let entered = gate::wait_entered(&dir, &a_id, 1, std::time::Duration::from_secs(8));
    let (state_b, tx_b, a_state, a_tx, a_id_append) = (
        fixture.state.clone(),
        fixture.tx.clone(),
        fixture.state.clone(),
        fixture.tx.clone(),
        a_id.clone(),
    );
    let b_id_for_append = b_id.clone();
    let both = tokio::spawn(async move {
        let got = handle_request(
            state_b.clone(),
            "session.get",
            json!({ "id": b_id }),
            tx_b.clone(),
        )
        .await;
        let appended = handle_request(
            state_b,
            "session.appendMessage",
            append_params(&b_id_for_append, "b-late-user"),
            tx_b,
        )
        .await;
        let same_appended = handle_request(
            a_state,
            "session.appendMessage",
            append_params(&a_id_append, "a-late-user"),
            a_tx,
        )
        .await;
        got.is_ok() && appended.is_ok() && same_appended.is_ok()
    });
    let completed_parked = entered
        && tokio::time::timeout(std::time::Duration::from_secs(8), both)
            .await
            .map(|joined| joined.unwrap_or(false))
            .unwrap_or(false);
    armed_gate.open();
    let answer = a_handle.await.unwrap().unwrap();
    armed_gate.disarm();
    (answer, completed_parked)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runtime_projection_fold_does_not_block_unrelated_session_rpc() {
    let fixture = fixture();
    let before = get(&fixture, json!({ "id": fixture.session_id.clone() })).await;
    let before_count = before["session"]["messageCount"].as_i64().unwrap();
    let b_id = make_second_session(&fixture).await;
    let (answer, completed_parked) = fold_overlap(
        &fixture,
        json!({
            "id": fixture.session_id.clone(),
            "runtimeProjection": true, "delegationRuns": true
        }),
        b_id,
    )
    .await;
    assert!(
        completed_parked,
        "unrelated B get+append and same-session append must complete while A is parked in the fold"
    );
    assert_coherent_after_same_session_append(&answer, before_count);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn display_fold_does_not_block_unrelated_session_rpc() {
    let fixture = fixture();
    let before = get(&fixture, json!({ "id": fixture.session_id.clone() })).await;
    let before_count = before["session"]["messageCount"].as_i64().unwrap();
    let b_id = make_second_session(&fixture).await;
    let (answer, completed_parked) = fold_overlap(
        &fixture,
        json!({
            "id": fixture.session_id.clone(),
            "historyScope": {"kind": "main"}, "messageLimit": 10,
            "projectChildFacts": true, "delegationRuns": true
        }),
        b_id,
    )
    .await;
    assert!(
        completed_parked,
        "unrelated B get+append and same-session append must complete while A is parked in the fold"
    );
    assert_coherent_after_same_session_append(&answer, before_count);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runtime_projection_repeat_read_enters_no_fold() {
    let fixture = fixture();
    let id = fixture.session_id.clone();
    let params = json!({ "id": id, "runtimeProjection": true, "delegationRuns": true });
    let first = get(&fixture, params.clone()).await;
    assert_eq!(first["session"]["delegationRuns"], json!(true));
    use crate::transcripts::delegation_runs::fold_gate as gate;
    let dir = fixture._dir.path().to_path_buf();
    let mut armed_gate = gate::ArmedGate::arm(&dir, &id);
    let second = tokio::time::timeout(std::time::Duration::from_secs(8), get(&fixture, params))
        .await
        .expect("repeat read completes without entering the fold");
    assert_eq!(gate::entered(&dir, &id), 0, "ready snapshot serves no fold");
    armed_gate.disarm();
    assert_eq!(second["session"]["delegationRuns"], json!(true));
}

/// The same-session append raced A's parked fold, so A's answer must be
/// one coherent epoch: either entirely pre-append (count and page rows
/// both pre-append) or entirely post-append — never a torn mix of a
/// new page under an old summary (or the reverse). Run records served
/// either way.
fn assert_coherent_after_same_session_append(answer: &Value, before_count: i64) {
    assert_eq!(answer["session"]["delegationRuns"], json!(true));
    let late_present = message_ids(answer).contains(&"a-late-user");
    let after_count = answer["session"]["messageCount"].as_i64();
    assert_eq!(
        late_present,
        after_count == Some(before_count + 1),
        "summary count and page rows must name the same epoch: count={after_count:?} before={before_count} late={late_present}"
    );
    assert!(
        matches!(after_count, Some(c) if c == before_count || c == before_count + 1),
        "count is a coherent epoch: {after_count:?} vs before {before_count}"
    );
}

/// A second session carrying the same delegated shape as the fixture,
/// so its first opted-in read owes a real cold fold of its own.
async fn make_delegated_second_session(fixture: &Fixture) -> String {
    let st = fixture.state.lock().await;
    let session = sessions::create_session(
        &st.db,
        Some("Second delegated".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap();
    let id = session.id.clone();
    for message in [
        ui(json!({
            "id": "b-root-user", "role": "user", "content": "b root",
            "createdAt": "2026-10-11T00:00:07.000Z"
        })),
        ui(json!({
            "id": "b-task-msg", "role": "tool", "content": "",
            "createdAt": "2026-10-11T00:00:08.000Z", "toolName": "Task", "toolCallId": "call-2",
            "toolResult": {"details": {
                "delegationId": "delegation-2", "status": "completed",
                "result": "b task report"
            }}
        })),
        ui(json!({
            "id": "b-child-thought", "role": "assistant", "content": "b child final answer",
            "thinking": "b child thinking", "createdAt": "2026-10-11T00:00:09.000Z",
            "parentToolCallId": "call-2", "agentName": "worker"
        })),
        ui(json!({
            "id": "b-tail-user", "role": "user", "content": "b tail",
            "createdAt": "2026-10-11T00:00:10.000Z"
        })),
    ] {
        sessions::append_message(&st.db, &id, &message, None).unwrap();
    }
    id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fold_does_not_block_opted_in_cold_generation_for_other_session() {
    use crate::transcripts::delegation_runs::fold_gate as gate;
    let fixture = fixture();
    let b_id = make_delegated_second_session(&fixture).await;
    let dir = fixture._dir.path().to_path_buf();
    let a_id = fixture.session_id.clone();
    // Park A inside its first fold, keyed to A only.
    let _parked_leader = gate::parked_leader_lock().lock().await;
    let mut armed_gate = gate::ArmedGate::arm(&dir, &a_id);
    let a_handle = tokio::spawn(handle_request(
        fixture.state.clone(),
        "session.get",
        json!({ "id": a_id.clone(), "runtimeProjection": true, "delegationRuns": true }),
        fixture.tx.clone(),
    ));
    let entered = gate::wait_entered(&dir, &a_id, 1, std::time::Duration::from_secs(8));
    // B's own opted-in cold generation completes while A stays parked:
    // the fold gate and admission are keyed per read, not global.
    let b_answer = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        handle_request(
            fixture.state.clone(),
            "session.get",
            json!({ "id": b_id.clone(), "runtimeProjection": true, "delegationRuns": true }),
            fixture.tx.clone(),
        ),
    )
    .await
    .expect("B opted-in cold read completes while A is parked in its fold")
    .unwrap();
    armed_gate.open();
    let a_answer = a_handle.await.unwrap().unwrap();
    // Capture before disarm: it clears the entered counter for this key.
    let a_entered = gate::entered(&dir, &a_id);
    armed_gate.disarm();
    assert!(entered, "A reached its fold gate");
    assert_eq!(b_answer["session"]["delegationRuns"], json!(true));
    assert_eq!(a_entered, 1, "only A's gated fold parked");
    assert_eq!(a_answer["session"]["delegationRuns"], json!(true));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runtime_fold_same_session_delete_returns_coherent_answer() {
    use crate::transcripts::delegation_runs::fold_gate as gate;
    let fixture = fixture();
    let a_id = fixture.session_id.clone();
    let before = get(&fixture, json!({ "id": a_id.clone() })).await;
    let before_count = before["session"]["messageCount"].as_i64().unwrap();
    let dir = fixture._dir.path().to_path_buf();
    let _parked_leader = gate::parked_leader_lock().lock().await;
    let mut armed_gate = gate::ArmedGate::arm(&dir, &a_id);
    let a_handle = tokio::spawn(handle_request(
        fixture.state.clone(),
        "session.get",
        json!({ "id": a_id.clone(), "runtimeProjection": true, "delegationRuns": true }),
        fixture.tx.clone(),
    ));
    let entered = gate::wait_entered(&dir, &a_id, 1, std::time::Duration::from_secs(8));
    // Same-session delete completes while A is parked in the fold — it
    // must not wait on the fold or the state lock the fold no longer
    // holds. `deleteMessages` on the tail user row removes exactly that
    // turn (it is the last row); `deleteTailFrom` cannot serve here
    // because the fixture's compaction is anchored past the cut.
    let deleted = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        handle_request(
            fixture.state.clone(),
            "session.deleteMessages",
            json!({ "sessionId": a_id.clone(), "messageId": "tail-user" }),
            fixture.tx.clone(),
        ),
    )
    .await
    .expect("same-session delete completes while A is parked in its fold")
    .unwrap();
    armed_gate.open();
    let answer = a_handle.await.unwrap().unwrap();
    armed_gate.disarm();
    assert!(entered, "A reached its fold gate");
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["deletedIds"], json!(["tail-user"]));
    // Coherent epoch: entirely pre-delete (tail row + pre count) or
    // entirely post-delete (no tail row + decremented count), with run
    // records served — never a torn page/run/summary mix. The delegated
    // runtime page is the shortened form: parent rows only (the fixture
    // Task row carries no agent identity, so no gated final is served
    // and ordinary child chatter is omitted by design).
    assert_eq!(answer["session"]["delegationRuns"], json!(true));
    let ids = message_ids(&answer);
    let tail_present = ids.contains(&"tail-user");
    let after_count = answer["session"]["messageCount"].as_i64();
    assert!(!ids.contains(&"child-thought"), "shortened page: {ids:?}");
    assert!(
        (tail_present
            && after_count == Some(before_count)
            && ids == ["root-user", "task-msg", "tail-user"])
            || (!tail_present
                && after_count == Some(before_count - 1)
                && ids == ["root-user", "task-msg"]),
        "summary and page must name the same epoch: ids={ids:?} count={after_count:?} before={before_count}"
    );
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn display_repeat_read_enters_no_fold() {
    let fixture = fixture();
    let id = fixture.session_id.clone();
    let params = json!({
        "id": id, "historyScope": {"kind": "main"}, "messageLimit": 10,
        "projectChildFacts": true, "delegationRuns": true
    });
    let first = get(&fixture, params.clone()).await;
    assert_eq!(first["session"]["delegationRuns"], json!(true));
    use crate::transcripts::delegation_runs::fold_gate as gate;
    let dir = fixture._dir.path().to_path_buf();
    let mut armed_gate = gate::ArmedGate::arm(&dir, &id);
    let second = tokio::time::timeout(std::time::Duration::from_secs(8), get(&fixture, params))
        .await
        .expect("repeat display read completes without entering the fold");
    assert_eq!(gate::entered(&dir, &id), 0, "ready snapshot serves no fold");
    armed_gate.disarm();
    assert_eq!(second["session"]["delegationRuns"], json!(true));
    assert_eq!(message_ids(&second), message_ids(&first));
}

/// Cold-start `compactionProvenance` opt-in echo: only the literal
/// `true` on the eligible runtime-projection shape asks for it, and
/// the host echoes `compactionProvenance: true` only when the same
/// read actually served the validated chain — never by default, never
/// on a legacy/quarantined chain, and never on non-runtime shapes.
/// Non-`true` values (absent, `false`, a string) are the absent opt-in
/// per the established eligibility rule: no field, no error.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn compaction_provenance_echo_only_for_opted_in_validated_runtime_reads() {
    let fixture = fixture();
    let id = fixture.session_id.clone();

    // Fixture chain is the valid legacy Mixed checkpoint: opted-in
    // runtime read echoes the literal true beside the served chain.
    let opted = get(
        &fixture,
        json!({ "id": id.clone(), "runtimeProjection": true, "compactionProvenance": true }),
    )
    .await;
    assert_eq!(opted["session"]["compactionProvenance"], json!(true));
    let served: Vec<&str> = opted["session"]["compactions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|record| record["id"].as_str().unwrap())
        .collect();
    assert_eq!(served, vec!["compact-child"]);
    assert_eq!(
        opted["session"]["compaction"]["id"], "compact-child",
        "active checkpoint agrees with the echoed chain tail"
    );
    // A provenance-only request must not be widened into a
    // delegation-runs answer: no runs echo, no run history, and the
    // full runtime rows (the delegated runs path shortens them).
    assert!(
        opted["session"].get("delegationRuns").is_none(),
        "provenance-only read must not echo delegationRuns he never asked for"
    );
    assert!(opted["session"].get("delegationRunHistory").is_none());
    assert_eq!(
        message_ids(&opted),
        vec![
            "root-user",
            "task-msg",
            "child-thought",
            "child-read",
            "child-bash",
            "tail-user"
        ],
        "provenance-only read keeps the full runtime rows"
    );

    // Absent flag: no compulsory field, legacy shape unchanged.
    let bare = get(
        &fixture,
        json!({ "id": id.clone(), "runtimeProjection": true }),
    )
    .await;
    assert!(bare["session"].get("compactionProvenance").is_none());
    assert_eq!(
        bare["session"]["compactions"],
        opted["session"]["compactions"]
    );

    // Non-true values are the absent opt-in (false / string): no field.
    for bad in [json!(false), json!("true")] {
        let answer = get(
            &fixture,
            json!({ "id": id.clone(), "runtimeProjection": true, "compactionProvenance": bad }),
        )
        .await;
        assert!(
            answer["session"].get("compactionProvenance").is_none(),
            "non-true compactionProvenance must not echo: {bad}"
        );
    }

    // Legacy plain read never echoes, even with the literal flag: the
    // declaration belongs only to the runtime-projection shape that
    // enforces the strict validated-chain filter.
    let legacy = get(
        &fixture,
        json!({ "id": id.clone(), "compactionProvenance": true }),
    )
    .await;
    assert!(legacy["session"].get("compactionProvenance").is_none());

    // Quarantined chain: a session whose only filed checkpoint is a
    // raw source-less legacy record serves an empty validated chain.
    // The opt-in must not affirmatively echo beside compactions the
    // runtime read proved nothing about — the served shape stays the
    // legacy one (field absent).
    let quarantined_id = {
        let st = fixture.state.lock().await;
        let session = sessions::create_session(
            &st.db,
            Some("Quarantined".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        sessions::append_message(
            &st.db,
            &session.id,
            &ui(json!({
                "id": "q-u1", "role": "user", "content": "one",
                "createdAt": "2026-10-11T00:00:00.000Z"
            })),
            None,
        )
        .unwrap();
        crate::transcripts::append_compaction(
            st.db.data_dir(),
            &session.id,
            &session.created_at,
            &crate::transcripts::CompactionRecord {
                id: "q-legacy".into(),
                summary: "legacy".into(),
                first_kept_message_id: None,
                through_message_id: "q-u1".into(),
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
                created_at: "2026-10-11T00:00:01.000Z".into(),
            },
        )
        .unwrap();
        session.id
    };
    let quarantined = get(
        &fixture,
        json!({ "id": quarantined_id, "runtimeProjection": true, "compactionProvenance": true }),
    )
    .await;
    assert!(
        quarantined["session"]["compactions"]
            .as_array()
            .map(Vec::is_empty)
            .unwrap_or(true),
        "quarantined source-less checkpoint is not served: {quarantined}"
    );
    assert!(
        quarantined["session"].get("compactionProvenance").is_none(),
        "an unproven/quarantined chain must never get an affirmative echo"
    );
}
