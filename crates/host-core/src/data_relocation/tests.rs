use super::*;
use crate::{db::Database, secrets::SecretStore, sessions};
use serde_json::json;
fn sha256_hex(bytes: &[u8]) -> String {
    crate::transcripts::child_pack::sha256_hex(bytes)
}

fn copy_directory(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_directory(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn relocates_a_real_copied_profile_without_recovery_or_changing_user_content() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    let attachment = source.join("scratch/chat/pasted/input.txt");
    fs::create_dir_all(attachment.parent().unwrap()).unwrap();
    fs::write(&attachment, "user file bytes").unwrap();
    let project = source.join("project");
    fs::create_dir_all(&project).unwrap();
    let external = temporary.path().join("external-project");
    fs::create_dir_all(&external).unwrap();
    let database = Database::open_in_dir(&source).unwrap();
    let session =
        sessions::create_session(&database, Some("Saved chat".into()), None, None, None, None)
            .unwrap();
    database.conn().execute("INSERT INTO projects(path,name,created_at,last_opened_at) VALUES(?1,'inside',0,0), (?2,'outside',0,0)", params![project.to_string_lossy(), external.to_string_lossy()]).unwrap();
    database
        .conn()
        .execute(
            "INSERT INTO turns(id,session_id,status,started_at) VALUES ('live',?1,'running',0)",
            params![session.id],
        )
        .unwrap();
    database
        .conn()
        .execute(
            "INSERT INTO artifacts(session_id,path,op,updated_at) VALUES (?1,?2,'write',0)",
            params![session.id, attachment.to_string_lossy()],
        )
        .unwrap();
    database.conn().execute("INSERT INTO turn_queue(id,session_id,principal,input_hash,content,attachments_json,permission_mode,position,created_at) VALUES ('queued',?1,'user','hash',?2,?3,'ask',0,0)", params![session.id, attachment.to_string_lossy(), json!([{"ref":attachment}]).to_string()]).unwrap();
    database.conn().execute("INSERT INTO kv(ns,key,value_json,updated_at) VALUES ('projectMemory',?1,?2,0),('projectGroups','group',?3,0)", params![project.to_string_lossy(), json!({"content":attachment.to_string_lossy()}).to_string(), json!({"primaryPath":project,"roots":[{"path":project}],"detachedPaths":[source.join("removed")]}).to_string()]).unwrap();
    drop(database);
    let secrets = SecretStore::open(&source).unwrap();
    secrets.set("secret:test", "fixture-credential").unwrap();
    drop(secrets);
    let line = json!({"type":"message","id":"m1","blocks":[
        {"type":"text","text":attachment},
        {"type":"attachment","ref":attachment},
        {"type":"tool_call","args":{"path":attachment,"command":attachment,"content":attachment},"result":{"scratchReportPath":attachment,"text":attachment}}
    ]}).to_string();
    let compaction = json!({"type":"compaction","summary":attachment,"retainedTail":[{"blocks":[{"type":"attachment","ref":attachment}]}]}).to_string();
    let transcript = source.join("sessions/chat.jsonl");
    fs::create_dir_all(source.join("sessions")).unwrap();
    fs::create_dir_all(source.join("plugins")).unwrap();
    fs::write(&transcript, format!("{line}\n{compaction}\n{{\"type\":")).unwrap();
    fs::write(
        source.join("sessions/chat.revisions.jsonl"),
        format!(
            "{}\n",
            json!({"type":"revision","messages":[serde_json::from_str::<Value>(&line).unwrap()]})
        ),
    )
    .unwrap();
    fs::write(
        source.join("sessions/chat.inflight.json"),
        json!({"message":{"blocks":[{"ref":attachment}]}}).to_string(),
    )
    .unwrap();
    fs::write(
        source.join("session-message-outbox.json"),
        json!([{"message":{"attachments":[{"ref":attachment}],"content":attachment}}]).to_string(),
    )
    .unwrap();
    fs::write(
        source.join("plugins/registry.json"),
        json!([
            {"source":"installed","path":source.join("plugins/installed/example")},
            {"source":"dev","path":source.join("dev-source")},
            {"source":"builtin","path":external},
            {"source":"marketplace","path":format!("{}-other/plugins", source.display())}
        ])
        .to_string(),
    )
    .unwrap();
    copy_directory(&source, &destination);
    let original = fs::read(&transcript).unwrap();
    let key_before = fs::read(source.join("secrets/.machine-key")).unwrap();
    relocate(&source, &destination).unwrap();
    let moved_attachment = destination.join("scratch/chat/pasted/input.txt");
    let new_transcript = fs::read_to_string(destination.join("sessions/chat.jsonl")).unwrap();
    let lines: Vec<_> = new_transcript.lines().collect();
    let message: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(message["blocks"][1]["ref"], json!(moved_attachment));
    assert_eq!(message["blocks"][0]["text"], json!(attachment));
    assert_eq!(
        message["blocks"][2]["args"]["path"],
        json!(moved_attachment)
    );
    assert_eq!(message["blocks"][2]["args"]["command"], json!(attachment));
    assert_eq!(message["blocks"][2]["args"]["content"], json!(attachment));
    assert_eq!(
        message["blocks"][2]["result"]["scratchReportPath"],
        json!(moved_attachment)
    );
    let compacted: Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(compacted["summary"], json!(attachment));
    assert_eq!(
        compacted["retainedTail"][0]["blocks"][0]["ref"],
        json!(moved_attachment)
    );
    assert_eq!(lines[2], "{\"type\":");
    let revision: Value = serde_json::from_str(
        fs::read_to_string(destination.join("sessions/chat.revisions.jsonl"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    assert_eq!(
        revision["messages"][0]["blocks"][1]["ref"],
        json!(moved_attachment)
    );
    assert_eq!(
        read_json(&destination.join("sessions/chat.inflight.json"))["message"]["blocks"][0]["ref"],
        json!(moved_attachment)
    );
    assert_eq!(
        read_json(&destination.join("session-message-outbox.json"))[0]["message"]["attachments"][0]
            ["ref"],
        json!(moved_attachment)
    );
    let plugins = read_json(&destination.join("plugins/registry.json"));
    assert_eq!(
        plugins[0]["path"],
        json!(destination.join("plugins/installed/example"))
    );
    assert_eq!(plugins[1]["path"], json!(source.join("dev-source")));
    assert_eq!(plugins[2]["path"], json!(external));
    assert_eq!(
        plugins[3]["path"],
        json!(format!("{}-other/plugins", source.display()))
    );
    let connection = Connection::open(destination.join("pi.sqlite")).unwrap();
    let inside: String = connection
        .query_row("SELECT path FROM projects WHERE name='inside'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(inside, destination.join("project").to_string_lossy());
    let outside: String = connection
        .query_row(
            "SELECT path FROM projects WHERE name='outside'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(outside, external.to_string_lossy());
    let status: String = connection
        .query_row("SELECT status FROM turns WHERE id='live'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        status, "running",
        "offline relocation must not execute startup recovery"
    );
    let queued: String = connection
        .query_row("SELECT attachments_json FROM turn_queue", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&queued).unwrap()[0]["ref"],
        json!(moved_attachment)
    );
    let memory_key: String = connection
        .query_row("SELECT key FROM kv WHERE ns='projectMemory'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(memory_key, destination.join("project").to_string_lossy());
    let group: String = connection
        .query_row(
            "SELECT value_json FROM kv WHERE ns='projectGroups'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&group).unwrap()["roots"][0]["path"],
        json!(destination.join("project"))
    );
    assert_eq!(
        SecretStore::open(&destination)
            .unwrap()
            .get("secret:test")
            .unwrap()
            .as_deref(),
        Some("fixture-credential")
    );
    assert_eq!(
        fs::read(destination.join("secrets/.machine-key")).unwrap(),
        key_before
    );
    assert_eq!(fs::read(&transcript).unwrap(), original);
    assert_eq!(fs::read(moved_attachment).unwrap(), b"user file bytes");
    drop(connection);
    // A retry is harmless even when the previous relocation finished fully.
    relocate(&source, &destination).unwrap();
}

#[test]
fn exact_path_boundaries_preserve_prose_prefix_neighbors_and_traversal() {
    let temporary = tempfile::tempdir().unwrap();
    let roots = Roots {
        source: temporary.path().join("old"),
        canonical_source: temporary.path().join("old"),
        destination: temporary.path().join("new"),
    };
    let inside = roots.source.join("nested/file");
    let neighbor = format!("{}-other/file", roots.source.display());
    let traversal = roots.source.join("../external/file");
    let prose = format!("cat {}", inside.display());
    let mut value = json!({"path":inside, "ref":neighbor, "args":{"command":prose, "path":traversal}, "text":inside, "userCode":{"content":{"path":inside}}});
    assert!(roots.structured(&mut value));
    assert_eq!(value["path"], json!(roots.destination.join("nested/file")));
    assert_eq!(value["ref"], json!(neighbor));
    assert_eq!(value["args"]["path"], json!(traversal));
    assert_eq!(value["userCode"]["content"]["path"], json!(inside));
    assert_eq!(value["text"], json!(inside));
}

#[test]
fn refuses_overlapping_roots_and_malformed_complete_records() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(source.join("nested")).unwrap();
    assert!(relocate(&source, &source.join("nested")).is_err());
    fs::create_dir_all(destination.join("sessions")).unwrap();
    fs::write(destination.join("sessions/chat.jsonl"), b"not json\n").unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(
        fs::read(destination.join("sessions/chat.jsonl")).unwrap(),
        b"not json\n"
    );
}

#[cfg(unix)]
#[test]
fn refuses_symlinked_host_metadata_without_touching_external_files() {
    use std::os::unix::fs::symlink;
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&destination).unwrap();
    let external = temporary.path().join("external");
    fs::write(&external, "private fixture").unwrap();
    symlink(&external, destination.join("pi.sqlite")).unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(fs::read(external).unwrap(), b"private fixture");
}

#[test]
fn handles_legacy_schema_without_upgrading_or_creating_missing_tables() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&destination).unwrap();
    let database = Connection::open(destination.join("pi.sqlite")).unwrap();
    database.execute_batch("PRAGMA user_version=6; CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT UNIQUE);").unwrap();
    database
        .execute(
            "INSERT INTO projects(path) VALUES (?1)",
            params![source.join("project").to_string_lossy()],
        )
        .unwrap();
    drop(database);
    relocate(&source, &destination).unwrap();
    let database = Connection::open(destination.join("pi.sqlite")).unwrap();
    let version: i64 = database
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 6);
    let path: String = database
        .query_row("SELECT path FROM projects", [], |row| row.get(0))
        .unwrap();
    assert_eq!(path, destination.join("project").to_string_lossy());
    let tables: i64 = database
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tables, 1);
    assert!(!destination.join("sessions").exists());
    assert!(!destination.join("secrets").exists());
}

#[test]
fn project_capability_overrides_follow_the_moved_project_without_changing_globals() {
    use crate::agent_capabilities::{CapabilityLevel, CapabilityState};
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    let project = source.join("project").to_string_lossy().into_owned();
    let mut original = CapabilityState::new(&source, "skills");
    original
        .set_enabled(
            "skills",
            CapabilityLevel::Project,
            "analysis",
            Some(&project),
            false,
        )
        .unwrap();
    original
        .set_enabled(
            "skills",
            CapabilityLevel::Global,
            "global-analysis",
            None,
            false,
        )
        .unwrap();
    copy_directory(&source, &destination);
    relocate(&source, &destination).unwrap();
    let moved_project = destination.join("project").to_string_lossy().into_owned();
    let restored = CapabilityState::new(&destination, "skills");
    assert!(!restored.enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&moved_project)
    ));
    assert!(!restored.enabled("skills", CapabilityLevel::Global, "global-analysis", None));
    assert!(restored.enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&project)
    ));
    assert!(!original.enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&project)
    ));
}

#[test]
fn refuses_colliding_project_capability_keys_without_losing_an_override() {
    use crate::agent_capabilities::{CapabilityLevel, CapabilityState};
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    let mut original = CapabilityState::new(&source, "skills");
    for project in [source.join("project"), destination.join("project")] {
        original
            .set_enabled(
                "skills",
                CapabilityLevel::Project,
                "analysis",
                Some(&project.to_string_lossy()),
                false,
            )
            .unwrap();
    }
    copy_directory(&source, &destination);
    let file = destination.join("agent-capabilities/skills.json");
    let before = fs::read(&file).unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(fs::read(file).unwrap(), before);
}

/// Build a schema-2 owner (`s1`) whose two child rows live as frames in
/// `s1.children.gen1.pack`, plus a snapshots sidecar. Returns the pasted
/// attachment path under `root`.
fn child_pack_fixture(root: &Path) -> PathBuf {
    let pasted = root.join("scratch/chat/pasted/input.txt");
    let frame1 = json!({"type":"message","id":"c1","role":"tool","toolName":"Read","isError":false,"createdAt":"2026-01-01T00:00:00Z","meta":{"parentToolCallId":"call-task"},"blocks":[{"type":"tool_call","callId":"call-c1","name":"Read","args":{"path":pasted},"result":{"text":"file body"}}]});
    let frame2 = json!({"type":"message","id":"c2","role":"assistant","createdAt":"2026-01-01T00:00:01Z","meta":{"parentToolCallId":"call-task"},"blocks":[{"type":"attachment","ref":pasted},{"type":"text","text":"done"}]});
    let frame1_bytes = serde_json::to_vec(&frame1).unwrap();
    let frame2_bytes = serde_json::to_vec(&frame2).unwrap();
    let mut pack = frame1_bytes.clone();
    pack.extend_from_slice(&frame2_bytes);
    let sessions = root.join("sessions");
    fs::create_dir_all(&sessions).unwrap();
    fs::write(sessions.join("s1.children.gen1.pack"), &pack).unwrap();
    let header =
        json!({"type":"session","schema":2,"sessionId":"s1","createdAt":"2026-01-01T00:00:00Z"});
    let parent = json!({"type":"message","id":"p1","role":"user","createdAt":"2026-01-01T00:00:00Z","blocks":[{"type":"attachment","ref":pasted}]});
    let ref1 = json!({"type":"child_ref","v":1,"gen":1,"off":0,"len":frame1_bytes.len(),"pay":sha256_hex(&frame1_bytes),"id":"c1","role":"tool","toolName":"Read","isError":false,"createdAt":"2026-01-01T00:00:00Z","parentToolCallId":"call-task","toolArgs":{"path":pasted},"hasContent":true,"hasThinking":false});
    let ref2 = json!({"type":"child_ref","v":1,"gen":1,"off":frame1_bytes.len(),"len":frame2_bytes.len(),"pay":sha256_hex(&frame2_bytes),"id":"c2","role":"assistant","isError":false,"createdAt":"2026-01-01T00:00:01Z","parentToolCallId":"call-task","hasContent":true,"hasThinking":false});
    let parent2 = json!({"type":"message","id":"p2","role":"assistant","createdAt":"2026-01-01T00:00:02Z","blocks":[{"type":"text","text":"answer"}]});
    let owner = [header, parent, ref1, ref2, parent2]
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    fs::write(sessions.join("s1.jsonl"), &owner).unwrap();
    fs::write(
        sessions.join("s1.snapshots.jsonl"),
        format!(
            "{}\n",
            json!({"type":"message","id":"snap","blocks":[{"ref":pasted}]})
        ),
    )
    .unwrap();
    pasted
}

/// Fresh-from-disk resolution of every owner line: child refs are resolved
/// against their pack generation with sha256 verification, exactly the
/// contract a full read must honor after a restart.
fn resolve_owner(owner: &Path, session_id: &str) -> Vec<Value> {
    let dir = owner.parent().unwrap();
    fs::read_to_string(owner)
        .unwrap()
        .lines()
        .map(|line| {
            let value: Value = serde_json::from_str(line).unwrap();
            if value["type"] != "child_ref" {
                return value;
            }
            let pack = dir.join(format!(
                "{session_id}.children.gen{}.pack",
                value["gen"].as_u64().unwrap()
            ));
            let bytes = fs::read(&pack).unwrap();
            let off = value["off"].as_u64().unwrap() as usize;
            let frame = &bytes[off..off + value["len"].as_u64().unwrap() as usize];
            assert_eq!(sha256_hex(frame), value["pay"].as_str().unwrap());
            serde_json::from_slice(frame).unwrap()
        })
        .collect()
}

#[test]
fn relocates_child_pack_with_coherent_refs_after_size_change() {
    let temporary = tempfile::tempdir().unwrap();
    // The destination root is shorter than the source root, so every remapped
    // frame shrinks and the second frame's offset must move.
    let source = temporary
        .path()
        .join("a-very-long-old-root-for-size-change");
    let destination = temporary.path().join("new");
    let pasted = child_pack_fixture(&source);
    copy_directory(&source, &destination);
    let original_owner = fs::read(source.join("sessions/s1.jsonl")).unwrap();
    let original_pack = fs::read(source.join("sessions/s1.children.gen1.pack")).unwrap();
    relocate(&source, &destination).unwrap();
    let moved = destination.join("scratch/chat/pasted/input.txt");
    let sessions = destination.join("sessions");
    assert!(!sessions.join("s1.children.gen1.pack").exists());
    assert!(sessions.join("s1.children.gen2.pack").exists());
    let resolved = resolve_owner(&sessions.join("s1.jsonl"), "s1");
    assert_eq!(resolved.len(), 5);
    assert_eq!(resolved[1]["blocks"][0]["ref"], json!(moved));
    assert_eq!(resolved[2]["id"], json!("c1"));
    assert_eq!(resolved[2]["blocks"][0]["args"]["path"], json!(moved));
    assert_eq!(
        resolved[2]["blocks"][0]["result"]["text"],
        json!("file body")
    );
    assert_eq!(resolved[3]["id"], json!("c2"));
    assert_eq!(resolved[3]["blocks"][0]["ref"], json!(moved));
    assert_eq!(resolved[4]["id"], json!("p2"));
    // Ref metadata stayed coherent against the repacked generation.
    let owner_lines: Vec<Value> = fs::read_to_string(sessions.join("s1.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let pack = fs::read(sessions.join("s1.children.gen2.pack")).unwrap();
    assert_eq!(owner_lines[2]["gen"], json!(2));
    assert_eq!(owner_lines[2]["toolArgs"]["path"], json!(moved));
    assert_eq!(owner_lines[3]["off"], owner_lines[2]["len"]);
    assert_eq!(
        pack.len() as u64,
        owner_lines[3]["off"].as_u64().unwrap() + owner_lines[3]["len"].as_u64().unwrap()
    );
    // The snapshots sidecar follows the same remap.
    let snapshot: Value = serde_json::from_str(
        fs::read_to_string(sessions.join("s1.snapshots.jsonl"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    assert_eq!(snapshot["blocks"][0]["ref"], json!(moved));
    // Source untouched; a retry is a no-op (no third generation).
    assert_eq!(
        fs::read(source.join("sessions/s1.jsonl")).unwrap(),
        original_owner
    );
    assert_eq!(
        fs::read(source.join("sessions/s1.children.gen1.pack")).unwrap(),
        original_pack
    );
    // Restart/full read through the real transcript reader resolves the
    // repacked child payloads at the moved root.
    let full = crate::transcripts::read_transcript_with_compactions(&destination, "s1").unwrap();
    assert_eq!(full.messages.len(), 4);
    let child1 = full.messages.iter().find(|m| m.id == "c1").unwrap();
    assert_eq!(child1.blocks[0]["args"]["path"], json!(moved));
    let child2 = full.messages.iter().find(|m| m.id == "c2").unwrap();
    assert_eq!(child2.blocks[0]["ref"], json!(moved));
    let _ = pasted;
    relocate(&source, &destination).unwrap();
    assert!(sessions.join("s1.children.gen2.pack").exists());
    assert!(!sessions.join("s1.children.gen3.pack").exists());
}

#[test]
fn corrupt_child_refs_fail_closed_without_publishing() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    child_pack_fixture(&source);
    copy_directory(&source, &destination);
    let sessions = destination.join("sessions");
    let owner_path = sessions.join("s1.jsonl");
    let mut owner = fs::read_to_string(&owner_path).unwrap();
    let start = owner.find("\"pay\":\"").unwrap() + "\"pay\":\"".len();
    let mut tampered = owner.clone();
    tampered.replace_range(
        start..start + 1,
        if &tampered[start..start + 1] == "0" {
            "1"
        } else {
            "0"
        },
    );
    fs::write(&owner_path, &tampered).unwrap();
    owner = tampered;
    let pack_before = fs::read(sessions.join("s1.children.gen1.pack")).unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(fs::read_to_string(&owner_path).unwrap(), owner);
    assert_eq!(
        fs::read(sessions.join("s1.children.gen1.pack")).unwrap(),
        pack_before
    );
    assert!(!sessions.join("s1.children.gen2.pack").exists());
    // A missing pack behind a live ref is likewise refused, owner untouched.
    fs::remove_file(sessions.join("s1.children.gen1.pack")).unwrap();
    let start = owner.find("\"pay\":\"").unwrap() + "\"pay\":\"".len();
    let mut restored = owner.clone();
    restored.replace_range(
        start..start + 1,
        if &restored[start..start + 1] == "0" {
            "1"
        } else {
            "0"
        },
    );
    fs::write(&owner_path, &restored).unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(fs::read_to_string(&owner_path).unwrap(), restored);
    assert!(!sessions.join("s1.children.gen2.pack").exists());
}

#[test]
fn pack_files_are_excluded_from_owner_scan() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    let pasted = source.join("scratch/chat/pasted/input.txt");
    let sessions = source.join("sessions");
    fs::create_dir_all(&sessions).unwrap();
    fs::write(
        sessions.join("plain.jsonl"),
        format!(
            "{}\n",
            json!({"type":"message","id":"m1","blocks":[{"ref":pasted}]})
        ),
    )
    .unwrap();
    // An owner-less pack whose bytes mention the old root: never served and
    // never treated as a transcript owner, so it stays byte-identical.
    let orphan = format!("{{\"type\":\"message\",\"ref\":\"{}\"}}", pasted.display());
    fs::write(sessions.join("orphan.children.gen7.pack"), &orphan).unwrap();
    copy_directory(&source, &destination);
    relocate(&source, &destination).unwrap();
    let moved = destination.join("scratch/chat/pasted/input.txt");
    let plain: Value = serde_json::from_str(
        fs::read_to_string(destination.join("sessions/plain.jsonl"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    assert_eq!(plain["blocks"][0]["ref"], json!(moved));
    assert_eq!(
        fs::read_to_string(destination.join("sessions/orphan.children.gen7.pack")).unwrap(),
        orphan
    );
    assert!(!destination
        .join("sessions/plain.children.gen1.pack")
        .exists());
}
