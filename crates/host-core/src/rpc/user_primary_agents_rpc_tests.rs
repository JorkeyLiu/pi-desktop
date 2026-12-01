//! JSON-RPC surface coverage for the user primary Agent registry.
//!
//! These tests drive the same request paths the renderer uses (`primaryAgents.*`
//! through `handle_request`), so they prove the wiring, the payload
//! serialization, and the error-code mapping on top of the registry-level
//! behaviour covered in `crate::user_primary_agents`.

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

/// A display name is arbitrary text. Creating one with a Chinese name must
/// produce a usable, stable identity, and renaming it must never move the
/// identity away from the file that holds the persona prompt.
#[test]
fn chinese_display_name_keeps_identity_across_rename_reload_and_remove() {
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
                "primaryAgents.create",
                json!({ "agent": {
                    "name": "测试",
                    "description": "中文描述",
                    "prompt": "你是测试助手。",
                } }),
            )
            .await
            .expect("create must accept a non-ASCII display name");
            let agent = created["agent"].clone();
            let id = agent["id"].as_str().unwrap().to_string();
            assert_eq!(agent["name"], "测试");
            assert_eq!(agent["description"], "中文描述");
            assert_eq!(agent["prompt"], "你是测试助手。");
            assert_eq!(agent["scope"], "global");
            // No ASCII slug exists for 测试, so the id is the hashed handle.
            assert!(id.starts_with("agent-"), "{id}");
            assert_eq!(id.len(), "agent-".len() + 16, "{id}");
            assert!(id["agent-".len()..]
                .chars()
                .all(|ch| ch.is_ascii_hexdigit()));
            // The file name carries the identity; the display name lives in
            // frontmatter only.
            assert_eq!(
                agent["path"].as_str().unwrap(),
                global_agents.join(format!("{id}.md")).to_string_lossy()
            );
            assert_eq!(markdown_files(&global_agents), vec![format!("{id}.md")]);

            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            assert_eq!(catalog["diagnostics"], json!([]));
            assert!(agent_ids(&catalog).contains(&id));

            // Rename: only display text changes.
            let updated = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": id, "agent": { "name": "测试员" } }),
            )
            .await
            .unwrap();
            assert_eq!(updated["agent"]["id"], id.as_str());
            assert_eq!(updated["agent"]["name"], "测试员");
            assert_eq!(updated["agent"]["prompt"], "你是测试助手。");
            assert_eq!(markdown_files(&global_agents), vec![format!("{id}.md")]);

            let read = call(&fx.state, &fx.tx, "primaryAgents.read", json!({ "id": id }))
                .await
                .unwrap();
            assert_eq!(read["agent"]["id"], id.as_str());
            assert_eq!(read["agent"]["name"], "测试员");
            assert_eq!(read["body"], "你是测试助手。");

            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            let listed = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == id.as_str())
                .cloned()
                .unwrap();
            assert_eq!(listed["name"], "测试员");

            // Reload: a fresh host process over the same directories rebuilds
            // identity from the file name, not from the display name.
            drop(fx.state);
            drop(fx.tx);
            let fx = fixture(data.path());
            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            let reloaded = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == id.as_str())
                .cloned()
                .expect("identity must survive a reload");
            assert_eq!(reloaded["name"], "测试员");
            assert_eq!(reloaded["prompt"], read["body"]);

            let removed = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.remove",
                json!({ "id": id, "scope": "global" }),
            )
            .await
            .unwrap();
            assert_eq!(removed["ok"], true);
            assert!(markdown_files(&global_agents).is_empty());
            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            assert!(!agent_ids(&catalog).contains(&id));
        });
    });
}

/// An explicitly supplied id is honored or rejected. It is never rewritten
/// into something else, and it can never address a file outside the agents
/// root of the selected scope.
#[test]
fn explicit_invalid_ids_are_rejected_without_escaping_the_scope() {
    let root = tempfile::tempdir().unwrap();
    let global_root = root.path().join("global");
    let global_agents = global_root.join("agents");
    let data = tempfile::tempdir().unwrap();
    with_global_agents(&global_root, || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            // A blank id is "no id requested", never an identity, so it must
            // not be confused with the invalid values below.
            for id in ["../../escape", "测试", "my agent", "a/b"] {
                let error = call(
                    &fx.state,
                    &fx.tx,
                    "primaryAgents.create",
                    json!({ "agent": { "id": id, "name": "Escape", "prompt": "p" } }),
                )
                .await
                .err()
                .unwrap_or_else(|| panic!("explicit id {id:?} must be rejected"));
                assert!(is_invalid_argument(&error), "id {id:?}: {error:?}");
                assert!(
                    error.message.contains("PRIMARY_AGENT_INVALID"),
                    "id {id:?}: {}",
                    error.message
                );
            }
            assert!(markdown_files(&global_agents).is_empty());
            for candidate in [
                global_agents.join("escape.md"),
                global_root.join("escape.md"),
                root.path().join("escape.md"),
            ] {
                assert!(
                    !candidate.exists(),
                    "{} must not exist",
                    candidate.display()
                );
            }
            // A blank explicit id means "derive the identity", so no caller can
            // smuggle a path through an empty value either.
            let derived = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.create",
                json!({ "agent": { "id": "", "name": "Blank", "prompt": "p" } }),
            )
            .await
            .unwrap();
            assert_eq!(derived["agent"]["id"], "blank");
            assert_eq!(markdown_files(&global_agents), vec!["blank.md".to_string()]);
        });
    });
}

/// Manually authored files keep the identity their file name gives them, and
/// the id an older build derived from the display name stays addressable for
/// read/update so stored references keep working.
#[test]
fn catalog_and_read_expose_the_legacy_alias_of_manually_authored_files() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    std::fs::create_dir_all(&global_agents).unwrap();
    std::fs::write(
        global_agents.join("legacy-notes.md"),
        "---\nname: Reviewer\ndescription: hand written\ncustom: keep-me\n---\n\nReview code.\n",
    )
    .unwrap();
    let data = tempfile::tempdir().unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            let record = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == "legacy-notes")
                .cloned()
                .expect("identity comes from the file name");
            assert_eq!(record["name"], "Reviewer");
            assert_eq!(record["scope"], "global");
            assert_eq!(record["aliases"], json!(["reviewer"]));

            // The old name-derived reference still resolves...
            let read = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.read",
                json!({ "id": "reviewer" }),
            )
            .await
            .unwrap();
            assert_eq!(read["agent"]["id"], "legacy-notes");
            assert_eq!(read["body"], "Review code.");

            // ...and an update through it edits the same file, keeping
            // unrelated user frontmatter intact.
            let updated = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": "reviewer", "agent": { "name": "Code Reviewer" } }),
            )
            .await
            .unwrap();
            assert_eq!(updated["agent"]["id"], "legacy-notes");
            assert_eq!(updated["agent"]["name"], "Code Reviewer");
            assert_eq!(markdown_files(&global_agents), vec!["legacy-notes.md"]);
            let raw = std::fs::read_to_string(global_agents.join("legacy-notes.md")).unwrap();
            assert!(raw.contains("custom: keep-me"), "{raw}");
            assert!(raw.contains("name: Code Reviewer"), "{raw}");
        });
    });
}

/// Scope is an explicit routing input, not a default. A project definition
/// resolves through `projectPath`, never falls back to writing the global
/// file, and a global definition is not written while editing project scope.
#[test]
fn project_and_global_scopes_are_routed_explicitly() {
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
            let created = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.create",
                json!({ "agent": {
                    "name": "Project Helper",
                    "prompt": "project persona",
                    "scope": "project",
                    "projectPath": project_path,
                } }),
            )
            .await
            .unwrap();
            let id = created["agent"]["id"].as_str().unwrap().to_string();
            assert_eq!(id, "project-helper");
            assert_eq!(created["agent"]["scope"], "project");
            assert_eq!(
                markdown_files(&project_agents),
                vec![format!("{id}.md")],
                "the project scope owns the file"
            );
            assert!(markdown_files(&global_agents).is_empty());

            // Without a projectPath the project definition must not be
            // silently rewritten as a global file.
            let missed = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": id, "agent": { "name": "Renamed Elsewhere" } }),
            )
            .await
            .unwrap();
            assert!(missed["agent"].is_null(), "{missed}");
            assert!(markdown_files(&global_agents).is_empty());
            let raw = std::fs::read_to_string(project_agents.join(format!("{id}.md"))).unwrap();
            assert!(raw.contains("name: Project Helper"), "{raw}");

            // With a projectPath the same request edits the project file.
            let updated = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": id, "agent": {
                    "name": "Renamed In Place",
                    "projectPath": project_path,
                } }),
            )
            .await
            .unwrap();
            assert_eq!(updated["agent"]["scope"], "project");
            assert_eq!(updated["agent"]["name"], "Renamed In Place");
            assert_eq!(markdown_files(&global_agents), Vec::<String>::new());

            // A global definition may deliberately override a project one, so
            // the same scope-free create is allowed...
            let global = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.create",
                json!({ "agent": { "name": "Project Helper", "prompt": "global persona" } }),
            )
            .await
            .unwrap();
            assert_eq!(global["agent"]["scope"], "global");
            assert_eq!(global["agent"]["id"], id.as_str());
            assert_eq!(markdown_files(&global_agents), vec![format!("{id}.md")]);
            let catalog = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.catalog",
                json!({ "projectPath": project_path }),
            )
            .await
            .unwrap();
            let shadows = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|agent| agent["id"] == id.as_str())
                .cloned()
                .collect::<Vec<_>>();
            assert_eq!(shadows.len(), 1, "project shadows global: {catalog}");
            assert_eq!(shadows[0]["scope"], "project");

            // ...but a second definition with the same id inside the *same*
            // scope is a conflict.
            let conflict = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.create",
                json!({ "agent": { "id": id, "name": "Duplicate", "prompt": "p" } }),
            )
            .await
            .expect_err("same-scope id collision must be rejected");
            assert!(is_invalid_argument(&conflict), "{conflict:?}");
            assert!(
                conflict.message.contains("already exists"),
                "{}",
                conflict.message
            );
            assert_eq!(markdown_files(&global_agents), vec![format!("{id}.md")]);

            // An unknown scope is an error, not a silent global write.
            for method in ["primaryAgents.create", "primaryAgents.update"] {
                let params = if method == "primaryAgents.create" {
                    json!({ "agent": { "name": "Nope", "prompt": "p", "scope": "workspace" } })
                } else {
                    json!({ "id": id, "agent": { "scope": "workspace", "name": "Nope" } })
                };
                let error = call(&fx.state, &fx.tx, method, params).await.err().unwrap();
                assert!(is_invalid_argument(&error), "{method}: {error:?}");
                assert!(error.message.contains("unknown scope"), "{}", error.message);
            }
            assert_eq!(markdown_files(&global_agents), vec![format!("{id}.md")]);
        });
    });
}

/// Regression: editing a hand-written definition through its legacy
/// name-derived reference and renaming it must keep that reference resolvable
/// through a host restart (a new `AppState` over the same directories).
#[test]
fn legacy_reference_survives_rename_and_restart_through_rpc() {
    let global_root = tempfile::tempdir().unwrap();
    let global_agents = global_root.path().join("agents");
    std::fs::create_dir_all(&global_agents).unwrap();
    std::fs::write(
        global_agents.join("notes.md"),
        "---\nname: Reviewer\ndescription: hand written\n---\n\nReview code.\n",
    )
    .unwrap();
    let data = tempfile::tempdir().unwrap();
    with_global_agents(global_root.path(), || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fx = fixture(data.path());
            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            let notes = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == "notes")
                .cloned()
                .expect("the file name owns the identity");
            assert_eq!(notes["aliases"], json!(["reviewer"]));

            let updated = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": "reviewer", "agent": { "name": "审查专家" } }),
            )
            .await
            .unwrap();
            assert_eq!(updated["agent"]["id"], "notes");
            assert_eq!(updated["agent"]["name"], "审查专家");

            // Restart: a fresh state over the same data directory.
            drop(fx.state);
            drop(fx.tx);
            let fx = fixture(data.path());
            let read = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.read",
                json!({ "id": "reviewer" }),
            )
            .await
            .unwrap();
            assert_eq!(read["agent"]["id"], "notes", "{read}");
            assert_eq!(read["agent"]["name"], "审查专家");
            assert_eq!(read["body"], "Review code.");
            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            let notes = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|agent| agent["id"] == "notes")
                .cloned()
                .unwrap();
            assert_eq!(notes["aliases"], json!(["reviewer"]));
            assert_eq!(catalog["diagnostics"], json!([]));
        });
    });
}

/// Identity is fixed at creation over the wire too: a rename payload is an
/// invalid argument, and nothing is written.
#[test]
fn update_rejects_identity_renames_over_rpc() {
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
                "primaryAgents.create",
                json!({ "agent": { "name": "Scout", "prompt": "You scout." } }),
            )
            .await
            .unwrap();
            let id = created["agent"]["id"].as_str().unwrap().to_string();
            let error = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": id, "agent": { "id": "renamed", "name": "Renamed" } }),
            )
            .await
            .expect_err("a rename must be rejected");
            assert!(is_invalid_argument(&error), "{error:?}");
            assert!(
                error.message.contains("fixed at creation"),
                "{}",
                error.message
            );
            assert_eq!(markdown_files(&global_agents), vec![format!("{id}.md")]);
            let raw = std::fs::read_to_string(global_agents.join(format!("{id}.md"))).unwrap();
            assert!(raw.contains("name: Scout"), "{raw}");
        });
    });
}

/// Legacy session words never become identities: a display name that happens
/// to be `Plan` gets a safe id, an explicit `plan` id is rejected, and the
/// id that does come back is what a session stores verbatim.
#[test]
fn reserved_legacy_words_never_become_ids_over_rpc() {
    let global_root = tempfile::tempdir().unwrap();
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
                "primaryAgents.create",
                json!({ "agent": { "name": "Plan", "prompt": "Planning persona." } }),
            )
            .await
            .unwrap();
            let id = created["agent"]["id"].as_str().unwrap().to_string();
            assert_eq!(created["agent"]["name"], "Plan");
            assert!(id.starts_with("agent-"), "{id}");
            assert_ne!(id, "plan");

            // The host stores whatever id it is handed; nothing normalizes
            // `agentId`, so the safe id a definition owns round-trips verbatim
            // through a session.
            let session = call(
                &fx.state,
                &fx.tx,
                "session.create",
                json!({ "agentId": id, "title": "reserved words" }),
            )
            .await
            .unwrap();
            assert_eq!(session["session"]["agentId"], id.as_str());
            let session_id = session["session"]["id"].as_str().unwrap().to_string();
            let configured = call(
                &fx.state,
                &fx.tx,
                "session.configure",
                json!({ "id": session_id, "agentId": id }),
            )
            .await
            .unwrap();
            assert_eq!(configured["session"]["agentId"], id.as_str());

            for reserved in ["plan", "goal", "chat"] {
                let error = call(
                    &fx.state,
                    &fx.tx,
                    "primaryAgents.create",
                    json!({ "agent": { "id": reserved, "name": "Nope", "prompt": "p" } }),
                )
                .await
                .err()
                .unwrap_or_else(|| panic!("explicit id {reserved:?} must be rejected"));
                assert!(is_invalid_argument(&error), "{reserved}: {error:?}");
                assert!(
                    error.message.contains("legacy session mode"),
                    "{reserved}: {}",
                    error.message
                );
            }
        });
    });
}

/// Scope is explicit on update: a global edit cannot write the project file
/// that shadows the id, and a project edit cannot write the global one.
#[test]
fn update_scope_never_writes_the_other_scope_over_rpc() {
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
            for (scope, project) in [("global", None), ("project", Some(project_path.clone()))] {
                let mut payload = json!({ "agent": {
                    "name": "Helper",
                    "prompt": format!("{scope} persona"),
                    "scope": scope,
                } });
                if let Some(path) = project.clone() {
                    payload["agent"]["projectPath"] = json!(path);
                }
                let created = call(&fx.state, &fx.tx, "primaryAgents.create", payload)
                    .await
                    .unwrap();
                assert_eq!(created["agent"]["id"], "helper");
                assert_eq!(created["agent"]["name"], "Helper");
            }
            assert_eq!(
                markdown_files(&global_agents),
                vec!["helper.md".to_string()]
            );
            assert_eq!(
                markdown_files(&project_agents),
                vec!["helper.md".to_string()]
            );

            // Global edit: only the global file changes, even though the
            // project definition shadows the same id.
            let global_edit = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": "helper", "agent": {
                    "name": "Global Helper",
                    "scope": "global",
                    "projectPath": project_path,
                } }),
            )
            .await
            .unwrap();
            assert_eq!(global_edit["agent"]["scope"], "global");
            assert_eq!(global_edit["agent"]["name"], "Global Helper");
            let project_raw = std::fs::read_to_string(project_agents.join("helper.md")).unwrap();
            assert!(project_raw.contains("name: Helper"), "{project_raw}");

            // Project edit: only the project file changes.
            let project_edit = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": "helper", "agent": {
                    "name": "Project Helper",
                    "scope": "project",
                    "projectPath": project_path,
                } }),
            )
            .await
            .unwrap();
            assert_eq!(project_edit["agent"]["scope"], "project");
            assert_eq!(project_edit["agent"]["name"], "Project Helper");
            let global_raw = std::fs::read_to_string(global_agents.join("helper.md")).unwrap();
            assert!(global_raw.contains("name: Global Helper"), "{global_raw}");
        });
    });
}

/// Display text crosses the JSON-RPC boundary and the document writer intact:
/// a name or description that begins or ends with a quote survives create,
/// catalog, update, and a process restart, and the file keeps one frontmatter
/// block.
#[test]
fn quoted_display_text_survives_create_and_restart_over_rpc() {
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
            let name = "\"测试\"";
            let description = "'说明'";
            let created = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.create",
                json!({ "agent": {
                    "name": name,
                    "description": description,
                    "prompt": "你是测试助手。",
                } }),
            )
            .await
            .expect("a quoted display name must be accepted");
            let agent = created["agent"].clone();
            let id = agent["id"].as_str().unwrap().to_string();
            assert_eq!(agent["name"], name);
            assert_eq!(agent["description"], description);
            assert!(id.starts_with("agent-"), "{id}");
            let raw = std::fs::read_to_string(global_agents.join(format!("{id}.md"))).unwrap();
            assert_eq!(raw.matches("\n---\n").count(), 1, "{raw}");

            let catalog = call(&fx.state, &fx.tx, "primaryAgents.catalog", json!({}))
                .await
                .unwrap();
            let record = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|record| record["id"] == id.as_str())
                .cloned()
                .expect("the quoted definition is listed");
            assert_eq!(record["name"], name);
            assert_eq!(record["description"], description);

            let updated = call(
                &fx.state,
                &fx.tx,
                "primaryAgents.update",
                json!({ "id": id, "agent": { "name": "持 \"引用\"" } }),
            )
            .await
            .unwrap();
            assert_eq!(updated["agent"]["id"], id.as_str());
            assert_eq!(updated["agent"]["name"], "持 \"引用\"");
            assert_eq!(updated["agent"]["description"], description);
            assert_eq!(updated["agent"]["prompt"], "你是测试助手。");

            // A fresh host state on the same data directory re-reads the file.
            let restarted = fixture(data.path());
            let catalog = call(
                &restarted.state,
                &restarted.tx,
                "primaryAgents.catalog",
                json!({}),
            )
            .await
            .unwrap();
            let record = catalog["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|record| record["id"] == id.as_str())
                .cloned()
                .expect("the definition survives a restart");
            assert_eq!(record["name"], "持 \"引用\"");
            assert_eq!(record["description"], description);
            let read = call(
                &restarted.state,
                &restarted.tx,
                "primaryAgents.read",
                json!({ "id": id }),
            )
            .await
            .unwrap();
            assert_eq!(read["agent"]["name"], "持 \"引用\"");
            assert_eq!(read["body"], "你是测试助手。");
        });
    });
}
