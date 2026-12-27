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

async fn append_checkpoint(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    id: &str,
    compaction_id: &str,
    through: &str,
    details: Value,
) {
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
            json!({"sessionId": slow_id}),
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
    append_result
        .expect("same-session append timed out while finish parked: state lock leaked into finish");
    let summary = summary_result
        .expect(
            "other-session session.getSummary timed out: compaction-source finish held the state lock",
        )
        .unwrap();
    assert_eq!(summary["session"]["id"], other_id);
    assert_eq!(
        after, before,
        "in-flight response must equal the pre-append capture, not a re-read"
    );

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
