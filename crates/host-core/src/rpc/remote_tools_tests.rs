use super::*;

fn fixture() -> (
    tempfile::TempDir,
    Arc<Mutex<AppState>>,
    mpsc::UnboundedSender<String>,
    mpsc::UnboundedReceiver<String>,
) {
    let dir = tempfile::tempdir().unwrap();
    let mut state = AppState::open(dir.path()).unwrap();
    state.handshook = true;
    let (tx, rx) = mpsc::unbounded_channel();
    (dir, Arc::new(Mutex::new(state)), tx, rx)
}
async fn create(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
) -> (String, String) {
    let group = handle_request(
        state.clone(),
        "project.group.createRemote",
        json!({"name":"My named project","remote":{"hostKey":"host-a","path":"/srv/work"}}),
        tx.clone(),
    )
    .await
    .unwrap();
    let path = group["group"]["primaryPath"].as_str().unwrap().to_string();
    let session = handle_request(
        state.clone(),
        "session.create",
        json!({"projectPath":path}),
        tx.clone(),
    )
    .await
    .unwrap();
    (path, session["session"]["id"].as_str().unwrap().to_string())
}
#[tokio::test]
async fn remote_project_uses_local_lifecycle_without_probing_remote_directory() {
    let (dir, state, tx, _rx) = fixture();
    let (path, id) = create(&state, &tx).await;
    assert!(path.starts_with("remote-project:"));
    let set = handle_request(
        state.clone(),
        "workspace.set",
        json!({"path":path}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(set["workspace"]["name"], "My named project");
    assert_eq!(set["workspace"]["remote"]["path"], "/srv/work");
    let listed = handle_request(state.clone(), "session.list", json!({}), tx.clone())
        .await
        .unwrap();
    assert_eq!(
        listed["sessions"][0]["remoteWorkspace"]["hostKey"],
        "host-a"
    );
    let detail = handle_request(state.clone(), "session.get", json!({"id":id}), tx.clone())
        .await
        .unwrap();
    assert_eq!(detail["session"]["projectPath"], path);
    assert_eq!(detail["session"]["remoteWorkspace"]["path"], "/srv/work");
    let group_id = path.strip_prefix("remote-project:").unwrap();
    let renamed = handle_request(
        state.clone(),
        "project.group.rename",
        json!({"groupId":group_id,"name":"Local name"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(renamed["group"]["name"], "Local name");
    handle_request(
        state.clone(),
        "project.group.instructions.set",
        json!({"groupId":group_id,"content":"Keep local context"}),
        tx.clone(),
    )
    .await
    .unwrap();
    let context = handle_request(
        state.clone(),
        "project.group.context",
        json!({"path":path}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(context["context"]["instructions"], "Keep local context");
    assert_eq!(context["context"]["remote"]["hostKey"], "host-a");
    let guard = state.lock().await;
    // The remote session's local lifecycle state lives under the local
    // scratch root; resolving it never probes the remote directory.
    let scratch = crate::scratch::session_dir(&guard.data_dir, &id).unwrap();
    std::fs::create_dir_all(&scratch).unwrap();
    assert!(std::path::Path::new(&scratch).starts_with(dir.path()));
    assert!(!scratch.to_str().unwrap().contains("remote-project:"));
    drop(guard);
    let removed = handle_request(
        state.clone(),
        "projects.remove",
        json!({"path":path}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(removed["sessionsRemoved"], 1);
    assert!(state
        .lock()
        .await
        .db
        .list_project_groups()
        .unwrap()
        .is_empty());
    assert!(!dir.path().join(&path).exists());
}
#[tokio::test]
async fn unregistered_remote_identity_is_rejected_before_session_or_workspace_mutation() {
    let (_dir, state, tx, _rx) = fixture();
    for method in ["session.create", "workspace.set"] {
        let params = if method == "session.create" {
            json!({"projectPath":"remote-project:unknown"})
        } else {
            json!({"path":"remote-project:unknown"})
        };
        assert!(handle_request(state.clone(), method, params, tx.clone())
            .await
            .is_err());
    }
    assert!(state.lock().await.db.list_projects().unwrap().is_empty());
}
#[tokio::test]
async fn remote_read_dispatch_is_local_approval_then_relay_never_local_runner() {
    let (_dir, state, tx, mut rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    let pending_state = state.clone();
    let pending_tx = tx.clone();
    let pending_id = id.clone();
    let pending = tokio::spawn(async move {
        handle_request(pending_state,"tools.execute",json!({"sessionId":pending_id,"toolCallId":"read-a","toolName":"Read","args":{"path":"README.md"},"mode":"agent"}),pending_tx).await
    });
    let request: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(request["method"], "tools.remoteExecute");
    assert_eq!(request["params"]["remoteWorkspace"]["path"], "/srv/work");
    handle_request(state.clone(),"tools.remoteComplete",json!({"requestId":request["params"]["requestId"],"result":{"ok":true,"content":{"text":"Remote content"}}}),tx.clone()).await.unwrap();
    let result = pending.await.unwrap().unwrap();
    assert_eq!(result["content"]["text"], "Remote content");
    assert!(state.lock().await.remote_execs.is_empty());
}
#[tokio::test]
async fn denied_remote_write_and_cancelled_read_never_run_locally() {
    let (_dir, state, tx, mut rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    let pending_state = state.clone();
    let pending_tx = tx.clone();
    let pending_id = id.clone();
    let write = tokio::spawn(async move {
        handle_request(pending_state,"tools.execute",json!({"sessionId":pending_id,"toolCallId":"write-a","toolName":"Write","args":{"path":"a.txt","content":"value"},"mode":"agent"}),pending_tx).await
    });
    let request: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(request["method"], "permissions.request");
    handle_request(
        state.clone(),
        "permissions.resolve",
        json!({"requestId":request["params"]["requestId"],"decision":"deny"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(write.await.unwrap().unwrap()["errorCode"], "TOOL_DENIED");
    assert!(state.lock().await.remote_execs.is_empty());
    let pending_state = state.clone();
    let pending_tx = tx.clone();
    let pending_id = id.clone();
    let read = tokio::spawn(async move {
        handle_request(pending_state,"tools.execute",json!({"sessionId":pending_id,"toolCallId":"read-b","toolName":"Read","args":{"path":"a.txt"},"mode":"agent"}),pending_tx).await
    });
    let request: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(request["method"], "tools.remoteExecute");
    handle_request(
        state.clone(),
        "tools.abort",
        json!({"sessionId":id,"toolCallId":"read-b"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(read.await.unwrap().unwrap()["errorCode"], "TOOL_ABORTED");
    assert!(state.lock().await.remote_execs.is_empty());
}
#[tokio::test]
async fn workspace_runner_reads_without_creating_remote_project_session_or_provider_records() {
    let (dir, state, tx, _rx) = fixture();
    std::fs::write(dir.path().join("data.txt"), "remote bytes").unwrap();
    let result=handle_request(state.clone(),"tools.workspaceExecute",json!({"path":dir.path(),"sessionId":"local-owner-session","toolCallId":"read-tool","toolName":"Read","args":{"path":"data.txt"}}),tx.clone()).await.unwrap();
    assert_eq!(result["ok"], true);
    assert!(result.to_string().contains("remote bytes"));
    let guard = state.lock().await;
    assert!(guard.db.list_project_groups().unwrap().is_empty());
    assert!(sessions::list_sessions(&guard.db).unwrap().is_empty());
    assert!(guard.db.list_projects().unwrap().is_empty());
}

#[tokio::test]
async fn workspace_bash_requires_matching_shell_and_honors_abort_before_dispatch() {
    let (dir, state, tx, _rx) = fixture();
    let input = json!({"path":dir.path(),"sessionId":"local-owner","toolCallId":"bash-a","toolName":"Bash","args":{"command":"printf forbidden > should-not-exist"},"expectedCommandShellId":"wrong-shell","expectedCommandShellDialect":"wrong-dialect"});
    let result = handle_request(state.clone(), "tools.workspaceExecute", input, tx.clone())
        .await
        .unwrap();
    assert_eq!(result["errorCode"], "COMMAND_SHELL_CHANGED");
    assert!(!dir.path().join("should-not-exist").exists());
    assert!(state.lock().await.active_tool_cancellations.is_empty());
    handle_request(
        state.clone(),
        "tools.workspaceAbort",
        json!({"sessionId":"local-owner","toolCallId":"write-late"}),
        tx.clone(),
    )
    .await
    .unwrap();
    let result=handle_request(state.clone(),"tools.workspaceExecute",json!({"path":dir.path(),"sessionId":"local-owner","toolCallId":"write-late","toolName":"Write","args":{"path":"should-not-exist","content":"forbidden"}}),tx.clone()).await.unwrap();
    assert_eq!(result["errorCode"], "TOOL_ABORTED");
    assert!(!dir.path().join("should-not-exist").exists());
    assert!(state.lock().await.active_tool_cancellations.is_empty());
}

#[tokio::test]
async fn remote_group_binding_names_and_memory_survive_reopen() {
    let (dir, state, tx, _rx) = fixture();
    let (path, _id) = create(&state, &tx).await;
    let id = path.strip_prefix("remote-project:").unwrap();
    handle_request(state.clone(),"project.group.memory.set",json!({"groupId":id,"entries":[{"id":"entry-1","title":"API","content":"Preserve contracts"}]}),tx.clone()).await.unwrap();
    drop(state);
    let mut reloaded = AppState::open(dir.path()).unwrap();
    reloaded.handshook = true;
    let reloaded = Arc::new(Mutex::new(reloaded));
    let groups = handle_request(
        reloaded.clone(),
        "project.groups.list",
        json!({}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(groups["groups"][0]["remote"]["path"], "/srv/work");
    assert_eq!(groups["groups"][0]["name"], "My named project");
    let memory = handle_request(
        reloaded.clone(),
        "project.group.memory.get",
        json!({"groupId":id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(memory.to_string().contains("Preserve contracts"));
    let duplicate = handle_request(
        reloaded.clone(),
        "project.group.createRemote",
        json!({"name":"Other name","remote":{"hostKey":"host-a","path":"/srv/work"}}),
        tx.clone(),
    )
    .await;
    assert!(duplicate.is_err());
    let other_host = handle_request(
        reloaded.clone(),
        "project.group.createRemote",
        json!({"name":"Other host","remote":{"hostKey":"host-b","path":"/srv/work"}}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_ne!(other_host["group"]["primaryPath"], path);
}

#[tokio::test]
async fn approved_remote_write_is_dispatched_only_after_local_permission_resolution() {
    let (_dir, state, tx, mut rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    let pending_state = state.clone();
    let pending_tx = tx.clone();
    let pending_id = id.clone();
    let pending = tokio::spawn(async move {
        handle_request(pending_state,"tools.execute",json!({"sessionId":pending_id,"toolCallId":"write-approved","toolName":"Write","args":{"path":"created.txt","content":"remote value"},"mode":"agent"}),pending_tx).await
    });
    let approval: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(approval["method"], "permissions.request");
    assert!(state.lock().await.remote_execs.is_empty());
    handle_request(
        state.clone(),
        "permissions.resolve",
        json!({"requestId":approval["params"]["requestId"],"decision":"allow-once"}),
        tx.clone(),
    )
    .await
    .unwrap();
    let dispatch: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(dispatch["method"], "tools.remoteExecute");
    assert_eq!(dispatch["params"]["args"]["content"], "remote value");
    handle_request(state.clone(),"tools.remoteComplete",json!({"requestId":dispatch["params"]["requestId"],"result":{"ok":true,"content":{"path":"created.txt","root":"workspace"}}}),tx.clone()).await.unwrap();
    assert_eq!(pending.await.unwrap().unwrap()["ok"], true);
    let rollback = handle_request(
        state.clone(),
        "review.rollback",
        json!({"sessionId":id,"snapshotId":"arbitrary"}),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        rollback.data.unwrap()["errorCode"],
        "CAPABILITY_UNAVAILABLE"
    );
}

/// ADR 0329: a remote-host project cannot host an isolated session; the
/// probe says why and creation is refused before a session exists.
#[tokio::test]
async fn remote_projects_cannot_create_isolated_sessions() {
    let (_dir, state, tx, _rx) = fixture();
    let (path, _id) = create(&state, &tx).await;
    let probe = handle_request(
        state.clone(),
        "worktree.probe",
        json!({"projectPath": path}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(probe["available"], false);
    assert_eq!(probe["errorCode"], "WORKTREE_REMOTE_UNSUPPORTED");
    let before = handle_request(state.clone(), "session.list", json!({}), tx.clone())
        .await
        .unwrap()["sessions"]
        .as_array()
        .unwrap()
        .len();
    let refused = handle_request(
        state.clone(),
        "session.create",
        json!({"projectPath": path, "isolated": true}),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        refused.data.unwrap()["errorCode"],
        "WORKTREE_REMOTE_UNSUPPORTED"
    );
    let after = handle_request(state.clone(), "session.list", json!({}), tx.clone())
        .await
        .unwrap()["sessions"]
        .as_array()
        .unwrap()
        .len();
    assert_eq!(before, after);
}

#[tokio::test]
async fn session_get_summary_matches_get_header_and_survives_transcript_loss() {
    let (dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    // An isolated-worktree row, so the summary must carry the worktree badge
    // exactly like `session.list`/`session.get` do.
    {
        let st = state.lock().await;
        st.db.conn().execute(
            "INSERT INTO worktrees (id, session_id, path, common_dir, branch, owner_branch, status, created_at, updated_at) \
             VALUES ('wt-summary', ?1, '/tmp/wt-summary-path', '/tmp/wt-summary-common', 'pi/summary', 'main', 'active', 1, 1)",
            rusqlite::params![id],
        ).unwrap();
    }
    let detail = handle_request(state.clone(), "session.get", json!({"id": id}), tx.clone())
        .await
        .unwrap();
    let summary = handle_request(
        state.clone(),
        "session.getSummary",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    let header = detail["session"].as_object().unwrap();
    let got = summary["session"].as_object().unwrap();
    for field in [
        "id",
        "title",
        "messageCount",
        "projectPath",
        "providerId",
        "modelId",
        "modelSelectionSource",
        "agentId",
        "mode",
        "thinkingLevel",
        "permissionMode",
        "createdAt",
        "updatedAt",
        "scheduledRun",
        "worktree",
        "remoteWorkspace",
    ] {
        assert_eq!(
            got.get(field),
            header.get(field),
            "summary field {field} must match session.get"
        );
    }
    assert_eq!(got["worktree"]["branch"], "pi/summary");
    assert_eq!(got["remoteWorkspace"]["hostKey"], "host-a");
    assert_eq!(got["remoteWorkspace"]["path"], "/srv/work");
    assert!(
        got.get("messages").is_none(),
        "summary must not carry a transcript body"
    );

    // The transcript file is gone entirely: the summary is metadata-only and
    // must still answer from the database row.
    let transcript = dir.path().join("sessions").join(format!("{id}.jsonl"));
    std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    std::fs::write(&transcript, "{}\n").unwrap();
    std::fs::remove_file(&transcript).unwrap();
    let after = handle_request(
        state.clone(),
        "session.getSummary",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(after["session"]["id"], id);
    assert_eq!(after["session"]["remoteWorkspace"]["path"], "/srv/work");
}

#[tokio::test]
async fn session_get_summary_missing_and_invalid_id_contract() {
    let (_dir, state, tx, _rx) = fixture();
    let missing = handle_request(
        state.clone(),
        "session.getSummary",
        json!({"id": "no-such-session"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(missing, json!({"session": null}));
    for params in [json!({}), json!({"id": 42}), json!({"id": null})] {
        let err = handle_request(state.clone(), "session.getSummary", params, tx.clone())
            .await
            .unwrap_err();
        assert_eq!(err.code, 1002);
    }
    // The legacy read keeps the identical invalid-id contract.
    let err = handle_request(state.clone(), "session.get", json!({}), tx.clone())
        .await
        .unwrap_err();
    assert_eq!(err.code, 1002);
}

async fn append_user(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    id: &str,
    message_id: &str,
    content: &str,
) {
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": message_id, "role": "user", "content": content, "createdAt": "2026-09-18T00:00:00Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
}

/// Capture the anchored source at `through` the way a real anchored
/// caller does (`session.getCompactionSource` with `throughMessageId`),
/// so fixture filings through the RPC append path are source-bearing:
/// a source-less `session.appendCompaction` is CONFLICT now.
async fn anchored_source(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    id: &str,
    through: &str,
) -> Value {
    let snapshot = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id, "throughMessageId": through}),
        tx.clone(),
    )
    .await
    .unwrap();
    snapshot["anchorSource"].clone()
}

async fn append_checkpoint(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    id: &str,
    compaction_id: &str,
    through: &str,
    details: Value,
) {
    let source = anchored_source(state, tx, id, through).await;
    handle_request(
        state.clone(),
        "session.appendCompaction",
        json!({
            "sessionId": id,
            "compaction": {
                "id": compaction_id,
                "summary": "summary text that must not cross",
                "throughMessageId": through,
                "tokensBefore": 10,
                "retainedTail": [{"role": "user", "content": "tail"}],
                "details": details,
                "source": source,
                "createdAt": "2026-09-18T00:00:01Z"
            }
        }),
        tx.clone(),
    )
    .await
    .unwrap();
}

async fn active_checkpoint_id(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    id: &str,
) -> Value {
    let detail = handle_request(state.clone(), "session.get", json!({"id": id}), tx.clone())
        .await
        .unwrap();
    detail["session"]["compaction"]["id"].clone()
}

#[tokio::test]
async fn session_get_context_state_matches_get_active_checkpoint() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;

    let initial = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(initial["checkpoint"], Value::Null);
    assert_eq!(initial["session"]["remoteWorkspace"]["path"], "/srv/work");
    assert!(initial["session"].get("messages").is_none());
    assert!(initial["session"].get("compactions").is_none());
    assert!(initial.get("messages").is_none() && initial.get("compactions").is_none());

    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;

    append_checkpoint(
        &state,
        &tx,
        &id,
        "c-legacy",
        "u2",
        json!({"strategy": "task_flow"}),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        active_checkpoint_id(&state, &tx, &id).await,
        json!("c-legacy")
    );
    assert_eq!(
        got["checkpoint"],
        json!({"id": "c-legacy", "strategy": "task_flow"})
    );
    assert!(got["checkpoint"].get("summary").is_none());
    assert!(got["checkpoint"].get("retainedTail").is_none());
    assert!(got["checkpoint"].get("source").is_none());
    assert!(got["checkpoint"].get("throughMessageId").is_none());

    append_checkpoint(
        &state,
        &tx,
        &id,
        "c-msg",
        "u2",
        json!({"strategy": "task_flow", "rebuildMode": "message_flow"}),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        got["checkpoint"],
        json!({"id": "c-msg", "strategy": "task_flow", "rebuildMode": "message_flow"})
    );

    append_checkpoint(
        &state,
        &tx,
        &id,
        "c-undo",
        "u2",
        json!({"strategy": "context_restore"}),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        active_checkpoint_id(&state, &tx, &id).await,
        json!("c-undo")
    );
    assert_eq!(
        got["checkpoint"],
        json!({"id": "c-undo", "strategy": "context_restore"})
    );

    append_checkpoint(
        &state,
        &tx,
        &id,
        "c-future",
        "u2",
        json!({"strategy": "task_flow", "rebuildMode": "future_mode"}),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        got["checkpoint"],
        json!({"id": "c-future", "strategy": "task_flow", "rebuildMode": "future_mode"})
    );

    let summary = handle_request(
        state.clone(),
        "session.getSummary",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(summary["session"].get("compaction").is_none());
    assert!(summary["session"].get("compactions").is_none());
    assert!(summary.get("checkpoint").is_none());

    let missing = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": "no-such-session"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(missing, json!({"session": null, "checkpoint": null}));
    for params in [json!({}), json!({"id": 42}), json!({"id": null})] {
        let err = handle_request(state.clone(), "session.getContextState", params, tx.clone())
            .await
            .unwrap_err();
        assert_eq!(err.code, 1002);
    }
}

#[tokio::test]
async fn session_get_context_state_invalid_latest_exposes_previous() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;

    let snapshot_source = |state: Arc<Mutex<AppState>>| {
        let id = id.clone();
        async move {
            let st = state.lock().await;
            let snapshot = sessions::compaction_source_snapshot(&st.db, &id)
                .unwrap()
                .unwrap();
            serde_json::to_value(snapshot.source.unwrap()).unwrap()
        }
    };
    let valid_source = snapshot_source(state.clone()).await;
    handle_request(
        state.clone(),
        "session.appendCompaction",
        json!({
            "sessionId": id,
            "compaction": {
                "id": "c-valid", "summary": "s", "throughMessageId": "u2",
                "tokensBefore": 1, "details": {"strategy": "task_flow"},
                "source": valid_source, "createdAt": "2026-09-18T00:00:01Z"
            }
        }),
        tx.clone(),
    )
    .await
    .unwrap();

    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "a3", "role": "assistant", "content": "provisional", "status": "streaming", "createdAt": "2026-09-18T00:00:02Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    let stale_source = snapshot_source(state.clone()).await;
    handle_request(
        state.clone(),
        "session.appendCompaction",
        json!({
            "sessionId": id,
            "compaction": {
                "id": "c-stale", "summary": "s", "throughMessageId": "a3",
                "tokensBefore": 1, "details": {"strategy": "context_restore"},
                "source": stale_source, "createdAt": "2026-09-18T00:00:03Z"
            }
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "a3", "role": "assistant", "content": "settled reply", "status": "complete", "createdAt": "2026-09-18T00:00:02Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();

    let data_dir = {
        let st = state.lock().await;
        st.db.data_dir().to_path_buf()
    };
    let raw_last = crate::transcripts::read_compactions(&data_dir, &id)
        .unwrap()
        .last()
        .unwrap()
        .id
        .clone();
    assert_eq!(raw_last, "c-stale");
    assert_eq!(
        active_checkpoint_id(&state, &tx, &id).await,
        json!("c-valid")
    );
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        got["checkpoint"],
        json!({"id": "c-valid", "strategy": "task_flow"})
    );
}

async fn get_handoff_summary(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    params: Value,
) -> Value {
    handle_request(
        state.clone(),
        "session.getHandoffSummary",
        params,
        tx.clone(),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn session_get_handoff_summary_returns_authored_payload_only() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;

    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-handoff",
            "summary": "summary text that must not cross",
            "throughMessageId": "u2",
            "tokensBefore": 10,
            "retainedTail": framed_handoff(2, "REAL HANDOFF BODY"),
            "details": {
                "strategy": "task_flow",
                "rebuildMode": "message_flow",
                "mainHandoff": {"version": 1, "generation": 2, "text": "LEGACY BODY MUST NOT CROSS"}
            },
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;

    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-handoff",
            "generation": 2, "throughMessageId": "u2"
        }),
    )
    .await;
    assert_eq!(
        got,
        json!({
            "checkpointId": "c-handoff", "generation": 2,
            "throughMessageId": "u2", "text": "REAL HANDOFF BODY"
        })
    );
    // The framing line, the rest of the tail, the generic summary, and the
    // legacy body copy never cross.
    let serialized = got.to_string();
    assert!(!serialized.contains("LEGACY BODY"), "{serialized}");
    assert!(!serialized.contains("main-session handoff"), "{serialized}");
    assert!(!serialized.contains("summary text"), "{serialized}");
    assert!(got.get("retainedTail").is_none());
    assert!(got.get("source").is_none());
    assert!(got.get("summary").is_none());

    // Every pinned identity field must match exactly.
    for params in [
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": 1, "throughMessageId": "u2"}),
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": 3, "throughMessageId": "u2"}),
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": 2, "throughMessageId": "u1"}),
        json!({"sessionId": id, "checkpointId": "c-other", "generation": 2, "throughMessageId": "u2"}),
        json!({"sessionId": "no-such-session", "checkpointId": "c-handoff", "generation": 2, "throughMessageId": "u2"}),
    ] {
        assert_eq!(get_handoff_summary(&state, &tx, params).await, Value::Null);
    }

    // Missing or malformed identity fields are INVALID_PARAMS, like the
    // sibling narrow reads.
    for params in [
        json!({}),
        json!({"sessionId": id}),
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": 2}),
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": "2", "throughMessageId": "u2"}),
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": 2.5, "throughMessageId": "u2"}),
        json!({"sessionId": id, "checkpointId": "c-handoff", "generation": 0, "throughMessageId": "u2"}),
        json!({"sessionId": 42, "checkpointId": "c-handoff", "generation": 2, "throughMessageId": "u2"}),
    ] {
        let err = handle_request(
            state.clone(),
            "session.getHandoffSummary",
            params,
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1002);
    }
}

#[tokio::test]
async fn session_get_handoff_summary_rejects_non_handoff_and_malformed_tails() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;

    // A plain rebuild checkpoint: no mainHandoff identity at all.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-plain", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "PLAIN BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow"},
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;
    // A legacy-shaped record whose body exists only in details.text.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-legacy-only", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": [{"role": "user", "content": "ordinary tail", "timestamp": 1}],
            "details": {"mainHandoff": {"version": 1, "generation": 1, "text": "LEGACY ONLY BODY"}},
            "createdAt": "2026-09-18T00:00:02Z"
        }),
    )
    .await;
    // Identity generation disagrees with the tail framing.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-framing-mismatch", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(99, "FRAMING MISMATCH BODY"),
            "details": {"mainHandoff": {"version": 1, "generation": 3}},
            "createdAt": "2026-09-18T00:00:03Z"
        }),
    )
    .await;
    // Unsupported identity version.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-v2", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "V2 BODY"),
            "details": {"mainHandoff": {"version": 2, "generation": 1}},
            "createdAt": "2026-09-18T00:00:04Z"
        }),
    )
    .await;
    // Framed tail present but not as the last user message.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-not-last", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": [
                framed_handoff(1, "NOT LAST BODY")[0].clone(),
                {"role": "assistant", "content": "later reply", "timestamp": 2}
            ],
            "details": {"mainHandoff": {"version": 1, "generation": 1}},
            "createdAt": "2026-09-18T00:00:05Z"
        }),
    )
    .await;
    // Blank payload after the framing.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-blank", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "   "),
            "details": {"mainHandoff": {"version": 1, "generation": 1}},
            "createdAt": "2026-09-18T00:00:06Z"
        }),
    )
    .await;

    for (checkpoint_id, generation) in [
        ("c-plain", 1),
        ("c-legacy-only", 1),
        ("c-framing-mismatch", 3),
        ("c-framing-mismatch", 99),
        ("c-v2", 1),
        ("c-not-last", 1),
        ("c-blank", 1),
    ] {
        let got = get_handoff_summary(
            &state,
            &tx,
            json!({
                "sessionId": id, "checkpointId": checkpoint_id,
                "generation": generation, "throughMessageId": "u2"
            }),
        )
        .await;
        assert_eq!(got, Value::Null, "{checkpoint_id} generation {generation}");
    }
}

#[tokio::test]
async fn session_get_handoff_summary_ignores_durable_activity_metadata() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;

    // A record carrying the durable handoffActivity timing (with frozen
    // trigger evidence) still validates by identity alone.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-activity", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "ACTIVITY BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 1, "handoffActivity": {"startedAt": 1700000000000_i64, "endedAt": 1700000001500_i64, "attempts": 2, "maxAttempts": 3, "thresholdTokens": 100000, "estimatedContextTokens": 120000, "latestMeasuredContextTokens": 110000}}},
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-activity",
            "generation": 1, "throughMessageId": "u2"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("ACTIVITY BODY"));

    // Corrupt optional activity metadata never invalidates the identity
    // either — it is display data, mirroring the TS parser.
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-activity-corrupt", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(2, "CORRUPT ACTIVITY BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 2, "handoffActivity": {"startedAt": "nope", "thresholdTokens": -1}}},
            "createdAt": "2026-09-18T00:00:02Z"
        }),
    )
    .await;
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-activity-corrupt",
            "generation": 2, "throughMessageId": "u2"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("CORRUPT ACTIVITY BODY"));
}

#[tokio::test]
async fn session_get_handoff_summary_survives_restore_but_not_stale_source() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;

    let snapshot_source = |state: Arc<Mutex<AppState>>| {
        let id = id.clone();
        async move {
            let st = state.lock().await;
            let snapshot = sessions::compaction_source_snapshot(&st.db, &id)
                .unwrap()
                .unwrap();
            serde_json::to_value(snapshot.source.unwrap()).unwrap()
        }
    };
    let valid_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-handoff", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "RESTORE SURVIVOR BODY"),
            "details": {"strategy": "task_flow", "mainHandoff": {"version": 1, "generation": 1}},
            "source": valid_source,
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;

    // An undo/restore filed after the handoff governs the context now, but
    // the handoff stays in the validated chain, so its historical node
    // remains expandable with its own body.
    append_checkpoint(
        &state,
        &tx,
        &id,
        "c-restore",
        "u2",
        json!({"strategy": "context_restore"}),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(got["checkpoint"]["id"], json!("c-restore"));
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-handoff",
            "generation": 1, "throughMessageId": "u2"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("RESTORE SURVIVOR BODY"));

    // A source-bearing handoff whose covered prefix later changes is stale:
    // the effective chain drops it (exposing the valid handoff), and its
    // body must not be served.
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "a3", "role": "assistant", "content": "provisional", "status": "streaming", "createdAt": "2026-09-18T00:00:02Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    let stale_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-handoff-stale", "summary": "s", "throughMessageId": "a3", "tokensBefore": 1,
            "retainedTail": framed_handoff(2, "STALE BODY MUST NOT CROSS"),
            "details": {"strategy": "task_flow", "mainHandoff": {"version": 1, "generation": 2}},
            "source": stale_source,
            "createdAt": "2026-09-18T00:00:03Z"
        }),
    )
    .await;
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "a3", "role": "assistant", "content": "settled reply", "status": "complete", "createdAt": "2026-09-18T00:00:02Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();

    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(got["checkpoint"]["id"], json!("c-restore"));
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-handoff-stale",
            "generation": 2, "throughMessageId": "a3"
        }),
    )
    .await;
    assert_eq!(got, Value::Null);
    // The still-valid earlier handoff remains readable.
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-handoff",
            "generation": 1, "throughMessageId": "u2"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("RESTORE SURVIVOR BODY"));
}

#[tokio::test]
async fn session_get_handoff_summary_historical_gen2_after_hybrid_superseder() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;
    let snapshot_source = |state: Arc<Mutex<AppState>>| {
        let id = id.clone();
        async move {
            let st = state.lock().await;
            let snapshot = sessions::compaction_source_snapshot(&st.db, &id)
                .unwrap()
                .unwrap();
            serde_json::to_value(snapshot.source.unwrap()).unwrap()
        }
    };
    let gen1_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-gen1", "summary": "s", "throughMessageId": "u2", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "GEN ONE BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 1}},
            "source": gen1_source,
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;
    append_user(&state, &tx, &id, "u3", "third").await;
    let gen2_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-gen2", "summary": "s", "throughMessageId": "u3", "tokensBefore": 1,
            "retainedTail": framed_handoff(2, "GEN TWO BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 2}},
            "source": gen2_source,
            "createdAt": "2026-09-18T00:00:02Z"
        }),
    )
    .await;
    let hybrid_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-hybrid", "summary": "[hybrid rebuild: x]", "throughMessageId": "u3", "tokensBefore": 1,
            "retainedTail": framed_handoff(3, "HYBRID TAIL MUST NOT CROSS"),
            "details": {"strategy": "task_flow", "rebuildMode": "hybrid"},
            "source": hybrid_source,
            "createdAt": "2026-09-18T00:00:03Z"
        }),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(got["checkpoint"]["id"], json!("c-hybrid"));
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen2",
            "generation": 2, "throughMessageId": "u3"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("GEN TWO BODY"), "historical gen2: {got}");
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen1",
            "generation": 1, "throughMessageId": "u2"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("GEN ONE BODY"), "historical gen1: {got}");
}

#[tokio::test]
async fn session_get_handoff_summary_historical_child_anchored_gen2_after_hybrid() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    let snapshot_source = |state: Arc<Mutex<AppState>>| {
        let id = id.clone();
        async move {
            let st = state.lock().await;
            let snapshot = sessions::compaction_source_snapshot(&st.db, &id)
                .unwrap()
                .unwrap();
            serde_json::to_value(snapshot.source.unwrap()).unwrap()
        }
    };
    let gen1_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-gen1", "summary": "s", "throughMessageId": "u1", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "GEN ONE BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 1}},
            "source": gen1_source,
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;
    // E2E Phase C shape: gen2 is anchored on a child tool-result row, not a
    // parent row. Its source is the full-mixed proof of that prefix.
    append_user(&state, &tx, &id, "u2", "second").await;
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "t1", "role": "tool", "content": "tool result", "parentToolCallId": "call-1", "createdAt": "2026-09-18T00:00:01Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    let gen2_source = {
        let st = state.lock().await;
        let records = crate::transcripts::read_transcript_with_compactions(st.db.data_dir(), &id)
            .unwrap()
            .messages;
        let digests =
            crate::transcripts::prefix_digest::prefix_digests(&records, &["t1"], false).unwrap();
        json!({
            "throughMessageId": "t1",
            "prefixDigest": digests.digest_for("t1").unwrap(),
            "baseCheckpointId": "c-gen1"
        })
    };
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-gen2", "summary": "s", "throughMessageId": "t1", "firstKeptMessageId": "t1", "tokensBefore": 1,
            "retainedTail": framed_handoff(2, "GEN TWO BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 2}},
            "source": gen2_source,
            "createdAt": "2026-09-18T00:00:02Z"
        }),
    )
    .await;
    // Readable while governing (sanity: identity valid in the live chain).
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen2",
            "generation": 2, "throughMessageId": "t1"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("GEN TWO BODY"), "governing gen2: {got}");
    // Phase D: manual hybrid supersedes, anchored on a later parent row.
    append_user(&state, &tx, &id, "u3", "third").await;
    let hybrid_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-hybrid", "summary": "[hybrid rebuild: x]", "throughMessageId": "u3", "tokensBefore": 1,
            "retainedTail": framed_handoff(3, "HYBRID TAIL MUST NOT CROSS"),
            "details": {"strategy": "task_flow", "rebuildMode": "hybrid"},
            "source": hybrid_source,
            "createdAt": "2026-09-18T00:00:03Z"
        }),
    )
    .await;
    let got = handle_request(
        state.clone(),
        "session.getContextState",
        json!({"id": id}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(got["checkpoint"]["id"], json!("c-hybrid"));
    // Historical reopen: genuine gen2 remains readable iff its mark is valid
    // for this session's resolved chain, even though hybrid governs now.
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen2",
            "generation": 2, "throughMessageId": "t1"
        }),
    )
    .await;
    assert_eq!(got["text"], json!("GEN TWO BODY"), "historical gen2: {got}");
    // Foreign / wrong-session read stays null.
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": "no-such-session", "checkpointId": "c-gen2",
            "generation": 2, "throughMessageId": "t1"
        }),
    )
    .await;
    assert_eq!(got, Value::Null);
}

#[tokio::test]
async fn session_get_handoff_summary_delegate_running_gen2_visible_mark() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    let snapshot_source = |state: Arc<Mutex<AppState>>| {
        let id = id.clone();
        async move {
            let st = state.lock().await;
            let snapshot = sessions::compaction_source_snapshot(&st.db, &id)
                .unwrap()
                .unwrap();
            serde_json::to_value(snapshot.source.unwrap()).unwrap()
        }
    };
    let gen1_source = snapshot_source(state.clone()).await;
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-gen1", "summary": "s", "throughMessageId": "u1", "tokensBefore": 1,
            "retainedTail": framed_handoff(1, "GEN ONE BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 1}},
            "source": gen1_source,
            "createdAt": "2026-09-18T00:00:01Z"
        }),
    )
    .await;
    // DR geometry: a Task call, then the crossing prompt, then a live
    // delegate child row; gen2 installs anchored on the TaskWait parent row.
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "a-task", "role": "assistant", "content": "starting delegate", "createdAt": "2026-09-18T00:00:01Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    append_user(&state, &tx, &id, "u2", "crossing prompt").await;
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "child-1", "role": "tool", "content": "delegate working", "parentToolCallId": "call-1", "createdAt": "2026-09-18T00:00:02Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "a-wait", "role": "assistant", "content": "waiting", "createdAt": "2026-09-18T00:00:03Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    let gen2_source = {
        let st = state.lock().await;
        let records = crate::transcripts::read_transcript_with_compactions(st.db.data_dir(), &id)
            .unwrap()
            .messages;
        let digests = crate::transcripts::prefix_digest::prefix_digests_main(
            &crate::sessions::dedupe_records(records.clone()),
            &["a-wait"],
            false,
        )
        .unwrap();
        json!({
            "throughMessageId": "a-wait",
            "prefixDigest": digests.digest_for("a-wait").unwrap(),
            "baseCheckpointId": "c-gen1"
        })
    };
    append_checkpoint_full(
        &state,
        &tx,
        &id,
        json!({
            "id": "c-gen2", "summary": "s", "throughMessageId": "a-wait", "firstKeptMessageId": "a-wait", "tokensBefore": 1,
            "retainedTail": framed_handoff(2, "GEN TWO BODY"),
            "details": {"strategy": "task_flow", "rebuildMode": "message_flow", "mainHandoff": {"version": 1, "generation": 2}},
            "source": gen2_source,
            "createdAt": "2026-09-18T00:00:04Z"
        }),
    )
    .await;
    // Delegate still running after install: more child rows arrive.
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id,
            "message": {"id": "child-2", "role": "tool", "content": "delegate still working", "parentToolCallId": "call-1", "createdAt": "2026-09-18T00:00:05Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    // The mark the renderer holds comes from session.get's served chain.
    let detail = handle_request(state.clone(), "session.get", json!({"id": id}), tx.clone())
        .await
        .unwrap();
    let served = detail["session"]["compactions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|record| record["id"] == "c-gen2")
        .cloned();
    assert!(served.is_some(), "session.get serves gen2 mark: {detail}");
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen2",
            "generation": 2, "throughMessageId": "a-wait"
        }),
    )
    .await;
    assert_eq!(
        got["text"],
        json!("GEN TWO BODY"),
        "delegate-running gen2: {got}"
    );
}

#[tokio::test]
async fn session_get_handoff_summary_delegate_wait_gen2_full_live_mark() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    // Real DR shape (preserved profile): gen1 anchored before the Task row;
    // gen2 is source-bearing (main-v1) through the parent TaskWait row,
    // filed while the Task row still reads `running`. The delegate then
    // settles and its snapshot replaces the covered Task row.
    {
        use crate::transcripts::{CompactionRecord, CompactionSource, MessageRecord};
        let st = state.lock().await;
        let created = sessions::session_summary(&st.db, &id)
            .unwrap()
            .unwrap()
            .created_at;
        let text_row = |id: &str, role: &str, content: &str, ts: &str| MessageRecord {
            id: id.into(),
            role: role.into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{"type": "text", "text": content}]),
            meta: None,
            created_at: ts.into(),
            announce_order: None,
            context_anchor: None,
        };
        let task_row = |status: &str, text: &str| -> MessageRecord {
            MessageRecord {
                id: "dr-task-call".into(),
                role: "tool".into(),
                tool_name: Some("Task".into()),
                is_error: false,
                blocks: json!([{
                    "type": "tool_call", "name": "Task", "callId": "dr-task-call",
                    "text": text,
                    "result": {"content": [{"type": "text", "text": text}], "details": {"delegationId": "deleg-1", "status": status}}
                }]),
                meta: Some(json!({"status": status})),
                created_at: "2026-09-18T00:00:01Z".into(),
                announce_order: None,
                context_anchor: None,
            }
        };
        let wait_row = MessageRecord {
            id: "dr-wait-call".into(),
            role: "tool".into(),
            tool_name: Some("TaskWait".into()),
            is_error: false,
            blocks: json!([{"type": "tool_call", "name": "TaskWait", "callId": "dr-wait-call", "text": "waiting"}]),
            meta: None,
            created_at: "2026-09-18T00:00:03Z".into(),
            announce_order: None,
            context_anchor: None,
        };
        let records = vec![
            text_row("u1", "user", "first", "2026-09-18T00:00:00Z"),
            task_row("running", "started"),
            text_row("u2", "user", "crossing prompt", "2026-09-18T00:00:02Z"),
            wait_row,
        ];
        let handoff = |cid: &str,
                       generation: i64,
                       through: &str,
                       first_kept: Option<&str>,
                       body: &str,
                       ts: &str,
                       source: Option<CompactionSource>|
         -> CompactionRecord {
            CompactionRecord {
                id: cid.into(),
                summary: "s".into(),
                first_kept_message_id: first_kept.map(str::to_owned),
                through_message_id: through.into(),
                through_coord: None,
                through_position: None,
                logical_through_message_id: None,
                logical_through_coord: None,
                logical_through_position: None,
                tokens_before: 1,
                usage: None,
                retained_tail: Some(framed_handoff(generation, body)),
                source,
                details: Some(
                    json!({"strategy": "task_flow", "rebuildMode": "message_flow", "generation": generation, "mainHandoff": {"version": 1, "generation": generation}}),
                ),
                provider_id: None,
                model_id: None,
                created_at: ts.into(),
            }
        };
        let main_source = |rows: &[MessageRecord], anchor: &str, base: Option<&str>| {
            let digests =
                crate::transcripts::prefix_digest::prefix_digests_main(rows, &[anchor], false)
                    .unwrap();
            CompactionSource {
                through_message_id: anchor.into(),
                prefix_digest: digests.digest_for(anchor).unwrap().to_owned(),
                base_checkpoint_id: base.map(str::to_owned),
            }
        };
        let gen1 = handoff(
            "c-gen1",
            1,
            "u1",
            Some("u1"),
            "GEN ONE BODY",
            "2026-09-18T00:00:01Z",
            Some(main_source(&records[..1], "u1", None)),
        );
        let gen2 = handoff(
            "c-gen2",
            2,
            "dr-wait-call",
            Some("dr-wait-call"),
            "GEN TWO BODY",
            "2026-09-18T00:00:04Z",
            Some(main_source(&records, "dr-wait-call", Some("c-gen1"))),
        );
        crate::transcripts::write_transcript_with_compactions(
            st.db.data_dir(),
            &id,
            &created,
            &records,
            &[gen1, gen2],
        )
        .unwrap();
        // Settlement: the accepted snapshot replaces the covered Task row.
        let settled = task_row("completed", "completed report");
        crate::transcripts::snapshots::accept(
            st.db.data_dir(),
            &id,
            &records[1],
            &settled,
            "2026-09-18T00:00:05Z",
        )
        .unwrap();
    }
    // The renderer holds gen2's mark from the read that served it; the lazy
    // body read must answer that exact identity.
    let got = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen2",
            "generation": 2, "throughMessageId": "dr-wait-call"
        }),
    )
    .await;
    assert_eq!(
        got["text"],
        json!("GEN TWO BODY"),
        "delegate-wait gen2 settled cover: {got}"
    );
    let got1 = get_handoff_summary(
        &state,
        &tx,
        json!({
            "sessionId": id, "checkpointId": "c-gen1",
            "generation": 1, "throughMessageId": "u1"
        }),
    )
    .await;
    assert_eq!(got1["text"], json!("GEN ONE BODY"), "gen1: {got1}");
    for params in [
        json!({"sessionId": id, "checkpointId": "c-gen2", "generation": 1, "throughMessageId": "dr-wait-call"}),
        json!({"sessionId": id, "checkpointId": "c-gen2", "generation": 2, "throughMessageId": "u2"}),
        json!({"sessionId": "no-such-session", "checkpointId": "c-gen2", "generation": 2, "throughMessageId": "dr-wait-call"}),
    ] {
        assert_eq!(get_handoff_summary(&state, &tx, params).await, Value::Null);
    }
}

fn framed_handoff(generation: i64, payload: &str) -> Value {
    json!([{
        "role": "user",
        "content": format!(
            "[main-session handoff {generation}] Your earlier working history in this session was replaced by a message-flow rebuild plus the handoff below, which you wrote. Continue from the handoff and do not redo what it records as done.\n\n{payload}"
        ),
        "timestamp": 1
    }])
}

async fn append_checkpoint_full(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    id: &str,
    compaction: Value,
) {
    // Source-less filings capture the anchored source at their through
    // row first (see `anchored_source`); an explicit caller-supplied
    // source (valid or deliberately stale) is filed exactly as given.
    let mut compaction = compaction;
    if compaction.get("source").is_none() {
        let through = compaction["throughMessageId"].as_str().unwrap().to_owned();
        let source = anchored_source(state, tx, id, &through).await;
        compaction["source"] = source;
    }
    handle_request(
        state.clone(),
        "session.appendCompaction",
        json!({"sessionId": id, "compaction": compaction}),
        tx.clone(),
    )
    .await
    .unwrap();
}

/// Anchored `session.getCompactionSource` contract (Rust domain closure):
/// no `throughMessageId` keeps the original three-field shape; a supplied
/// anchor adds exactly `anchorSource` from the same snapshot — same tail
/// `baseCheckpointId` even for an early anchor — `null` for an absent
/// boundary, and an invalid-typed anchor is `INVALID_PARAMS`. A
/// source-less `session.appendCompaction` is `CONFLICT` (1008).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn compaction_source_anchor_shape_same_tail_base_and_guards() {
    let (_dir, state, tx, _rx) = fixture();
    let (_path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;
    append_user(&state, &tx, &id, "u3", "third").await;

    // File one valid sourced checkpoint at the tail through the real path.
    let bare0 = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone()}),
        tx.clone(),
    )
    .await
    .unwrap();
    let tail_source = bare0["source"].clone();
    assert_eq!(tail_source["throughMessageId"], "u3");
    assert_eq!(tail_source["baseCheckpointId"], Value::Null);
    handle_request(
        state.clone(),
        "session.appendCompaction",
        json!({"sessionId": id.clone(), "compaction": {
            "id": "c-tail", "summary": "s", "throughMessageId": "u3",
            "tokensBefore": 1, "details": {"strategy": "task_flow"},
            "source": tail_source, "createdAt": "2026-09-18T00:00:01Z"
        }}),
        tx.clone(),
    )
    .await
    .unwrap();

    let bare = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone()}),
        tx.clone(),
    )
    .await
    .unwrap();
    let mut bare_keys: Vec<&str> = bare
        .as_object()
        .unwrap()
        .keys()
        .map(|k| k.as_str())
        .collect();
    bare_keys.sort_unstable();
    assert_eq!(bare_keys, vec!["compactions", "messages", "source"]);
    assert!(!bare.as_object().unwrap().contains_key("anchorSource"));
    assert_eq!(bare["source"]["throughMessageId"], "u3");
    assert_eq!(bare["source"]["baseCheckpointId"], "c-tail");
    assert_eq!(
        bare["compactions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["c-tail"]
    );

    // Early anchor: same snapshot prefix digest at u1, SAME base as tail.
    let anchored = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone(), "throughMessageId": "u1"}),
        tx.clone(),
    )
    .await
    .unwrap();
    let mut keys: Vec<&str> = anchored
        .as_object()
        .unwrap()
        .keys()
        .map(|k| k.as_str())
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        vec!["anchorSource", "compactions", "messages", "source"]
    );
    assert_eq!(anchored["anchorSource"]["throughMessageId"], "u1");
    assert_eq!(
        anchored["anchorSource"]["baseCheckpointId"], "c-tail",
        "anchorSource keeps the tail base even before the base boundary"
    );
    assert!(anchored["anchorSource"]["prefixDigest"]
        .as_str()
        .unwrap()
        .starts_with("sha256-main-v1:"));
    assert_ne!(
        anchored["anchorSource"]["prefixDigest"], anchored["source"]["prefixDigest"],
        "early anchor digests only its own prefix"
    );
    // Same snapshot: messages/compactions/source identical to bare read.
    assert_eq!(anchored["messages"], bare["messages"]);
    assert_eq!(anchored["compactions"], bare["compactions"]);
    assert_eq!(anchored["source"], bare["source"]);

    // Tail anchor reproduces the tail source exactly.
    let at_tail = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone(), "throughMessageId": "u3"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(at_tail["anchorSource"], at_tail["source"]);

    // Absent boundary: anchorSource present and null, rest unchanged.
    let missing = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone(), "throughMessageId": "no-such-row"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(missing.as_object().unwrap().contains_key("anchorSource"));
    assert_eq!(missing["anchorSource"], Value::Null);
    assert_eq!(missing["source"], bare["source"]);

    // Empty and child-row anchors have no usable parent-slice capture:
    // anchorSource is present and null, never a guessed digest.
    let empty_anchor = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone(), "throughMessageId": ""}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(empty_anchor
        .as_object()
        .unwrap()
        .contains_key("anchorSource"));
    assert_eq!(empty_anchor["anchorSource"], Value::Null);

    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": id.clone(),
            "message": {"id": "child-anchor", "role": "tool", "content": "delegate working", "parentToolCallId": "call-anchor", "createdAt": "2026-09-18T00:00:03Z"}
        }),
        tx.clone(),
    )
    .await
    .unwrap();
    let child_anchor = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone(), "throughMessageId": "child-anchor"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(child_anchor
        .as_object()
        .unwrap()
        .contains_key("anchorSource"));
    assert_eq!(
        child_anchor["anchorSource"],
        Value::Null,
        "a child-row anchor is not on the parent snapshot slice"
    );

    // Invalid-typed anchor params follow the existing invalid-params rule.
    for bad in [json!(123), Value::Null, json!({"id": "u1"}), json!(["u1"])] {
        let err = handle_request(
            state.clone(),
            "session.getCompactionSource",
            json!({"sessionId": id.clone(), "throughMessageId": bad}),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code, 1002,
            "throughMessageId={bad} must be INVALID_PARAMS"
        );
    }

    // Source-less append: CONFLICT (1008), and nothing becomes served.
    let err = handle_request(
        state.clone(),
        "session.appendCompaction",
        json!({"sessionId": id.clone(), "compaction": {
            "id": "c-sourceless", "summary": "s", "throughMessageId": "u3",
            "tokensBefore": 1, "details": {"strategy": "task_flow"},
            "createdAt": "2026-09-18T00:00:02Z"
        }}),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err.code, 1008,
        "source-less append must be CONFLICT: {err:?}"
    );
    let after = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone()}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        after["compactions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["c-tail"]
    );
}

/// `session.getCompactionSource` must capture coherently under the state
/// lock, then do all pure finish/serialization work outside it. With the
/// finish parked at the test gate this proves, deterministically:
/// - a real same-session append completes while the finish is parked,
///   plus a `session.getSummary` for a different session;
/// - the in-flight response still equals the pre-append baseline (it is
///   anchored to the captured coherent line, not a re-read);
/// - a later read sees the appended row.
/// All gate waits are bounded (capacity-1 channels, `recv_timeout`)
/// so a failure or a dropped test future cannot hang the test binary.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn compaction_source_finish_does_not_hold_state_lock() {
    let (_dir, state, tx, _rx) = fixture();
    let (path, id) = create(&state, &tx).await;
    append_user(&state, &tx, &id, "u1", "first").await;
    append_user(&state, &tx, &id, "u2", "second").await;
    // A second session in the same project, used only to prove
    // cross-session reads stay live while this session's finish is parked.
    let other = handle_request(
        state.clone(),
        "session.create",
        json!({"projectPath": path}),
        tx.clone(),
    )
    .await
    .unwrap();
    let other_id = other["session"]["id"].as_str().unwrap().to_string();

    let before = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone()}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(before["messages"].as_array().unwrap().len(), 2);
    assert_eq!(before["source"]["throughMessageId"], "u2");
    assert!(
        before["source"]["prefixDigest"]
            .as_str()
            .unwrap()
            .starts_with("sha256-main-v1:"),
        "{before}"
    );

    let (entered_tx, entered_rx) = std::sync::mpsc::sync_channel(1);
    let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
    // Anchored baseline at u2: the parked finish below must serve this
    // exact anchored snapshot (anchorSource included) after u3 lands.
    let anchored_before = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone(), "throughMessageId": "u2"}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(anchored_before["anchorSource"]["throughMessageId"], "u2");
    assert_eq!(
        anchored_before["anchorSource"]["prefixDigest"]
            .as_str()
            .unwrap()
            .starts_with("sha256-main-v1:")
            .then_some(true),
        Some(true)
    );

    crate::sessions::arm_compaction_finish_gate(crate::sessions::CompactionFinishGate {
        session_id: id.clone(),
        entered_tx: Arc::new(entered_tx),
        release_rx: Arc::new(std::sync::Mutex::new(release_rx)),
    });

    let slow_state = state.clone();
    let slow_id = id.clone();
    let slow_tx = tx.clone();
    let slow = tokio::spawn(async move {
        handle_request(
            slow_state,
            "session.getCompactionSource",
            json!({"sessionId": slow_id, "throughMessageId": "u2"}),
            slow_tx,
        )
        .await
    });
    // The finish is parked inside the gate; the capture has released the
    // state lock by now. Bounded wait: never hang the test binary.
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(30))
        .expect("compaction-source finish never reached the gate");

    // A real same-session append and a different session's summary both
    // complete while the in-flight finish is parked (state lock not held
    // across it).
    let append_result = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        append_user(&state, &tx, &id, "u3", "third"),
    )
    .await;
    let summary_future = handle_request(
        state.clone(),
        "session.getSummary",
        json!({"id": other_id.clone()}),
        tx.clone(),
    );
    let summary_result =
        tokio::time::timeout(std::time::Duration::from_secs(15), summary_future).await;
    release_tx.send(()).unwrap();

    let after = slow.await.unwrap().unwrap();
    assert_eq!(
        after, anchored_before,
        "parked anchored response must equal the pre-append anchored capture"
    );
    append_result
        .expect("same-session append timed out while finish parked: state lock leaked into finish");
    let summary = summary_result
        .expect(
            "other-session session.getSummary timed out: compaction-source finish held the state lock",
        )
        .unwrap();
    assert_eq!(summary["session"]["id"], other_id);
    // (the in-flight anchored response equals its pre-append anchored capture, asserted above)

    // A fresh read after the gate sees the row appended during the finish.
    let later = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": id.clone()}),
        tx.clone(),
    )
    .await
    .unwrap();
    let later_ids: Vec<&str> = later["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(later_ids, ["u1", "u2", "u3"]);
    assert_eq!(later["source"]["throughMessageId"], "u3");

    // Missing/invalid params and unknown-session semantics are unchanged.
    let err = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({}),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, 1002);
    let err = handle_request(
        state.clone(),
        "session.getCompactionSource",
        json!({"sessionId": "no-such-session"}),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, 1007);
}
