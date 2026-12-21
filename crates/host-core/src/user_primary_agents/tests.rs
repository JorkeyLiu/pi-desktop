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

fn blank_input() -> UserPrimaryAgentInput {
    UserPrimaryAgentInput::default()
}

fn create_input(id: &str, name: Option<&str>, prompt: &str) -> UserPrimaryAgentInput {
    UserPrimaryAgentInput {
        id: Some(id.to_string()),
        name: name.map(str::to_string),
        description: None,
        prompt: Some(prompt.to_string()),
        scope: None,
        project_path: None,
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
    out.push_str("---\n\n");
    out.push_str(prompt);
    out.push('\n');
    out
}

fn global_dir(root: &Path) -> PathBuf {
    root.join("agents")
}

fn ids(records: &[UserPrimaryAgentRecord]) -> Vec<String> {
    records.iter().map(|record| record.id.clone()).collect()
}

fn find<'a>(records: &'a [UserPrimaryAgentRecord], id: &str) -> &'a UserPrimaryAgentRecord {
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
fn builtin_only_catalog_lists_the_default_and_main_agents() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                BUILTIN_PRIMARY_AGENT_ID.to_string(),
                MAIN_PRIMARY_AGENT_ID.to_string()
            ]
        );
        let builtin = find(&records, BUILTIN_PRIMARY_AGENT_ID);
        assert_eq!(builtin.name.as_deref(), Some("Default"));
        assert_eq!(builtin.scope, "builtin");
        assert_eq!(builtin.prompt, BUILTIN_PRIMARY_AGENT_PROMPT);
        assert!(builtin.path.is_none());
        let (agent, body) = registry
            .read(BUILTIN_PRIMARY_AGENT_ID, None)
            .unwrap()
            .unwrap();
        // The builtin is resolved like any other row, but it is not a file.
        assert_eq!(agent.id, BUILTIN_PRIMARY_AGENT_ID);
        assert_eq!(body, BUILTIN_PRIMARY_AGENT_PROMPT);
        assert!(!registry
            .remove(BUILTIN_PRIMARY_AGENT_ID, None, None)
            .unwrap());
        // The selectable builtin `main` root coordinator resolves like any
        // other builtin row — and is not a file either.
        let main = find(&records, MAIN_PRIMARY_AGENT_ID);
        assert_eq!(main.name.as_deref(), Some("Main"));
        assert_eq!(main.scope, "builtin");
        assert_eq!(main.prompt, MAIN_PRIMARY_AGENT_PROMPT);
        assert!(main.path.is_none());
        let (main_agent, main_body) = registry.read(MAIN_PRIMARY_AGENT_ID, None).unwrap().unwrap();
        assert_eq!(main_agent.id, MAIN_PRIMARY_AGENT_ID);
        assert_eq!(main_body, MAIN_PRIMARY_AGENT_PROMPT);
        assert!(!registry.remove(MAIN_PRIMARY_AGENT_ID, None, None).unwrap());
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                "default".to_string(),
                "main".to_string(),
                "scout".to_string()
            ]
        );
        let scout = find(&records, "scout");
        assert_eq!(scout.name.as_deref(), Some("Scout"));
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
/// skipped silently and the catalog reports no diagnostics.
#[test]
fn documents_without_a_usable_id_are_silently_skipped() {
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                "default".to_string(),
                "main".to_string(),
                "scout".to_string()
            ]
        );
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
        assert_eq!(markdown_files(&dir).len(), 5);
        assert!(registry.read("reviewer", None).unwrap().is_none());
        assert!(registry.read("Upper", None).unwrap().is_none());
        assert!(registry.read("plan", None).unwrap().is_none());
    });
}

/// `name` is optional: a document without it produces a record without a name
/// field, a scan never writes one, and unrelated edits leave it absent.
#[test]
fn missing_name_stays_missing_through_unrelated_edits() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let created = registry
            .create(create_input("scout", None, "You scout."))
            .unwrap();
        assert_eq!(created.name, None);
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert!(!raw.contains("name:"), "{raw}");
        // A catalog read must not backfill a name into the record or the file.
        let records = registry.list(None).unwrap();
        assert_eq!(find(&records, "scout").name, None);
        let raw_after_scan = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert_eq!(raw, raw_after_scan);
        // A prompt edit and an id change both preserve the absent field.
        let mut update = blank_input();
        update.prompt = Some("You scout harder.".into());
        update.id = Some("ranger".into());
        let updated = registry.update("scout", update).unwrap().unwrap();
        assert_eq!(updated.id, "ranger");
        assert_eq!(updated.name, None);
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let mut update = blank_input();
        update.name = Some(String::new());
        let updated = registry.update("scout", update).unwrap().unwrap();
        assert_eq!(updated.name, None);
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let name = "\"测试\"";
        let created = registry
            .create(create_input("scout", Some(name), "You scout."))
            .unwrap();
        assert_eq!(created.name.as_deref(), Some(name));
        let raw = fs::read_to_string(created.path.as_deref().unwrap()).unwrap();
        assert_eq!(raw.matches("\n---\n").count(), 1, "{raw}");
        let mut update = blank_input();
        update.name = Some("持 \"引用\"'".into());
        let updated = registry.update("scout", update).unwrap().unwrap();
        assert_eq!(updated.name.as_deref(), Some("持 \"引用\"'"));
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        assert_eq!(
            find(&records, "scout").name.as_deref(),
            Some("持 \"引用\"'")
        );
    });
}

/// An id declared by more than one document in the same scope is ambiguous:
/// the whole group stays unpublished — both files, not the first one — and
/// nothing is reported. Explicit save/read/remove then refuse the id.
#[test]
fn duplicate_ids_in_one_scope_exclude_the_whole_group_silently() {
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
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert_eq!(
            ids(&records),
            vec![
                "default".to_string(),
                "helper".to_string(),
                "main".to_string()
            ]
        );
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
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
                BUILTIN_PRIMARY_AGENT_ID,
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
                BUILTIN_PRIMARY_AGENT_ID,
                Some("Project Default"),
                "Project default.",
            ),
        );
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
        let global = registry.list(None).unwrap();
        let default = find(&global, BUILTIN_PRIMARY_AGENT_ID);
        assert_eq!(default.scope, "global");
        assert_eq!(default.name.as_deref(), Some("House Default"));
        assert_eq!(default.prompt, "You are the house default.");
        assert_eq!(find(&global, "scout").prompt, "Global scout.");

        let scoped = registry.list(Some(&project_path)).unwrap();
        assert_eq!(find(&scoped, "scout").scope, "project");
        assert_eq!(find(&scoped, "scout").prompt, "Project scout.");
        assert_eq!(find(&scoped, BUILTIN_PRIMARY_AGENT_ID).scope, "project");
        assert_eq!(
            find(&scoped, BUILTIN_PRIMARY_AGENT_ID).name.as_deref(),
            Some("Project Default")
        );
        // The project `default` document shadows the global one, not both.
        assert_eq!(
            ids(&scoped),
            vec![
                BUILTIN_PRIMARY_AGENT_ID.to_string(),
                MAIN_PRIMARY_AGENT_ID.to_string(),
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
            "---\nid: helper\nname: Helper\nowner: team-x   # keep me\n# a note from the user\n---\n\nYou help.\n",
        );
        let registry = UserPrimaryAgentRegistry::new(root.path());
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
        assert_eq!(record.name.as_deref(), Some("Helper"));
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        assert_eq!(
            find(&registry.list(None).unwrap(), "scout").prompt,
            "You scout."
        );
        fs::rename(dir.join("scout.md"), dir.join("anything at all.md")).unwrap();
        let records = registry.list(None).unwrap();
        let scout = find(&records, "scout");
        assert_eq!(scout.name.as_deref(), Some("Scout"));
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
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
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let error = error_text(registry.create(UserPrimaryAgentInput {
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
            assert!(error.contains("PRIMARY_AGENT_INVALID"), "{bad}: {error}");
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
        let registry = UserPrimaryAgentRegistry::new(root.path());
        let overlong = "a".repeat(MAX_ID_CHARS + 1);
        for bad in [
            "../../elsewhere",
            "Upper",
            "code_reviewer",
            overlong.as_str(),
        ] {
            let mut rename = blank_input();
            rename.id = Some(bad.to_string());
            assert!(error_text(registry.update("scout", rename)).contains("PRIMARY_AGENT_INVALID"));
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
fn description_stays_optional() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(&dir, "scout.md", &document("scout", None, "You scout."));
        let registry = UserPrimaryAgentRegistry::new(root.path());
        assert_eq!(find(&registry.list(None).unwrap(), "scout").description, "");
        let mut edit = blank_input();
        edit.description = Some("Finds things.".into());
        let updated = registry.update("scout", edit).unwrap().unwrap();
        assert_eq!(updated.description, "Finds things.");
        let mut clear = blank_input();
        clear.description = Some(String::new());
        let cleared = registry.update("scout", clear).unwrap().unwrap();
        assert_eq!(cleared.description, "");
        let raw = fs::read_to_string(dir.join("scout.md")).unwrap();
        assert!(!raw.contains("description"), "{raw}");
    });
}

/// A failed unlink is a real error and must not be reported as a successful
/// removal.
#[test]
fn remove_propagates_real_deletion_failures() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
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
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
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
        assert_eq!(
            row.enabled_source,
            Some(PrimaryAgentEnabledSource::Inherited)
        );
        assert_eq!(row.global_enabled, Some(false));
        assert!(find(&rows, BUILTIN_PRIMARY_AGENT_ID).enabled);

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
        assert_eq!(
            row.enabled_source,
            Some(PrimaryAgentEnabledSource::Override)
        );
        assert_eq!(row.global_enabled, Some(false));
        let global_rows = registry.list(None).unwrap();
        assert!(!find(&global_rows, "scout").enabled);

        let restored = registry
            .reset_project_override("scout", project.to_str().unwrap())
            .unwrap()
            .unwrap();
        assert!(!restored.enabled);
        assert_eq!(
            restored.enabled_source,
            Some(PrimaryAgentEnabledSource::Inherited)
        );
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
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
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
            .create(UserPrimaryAgentInput {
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

/// A user document with id `main` shadows the builtin Main persona by id,
/// exactly like `default`; removing the document restores the builtin text
/// (backward compatibility for pre-existing user personas).
#[test]
fn user_main_document_shadows_builtin_main() {
    let root = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let dir = global_dir(root.path());
        write(
            &dir,
            "my-main.md",
            &document("main", Some("My Main"), "You are my own root."),
        );
        let mut registry = UserPrimaryAgentRegistry::new(root.path());
        let records = registry.list(None).unwrap();
        let main = find(&records, "main");
        assert_eq!(main.scope, "global");
        assert_eq!(main.name.as_deref(), Some("My Main"));
        assert_eq!(main.prompt, "You are my own root.");
        let (_, body) = registry.read("main", None).unwrap().unwrap();
        assert_eq!(body, "You are my own root.");
        assert!(registry.remove("main", None, None).unwrap());
        let (_, body) = registry.read("main", None).unwrap().unwrap();
        assert_eq!(body, MAIN_PRIMARY_AGENT_PROMPT);
    });
}
