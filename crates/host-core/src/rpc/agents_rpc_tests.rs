//! JSON-RPC surface coverage for the user primary Agent registry.
//!
//! These tests drive the same request paths the renderer uses (`primaryAgents.*`
//! through `handle_request`), so they prove the wiring, the payload
//! serialization, the `targetId` update addressing, and the error-code mapping
//! on top of the registry-level behaviour covered in
//! `crate::agents`.

use super::*;
use crate::agent_capabilities::test_support::with_global_agents;

struct Fixture {
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    _rx: mpsc::UnboundedReceiver<String>,
}

fn fixture(data: &Path) -> Fixture {
    let mut state = AppState::open(data).unwrap();
    state.handshook = true;
    let (tx, rx) = mpsc::unbounded_channel();
    Fixture {
        state: Arc::new(Mutex::new(state)),
        tx,
        _rx: rx,
    }
}

async fn call(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> std::result::Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, tx.clone()).await
}

/// Markdown files present directly in `dir`, sorted for stable assertions.
fn markdown_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(std::result::Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".md"))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn agent_ids(catalog: &Value) -> Vec<String> {
    catalog["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|agent| agent["id"].as_str().unwrap().to_string())
        .collect()
}

fn is_invalid_argument(error: &JsonRpcError) -> bool {
    error.code == 1002
        && error
            .data
            .as_ref()
            .and_then(|data| data.get("errorCode"))
            .and_then(Value::as_str)
            == Some("INVALID_ARGUMENT")
}

fn document(id: &str, name: Option<&str>, prompt: &str) -> String {
    let mut out = String::from("---\n");
    out.push_str(&format!("id: {id}\n"));
    if let Some(name) = name {
        out.push_str(&format!("name: {name}\n"));
    }
    out.push_str("description: Does things.\n");
    out.push_str("---\n\n");
    out.push_str(prompt);
    out.push('\n');
    out
}

/// The whole renderer path: explicit create, catalog, read, an id change
/// addressed by `targetId`, and remove.
#[test]
fn create_catalog_read_rename_remove_round_trip_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let created = call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": {
                    "id": "scout",
                    "name": "测试 scout",
                    "description": "中文描述",
                    "prompt": "你是测试助手。",
                } }),
            )
            .await
            .expect("create must accept an explicit id and a non-ASCII name");
            let agent = created["agent"].clone();
            assert_eq!(agent["id"], "scout");
            assert_eq!(agent["name"], "测试 scout");
            assert_eq!(agent["description"], "中文描述");
            assert_eq!(agent["prompt"], "你是测试助手。");
            assert_eq!(agent["scope"], "global");
            assert_eq!(
                agent["source"]["path"].as_str().unwrap(),
                global_agents.join("scout.md").to_string_lossy()
            );
            assert_eq!(markdown_files(&global_agents), vec!["scout.md".to_string()]);
            let raw = std::fs::read_to_string(global_agents.join("scout.md")).unwrap();
            assert!(raw.contains("id: scout"), "{raw}");

            let catalog = call(&fx.state, &fx.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            assert_eq!(catalog["diagnostics"], json!([]));
            assert_eq!(
                agent_ids(&catalog),
                vec![
                    "default".to_string(),
                    "general".to_string(),
                    "scout".to_string()
                ]
            );

            let read = call(&fx.state, &fx.tx, "agents.read", json!({ "id": "scout" }))
                .await
                .unwrap();
            assert_eq!(read["body"], "你是测试助手。");
            assert_eq!(read["agent"]["name"], "测试 scout");

            // An identity change is addressed by `targetId`; `id` in the payload
            // is the desired id, never the definition being addressed.
            let renamed = call(
                &fx.state,
                &fx.tx,
                "agents.update",
                json!({ "targetId": "scout", "agent": { "id": "ranger", "name": "游骑兵" } }),
            )
            .await
            .expect("an id change must be accepted");
            assert_eq!(renamed["agent"]["id"], "ranger");
            assert_eq!(renamed["agent"]["name"], "游骑兵");
            assert_eq!(renamed["agent"]["prompt"], "你是测试助手。");
            assert_eq!(
                renamed["agent"]["source"]["path"].as_str().unwrap(),
                global_agents.join("scout.md").to_string_lossy()
            );
            assert_eq!(markdown_files(&global_agents), vec!["scout.md".to_string()]);

            let old = call(&fx.state, &fx.tx, "agents.read", json!({ "id": "scout" }))
                .await
                .unwrap();
            assert_eq!(old["agent"], Value::Null);
            let new = call(&fx.state, &fx.tx, "agents.read", json!({ "id": "ranger" }))
                .await
                .unwrap();
            assert_eq!(new["body"], "你是测试助手。");

            // A fresh host state over the same directory reads the file's own id.
            let restarted = fixture(data.path());
            let catalog = call(&restarted.state, &restarted.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            assert!(agent_ids(&catalog).contains(&"ranger".to_string()));

            let removed = call(
                &restarted.state,
                &restarted.tx,
                "agents.remove",
                json!({ "id": "ranger", "scope": "global" }),
            )
            .await
            .unwrap();
            assert_eq!(removed["ok"], true);
            assert!(markdown_files(&global_agents).is_empty());
        });
    });
}

/// The historical top-level `id` is still a target for non-Desktop callers, and
/// an omitted desired id keeps the current one.
#[test]
fn legacy_target_key_and_omitted_rename_still_work_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "description": "Scouts.", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let updated = call(
                &fx.state,
                &fx.tx,
                "agents.update",
                json!({ "id": "scout", "agent": { "prompt": "You scout harder." } }),
            )
            .await
            .unwrap();
            assert_eq!(updated["agent"]["id"], "scout");
            assert_eq!(updated["agent"]["prompt"], "You scout harder.");
        });
    });
}

/// The document's `id` field owns identity: a file name with Chinese
/// characters and spaces is read by its own id, and nothing is derived from it.
#[test]
fn explicit_id_wins_over_an_arbitrary_file_name_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(&global_agents).unwrap();
    let path = global_agents.join("我的 agent (草稿).md");
    std::fs::write(&path, document("scout", Some("Scout"), "You scout.")).unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let catalog = call(&fx.state, &fx.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            assert_eq!(
                agent_ids(&catalog),
                vec![
                    "default".to_string(),
                    "general".to_string(),
                    "scout".to_string()
                ]
            );
            let row = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == "scout")
                .cloned()
                .unwrap();
            assert_eq!(row["name"], "Scout");
            assert_eq!(row["source"]["path"], path.to_string_lossy().as_ref());
            assert!(!row["aliases"].is_array(), "{row}");
            let read = call(&fx.state, &fx.tx, "agents.read", json!({ "id": "scout" }))
                .await
                .unwrap();
            assert_eq!(read["body"], "You scout.");
        });
    });
}

/// Documents without a usable `id` are not adopted: the catalog lists
/// nothing for them and reports a diagnostic per file.
#[test]
fn missing_or_invalid_ids_are_reported_and_skipped_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(&global_agents).unwrap();
    std::fs::write(
        global_agents.join("scout.md"),
        document("scout", None, "You scout."),
    )
    .unwrap();
    std::fs::write(
        global_agents.join("reviewer.md"),
        "---\nname: Reviewer\n---\n\nYou review.\n",
    )
    .unwrap();
    std::fs::write(
        global_agents.join("Upper.md"),
        document("Upper", None, "You shout."),
    )
    .unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let catalog = call(&fx.state, &fx.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            assert_eq!(
                agent_ids(&catalog),
                vec![
                    "default".to_string(),
                    "general".to_string(),
                    "scout".to_string()
                ]
            );
            let diagnostics = catalog["diagnostics"].as_array().unwrap();
            assert_eq!(diagnostics.len(), 2, "{catalog}");
            assert!(
                diagnostics
                    .iter()
                    .any(|d| d["path"].as_str().unwrap().contains("reviewer.md")
                        && d["message"].as_str().unwrap().contains("missing-id")),
                "{catalog}"
            );
            assert!(
                diagnostics
                    .iter()
                    .any(|d| d["path"].as_str().unwrap().contains("Upper.md")
                        && d["message"].as_str().unwrap().contains("invalid-id")),
                "{catalog}"
            );
            let read = call(
                &fx.state,
                &fx.tx,
                "agents.read",
                json!({ "id": "reviewer" }),
            )
            .await
            .unwrap();
            assert_eq!(read["agent"], Value::Null);
            let read = call(&fx.state, &fx.tx, "agents.read", json!({ "id": "Upper" }))
                .await
                .unwrap();
            assert_eq!(read["agent"], Value::Null);
        });
    });
}

/// A duplicate id in one scope hides the entire group, and explicit writes then
/// refuse the ambiguous id instead of touching one of the files.
#[test]
fn duplicate_scope_group_is_excluded_and_writes_are_rejected_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(&global_agents).unwrap();
    std::fs::write(
        global_agents.join("a.md"),
        document("scout", None, "First."),
    )
    .unwrap();
    std::fs::write(
        global_agents.join("b.md"),
        document("scout", None, "Second."),
    )
    .unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let catalog = call(&fx.state, &fx.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            assert_eq!(
                agent_ids(&catalog),
                vec!["default".to_string(), "general".to_string()]
            );
            let diagnostics = catalog["diagnostics"].as_array().unwrap();
            assert_eq!(diagnostics.len(), 2, "{catalog}");
            assert!(
                diagnostics.iter().all(|d| d["agentId"] == "scout"
                    && d["message"].as_str().unwrap().contains("duplicate")),
                "{catalog}"
            );

            let error = call(&fx.state, &fx.tx, "agents.read", json!({ "id": "scout" }))
                .await
                .expect_err("an ambiguous id must not resolve to one file");
            assert!(is_invalid_argument(&error), "{error:?}");
            assert!(
                error.message.contains("more than one document"),
                "{}",
                error.message
            );

            let error = call(
                &fx.state,
                &fx.tx,
                "agents.update",
                json!({ "targetId": "scout", "agent": { "prompt": "Changed." } }),
            )
            .await
            .expect_err("an ambiguous target must not be written");
            assert!(is_invalid_argument(&error), "{error:?}");

            let error = call(&fx.state, &fx.tx, "agents.remove", json!({ "id": "scout" }))
                .await
                .expect_err("an ambiguous target must not be removed");
            assert!(is_invalid_argument(&error), "{error:?}");

            // Creating the same id is a collision, even though it is hidden.
            let error = call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "prompt": "Third." } }),
            )
            .await
            .expect_err("a hidden duplicate still owns the id");
            assert!(is_invalid_argument(&error), "{error:?}");
            assert_eq!(
                markdown_files(&global_agents),
                vec!["a.md".to_string(), "b.md".to_string()]
            );
        });
    });
}

/// A rename collides against any other raw document in the same scope, and a
/// free id is accepted.
#[test]
fn rename_collisions_are_rejected_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(&global_agents).unwrap();
    std::fs::write(
        global_agents.join("helper.md"),
        document("helper", None, "You help."),
    )
    .unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "description": "Scouts.", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let error = call(
                &fx.state,
                &fx.tx,
                "agents.update",
                json!({ "targetId": "helper", "agent": { "id": "scout" } }),
            )
            .await
            .expect_err("a rename must not create a second owner of one id");
            assert!(is_invalid_argument(&error), "{error:?}");
            assert!(
                error.message.contains("already exists"),
                "{}",
                error.message
            );
            let raw = std::fs::read_to_string(global_agents.join("helper.md")).unwrap();
            assert!(raw.contains("id: helper"), "{raw}");
        });
    });
}

/// `name` is optional across the wire: a created definition without a name has
/// no name key at all, and a quoted name survives a restart.
#[test]
fn optional_name_and_quoted_text_survive_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let created = call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "description": "Scouts.", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let agent = created["agent"].clone();
            // No `name` line on disk; the wire name falls back to the id.
            assert_eq!(agent["name"], "scout");
            let raw = std::fs::read_to_string(global_agents.join("scout.md")).unwrap();
            assert!(!raw.contains("name:"), "{raw}");

            let quoted = call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": {
                    "id": "reviewer",
                    "name": "\"测试\"",
                    "description": "'说明'",
                    "prompt": "你是审校助手。",
                } }),
            )
            .await
            .unwrap();
            assert_eq!(quoted["agent"]["name"], "\"测试\"");
            assert_eq!(quoted["agent"]["description"], "'说明'");

            let restarted = fixture(data.path());
            let catalog = call(
                &restarted.state,
                &restarted.tx,
                "agents.catalog",
                json!({}),
            )
            .await
            .unwrap();
            let rows = catalog["agents"].as_array().unwrap();
            let scout = rows.iter().find(|row| row["id"] == "scout").unwrap();
            assert_eq!(scout["name"], "scout");
            let reviewer = rows.iter().find(|row| row["id"] == "reviewer").unwrap();
            assert_eq!(reviewer["name"], "\"测试\"");
            assert_eq!(reviewer["description"], "'说明'");
        });
    });
}

/// Scope routing is explicit: a global edit never writes the project document
/// that shadows the id, and a project remove needs the project path.
#[test]
fn project_and_global_scopes_are_routed_explicitly_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let project = tempfile::tempdir().unwrap();
    let project_agents = project.path().join(".agents").join("agents");
    let data = tempfile::tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "helper", "name": "Global Helper", "description": "Helps.", "prompt": "Global.", "scope": "global" } }),
            )
            .await
            .unwrap();
            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": {
                    "id": "helper",
                    "name": "Project Helper",
                    "description": "Helps locally.",
                    "prompt": "Project.",
                    "scope": "project",
                    "projectPath": project_path,
                } }),
            )
            .await
            .unwrap();
            assert_eq!(markdown_files(&global_agents), vec!["helper.md".to_string()]);
            assert_eq!(markdown_files(&project_agents), vec!["helper.md".to_string()]);

            let global_edit = call(
                &fx.state,
                &fx.tx,
                "agents.update",
                json!({ "targetId": "helper", "agent": {
                    "name": "Global Only",
                    "scope": "global",
                    "projectPath": project_path,
                } }),
            )
            .await
            .unwrap();
            assert_eq!(global_edit["agent"]["scope"], "global");
            assert_eq!(global_edit["agent"]["name"], "Global Only");
            let project_raw = std::fs::read_to_string(project_agents.join("helper.md")).unwrap();
            assert!(project_raw.contains("name: Project Helper"), "{project_raw}");

            let catalog = call(&fx.state, &fx.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            let row = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == "helper")
                .cloned()
                .unwrap();
            assert_eq!(row["scope"], "global");

            let error = call(
                &fx.state,
                &fx.tx,
                "agents.remove",
                json!({ "id": "helper", "scope": "project" }),
            )
            .await
            .expect_err("project scope needs its path");
            assert!(is_invalid_argument(&error), "{error:?}");
            let removed = call(
                &fx.state,
                &fx.tx,
                "agents.remove",
                json!({ "id": "helper", "scope": "project", "projectPath": project_path }),
            )
            .await
            .unwrap();
            assert_eq!(removed["ok"], true);
            assert!(markdown_files(&project_agents).is_empty());
        });
    });
}

/// Create requires an explicit valid id, rejects legacy session words, and
/// never derives an id from the display name.
#[test]
fn invalid_and_reserved_ids_are_rejected_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let error = call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "name": "Scout", "prompt": "You scout." } }),
            )
            .await
            .expect_err("create needs an explicit id");
            assert!(is_invalid_argument(&error), "{error:?}");
            assert!(
                error.message.contains("id is required"),
                "{}",
                error.message
            );

            for bad in ["../../elsewhere", "Upper", "code_reviewer"] {
                let error = call(
                    &fx.state,
                    &fx.tx,
                    "agents.create",
                    json!({ "agent": { "id": bad, "prompt": "You scout." } }),
                )
                .await
                .expect_err("invalid ids are rejected");
                assert!(is_invalid_argument(&error), "{bad}: {error:?}");
            }
            for reserved in ["plan", "goal", "chat"] {
                let error = call(
                    &fx.state,
                    &fx.tx,
                    "agents.create",
                    json!({ "agent": { "id": reserved, "prompt": "You scout." } }),
                )
                .await
                .expect_err("legacy session words are not identities");
                assert!(is_invalid_argument(&error), "{reserved}: {error:?}");
            }
            assert!(markdown_files(&global_agents).is_empty());

            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "description": "Scouts.", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let error = call(
                &fx.state,
                &fx.tx,
                "agents.update",
                json!({ "targetId": "scout", "agent": { "id": "Upper" } }),
            )
            .await
            .expect_err("a rename validates the desired id exactly");
            assert!(is_invalid_argument(&error), "{error:?}");
            let raw = std::fs::read_to_string(global_agents.join("scout.md")).unwrap();
            assert!(raw.contains("id: scout"), "{raw}");
        });
    });
}

/// Toggle state travels over the same RPC surface as skills: a global default
/// may be overridden in one project, and resetting only restores inheritance.
#[test]
fn enabled_and_reset_routes_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let project = global_root.path().join("project");
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "description": "Scouts.", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let path = global_root.path().join("agents").join("scout.md");
            let raw = std::fs::read_to_string(&path).unwrap();

            let off = call(
                &fx.state,
                &fx.tx,
                "agents.setEnabled",
                json!({ "id": "scout", "enabled": false, "level": "global" }),
            )
            .await
            .unwrap();
            assert_eq!(off["agent"]["enabled"], false);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);

            let catalog = call(
                &fx.state,
                &fx.tx,
                "agents.catalog",
                json!({ "projectPath": project.to_str().unwrap() }),
            )
            .await
            .unwrap();
            let scout = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == "scout")
                .unwrap();
            assert_eq!(scout["enabled"], false);
            assert_eq!(scout["enabledSource"], "inherited");
            assert_eq!(scout["globalEnabled"], false);

            let on = call(
                &fx.state,
                &fx.tx,
                "agents.setEnabled",
                json!({
                    "id": "scout",
                    "enabled": true,
                    "level": "global",
                    "projectPath": project.to_str().unwrap()
                }),
            )
            .await
            .unwrap();
            assert_eq!(on["agent"]["enabled"], true);
            assert_eq!(on["agent"]["enabledSource"], "override");

            let reset = call(
                &fx.state,
                &fx.tx,
                "agents.resetEnabled",
                json!({
                    "id": "scout",
                    "level": "global",
                    "projectPath": project.to_str().unwrap()
                }),
            )
            .await
            .unwrap();
            assert_eq!(reset["agent"]["enabled"], false);
            assert_eq!(reset["agent"]["enabledSource"], "inherited");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
        });
    });
}

/// A move changes the owning directory, not the document bytes, and the host
/// refuses to overwrite a definition already at the destination.
#[test]
fn transfer_route_moves_the_file_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let project = global_root.path().join("project");
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "name": "Scout", "description": "Scouts.", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let source = global_root.path().join("agents").join("scout.md");
            let raw = std::fs::read_to_string(&source).unwrap();

            let moved = call(
                &fx.state,
                &fx.tx,
                "agents.transfer",
                json!({
                    "id": "scout",
                    "from": { "level": "global" },
                    "to": { "level": "project", "projectPath": project.to_str().unwrap() }
                }),
            )
            .await
            .unwrap();
            assert_eq!(moved["agent"]["scope"], "project");
            assert_eq!(moved["agent"]["id"], "scout");
            assert!(!source.exists());
            let path = moved["agent"]["source"]["path"].as_str().unwrap();
            assert_eq!(std::fs::read_to_string(path).unwrap(), raw);

            call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({ "agent": { "id": "scout", "description": "Scouts.", "prompt": "Global scout." } }),
            )
            .await
            .unwrap();
            let error = call(
                &fx.state,
                &fx.tx,
                "agents.transfer",
                json!({
                    "id": "scout",
                    "from": { "level": "project", "projectPath": project.to_str().unwrap() },
                    "to": { "level": "global" }
                }),
            )
            .await
            .expect_err("a destination that owns the id must reject the move");
            assert!(is_invalid_argument(&error));
        });
    });
}

/// The unified `agents.*` family: tools/model preferences round-trip over
/// RPC, the catalog carries the organization, malformed params are rejected
/// with INVALID_PARAMS, and organization writes are cycle-checked.
#[test]
fn unified_agents_family_round_trips_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());

            // Create with an empty tool list and full model preferences.
            let created = call(
                &fx.state,
                &fx.tx,
                "agents.create",
                json!({
                    "id": "worker",
                    "name": "Worker",
                    "description": "Works.",
                    "prompt": "You work.",
                    "tools": [],
                    "model": { "providerId": "anthropic", "modelId": "claude-sonnet-4" },
                    "fallbackModels": [{ "providerId": "openai", "modelId": "gpt-5" }],
                    "thinkingLevel": "high",
                    "maxTokens": 4096,
                }),
            )
            .await
            .expect("empty tools must not be rejected");
            let agent = created["agent"].clone();
            assert_eq!(agent["tools"], json!([]));
            assert_eq!(agent["model"]["providerId"], "anthropic");
            assert_eq!(agent["model"]["modelId"], "claude-sonnet-4");
            assert_eq!(agent["fallbackModels"][0]["modelId"], "gpt-5");
            assert_eq!(agent["thinkingLevel"], "high");
            assert_eq!(agent["maxTokens"], 4096);
            assert_eq!(agent["scope"], "global");
            assert_eq!(
                agent["source"]["path"].as_str().unwrap(),
                global_agents.join("worker.md").to_string_lossy()
            );
            let raw = std::fs::read_to_string(global_agents.join("worker.md")).unwrap();
            assert!(raw.contains("tools: []"), "{raw}");
            assert!(raw.contains("model: anthropic/claude-sonnet-4"), "{raw}");

            // Read back through a fresh state: the file is the truth.
            let restarted = fixture(data.path());
            let read = call(
                &restarted.state,
                &restarted.tx,
                "agents.read",
                json!({ "id": "worker" }),
            )
            .await
            .unwrap();
            assert_eq!(read["agent"]["tools"], json!([]));
            assert_eq!(read["agent"]["model"]["modelId"], "claude-sonnet-4");
            assert_eq!(read["body"], "You work.");

            // Catalog carries the builtin organization by default.
            let catalog = call(&restarted.state, &restarted.tx, "agents.catalog", json!({}))
                .await
                .unwrap();
            assert!(agent_ids(&catalog).contains(&"general".to_string()));
            assert_eq!(catalog["organization"]["parents"]["general"], "default");
            assert_eq!(catalog["diagnostics"], json!([]));
            let list = call(&restarted.state, &restarted.tx, "agents.list", json!({}))
                .await
                .unwrap();
            assert!(agent_ids(&list).contains(&"worker".to_string()));

            // Malformed params are rejected as INVALID_PARAMS, nothing written.
            for (label, params) in [
                ("tools number", json!({ "id": "bad1", "description": "x", "prompt": "y", "tools": 3 })),
                ("empty provider", json!({ "id": "bad2", "description": "x", "prompt": "y", "model": { "providerId": "", "modelId": "m" } })),
                ("bogus thinking", json!({ "id": "bad3", "description": "x", "prompt": "y", "thinkingLevel": "ludicrous" })),
                ("missing description", json!({ "id": "bad4", "prompt": "y" })),
                ("star mixed", json!({ "id": "bad5", "description": "x", "prompt": "y", "tools": ["*", "Read"] })),
            ] {
                let error = call(&restarted.state, &restarted.tx, "agents.create", params)
                    .await
                    .expect_err(label);
                assert_eq!(error.code, 1002, "{label}: {error:?}");
            }
            assert_eq!(markdown_files(&global_agents), vec!["worker.md".to_string()]);

            // Organization set: dangling edges persist; cycles reject whole.
            let set = call(
                &restarted.state,
                &restarted.tx,
                "agents.organization.set",
                json!({ "organization": { "parents": { "worker": "ghost-parent" } } }),
            )
            .await
            .unwrap();
            assert_eq!(set["organization"]["parents"]["worker"], "ghost-parent");
            let error = call(
                &restarted.state,
                &restarted.tx,
                "agents.organization.set",
                json!({ "organization": { "parents": { "a": "b", "b": "a" } } }),
            )
            .await
            .expect_err("a cycle must be rejected");
            assert!(is_invalid_argument(&error), "{error:?}");
            let error = call(
                &restarted.state,
                &restarted.tx,
                "agents.organization.set",
                json!({ "organization": { "parents": { "a": 42 } } }),
            )
            .await
            .expect_err("a non-string parent is malformed");
            assert_eq!(error.code, 1002, "{error:?}");
            let got = call(
                &restarted.state,
                &restarted.tx,
                "agents.organization.get",
                json!({}),
            )
            .await
            .unwrap();
            assert_eq!(got["organization"]["parents"]["worker"], "ghost-parent");
            // Explicit empty organization: no relationship, stays empty.
            let emptied = call(
                &restarted.state,
                &restarted.tx,
                "agents.organization.set",
                json!({ "organization": { "parents": {} } }),
            )
            .await
            .unwrap();
            assert_eq!(emptied["organization"]["parents"], json!({}));
            let got = call(
                &restarted.state,
                &restarted.tx,
                "agents.organization.get",
                json!({}),
            )
            .await
            .unwrap();
            assert_eq!(got["organization"]["parents"], json!({}));

            // Project override of a global row, then reset, over RPC.
            let off = call(
                &restarted.state,
                &restarted.tx,
                "agents.setEnabled",
                json!({ "id": "worker", "enabled": false, "level": "global", "projectPath": project_path }),
            )
            .await
            .unwrap();
            assert_eq!(off["agent"]["enabled"], false);
            assert_eq!(off["agent"]["enabledSource"], "override");
            assert_eq!(off["agent"]["globalEnabled"], true);
            let reset = call(
                &restarted.state,
                &restarted.tx,
                "agents.resetEnabled",
                json!({ "id": "worker", "level": "global", "projectPath": project_path }),
            )
            .await
            .unwrap();
            assert_eq!(reset["agent"]["enabled"], true);
            assert_eq!(reset["agent"]["enabledSource"], "inherited");

            // Builtin `general` toggles through the same uniform chain.
            let off = call(
                &restarted.state,
                &restarted.tx,
                "agents.setEnabled",
                json!({ "id": "general", "enabled": false, "level": "global" }),
            )
            .await
            .unwrap();
            assert_eq!(off["agent"]["enabled"], false);
            assert_eq!(off["agent"]["scope"], "builtin");

            // Project-scope create needs a projectPath (existing qualification).
            let error = call(
                &restarted.state,
                &restarted.tx,
                "agents.create",
                json!({ "id": "local", "description": "x", "prompt": "y", "scope": "project" }),
            )
            .await
            .expect_err("project scope without a path must be rejected");
            assert!(is_invalid_argument(&error), "{error:?}");
        });
    });
}
