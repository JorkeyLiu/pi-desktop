//! Behaviour coverage for the user primary Agent registry.
//!
//! Every case here is a user-visible path — create, catalog, read, update,
//! remove, reload — through isolated global and project directories. Identity
//! is the document's own `id` field: the file name and the display name are
//! never read as identity.

use super::identity::{is_reserved, valid_id, MAX_ID_CHARS};
use super::*;
use crate::agent_capabilities::test_support::with_global_agents;
use std::os::unix::fs::PermissionsExt;
use tempfile::tempdir;

fn blank_input() -> AgentInput {
    AgentInput::default()
}

fn create_input(id: &str, name: Option<&str>, prompt: &str) -> AgentInput {
    AgentInput {
        id: Some(id.to_string()),
        name: name.map(str::to_string),
        description: Some("Does things.".to_string()),
        prompt: Some(prompt.to_string()),
        ..Default::default()
    }
}

fn write(dir: &Path, name: &str, content: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join(name), content).unwrap();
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

fn global_dir(root: &Path) -> PathBuf {
    root.join("agents")
}

fn ids(records: &[AgentRecord]) -> Vec<String> {
    records.iter().map(|record| record.id.clone()).collect()
}

fn find<'a>(records: &'a [AgentRecord], id: &str) -> &'a AgentRecord {
    records
        .iter()
        .find(|record| record.id == id)
        .unwrap_or_else(|| panic!("missing {id} in {:?}", ids(records)))
}

fn markdown_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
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

fn error_text<T: std::fmt::Debug>(result: Result<T>) -> String {
    result.expect_err("expected an error").to_string()
}

#[test]
fn builtin_only_catalog_lists_only_the_builtin_agents() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let mut registry = AgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![BUILTIN_DEFAULT_AGENT_ID.to_string(), "general".to_string()]
        );
        let general = find(&records, "general");
        assert_eq!(general.name, "General");
        assert_eq!(general.scope, "builtin");
        assert_eq!(general.description, "A general-purpose agent.");
        let builtin = find(&records, BUILTIN_DEFAULT_AGENT_ID);
        assert_eq!(builtin.name, "Default");
        assert_eq!(builtin.scope, "builtin");
        assert_eq!(builtin.prompt, BUILTIN_DEFAULT_AGENT_PROMPT);
        assert!(builtin.path.is_none());
        let (agent, body) = registry
            .read(BUILTIN_DEFAULT_AGENT_ID, None)
            .unwrap()
            .unwrap();
        // The builtin is resolved like any other row, but it is not a file.
        assert_eq!(agent.id, BUILTIN_DEFAULT_AGENT_ID);
        assert_eq!(body, BUILTIN_DEFAULT_AGENT_PROMPT);
        assert!(!registry
            .remove(BUILTIN_DEFAULT_AGENT_ID, None, None)
            .unwrap());
        // `main` is not shipped: only a user document with id `main` makes
        // it resolvable (covered below), so an exact read finds nothing.
        assert!(registry.read("main", None).unwrap().is_none());
    });
}

/// The document's `id` field owns identity. A file whose name has nothing to
/// do with it — Chinese characters, spaces, another product's suffix — is read
/// by its own id, and no slug, hash, or name-derived handle is invented.
#[test]
fn explicit_id_owns_identity_regardless_of_file_name() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "我的 agent (草稿).md",
            &document("scout", Some("Scout"), "You scout."),
        );
        let registry = AgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                "default".to_string(),
                "general".to_string(),
                "scout".to_string()
            ]
        );
        let scout = find(&records, "scout");
        assert_eq!(scout.name, "Scout");
        assert_eq!(scout.prompt, "You scout.");
        assert_eq!(scout.scope, "global");
        let expected = dir.join("我的 agent (草稿).md");
        assert_eq!(
            scout.path.as_deref(),
            Some(expected.to_string_lossy().as_ref())
        );
        // Nothing is listed under a name-derived or hashed handle.
        assert!(!ids(&records).iter().any(|id| id.starts_with("agent-")));
        let (_, body) = registry.read("scout", None).unwrap().unwrap();
        assert_eq!(body, "You scout.");
        assert!(registry.read("我的 agent (草稿)", None).unwrap().is_none());
    });
}

/// A document with no usable `id` is not a primary Agent definition: it is
/// not adopted, and the catalog reports a structured diagnostic per file.
#[test]
fn documents_without_a_usable_id_are_reported_and_skipped() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "scout.md",
            &document("scout", Some("Scout"), "You scout."),
        );
        // No `id` field: the display name and the file name are not identity.
        write(
            &dir,
            "reviewer.md",
            "---\nname: Reviewer\n---\n\nYou review.\n",
        );
        write(&dir, "编审.md", "Just a prompt, no frontmatter at all.\n");
        // Malformed ids are dropped too.
        write(&dir, "upper.md", &document("Upper", None, "You shout."));
        write(&dir, "reserved.md", &document("plan", None, "You plan."));
        // A malformed model pin is not adopted either.
        write(
            &dir,
            "badpin.md",
            "---\nid: badpin\ndescription: Does things.\nmodel: noslash\n---\n\nYou pin badly.\n",
        );
        let registry = AgentRegistry::new(root.path());
        let AgentCatalogData {
            agents: records,
            diagnostics,
            ..
        } = registry.catalog(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                "default".to_string(),
                "general".to_string(),
                "scout".to_string()
            ]
        );
        // Each unadopted file is reported with its path and failure category
        // (prompt text never appears), while the catalog itself is unchanged.
        assert_eq!(diagnostics.len(), 5, "{diagnostics:?}");
        let by_file = |file: &str| {
            diagnostics
                .iter()
                .find(|d| d.path.as_deref().unwrap_or_default().contains(file))
                .unwrap_or_else(|| panic!("no diagnostic for {file}: {diagnostics:?}"))
        };
        assert!(by_file("reviewer.md").message.contains("missing-id"));
        assert!(by_file("编审.md").message.contains("missing-id"));
        assert!(by_file("upper.md").message.contains("invalid-id"));
        assert!(by_file("reserved.md").message.contains("invalid-id"));
        let badpin = by_file("badpin.md");
        assert!(badpin.message.contains("invalid-model"), "{badpin:?}");
        assert_eq!(badpin.agent_id.as_deref(), Some("badpin"));
        assert_eq!(badpin.scope.as_deref(), Some("global"));
        assert!(
            diagnostics.iter().all(|d| !d.message.contains("You ")),
            "{diagnostics:?}"
        );
        assert_eq!(markdown_files(&dir).len(), 6);
        assert!(registry.read("reviewer", None).unwrap().is_none());
        assert!(registry.read("Upper", None).unwrap().is_none());
        assert!(registry.read("plan", None).unwrap().is_none());
    });
}

/// Retired keys on an adopted document are diagnosed per key and never
/// honored; a clean document adds no diagnostic.
#[test]
fn retired_keys_are_diagnosed_on_adopted_documents() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "legacy.md",
            "---\nid: legacy\ndescription: Does things.\ncanDelegate: true\ninheritTools: true\n---\n\nYou delegate. Secret prompt words.\n",
        );
        write(
            &dir,
            "clean.md",
            &document("clean", Some("Clean"), "You clean."),
        );
        let registry = AgentRegistry::new(root.path());
        let AgentCatalogData {
            agents: records,
            diagnostics,
            ..
        } = registry.catalog(None).unwrap();
        assert!(ids(&records).contains(&"legacy".to_string()));
        assert!(ids(&records).contains(&"clean".to_string()));
        let retired: Vec<_> = diagnostics
            .iter()
            .filter(|d| d.message.contains("retired-key"))
            .collect();
        assert_eq!(retired.len(), 2, "{diagnostics:?}");
        assert!(retired.iter().any(|d| d.message.contains("candelegate")));
        assert!(retired.iter().any(|d| d.message.contains("inherittools")));
        assert!(retired
            .iter()
            .all(|d| d.agent_id.as_deref() == Some("legacy")));
        assert!(retired.iter().all(|d| d.scope.as_deref() == Some("global")));
        assert!(retired.iter().all(|d| d
            .path
            .as_deref()
            .unwrap_or_default()
            .contains("legacy.md")));
        assert!(diagnostics
            .iter()
            .all(|d| !d.message.contains("Secret prompt")));
        assert_eq!(diagnostics.len(), 2, "{diagnostics:?}");
    });
}

/// `name` is optional: a document without it produces a record without a name
/// field, a scan never writes one, and unrelated edits leave it absent.
#[test]
fn missing_name_stays_missing_through_unrelated_edits() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        let created = registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        assert_eq!(created.name, "scout");
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert!(!raw.contains("name:"), "{raw}");
        // A catalog read must not backfill a name into the record or the file.
        let records = registry.list(None).unwrap();
        assert_eq!(find(&records, "scout").name, "scout");
        let raw_after_scan = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert_eq!(raw, raw_after_scan);
        // A prompt edit and an id change both preserve the absent field.
        let mut update = blank_input();
        update.prompt = Some("You scout harder.".into());
        update.id = Some("ranger".into());
        let updated = registry.update("scout", update).unwrap().unwrap();
        assert_eq!(updated.id, "ranger");
        assert_eq!(updated.name, "ranger");
        let raw = fs::read_to_string(updated.path.as_deref().unwrap()).unwrap();
        assert!(!raw.contains("name:"), "{raw}");
        assert!(raw.contains("id: ranger"), "{raw}");
    });
}

/// `name: ''` is the explicit way to remove the field.
#[test]
fn empty_name_removes_the_field() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "scout.md",
            &document("scout", Some("Scout"), "You scout."),
        );
        let registry = AgentRegistry::new(root.path());
        let mut update = blank_input();
        update.name = Some(String::new());
        let updated = registry.update("scout", update).unwrap().unwrap();
        assert_eq!(updated.name, "scout");
        let raw = fs::read_to_string(updated.path.as_deref().unwrap()).unwrap();
        assert!(!raw.contains("name"), "{raw}");
        assert!(raw.contains("id: scout"), "{raw}");
        assert!(raw.contains("You scout."), "{raw}");
    });
}

/// Display text crosses the writer intact: a name that begins or ends with a
/// quote survives create, update, and a re-read.
#[test]
fn quoted_name_round_trips() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        let name = "\"测试\"";
        let created = registry
            .create(create_input("scout", Some(name), "You scout."))
            .unwrap();
        assert_eq!(created.name, name);
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert_eq!(raw.matches("\n---\n").count(), 1, "{raw}");
        let mut update = blank_input();
        update.name = Some("持 \"引用\"'".into());
        let updated = registry.update("scout", update).unwrap().unwrap();
        assert_eq!(updated.name, "持 \"引用\"'");
        let registry = AgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert_eq!(find(&records, "scout").name, "持 \"引用\"'".to_string());
    });
}

/// An id declared by more than one document in the same scope is ambiguous:
/// the whole group stays unpublished — both files, not the first one — with
/// a diagnostic per dropped definition. Explicit save/read/remove refuse the id.
#[test]
fn duplicate_ids_in_one_scope_exclude_the_whole_group_and_report_each() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "a-scout.md",
            &document("scout", Some("First"), "First scout."),
        );
        write(
            &dir,
            "z-scout.md",
            &document("scout", Some("Second"), "Second scout."),
        );
        write(&dir, "helper.md", &document("helper", None, "You help."));
        let mut registry = AgentRegistry::new(root.path());
        let AgentCatalogData {
            agents: records,
            diagnostics,
            ..
        } = registry.catalog(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                "default".to_string(),
                "general".to_string(),
                "helper".to_string()
            ]
        );
        assert_eq!(diagnostics.len(), 2, "{diagnostics:?}");
        assert!(diagnostics
            .iter()
            .all(|d| d.agent_id.as_deref() == Some("scout")));
        assert!(diagnostics.iter().all(|d| d.message.contains("duplicate")));
        let mut paths: Vec<&str> = diagnostics
            .iter()
            .filter_map(|d| d.path.as_deref())
            .collect();
        paths.sort();
        assert!(paths[0].contains("a-scout.md"), "{paths:?}");
        assert!(paths[1].contains("z-scout.md"), "{paths:?}");
        assert_eq!(markdown_files(&dir).len(), 3);
        assert!(error_text(registry.read("scout", None)).contains("more than one document"));
        assert!(
            error_text(registry.update("scout", blank_input())).contains("more than one document")
        );
        assert!(error_text(registry.remove("scout", None, None)).contains("more than one document"));
    });
}

/// Create and rename collision checks see raw documents, including the ones a
/// collision already hides, so nothing can become a second owner of one id.
#[test]
fn collisions_are_rejected_including_hidden_documents() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(&dir, "a-scout.md", &document("scout", None, "First scout."));
        write(
            &dir,
            "z-scout.md",
            &document("scout", None, "Second scout."),
        );
        write(&dir, "helper.md", &document("helper", None, "You help."));
        let registry = AgentRegistry::new(root.path());
        let collision = error_text(registry.create(create_input("scout", None, "New scout.")));
        assert!(collision.contains("already exists"), "{collision}");
        let mut rename = blank_input();
        rename.id = Some("scout".into());
        assert!(error_text(registry.update("helper", rename)).contains("already exists"));
        // A free id is still accepted and its file is written.
        let created = registry
            .create(create_input("ranger", None, "You range."))
            .unwrap();
        assert_eq!(created.id, "ranger");
        assert_eq!(markdown_files(&dir).len(), 4);
    });
}

/// Cross-scope precedence: project shadows global, and a user document
/// shadows the builtin by id (a user `default` overrides the builtin persona).
#[test]
fn cross_scope_precedence_and_default_override() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        write(
            &global_dir(root.path()),
            "house-default.md",
            &document(
                BUILTIN_DEFAULT_AGENT_ID,
                Some("House Default"),
                "You are the house default.",
            ),
        );
        write(
            &global_dir(root.path()),
            "scout.md",
            &document("scout", Some("Global Scout"), "Global scout."),
        );
        write(
            &project.path().join(".agents").join("agents"),
            "project-scout.md",
            &document("scout", Some("Project Scout"), "Project scout."),
        );
        write(
            &project.path().join(".agents").join("agents"),
            "project-default.md",
            &document(
                BUILTIN_DEFAULT_AGENT_ID,
                Some("Project Default"),
                "Project default.",
            ),
        );
        let mut registry = AgentRegistry::new(root.path());
        let global = registry.list(None).unwrap();
        let default = find(&global, BUILTIN_DEFAULT_AGENT_ID);
        assert_eq!(default.scope, "global");
        assert_eq!(default.name, "House Default");
        assert_eq!(default.prompt, "You are the house default.");
        assert_eq!(find(&global, "scout").prompt, "Global scout.");

        let scoped = registry.list(Some(&project_path)).unwrap();
        assert_eq!(find(&scoped, "scout").scope, "project");
        assert_eq!(find(&scoped, "scout").prompt, "Project scout.");
        assert_eq!(find(&scoped, BUILTIN_DEFAULT_AGENT_ID).scope, "project");
        assert_eq!(
            find(&scoped, BUILTIN_DEFAULT_AGENT_ID).name,
            "Project Default".to_string()
        );
        // The project `default` document shadows the global one, not both.
        assert_eq!(
            ids(&scoped),
            vec![
                BUILTIN_DEFAULT_AGENT_ID.to_string(),
                "general".to_string(),
                "scout".to_string()
            ]
        );

        // An explicit global scope still addresses the global document.
        let mut edit = blank_input();
        edit.scope = Some("global".into());
        edit.name = Some("Global Scout".into());
        let updated = registry.update("scout", edit).unwrap().unwrap();
        assert_eq!(updated.scope, "global");
        let project_raw = fs::read_to_string(
            project
                .path()
                .join(".agents")
                .join("agents")
                .join("project-scout.md"),
        )
        .unwrap();
        assert!(project_raw.contains("name: Project Scout"), "{project_raw}");
        // Removing a project id needs that project's path.
        assert!(registry.remove("scout", Some("project"), None).is_err());
    });
}

/// A save can change the identity in place: the file path, unknown frontmatter
/// keys, and comments are preserved, the old id stops resolving, and the new
/// one resolves to the same file.
#[test]
fn id_rename_keeps_file_path_and_unknown_frontmatter() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "helper-notes.md",
            "---\nid: helper\nname: Helper\ndescription: Helps out.\nowner: team-x   # keep me\n# a note from the user\n---\n\nYou help.\n",
        );
        let registry = AgentRegistry::new(root.path());
        let mut rename = blank_input();
        rename.id = Some("scout".into());
        rename.prompt = Some("You scout instead.".into());
        let updated = registry.update("helper", rename).unwrap().unwrap();
        assert_eq!(updated.id, "scout");
        assert_eq!(
            updated.path.as_deref(),
            Some(dir.join("helper-notes.md").to_string_lossy().as_ref())
        );
        let raw = fs::read_to_string(dir.join("helper-notes.md")).unwrap();
        assert!(raw.contains("id: scout"), "{raw}");
        assert!(raw.contains("owner: team-x   # keep me"), "{raw}");
        assert!(raw.contains("# a note from the user"), "{raw}");
        assert!(raw.contains("name: Helper"), "{raw}");
        assert!(raw.contains("You scout instead."), "{raw}");
        assert_eq!(markdown_files(&dir), vec!["helper-notes.md".to_string()]);
        // Old identity is gone, new identity resolves to the same file.
        assert!(registry.read("helper", None).unwrap().is_none());
        let records = registry.list(None).unwrap();
        assert!(!records.iter().any(|record| record.id == "helper"));
        let (record, body) = registry.read("scout", None).unwrap().unwrap();
        assert_eq!(record.path, updated.path);
        assert_eq!(body, "You scout instead.");
        assert_eq!(record.name, "Helper");
    });
}

/// Renaming the file on disk changes nothing about identity.
#[test]
fn filename_only_rename_keeps_identity() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "scout.md",
            &document("scout", Some("Scout"), "You scout."),
        );
        let registry = AgentRegistry::new(root.path());
        assert_eq!(
            find(&registry.list(None).unwrap(), "scout").prompt,
            "You scout."
        );
        fs::rename(dir.join("scout.md"), dir.join("anything at all.md")).unwrap();
        let records = registry.list(None).unwrap();
        let scout = find(&records, "scout");
        assert_eq!(scout.name, "Scout");
        assert_eq!(scout.prompt, "You scout.");
        assert!(scout
            .path
            .as_deref()
            .unwrap()
            .ends_with("anything at all.md"));
        assert!(registry.read("scout", None).unwrap().is_some());
    });
}

/// A create prefers `<id>.md` but never overwrites an occupied name: it takes
/// the first free numeric suffix, and the existing file is untouched.
#[test]
fn filename_occupation_creates_a_non_overwriting_alternative() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        let external = "A file this registry did not write.\n";
        write(&dir, "scout.md", external);
        write(&dir, "scout-2.md", external);
        let registry = AgentRegistry::new(root.path());
        let created = registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        assert_eq!(created.id, "scout");
        let path = created.path.as_deref().unwrap();
        assert!(path.ends_with("scout-3.md"), "{path}");
        assert_eq!(fs::read_to_string(dir.join("scout.md")).unwrap(), external);
        assert_eq!(
            fs::read_to_string(dir.join("scout-2.md")).unwrap(),
            external
        );
        assert_eq!(
            markdown_files(&dir),
            vec![
                "scout-2.md".to_string(),
                "scout-3.md".to_string(),
                "scout.md".to_string()
            ]
        );
        // The id itself is still unique in this scope: a second create fails.
        let collision = error_text(registry.create(create_input("scout", None, "Again.")));
        assert!(collision.contains("already exists"), "{collision}");
    });
}

/// Reveal and remove use the document's real path, not a path derived from the
/// id, and never touch a neighbouring file.
#[test]
fn reveal_and_remove_use_the_actual_path() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        let external = "Not a primary agent.\n";
        write(&dir, "scout.md", external);
        write(
            &dir,
            "persona notes.md",
            &document("scout", None, "You scout."),
        );
        let mut registry = AgentRegistry::new(root.path());
        let (record, _) = registry.read("scout", None).unwrap().unwrap();
        let path = record.path.as_deref().unwrap();
        assert!(path.ends_with("persona notes.md"), "{path}");
        assert!(fs::read_to_string(dir.join("persona notes.md"))
            .unwrap()
            .contains("id: scout"));
        assert!(registry.remove("scout", None, None).unwrap());
        assert!(!dir.join("persona notes.md").exists());
        assert_eq!(fs::read_to_string(dir.join("scout.md")).unwrap(), external);
    });
}

/// Create requires an explicit, valid id. Nothing is derived from the name or
/// the file name, and the grammar is enforced verbatim.
#[test]
fn create_requires_an_explicit_valid_id() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        let error = error_text(registry.create(AgentInput {
            name: Some("Scout".into()),
            prompt: Some("You scout.".into()),
            ..blank_input()
        }));
        assert!(error.contains("id is required"), "{error}");
        assert!(!global_dir(root.path()).join("scout.md").exists());
        let overlong = "a".repeat(MAX_ID_CHARS + 1);
        for bad in [
            "../../elsewhere",
            "Upper",
            "code_reviewer",
            overlong.as_str(),
        ] {
            let error = error_text(registry.create(create_input(bad, None, "You scout.")));
            assert!(error.contains("AGENT_INVALID"), "{bad}: {error}");
            assert!(!valid_id(bad));
        }
        for reserved in ["plan", "goal", "chat"] {
            assert!(is_reserved(reserved));
            let error = error_text(registry.create(create_input(reserved, None, "Persona.")));
            assert!(error.contains("legacy session mode"), "{error}");
        }
        // A blank prompt is rejected.
        let error = error_text(registry.create(create_input("scout", None, "   ")));
        assert!(error.contains("prompt is required"), "{error}");
        // Valid identity, no name: accepted.
        let created = registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        assert_eq!(created.id, "scout");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["scout.md".to_string()]
        );
    });
}

/// Renaming validates the desired id exactly, and reserved legacy words stay
/// unreachable as identities.
#[test]
fn update_rejects_invalid_and_reserved_ids() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(&dir, "scout.md", &document("scout", None, "You scout."));
        let registry = AgentRegistry::new(root.path());
        let overlong = "a".repeat(MAX_ID_CHARS + 1);
        for bad in [
            "../../elsewhere",
            "Upper",
            "code_reviewer",
            overlong.as_str(),
        ] {
            let mut rename = blank_input();
            rename.id = Some(bad.to_string());
            assert!(error_text(registry.update("scout", rename)).contains("AGENT_INVALID"));
        }
        for reserved in ["plan", "goal", "chat"] {
            let mut rename = blank_input();
            rename.id = Some(reserved.to_string());
            assert!(error_text(registry.update("scout", rename)).contains("legacy session mode"));
        }
        // The rejected saves changed nothing.
        let raw = fs::read_to_string(dir.join("scout.md")).unwrap();
        assert!(raw.contains("id: scout"), "{raw}");
    });
}

/// `description` keeps its existing optional semantics: absent reads as an
/// empty string, an empty value on update removes the line.
#[test]
fn description_is_required() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        // A document without a description is not adopted (shared parser).
        write(&dir, "nodesc.md", "---\nid: nodesc\n---\n\nYou scout.\n");
        write(&dir, "scout.md", &document("scout", None, "You scout."));
        let registry = AgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert!(!ids(&records).iter().any(|id| id == "nodesc"));
        assert_eq!(find(&records, "scout").description, "Does things.");
        let catalog = registry.catalog(None).unwrap();
        assert_eq!(catalog.diagnostics.len(), 1, "{:?}", catalog.diagnostics);
        let diagnostic = &catalog.diagnostics[0];
        assert!(diagnostic
            .path
            .as_deref()
            .unwrap_or_default()
            .contains("nodesc.md"));
        assert!(
            diagnostic.message.contains("missing-description"),
            "{diagnostic:?}"
        );
        assert_eq!(diagnostic.agent_id.as_deref(), Some("nodesc"));
        // Blank description on update is rejected; a real one replaces.
        let mut clear = blank_input();
        clear.description = Some(String::new());
        assert!(error_text(registry.update("scout", clear)).contains("AGENT_INVALID"));
        let mut edit = blank_input();
        edit.description = Some("Finds things.".into());
        let updated = registry.update("scout", edit).unwrap().unwrap();
        assert_eq!(updated.description, "Finds things.");
        // Create without a description is rejected.
        let mut bare = create_input("ranger", None, "You range.");
        bare.description = None;
        assert!(error_text(registry.create(bare)).contains("AGENT_INVALID"));
    });
}

/// A failed unlink is a real error and must not be reported as a successful
/// removal.
#[test]
fn remove_propagates_real_deletion_failures() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let mut registry = AgentRegistry::new(root.path());
        let created = registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        let dir = global_dir(root.path());
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        let outcome = registry.remove("scout", None, None);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        let error = outcome.expect_err("a failed unlink must not report success");
        assert!(error.to_string().contains("remove"), "{error}");
        assert!(created.path.as_deref().map(Path::new).unwrap().exists());
        assert!(registry.remove("scout", None, None).unwrap());
    });
}

/// Activation is capability state, not frontmatter. A switched-off definition
/// is still listed for management, and a global row carries how its toggle was
/// resolved in the selected project.
#[test]
fn enabled_state_is_separate_from_the_document() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let project = root.path().join("project");
        let mut registry = AgentRegistry::new(root.path());
        registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        let path = global_dir(root.path()).join("scout.md");
        let original = fs::read_to_string(&path).unwrap();
        let disabled = registry
            .set_enabled("scout", false, Some(CapabilityLevel::Global), None)
            .unwrap()
            .unwrap();
        assert!(!disabled.enabled);
        assert_eq!(fs::read_to_string(&path).unwrap(), original);

        let rows = registry.list(Some(project.to_str().unwrap())).unwrap();
        let row = find(&rows, "scout");
        assert!(!row.enabled);
        assert_eq!(row.enabled_source, Some(AgentEnabledSource::Inherited));
        assert_eq!(row.global_enabled, Some(false));
        assert!(find(&rows, BUILTIN_DEFAULT_AGENT_ID).enabled);

        // A project override wins for this project only; the global default
        // and other projects keep the switched-off value.
        let overridden = registry
            .set_enabled(
                "scout",
                true,
                Some(CapabilityLevel::Global),
                Some(project.to_str().unwrap()),
            )
            .unwrap()
            .unwrap();
        assert!(overridden.enabled);
        let rows = registry.list(Some(project.to_str().unwrap())).unwrap();
        let row = find(&rows, "scout");
        assert!(row.enabled);
        assert_eq!(row.enabled_source, Some(AgentEnabledSource::Override));
        assert_eq!(row.global_enabled, Some(false));
        let global_rows = registry.list(None).unwrap();
        assert!(!find(&global_rows, "scout").enabled);

        let restored = registry
            .reset_project_override("scout", project.to_str().unwrap())
            .unwrap()
            .unwrap();
        assert!(!restored.enabled);
        assert_eq!(restored.enabled_source, Some(AgentEnabledSource::Inherited));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    });
}

/// Moving a definition carries the document byte-for-byte and its activation,
/// and refuses a destination that already owns the id.
#[test]
fn transfer_moves_the_document_and_its_toggle() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let project = root.path().join("project");
        let mut registry = AgentRegistry::new(root.path());
        registry
            .create(create_input("scout", Some("Scout"), "You scout."))
            .unwrap();
        let source = global_dir(root.path()).join("scout.md");
        let original = fs::read_to_string(&source).unwrap();
        registry
            .set_enabled("scout", false, Some(CapabilityLevel::Global), None)
            .unwrap();

        let from = CapabilityTarget::new(CapabilityLevel::Global, None).unwrap();
        let to = CapabilityTarget::new(CapabilityLevel::Project, Some(project.to_str().unwrap()))
            .unwrap();
        let moved = registry.transfer("scout", &from, &to).unwrap();
        assert_eq!(moved.id, "scout");
        assert_eq!(moved.scope, "project");
        assert_eq!(
            moved.project_path.as_deref(),
            Some(project.to_str().unwrap())
        );
        assert!(!moved.enabled);
        assert!(!source.exists());
        let destination = Path::new(moved.path.as_deref().unwrap());
        assert_eq!(fs::read_to_string(destination).unwrap(), original);
        assert!(registry.list(None).unwrap().iter().all(|r| r.id != "scout"));

        // A second definition at the destination makes the reverse move
        // ambiguous; the host refuses it instead of overwriting either file.
        registry
            .create(AgentInput {
                scope: Some("project".into()),
                project_path: Some(project.to_str().unwrap().into()),
                ..create_input("rival", None, "You rival.")
            })
            .unwrap();
        // A different global definition owns the destination id now.
        registry
            .create(create_input("rival", None, "You global rival."))
            .unwrap();
        let back = CapabilityTarget::new(CapabilityLevel::Global, None).unwrap();
        let source =
            CapabilityTarget::new(CapabilityLevel::Project, Some(project.to_str().unwrap()))
                .unwrap();
        let error = registry.transfer("rival", &source, &back).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("already exists in the destination scope"),
            "{error}"
        );
    });
}

/// A user document with id `main` is an ordinary user-owned global persona:
/// `main` is not a shipped builtin, so the document is what makes the id
/// resolvable, and removing it leaves no `main` definition behind.
#[test]
fn user_main_document_loads_as_a_global_persona() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "my-main.md",
            &document("main", Some("My Main"), "You are my own root."),
        );
        let mut registry = AgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        let main = find(&records, "main");
        assert_eq!(main.scope, "global");
        assert_eq!(main.name, "My Main");
        assert_eq!(main.prompt, "You are my own root.");
        let (_, body) = registry.read("main", None).unwrap().unwrap();
        assert_eq!(body, "You are my own root.");
        assert!(registry.remove("main", None, None).unwrap());
        assert!(registry.read("main", None).unwrap().is_none());
    });
}

#[test]
fn tools_selection_round_trips_empty_and_star() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        // Empty tool list is legal and must never be rejected.
        let mut bare = create_input("bare", None, "You do nothing.");
        bare.tools = Some(AgentTools::List(vec![]));
        let created = registry.create(bare).unwrap();
        assert_eq!(created.tools, AgentTools::List(vec![]));
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert!(raw.contains("tools: []"), "{raw}");
        // `"*"` stays `"*"`, never expands into a list on disk.
        let mut star = create_input("star", None, "You do everything.");
        star.tools = Some(AgentTools::Star);
        let created = registry.create(star).unwrap();
        assert_eq!(created.tools, AgentTools::Star);
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert!(raw.contains("tools: \"*\""), "{raw}");
        // Absent tools on create default to `"*"` and are written explicitly.
        let created = registry
            .create(create_input("ambient", None, "You ambient."))
            .unwrap();
        assert_eq!(created.tools, AgentTools::Star);
        // Non-ordinary and `inherit` tokens are stripped, never stored.
        let mut mixed = create_input("mixed", None, "You mix.");
        mixed.tools = Some(AgentTools::List(vec![
            "Read".into(),
            "Task".into(),
            "inherit".into(),
            "Read".into(),
        ]));
        let created = registry.create(mixed).unwrap();
        assert_eq!(created.tools, AgentTools::List(vec!["Read".to_string()]));
        // Re-read through a fresh registry: documents on disk agree.
        let fresh = AgentRegistry::new(root.path());
        let records = fresh.list(None).unwrap();
        assert_eq!(find(&records, "bare").tools, AgentTools::List(vec![]));
        assert_eq!(find(&records, "star").tools, AgentTools::Star);
        assert_eq!(
            find(&records, "mixed").tools,
            AgentTools::List(vec!["Read".to_string()])
        );
        // `"*"` combined with a named tool is rejected.
        let mut bad = create_input("badstar", None, "You bad.");
        bad.tools = Some(AgentTools::List(vec!["*".into(), "Read".into()]));
        assert!(error_text(registry.create(bad)).contains("AGENT_INVALID"));
    });
}

#[test]
fn model_preferences_round_trip_and_clear() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        let mut input = create_input("worker", None, "You work.");
        input.model = Some(Some(AgentModelPin {
            provider_id: "anthropic".into(),
            model_id: "claude-sonnet-4".into(),
        }));
        input.fallback_models = Some(Some(vec![AgentModelPin {
            provider_id: "openai".into(),
            model_id: "gpt-5/codex".into(),
        }]));
        input.thinking_level = Some(Some("high".into()));
        input.max_tokens = Some(Some(4096));
        input.idle_timeout_seconds = Some(600);
        input.max_duration_seconds = Some(3600);
        let created = registry.create(input).unwrap();
        let pin = AgentModelPin {
            provider_id: "anthropic".into(),
            model_id: "claude-sonnet-4".into(),
        };
        assert_eq!(created.model, Some(pin));
        assert_eq!(created.thinking_level.as_deref(), Some("high"));
        assert_eq!(created.max_tokens, Some(4096));
        assert_eq!(created.idle_timeout_seconds, 600);
        assert_eq!(created.max_duration_seconds, 3600);
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert!(raw.contains("model: anthropic/claude-sonnet-4"), "{raw}");
        assert!(
            raw.contains("fallbackModels: [openai/gpt-5/codex]"),
            "{raw}"
        );
        let fresh = AgentRegistry::new(root.path());
        let reread = find(&fresh.list(None).unwrap(), "worker").clone();
        assert_eq!(reread.model, created.model);
        assert_eq!(reread.fallback_models, created.fallback_models);
        assert_eq!(reread.thinking_level.as_deref(), Some("high"));
        assert_eq!(reread.max_tokens, Some(4096));
        // Explicit nulls clear the preferences; absent fields keep them.
        let mut clear = blank_input();
        clear.model = Some(None);
        clear.thinking_level = Some(None);
        clear.max_tokens = Some(None);
        clear.fallback_models = Some(None);
        let cleared = registry.update("worker", clear).unwrap().unwrap();
        assert_eq!(cleared.model, None);
        assert_eq!(cleared.thinking_level, None);
        assert_eq!(cleared.max_tokens, None);
        assert_eq!(cleared.fallback_models, None);
        let raw = fs::read_to_string(cleared.path.as_deref().unwrap()).unwrap();
        assert!(!raw.contains("model:"), "{raw}");
        assert!(!raw.contains("thinkingLevel:"), "{raw}");
        // An empty fallback list on update clears the document field too:
        // the line is removed, not rewritten as `fallbackModels: []`.
        let mut reset = blank_input();
        reset.fallback_models = Some(Some(vec![AgentModelPin {
            provider_id: "openai".into(),
            model_id: "gpt-5/codex".into(),
        }]));
        registry.update("worker", reset).unwrap().unwrap();
        let mut empty = blank_input();
        empty.fallback_models = Some(Some(vec![]));
        let emptied = registry.update("worker", empty).unwrap().unwrap();
        assert_eq!(emptied.fallback_models, None);
        let raw = fs::read_to_string(emptied.path.as_deref().unwrap()).unwrap();
        assert!(!raw.contains("fallbackModels:"), "{raw}");
        // Invalid thinking level / empty provider are rejected.
        let mut bad = blank_input();
        bad.thinking_level = Some(Some("ludicrous".into()));
        assert!(error_text(registry.update("worker", bad)).contains("AGENT_INVALID"));
        let mut bad = blank_input();
        bad.model = Some(Some(AgentModelPin {
            provider_id: String::new(),
            model_id: "x".into(),
        }));
        assert!(error_text(registry.update("worker", bad)).contains("AGENT_INVALID"));
    });
}

#[test]
fn project_enable_override_resolves_and_resets() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        let mut registry = registry;
        // Project-scoped create keeps its own enable state.
        let mut proj = create_input("local", None, "You local.");
        proj.scope = Some("project".into());
        proj.project_path = Some(project_path.clone());
        let made = registry.create(proj).unwrap();
        assert_eq!(made.scope, "project");
        assert_eq!(made.project_path.as_deref(), Some(project_path.as_str()));
        // Global row under a project context: disable only for this project.
        let off = registry
            .set_enabled(
                "scout",
                false,
                Some(CapabilityLevel::Global),
                Some(&project_path),
            )
            .unwrap()
            .unwrap();
        assert!(!off.enabled);
        assert_eq!(off.enabled_source, Some(AgentEnabledSource::Override));
        assert_eq!(off.global_enabled, Some(true));
        let scoped = registry.list(Some(&project_path)).unwrap();
        assert!(!find(&scoped, "scout").enabled);
        let global = registry.list(None).unwrap();
        assert!(find(&global, "scout").enabled);
        // Reset restores inheritance for this project only.
        let reset = registry
            .reset_project_override("scout", &project_path)
            .unwrap()
            .unwrap();
        assert!(reset.enabled);
        assert_eq!(reset.enabled_source, Some(AgentEnabledSource::Inherited));
    });
}

#[test]
fn organization_defaults_dangling_and_cycle_rejection() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = AgentRegistry::new(root.path());
        // Missing file: builtin organization preserved.
        let (org, diagnostics) = registry.organization();
        assert!(diagnostics.is_empty());
        assert_eq!(
            org.parents.get("general").map(String::as_str),
            Some("default")
        );
        // Explicit empty organization stays empty (no relationship).
        let emptied = registry
            .set_organization(AgentOrganization::default())
            .unwrap();
        assert!(emptied.parents.is_empty());
        let (org, _) = registry.organization();
        assert!(org.parents.is_empty());
        // Dangling references (child and parent both absent) are legal and
        // must survive a save/load round-trip untouched.
        let mut parents = std::collections::BTreeMap::new();
        parents.insert("ghost-child".to_string(), "ghost-parent".to_string());
        let saved = registry
            .set_organization(AgentOrganization { parents })
            .unwrap();
        assert_eq!(saved.parents.len(), 1);
        let (org, diagnostics) = registry.organization();
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
        assert_eq!(
            org.parents.get("ghost-child").map(String::as_str),
            Some("ghost-parent")
        );
        // A rename never edits the organization: the old edge dangles.
        registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        let mut parents = org.parents.clone();
        parents.insert("scout".to_string(), "default".to_string());
        registry
            .set_organization(AgentOrganization { parents })
            .unwrap();
        let mut rename = blank_input();
        rename.id = Some("ranger".into());
        registry.update("scout", rename).unwrap().unwrap();
        let (org, _) = registry.organization();
        assert_eq!(
            org.parents.get("scout").map(String::as_str),
            Some("default")
        );
        // Cycles and self-parents are rejected and nothing is written.
        let mut cyclic = std::collections::BTreeMap::new();
        cyclic.insert("a".to_string(), "b".to_string());
        cyclic.insert("b".to_string(), "a".to_string());
        let error = registry
            .set_organization(AgentOrganization { parents: cyclic })
            .expect_err("cycle must be rejected");
        assert!(error.to_string().contains("AGENT_INVALID"), "{error}");
        let mut self_parent = std::collections::BTreeMap::new();
        self_parent.insert("a".to_string(), "a".to_string());
        assert!(registry
            .set_organization(AgentOrganization {
                parents: self_parent
            })
            .is_err());
        let (org, _) = registry.organization();
        assert_eq!(
            org.parents.get("scout").map(String::as_str),
            Some("default")
        );
    });
}

#[test]
fn organization_bad_file_is_isolated_not_fatal() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let path = root.path().join("organization.json");
        fs::write(
            &path,
            r#"{"parents":{"inspector":"nexus","nexus":42,"loop":"loop","a":"b","b":"a","bad":"NOT VALID"}}"#,
        )
        .unwrap();
        let registry = AgentRegistry::new(root.path());
        let catalog = registry.catalog(None).unwrap();
        // Valid remainder keeps working; dangling `nexus` parent is kept.
        assert_eq!(
            catalog
                .organization
                .parents
                .get("inspector")
                .map(String::as_str),
            Some("nexus")
        );
        assert!(!catalog.organization.parents.contains_key("nexus"));
        assert!(!catalog.organization.parents.contains_key("loop"));
        assert!(!catalog.organization.parents.contains_key("bad"));
        // Exactly one cycle edge survives.
        assert_eq!(
            catalog
                .organization
                .parents
                .keys()
                .filter(|key| matches!(key.as_str(), "a" | "b"))
                .count(),
            1
        );
        assert!(!catalog.diagnostics.is_empty());
        // Definitions are unaffected by the bad organization file.
        assert!(catalog.agents.iter().any(|agent| agent.id == "default"));
        // Total garbage is diagnosed, organization reads empty.
        fs::write(&path, "not json at all").unwrap();
        let (org, diagnostics) = registry.organization();
        assert!(org.parents.is_empty());
        assert!(!diagnostics.is_empty());
    });
}

#[test]
fn builtin_agents_toggle_globally_and_per_project() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let mut registry = AgentRegistry::new(root.path());
        // The shipped `general` (and `default`) follow the same
        // setEnabled/resetEnabled chain as user definitions.
        let off = registry
            .set_enabled("general", false, Some(CapabilityLevel::Global), None)
            .unwrap()
            .unwrap();
        assert!(!off.enabled);
        assert_eq!(off.scope, "builtin");
        let records = registry.list(None).unwrap();
        assert!(!find(&records, "general").enabled);
        assert!(find(&records, "default").enabled);
        let on = registry
            .set_enabled("general", true, Some(CapabilityLevel::Global), None)
            .unwrap()
            .unwrap();
        assert!(on.enabled);
        // Per-project override of a builtin, then reset to inheritance.
        let scoped_off = registry
            .set_enabled(
                "general",
                false,
                Some(CapabilityLevel::Global),
                Some(&project_path),
            )
            .unwrap()
            .unwrap();
        assert!(!scoped_off.enabled);
        assert_eq!(
            scoped_off.enabled_source,
            Some(AgentEnabledSource::Override)
        );
        assert_eq!(scoped_off.global_enabled, Some(true));
        let global = registry.list(None).unwrap();
        assert!(find(&global, "general").enabled);
        let reset = registry
            .reset_project_override("general", &project_path)
            .unwrap()
            .unwrap();
        assert!(reset.enabled);
        assert_eq!(reset.enabled_source, Some(AgentEnabledSource::Inherited));
        // `default` toggles too: launch fallback is a consumer concern, the
        // definition stays addressable and re-enableable.
        let off = registry
            .set_enabled("default", false, Some(CapabilityLevel::Global), None)
            .unwrap()
            .unwrap();
        assert!(!off.enabled);
        let on = registry
            .set_enabled("default", true, Some(CapabilityLevel::Global), None)
            .unwrap()
            .unwrap();
        assert!(on.enabled);
        // The builtin document itself is still not editable/removable/movable.
        assert!(registry.update("general", blank_input()).unwrap().is_none());
        assert!(!registry.remove("general", None, None).unwrap());
        let from = CapabilityTarget {
            level: CapabilityLevel::Global,
            project_path: None,
        };
        let to = CapabilityTarget {
            level: CapabilityLevel::Project,
            project_path: Some(project_path.clone()),
        };
        assert!(registry.transfer("general", &from, &to).is_err());
    });
}
