//! Behaviour coverage for the user primary Agent registry.
//!
//! The split modules (`identity`, `document`, `aliases`) are covered through
//! the registry surface on purpose: every case here is a user-visible path —
//! create, catalog, read, update, remove, reload — through isolated global and
//! project directories.

use super::identity::{is_reserved, valid_id};
use super::*;
use crate::agent_capabilities::test_support::with_global_agents;
use std::os::unix::fs::PermissionsExt;
use tempfile::tempdir;

fn input(name: &str, prompt: &str) -> UserPrimaryAgentInput {
    UserPrimaryAgentInput {
        id: None,
        name: Some(name.to_string()),
        description: None,
        prompt: Some(prompt.to_string()),
        scope: None,
        project_path: None,
    }
}

fn project_input(name: &str, prompt: &str, project: &str) -> UserPrimaryAgentInput {
    UserPrimaryAgentInput {
        scope: Some("project".into()),
        project_path: Some(project.to_string()),
        ..input(name, prompt)
    }
}

fn write(dir: &Path, name: &str, content: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join(name), content).unwrap();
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

#[test]
fn builtin_only_catalog_lists_the_default_agent() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert!(diagnostics.is_empty());
        assert_eq!(ids(&records), vec![BUILTIN_PRIMARY_AGENT_ID.to_string()]);
        assert_eq!(records[0].scope, "builtin");
        assert!(records[0].path.is_none());
    });
}

/// `agent.md` is the documented way to override the builtin persona, and that
/// keeps working now that `plan`/`goal`/`chat` are reserved.
#[test]
fn agent_file_overrides_the_builtin_by_id() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "agent.md",
        "---\nname: Custom Agent\n---\n\nCustom persona.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, _) = registry.catalog(None).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, BUILTIN_PRIMARY_AGENT_ID);
        assert_eq!(records[0].scope, "global");
        assert_eq!(records[0].name, "Custom Agent");
        assert_eq!(records[0].prompt, "Custom persona.");
    });
}

#[test]
fn project_definition_shadows_the_global_one_by_id() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "shared.md",
        "---\nname: Global Shared\n---\n\nGlobal persona.\n",
    );
    write(
        &project.path().join(".agents").join("agents"),
        "shared.md",
        "---\nname: Project Shared\n---\n\nProject persona.\n",
    );
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(Some(&project_path)).unwrap();
        assert!(diagnostics.is_empty());
        let shared: Vec<_> = records
            .iter()
            .filter(|record| record.id == "shared")
            .collect();
        assert_eq!(shared.len(), 1);
        assert_eq!(shared[0].scope, "project");
        assert_eq!(shared[0].prompt, "Project persona.");
    });
}

#[test]
fn invalid_files_are_diagnostics_and_never_fail_the_catalog() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let dir = global_dir(root.path());
    write(&dir, "valid.md", "---\nname: Valid\n---\n\nWorks.\n");
    write(&dir, "empty.md", "---\nname: Empty\n---\n\n   \n");
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert!(ids(&records).contains(&"valid".to_string()));
        assert!(!ids(&records).contains(&"empty".to_string()));
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].message.contains("empty persona prompt"));
        assert_eq!(diagnostics[0].scope, "global");
        assert!(diagnostics[0].path.ends_with("empty.md"));
    });
}

#[test]
fn unreadable_metadata_is_a_diagnostic_not_a_panic() {
    let missing = Path::new("/definitely-not-a-real-agents-root/missing.md");
    let mut diagnostics = Vec::new();
    assert!(parse_record(missing, "global", &mut diagnostics).is_none());
    assert_eq!(diagnostics.len(), 1);
    assert!(
        diagnostics[0]
            .message
            .contains("unreadable agent file metadata"),
        "{}",
        diagnostics[0].message
    );
}

#[test]
fn symbolic_links_are_not_adopted() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let app = tempdir().unwrap();
    let target = outside.path().join("outside.md");
    fs::write(&target, "---\nname: Outside\n---\n\nOutside prompt.\n").unwrap();
    let dir = global_dir(root.path());
    fs::create_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(&target, dir.join("linked.md")).unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert_eq!(ids(&records), vec![BUILTIN_PRIMARY_AGENT_ID.to_string()]);
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].message.contains("symbolic links"));
    });
}

#[test]
fn oversize_documents_are_rejected_with_a_diagnostic() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let body = "x".repeat(MAX_PRIMARY_AGENT_BYTES + 1);
    write(
        &global_dir(root.path()),
        "big.md",
        &format!("---\nname: Big\n---\n\n{body}\n"),
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert!(!ids(&records).contains(&"big".to_string()));
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].message.contains("32KB"));
    });
}

#[test]
fn duplicate_ids_in_one_scope_report_a_diagnostic() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let dir = global_dir(root.path());
    write(&dir, "My Agent.md", "---\nname: First\n---\n\nFirst.\n");
    write(&dir, "my-agent.md", "---\nname: Second\n---\n\nSecond.\n");
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        let agents: Vec<_> = records
            .iter()
            .filter(|record| record.id == "my-agent")
            .collect();
        assert_eq!(agents.len(), 1);
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].message.contains("duplicate id"));
    });
}

#[test]
fn create_update_read_remove_round_trip() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("Scout", "You scout.")).unwrap();
        assert_eq!(created.id, "scout");
        assert_eq!(created.name, "Scout");
        assert_eq!(created.prompt, "You scout.");
        assert_eq!(
            created.path.as_deref(),
            Some(global_dir(root.path()).join("scout.md").to_str().unwrap())
        );

        let (record, body) = registry.read("scout", None).unwrap().unwrap();
        assert_eq!(record.id, "scout");
        assert_eq!(body, "You scout.");

        let updated = registry
            .update(
                "scout",
                UserPrimaryAgentInput {
                    prompt: Some("You scout harder.".into()),
                    ..input("", "")
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.prompt, "You scout harder.");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["scout.md".to_string()]
        );

        assert!(registry.remove("scout", Some("global"), None).unwrap());
        assert!(!global_dir(root.path()).join("scout.md").exists());
        assert!(!registry.remove("scout", None, None).unwrap());
        let (records, _) = registry.catalog(None).unwrap();
        assert_eq!(ids(&records), vec![BUILTIN_PRIMARY_AGENT_ID.to_string()]);
    });
}

#[test]
fn blank_prompt_is_rejected() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let error = registry
            .create(UserPrimaryAgentInput {
                prompt: Some("   \n".into()),
                ..input("Blank", "")
            })
            .unwrap_err();
        assert!(error.to_string().contains("prompt is required"), "{error}");
        assert!(markdown_files(&global_dir(root.path())).is_empty());
    });
}

/// The reported bug: a display-name edit used to move the identity (and the
/// host answered `agent: null` because the old file no longer held the new
/// id). Display text is now never authoritative.
#[test]
fn display_name_change_keeps_identity() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("Reviewer", "Review code.")).unwrap();
        assert_eq!(created.id, "reviewer");
        let updated = registry
            .update(
                "reviewer",
                UserPrimaryAgentInput {
                    name: Some("审查专家".into()),
                    ..input("", "")
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, "reviewer");
        assert_eq!(updated.name, "审查专家");
        assert_eq!(updated.prompt, "Review code.");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["reviewer.md".to_string()]
        );
        let (record, body) = registry.read("reviewer", None).unwrap().unwrap();
        assert_eq!(record.name, "审查专家");
        assert_eq!(body, "Review code.");
    });
}

/// The other reported bug: a Chinese display name produced an empty slug and
/// the create was rejected with `a usable id or name is required`.
#[test]
fn unicode_display_name_gets_a_stable_hashed_id() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("测试", "你是测试助手。")).unwrap();
        assert_eq!(created.name, "测试");
        assert!(created.id.starts_with("agent-"), "{}", created.id);
        assert!(valid_id(&created.id), "{}", created.id);
        assert!(!is_reserved(&created.id));
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec![format!("{}.md", created.id)]
        );
        // A fresh registry (a restarted host) derives the same identity from
        // the file name.
        let restarted = UserPrimaryAgentRegistry::new(app.path());
        let (record, body) = restarted.read(&created.id, None).unwrap().unwrap();
        assert_eq!(record.id, created.id);
        assert_eq!(record.name, "测试");
        assert_eq!(body, "你是测试助手。");
    });
}

#[test]
fn punctuation_only_names_get_a_stable_id() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("!!! ???", "Punctuation.")).unwrap();
        assert_eq!(created.name, "!!! ???");
        assert!(created.id.starts_with("agent-"), "{}", created.id);
        let restarted = UserPrimaryAgentRegistry::new(app.path());
        assert!(restarted.read(&created.id, None).unwrap().is_some());
    });
}

#[test]
fn duplicate_display_names_get_collision_resistant_ids() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let first = registry.create(input("Scout", "First.")).unwrap();
        let second = registry.create(input("Scout", "Second.")).unwrap();
        let third = registry.create(input("Scout", "Third.")).unwrap();
        assert_eq!(first.id, "scout");
        assert_eq!(second.id, "scout-2");
        assert_eq!(third.id, "scout-3");
        assert_eq!(first.name, "Scout");
        assert_eq!(second.name, "Scout");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec![
                "scout-2.md".to_string(),
                "scout-3.md".to_string(),
                "scout.md".to_string()
            ]
        );
        let (records, _) = registry.catalog(None).unwrap();
        assert_eq!(find(&records, "scout-2").prompt, "Second.");
    });
}

/// A collision is scoped: the same id in the same scope is a conflict, while a
/// project definition overriding a global one stays creatable.
#[test]
fn same_scope_collisions_conflict_and_cross_scope_overrides_are_allowed() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let app = tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let global = registry.create(input("Helper", "Global.")).unwrap();
        assert_eq!(global.id, "helper");
        let project_agent = registry
            .create(project_input("Helper", "Project.", &project_path))
            .unwrap();
        assert_eq!(project_agent.id, "helper");
        assert_eq!(project_agent.scope, "project");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["helper.md".to_string()]
        );

        let conflict = registry
            .create(UserPrimaryAgentInput {
                id: Some("helper".into()),
                ..input("Another", "P")
            })
            .unwrap_err();
        assert!(
            conflict
                .to_string()
                .contains("already exists in this scope"),
            "{conflict}"
        );
        let project_conflict = registry
            .create(UserPrimaryAgentInput {
                id: Some("helper".into()),
                ..project_input("Another", "P", &project_path)
            })
            .unwrap_err();
        assert!(
            project_conflict
                .to_string()
                .contains("already exists in this scope"),
            "{project_conflict}"
        );
        assert!(markdown_files(&global_dir(root.path())).contains(&"helper.md".to_string()));
    });
}

#[test]
fn explicit_invalid_ids_are_rejected_without_escaping_the_scope() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        for id in ["../../escape", "测试", "my agent", "a/b", "Upper"] {
            let error = registry
                .create(UserPrimaryAgentInput {
                    id: Some(id.into()),
                    ..input("Escape", "p")
                })
                .unwrap_err();
            assert!(
                error.to_string().contains("PRIMARY_AGENT_INVALID"),
                "{id}: {error}"
            );
        }
        for candidate in [
            global_dir(root.path()).join("escape.md"),
            root.path().join("escape.md"),
            root.path()
                .join("agents")
                .parent()
                .unwrap()
                .join("escape.md"),
        ] {
            assert!(
                !candidate.exists(),
                "{} must not exist",
                candidate.display()
            );
        }
        assert!(markdown_files(&global_dir(root.path())).is_empty());
    });
}

/// Display text may be arbitrary: it may contain `: `, `#`, quotes, or a line
/// break (folded to a space). The document format is the host's own shallow
/// frontmatter, so the only shapes rejected are those it cannot carry.
#[test]
fn special_characters_round_trip_through_create_and_read() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let name = "Review: #1 says \"hi\", it's fine";
        let description = "Covers: diffs, #tags, \"quoted\" words";
        let created = registry
            .create(UserPrimaryAgentInput {
                description: Some(description.into()),
                ..input(name, "Body text.")
            })
            .unwrap();
        assert_eq!(created.name, name);
        assert_eq!(created.description, description);
        let (record, _) = registry.read(&created.id, None).unwrap().unwrap();
        assert_eq!(record.name, name);
        assert_eq!(record.description, description);

        // Folded line breaks are normalized to one line before writing.
        let folded = registry
            .create(UserPrimaryAgentInput {
                name: Some("Line one\nline two".into()),
                ..input("", "Body.")
            })
            .unwrap();
        assert_eq!(folded.name, "Line one line two");
        let (record, _) = registry.read(&folded.id, None).unwrap().unwrap();
        assert_eq!(record.name, "Line one line two");

        // A bare block scalar indicator is the one value the document cannot
        // carry; it is rejected instead of corrupting the frontmatter.
        let error = registry
            .create(UserPrimaryAgentInput {
                name: Some("|".into()),
                ..input("", "Body.")
            })
            .unwrap_err();
        assert!(error.to_string().contains("block scalar"), "{error}");
    });
}

/// Update routing is explicit: a payload naming a scope edits that scope or
/// nothing, and a record resolved through one scope is never written into the
/// other.
#[test]
fn update_scope_is_explicit_and_never_writes_the_other_scope() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let app = tempdir().unwrap();
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry
            .create(project_input("Helper", "Project.", &project_path))
            .unwrap();
        assert_eq!(created.id, "helper");

        // Explicit global scope with only a project record: no write.
        let missed = registry
            .update(
                "helper",
                UserPrimaryAgentInput {
                    scope: Some("global".into()),
                    project_path: Some(project_path.clone()),
                    ..input("Renamed", "")
                },
            )
            .unwrap();
        assert!(missed.is_none());
        assert!(markdown_files(&global_dir(root.path())).is_empty());

        // Explicit project scope edits the project file.
        let updated = registry
            .update(
                "helper",
                UserPrimaryAgentInput {
                    scope: Some("project".into()),
                    project_path: Some(project_path.clone()),
                    ..input("Renamed In Place", "")
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.scope, "project");
        assert_eq!(updated.name, "Renamed In Place");
        assert!(markdown_files(&global_dir(root.path())).is_empty());

        // A global definition is edited by global scope even while a project
        // context is supplied.
        let global = registry.create(input("Global Only", "Global.")).unwrap();
        let updated = registry
            .update(
                "global-only",
                UserPrimaryAgentInput {
                    scope: Some("global".into()),
                    project_path: Some(project_path.clone()),
                    ..input("Global Renamed", "")
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.scope, "global");
        assert_eq!(updated.name, "Global Renamed");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["global-only.md".to_string()]
        );

        // An explicit project scope without a projectPath is an error.
        let error = registry
            .update(
                "helper",
                UserPrimaryAgentInput {
                    scope: Some("project".into()),
                    ..input("No Project", "")
                },
            )
            .unwrap_err();
        assert!(error.to_string().contains("projectPath"), "{error}");
        assert_eq!(global.id, "global-only");
    });
}

/// Identity comes from the file name; the frontmatter name is only display
/// text. Files an older build adopted under a name-derived id stay reachable
/// through that bounded legacy alias.
#[test]
fn scan_uses_the_file_name_not_the_display_name() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "notes.md",
        "---\nname: Reviewer\ndescription: hand written\n---\n\nReview code.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert!(diagnostics.is_empty());
        let notes = find(&records, "notes");
        assert_eq!(notes.name, "Reviewer");
        assert_eq!(notes.prompt, "Review code.");
        assert_eq!(notes.aliases, vec!["reviewer".to_string()]);
    });
}

#[test]
fn legacy_alias_never_overrides_the_canonical_owner() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let dir = global_dir(root.path());
    write(
        &dir,
        "notes.md",
        "---\nname: Scout\n---\n\nNotes persona.\n",
    );
    write(
        &dir,
        "scout.md",
        "---\nname: Real Scout\n---\n\nScout persona.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, _) = registry.catalog(None).unwrap();
        assert!(find(&records, "notes").aliases.is_empty());
        let resolved = registry.read("scout", None).unwrap().unwrap().0;
        assert_eq!(resolved.id, "scout");
        assert_eq!(resolved.prompt, "Scout persona.");
    });
}

/// Two files claiming one address at the same priority resolve to nothing
/// rather than to whichever file happened to be scanned first.
#[test]
fn ambiguous_aliases_resolve_to_nothing() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let dir = global_dir(root.path());
    write(&dir, "a.md", "---\nname: Shared\n---\n\nA persona.\n");
    write(&dir, "b.md", "---\nname: Shared\n---\n\nB persona.\n");
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, _) = registry.catalog(None).unwrap();
        assert!(find(&records, "a").aliases.is_empty());
        assert!(find(&records, "b").aliases.is_empty());
        assert!(registry.read("shared", None).unwrap().is_none());
        assert_eq!(
            registry.read("a", None).unwrap().unwrap().0.prompt,
            "A persona."
        );
        // Both owners still exist; only the ambiguous address is silent.
        assert!(!registry.remove("shared", Some("global"), None).unwrap());
    });
}

#[test]
fn legacy_alias_keeps_update_read_and_remove_on_the_same_file() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "legacy-notes.md",
        "---\nname: Reviewer\ncustom: keep-me\n---\n\nReview code.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (record, body) = registry.read("reviewer", None).unwrap().unwrap();
        assert_eq!(record.id, "legacy-notes");
        assert_eq!(body, "Review code.");

        let updated = registry
            .update("reviewer", input("Code Reviewer", ""))
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, "legacy-notes");
        assert_eq!(updated.name, "Code Reviewer");
        assert_eq!(updated.prompt, "Review code.");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["legacy-notes.md".to_string()]
        );
        let raw = fs::read_to_string(global_dir(root.path()).join("legacy-notes.md")).unwrap();
        assert!(raw.contains("custom: keep-me"), "{raw}");
        assert!(raw.contains("name: Code Reviewer"), "{raw}");

        assert!(registry.remove("reviewer", Some("global"), None).unwrap());
        assert!(!global_dir(root.path()).join("legacy-notes.md").exists());
    });
}

/// User-authored Unicode file names are ordinary identities: they get a stable
/// hashed handle that survives a restart.
#[test]
fn unicode_file_names_get_a_stable_identity() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "审查.md",
        "---\nname: 代码审查\n---\n\n审查代码。\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, _) = registry.catalog(None).unwrap();
        let agent = records
            .iter()
            .find(|record| record.name == "代码审查")
            .expect("unicode file name must be adopted");
        assert!(agent.id.starts_with("agent-"), "{}", agent.id);
        assert!(valid_id(&agent.id));
        let restarted = UserPrimaryAgentRegistry::new(app.path());
        let (record, body) = restarted.read(&agent.id, None).unwrap().unwrap();
        assert_eq!(record.id, agent.id);
        assert_eq!(record.name, "代码审查");
        assert_eq!(body, "审查代码。");
        assert!(restarted.read("代码审查", None).unwrap().is_none());
    });
}

/// A name/description/prompt edit keeps every other frontmatter line: unknown
/// keys, comments, ordering, and indentation belong to the user.
#[test]
fn update_preserves_user_frontmatter_and_comments() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let raw = "---\n# keep this comment\nname: Reviewer\ndescription: hand written\ncustom: keep-me\nnested:\n  inner: value\n---\n\nReview code.\n";
    write(&global_dir(root.path()), "notes.md", raw);
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let updated = registry
            .update(
                "notes",
                UserPrimaryAgentInput {
                    name: Some("审查专家".into()),
                    prompt: Some("Review carefully.".into()),
                    ..input("", "")
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, "notes");
        assert_eq!(updated.name, "审查专家");
        assert_eq!(updated.prompt, "Review carefully.");
        let written = fs::read_to_string(global_dir(root.path()).join("notes.md")).unwrap();
        assert!(written.contains("# keep this comment"), "{written}");
        assert!(written.contains("custom: keep-me"), "{written}");
        assert!(written.contains("  inner: value"), "{written}");
        assert!(written.contains("name: 审查专家"), "{written}");
        assert!(written.contains("description: hand written"), "{written}");
        assert!(written.contains("Review carefully."), "{written}");
        assert!(!written.contains("Review code."), "{written}");
    });
}

#[test]
fn update_replaces_block_scalar_values_without_leaving_orphans() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "folded.md",
        "---\nname: >\n  Folded Name\ndescription: |\n  first line\n  second line\n---\n\nBody.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let before = registry.read("folded", None).unwrap().unwrap().0;
        assert_eq!(before.name, "Folded Name");
        assert_eq!(before.description, "first line second line");
        let updated = registry
            .update("folded", input("Renamed Folded", ""))
            .unwrap()
            .unwrap();
        assert_eq!(updated.name, "Renamed Folded");
        let written = fs::read_to_string(global_dir(root.path()).join("folded.md")).unwrap();
        assert!(written.contains("name: Renamed Folded"), "{written}");
        assert!(
            written.contains("description: first line second line"),
            "{written}"
        );
        assert!(!written.contains("  first line"), "{written}");
    });
}

/// `update` never renames: identity is fixed at creation, so a payload naming
/// another id is refused before anything is written.
#[test]
fn update_rejects_identity_renames() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("Scout", "You scout.")).unwrap();
        assert_eq!(created.id, "scout");
        let error = registry
            .update(
                "scout",
                UserPrimaryAgentInput {
                    id: Some("renamed".into()),
                    ..input("Scout", "")
                },
            )
            .unwrap_err();
        assert!(error.to_string().contains("fixed at creation"), "{error}");
        assert_eq!(
            markdown_files(&global_dir(root.path())),
            vec!["scout.md".to_string()]
        );
        let raw = fs::read_to_string(global_dir(root.path()).join("scout.md")).unwrap();
        assert!(raw.contains("name: Scout"), "{raw}");
        // Repeating the definition's own id, or one of its aliases, is fine.
        let updated = registry
            .update(
                "scout",
                UserPrimaryAgentInput {
                    id: Some("scout".into()),
                    ..input("Scout Renamed", "")
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, "scout");
        assert_eq!(updated.name, "Scout Renamed");
    });
}

/// Legacy words `plan`, `goal`, and `chat` are folded onto the builtin `agent`
/// by every client-side boundary, so a definition must never own one.
#[test]
fn reserved_legacy_words_never_become_identities() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("Plan", "Planning persona.")).unwrap();
        assert_eq!(created.name, "Plan");
        assert!(created.id.starts_with("agent-"), "{}", created.id);
        assert!(!is_reserved(&created.id));
        let (record, body) = registry.read(&created.id, None).unwrap().unwrap();
        assert_eq!(record.name, "Plan");
        assert_eq!(body, "Planning persona.");

        for reserved in ["plan", "goal", "chat"] {
            let error = registry
                .create(UserPrimaryAgentInput {
                    id: Some(reserved.into()),
                    ..input("Nope", "p")
                })
                .unwrap_err();
            assert!(
                error.to_string().contains("legacy session mode"),
                "{reserved}: {error}"
            );
        }

        // A file named after a reserved word is listed under a safe id, with a
        // diagnostic, so it can never silently run as the builtin persona.
        write(
            &global_dir(root.path()),
            "plan.md",
            "---\nname: Planned\n---\n\nPlan persona.\n",
        );
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert!(!ids(&records).contains(&"plan".to_string()));
        assert_eq!(diagnostics.len(), 1);
        assert!(
            diagnostics[0].message.contains("legacy session mode"),
            "{}",
            diagnostics[0].message
        );
        assert!(registry.read("plan", None).unwrap().is_none());
        let planned = records
            .iter()
            .find(|record| record.name == "Planned")
            .expect("the file is still adopted under a safe id");
        assert!(planned.id.starts_with("agent-"), "{}", planned.id);
        assert!(registry.read(&planned.id, None).unwrap().is_some());
    });
}

/// Regression for alias persistence: a definition edited through its legacy
/// name-derived reference and renamed afterwards must stay reachable by that
/// reference after a host restart, and still resolve to the same persona.
#[test]
fn remembered_alias_survives_rename_and_restart() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "notes.md",
        "---\nname: Reviewer\ndescription: hand written\n---\n\nReview code.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (record, body) = registry.read("reviewer", None).unwrap().unwrap();
        assert_eq!(record.id, "notes");
        assert_eq!(body, "Review code.");

        let updated = registry
            .update("reviewer", input("审查专家", ""))
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, "notes");
        assert_eq!(updated.name, "审查专家");
        assert_eq!(updated.prompt, "Review code.");

        // A restarted registry only has the file and the app-local metadata;
        // the current display name no longer yields `reviewer`.
        let restarted = UserPrimaryAgentRegistry::new(app.path());
        let (record, body) = restarted.read("reviewer", None).unwrap().unwrap();
        assert_eq!(record.id, "notes");
        assert_eq!(record.name, "审查专家");
        assert_eq!(body, "Review code.");
        assert!(record.aliases.contains(&"reviewer".to_string()));
        let (records, diagnostics) = restarted.catalog(None).unwrap();
        assert!(diagnostics.is_empty());
        assert!(find(&records, "notes")
            .aliases
            .contains(&"reviewer".to_string()));
        // The canonical id still wins over the remembered alias.
        assert_eq!(
            restarted.read("notes", None).unwrap().unwrap().0.name,
            "审查专家"
        );
    });
}

/// The remembered alias is bound to the document bytes it was recorded
/// against: replacing the file outside Settings is a different persona, and a
/// stale reference resolves to nothing instead of the wrong prompt.
#[test]
fn externally_rewritten_files_do_not_keep_remembered_aliases() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "notes.md",
        "---\nname: Reviewer\n---\n\nReview code.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        assert_eq!(
            registry.read("reviewer", None).unwrap().unwrap().0.id,
            "notes"
        );
        registry.update("reviewer", input("审查专家", "")).unwrap();
        // Written by an external editor: same path, different persona.
        write(
            &global_dir(root.path()),
            "notes.md",
            "---\nname: 审查专家\n---\n\nA different persona entirely.\n",
        );
        let restarted = UserPrimaryAgentRegistry::new(app.path());
        assert!(restarted.read("reviewer", None).unwrap().is_none());
        let (record, body) = restarted.read("notes", None).unwrap().unwrap();
        assert_eq!(body, "A different persona entirely.");
        assert!(record.aliases.is_empty());
    });
}

#[test]
fn remove_propagates_real_deletion_failures() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry.create(input("Scout", "You scout.")).unwrap();
        let dir = global_dir(root.path());
        let path = dir.join("scout.md");
        assert_eq!(created.id, "scout");
        // A directory without write permission makes the unlink fail; that is
        // a real error and must not be reported as a successful removal.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        let outcome = registry.remove(&created.id, Some("global"), None);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        let error = outcome.expect_err("a failed unlink must not report success");
        assert!(error.to_string().contains("remove"), "{error}");
        assert!(path.exists());
        assert!(registry.remove(&created.id, Some("global"), None).unwrap());
    });
}

#[test]
fn id_suffixes_stay_inside_the_shared_grammar() {
    let long = "a".repeat(identity::MAX_ID_CHARS + 8);
    let candidate = aliases::suffixed(&long, 2);
    assert_eq!(candidate.chars().count(), identity::MAX_ID_CHARS);
    assert!(valid_id(&candidate), "{candidate}");
    assert!(!candidate.ends_with('-'));
    let fallback = aliases::suffixed("----", 2);
    assert!(valid_id(&fallback), "{fallback}");
    assert_eq!(aliases::suffixed("scout", 1), "scout");
}

/// The id a row, session, or picker entry names is authoritative: a legacy
/// alias never overrides a canonical owner, not even from another scope. That
/// keeps `read`/`update` and a launch (which resolves over this catalog) from
/// selecting a different persona than the user picked.
#[test]
fn canonical_ids_beat_aliases_across_scopes() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "scout.md",
        "---\nname: Scout\n---\n\nGlobal scout.\n",
    );
    write(
        &project.path().join(".agents").join("agents"),
        "zulu.md",
        "---\nname: Scout\n---\n\nProject zulu.\n",
    );
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let canonical = registry
            .read("scout", Some(&project_path))
            .unwrap()
            .unwrap()
            .0;
        assert_eq!(canonical.id, "scout");
        assert_eq!(canonical.scope, "global");
        assert_eq!(canonical.prompt, "Global scout.");
        let other = registry
            .read("zulu", Some(&project_path))
            .unwrap()
            .unwrap()
            .0;
        assert_eq!(other.prompt, "Project zulu.");
        let (records, diagnostics) = registry.catalog(Some(&project_path)).unwrap();
        assert!(diagnostics.is_empty());
        assert!(find(&records, "zulu").aliases.is_empty());
        assert_eq!(find(&records, "scout").scope, "global");
    });
}

/// An unopposed alias still resolves, with project before global, exactly like
/// the catalog precedence. It resolves to nothing outside the project that
/// holds the definition.
#[test]
fn unopposed_project_alias_resolves_inside_its_project_only() {
    let root = tempdir().unwrap();
    let project = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &project.path().join(".agents").join("agents"),
        "helper.md",
        "---\nname: Reviewer\n---\n\nProject helper.\n",
    );
    let project_path = project.path().to_str().unwrap().to_string();
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let inside = registry
            .read("reviewer", Some(&project_path))
            .unwrap()
            .unwrap()
            .0;
        assert_eq!(inside.id, "helper");
        assert_eq!(inside.scope, "project");
        assert_eq!(
            registry.read("reviewer", None).unwrap(),
            None,
            "a project alias is not visible without the project"
        );
    });
}

/// Creating a definition never takes an address that an existing definition
/// still answers to: a new Agent named `Reviewer` gets the next free handle
/// instead of stealing the manual file's legacy reference.
#[test]
fn create_never_steals_an_existing_legacy_alias() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "notes.md",
        "---\nname: Reviewer\n---\n\nReview code.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let created = registry
            .create(input("Reviewer", "A new reviewer."))
            .unwrap();
        assert_eq!(created.id, "reviewer-2");
        let manual = registry.read("reviewer", None).unwrap().unwrap().0;
        assert_eq!(manual.id, "notes");
        assert_eq!(manual.prompt, "Review code.");
    });
}

/// Display text is opaque: a name or description that begins or ends with a
/// quote character round-trips exactly through create, restart, and update,
/// and the quoted form never splits the frontmatter block.
#[test]
fn quoted_display_text_round_trips_through_create_update_and_reload() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    let cases = [
        ("\"测试\"", "\"说明\""),
        ("'测试'", "'说明'"),
        ("Scout\"", "Ends with a quote\""),
        ("Scout'", "Ends with a quote'"),
        ("Back\\slash \"q\"", "Escape \\ and \" here: #tags"),
        (
            "\"quoted: #name\"",
            "Covers: diffs, #tags, \"quoted\" words",
        ),
        // A single quote character is the shortest shape the old lossy
        // reader erased entirely.
        ("'", "\""),
    ];
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        for (index, (name, description)) in cases.iter().enumerate() {
            let created = registry
                .create(UserPrimaryAgentInput {
                    description: Some(description.to_string()),
                    ..input(name, "Body text.")
                })
                .unwrap();
            assert_eq!(created.name, *name, "case {index}");
            assert_eq!(created.description, *description, "case {index}");
            assert!(valid_id(&created.id), "case {index}: {}", created.id);

            // A fresh registry re-reads the bytes just written.
            let restarted = UserPrimaryAgentRegistry::new(app.path());
            let (record, body) = restarted.read(&created.id, None).unwrap().unwrap();
            assert_eq!(record.id, created.id, "case {index}");
            assert_eq!(record.name, *name, "case {index}");
            assert_eq!(record.description, *description, "case {index}");
            assert_eq!(body, "Body text.", "case {index}");

            let path = global_dir(root.path()).join(format!("{}.md", created.id));
            let raw = fs::read_to_string(&path).unwrap();
            // One frontmatter block, never split by the display value.
            assert_eq!(raw.matches("\n---\n").count(), 1, "case {index}: {raw}");
            // The legacy shared parser still strips edge quotes, so a value
            // made only of quote characters looks empty to it; the registry
            // decodes that value exactly (asserted above). Every other shape
            // stays visible to the shared parser.
            if !name.chars().all(|ch| ch == '"' || ch == '\'') {
                let (front, _) = crate::agent_capabilities::parse_front_matter(&raw);
                assert!(front.contains_key("name"), "case {index}: {raw}");
            }

            // A display edit keeps the identity, the file, and the prompt.
            let updated = restarted
                .update(&created.id, input("Renamed \"value\"", ""))
                .unwrap()
                .unwrap();
            assert_eq!(updated.id, created.id, "case {index}");
            assert_eq!(updated.name, "Renamed \"value\"", "case {index}");
            assert_eq!(updated.description, *description, "case {index}");
            assert_eq!(updated.prompt, "Body text.", "case {index}");
            assert!(path.exists(), "case {index}: identity file must stay put");
            let reloaded = UserPrimaryAgentRegistry::new(app.path())
                .read(&created.id, None)
                .unwrap()
                .unwrap()
                .0;
            assert_eq!(reloaded.name, "Renamed \"value\"", "case {index}");
            assert_eq!(reloaded.description, *description, "case {index}");
            assert_eq!(reloaded.prompt, "Body text.", "case {index}");
        }
    });
}

/// Backward compatibility: a file written by hand with YAML quoting keeps the
/// value earlier builds read from it, an unbalanced edge quote keeps its
/// historical (lossy) reading, and an update preserves the user's own keys.
#[test]
fn manually_quoted_and_edge_quoted_frontmatter_keeps_its_historical_reading() {
    let root = tempdir().unwrap();
    let app = tempdir().unwrap();
    write(
        &global_dir(root.path()),
        "notes.md",
        "---\n# user comment\nname: \"Reviewer\"\ndescription: 'hand written'\ncustom: keep-me\n---\n\nReview code.\n",
    );
    write(
        &global_dir(root.path()),
        "edge.md",
        "---\nname: \"hello\n---\n\nEdge persona.\n",
    );
    with_global_agents(root.path(), || {
        let registry = UserPrimaryAgentRegistry::new(app.path());
        let (records, diagnostics) = registry.catalog(None).unwrap();
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
        assert_eq!(find(&records, "notes").name, "Reviewer");
        assert_eq!(find(&records, "notes").description, "hand written");
        assert_eq!(find(&records, "edge").name, "hello");

        let updated = registry
            .update("reviewer", input("审查专家", ""))
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, "notes");
        let written = fs::read_to_string(global_dir(root.path()).join("notes.md")).unwrap();
        assert!(written.contains("# user comment"), "{written}");
        assert!(written.contains("custom: keep-me"), "{written}");
        assert_eq!(
            UserPrimaryAgentRegistry::new(app.path())
                .read("reviewer", None)
                .unwrap()
                .unwrap()
                .0
                .name,
            "审查专家"
        );
    });
}
