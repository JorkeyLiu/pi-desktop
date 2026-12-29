//! Offline relocation of host-owned structured paths in a verified profile copy.
//! The source remains untouched. No schema migration, recovery, or sweep runs.

use crate::transcripts::{child_pack, MessageRecord};
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Component, Path, PathBuf};

#[cfg(test)]
mod tests;

pub fn run_cli() -> Result<bool> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.first().is_none_or(|arg| arg != "--relocate-data") {
        return Ok(false);
    }
    if args.len() != 3 {
        bail!("usage: pi-desktop-host-core --relocate-data <old-root> <copied-root>");
    }
    relocate(Path::new(&args[1]), Path::new(&args[2]))?;
    Ok(true)
}

struct Roots {
    source: PathBuf,
    canonical_source: PathBuf,
    destination: PathBuf,
}

impl Roots {
    fn remap(&self, text: &str) -> Option<String> {
        // A component boundary prevents matching `.pi-desktop-other`; reject
        // traversal spellings rather than converting them to privileged paths.
        let path = Path::new(text);
        if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
            return None;
        }
        let suffix = path
            .strip_prefix(&self.source)
            .or_else(|_| path.strip_prefix(&self.canonical_source))
            .ok()?;
        Some(self.destination.join(suffix).to_string_lossy().into_owned())
    }

    fn string(&self, value: &mut Value) -> bool {
        let Some(next) = value.as_str().and_then(|text| self.remap(text)) else {
            return false;
        };
        *value = Value::String(next);
        true
    }

    fn structured(&self, value: &mut Value) -> bool {
        match value {
            Value::Array(items) => items
                .iter_mut()
                .fold(false, |changed, item| self.structured(item) | changed),
            Value::Object(object) => {
                let mut changed = false;
                for (key, item) in object {
                    match key.as_str() {
                        "path" | "ref" | "filePath" | "scratchReportPath" | "workspacePath"
                        | "projectPath" | "primaryPath" | "cwd" | "scratchDir"
                        | "attachmentsDir" | "sourcePath" => changed |= self.string(item),
                        "detachedPaths" | "openProjectPaths" | "paths" => {
                            if let Value::Array(paths) = item {
                                for path in paths {
                                    changed |= self.string(path);
                                }
                            }
                        }
                        // Never rewrite narrative content, shell commands, source
                        // code, credentials, or arbitrary serialized user input.
                        "text" | "content" | "summary" | "command" | "code" | "prompt"
                        | "markdown" | "instructions" | "env" | "inlinePath" => {}
                        _ => changed |= self.structured(item),
                    }
                }
                changed
            }
            _ => false,
        }
    }
}

fn regular_file(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => Ok(true),
        Ok(_) => bail!("relocation metadata is not a regular file"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn regular_directory(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => Ok(true),
        Ok(_) => bail!("relocation metadata directory is not a regular directory"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn replace_file(path: &Path, write: impl FnOnce(&mut fs::File) -> Result<bool>) -> Result<()> {
    let temporary = path.with_extension(format!("relocate-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let permissions = fs::metadata(path)?.permissions();
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            options.mode(permissions.mode());
        }
        let mut output = options.open(&temporary)?;
        output.set_permissions(permissions)?;
        if write(&mut output)? {
            output.sync_all()?;
            drop(output);
            fs::rename(&temporary, path)?;
        } else {
            drop(output);
            fs::remove_file(&temporary)?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn rewrite_json(path: &Path, rewrite: impl FnOnce(&mut Value) -> bool) -> Result<()> {
    if !regular_file(path)? {
        return Ok(());
    }
    let mut value: Value =
        serde_json::from_slice(&fs::read(path)?).context("parse relocation metadata")?;
    replace_file(path, |output| {
        let changed = rewrite(&mut value);
        if changed {
            serde_json::to_writer(output, &value)?;
        }
        Ok(changed)
    })
}

fn rewrite_transcript(path: &Path, roots: &Roots) -> Result<()> {
    if !regular_file(path)? {
        return Ok(());
    }
    replace_file(path, |output| {
        let mut changed = false;
        let mut reader = BufReader::new(fs::File::open(path)?);
        let mut line = Vec::new();
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            let mut value: Value = match serde_json::from_slice(&line) {
                Ok(value) => value,
                // Transcript readers already tolerate a crash-torn final line.
                Err(_) if !line.ends_with(b"\n") => {
                    output.write_all(&line)?;
                    break;
                }
                Err(error) => return Err(error).context("parse relocation transcript"),
            };
            if roots.structured(&mut value) {
                serde_json::to_writer(&mut *output, &value)?;
                if line.ends_with(b"\n") {
                    output.write_all(b"\n")?;
                }
                changed = true;
            } else {
                output.write_all(&line)?;
            }
        }
        Ok(changed)
    })
}

// Field order is significant: CapabilityState uses the serialized object as
// its lookup key rather than comparing parsed identities.
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct CapabilityIdentity {
    kind: String,
    level: String,
    id: String,
    #[serde(default)]
    project_path: Option<String>,
}

fn rewrite_capability_state(path: &Path, roots: &Roots) -> Result<()> {
    if !regular_file(path)? {
        return Ok(());
    }
    let mut value: Value =
        serde_json::from_slice(&fs::read(path)?).context("parse relocation capability metadata")?;
    let Some(values) = value.get_mut("values").and_then(Value::as_object_mut) else {
        bail!("invalid relocation capability metadata");
    };
    let mut next = serde_json::Map::new();
    let mut changed = false;
    for (key, enabled) in values.iter() {
        // CapabilityState serializes its project identity inside a JSON key.
        // Global identities and unknown historical keys remain unchanged.
        let next_key = if let Ok(mut identity) = serde_json::from_str::<CapabilityIdentity>(key) {
            if let Some(project) = identity
                .project_path
                .as_deref()
                .and_then(|path| roots.remap(path))
            {
                identity.project_path = Some(project);
                changed = true;
                serde_json::to_string(&identity)?
            } else {
                key.clone()
            }
        } else {
            key.clone()
        };
        if next.insert(next_key, enabled.clone()).is_some() {
            bail!("relocated capability identity conflicts with an existing identity");
        }
    }
    if changed {
        *values = next;
        replace_file(path, |output| {
            serde_json::to_writer(output, &value)?;
            Ok(true)
        })?;
    }
    Ok(())
}

/// `<id>.children.gen<N>.pack` -> (id, Some(N)); legacy `<id>.children.pack`
/// -> (id, None). Pack files are owner-scoped payload stores, never owners.
fn pack_file_id(file_name: &str) -> Option<(&str, Option<u64>)> {
    let stem = file_name.strip_suffix(".pack")?;
    if let Some(id) = stem.strip_suffix(".children") {
        return Some((id, None));
    }
    let (id, generation) = stem.rsplit_once(".children.gen")?;
    let generation: u64 = generation.parse().ok()?;
    Some((id, Some(generation)))
}

fn contains_child_ref(path: &Path) -> Result<bool> {
    if !regular_file(path)? {
        return Ok(false);
    }
    let bytes = fs::read(path)?;
    Ok(bytes
        .windows(b"\"child_ref\"".len())
        .any(|window| window == b"\"child_ref\""))
}

fn tagged_value(tag: &str, mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.insert("type".into(), Value::String(tag.into()));
    }
    value
}

/// Rewrite one schema-2 owner transcript plus its detached child packs through
/// the shared pack primitives in `transcripts::child_pack`, the single
/// authority for ref parsing, frame resolution and verification, ref
/// construction, generation choice, and publish ordering (pack rename, dir
/// sync, owner swap, dir sync, superseded-gen removal, layout invalidate).
/// The full transcript rewrite funnel is deliberately not used: it emits all
/// messages before all compactions, which would rearrange inline lines that
/// relocation must preserve in place. Lines keep their physical order and
/// unchanged lines stay byte-verbatim. Any corrupt ref fails the whole
/// relocation before anything is published. When nothing remaps, the temp
/// pair is discarded and nothing is written.
fn rewrite_pack_session(owner: &Path, session_id: &str, roots: &Roots) -> Result<()> {
    if !regular_file(owner)? {
        return Ok(());
    }
    let data_dir = &roots.destination;
    let _guard = child_pack::session_write_lock(data_dir, session_id);
    let generation = child_pack::rewrite_gen(data_dir, session_id);
    let pack_tmp = child_pack::rewrite_pack_tmp(data_dir, session_id, generation)?;
    let owner_tmp = owner.with_extension("jsonl.tmp");
    let mut pack_reader = child_pack::PackReader::new(data_dir, session_id);
    let rewritten = (|| {
        let mut pack_writer = BufWriter::new(fs::File::create(&pack_tmp)?);
        let mut owner_writer = BufWriter::new(fs::File::create(&owner_tmp)?);
        let mut input = BufReader::new(fs::File::open(owner)?);
        let mut changed = false;
        let mut saw_ref = false;
        let mut pack_off: u64 = 0;
        let mut line: Vec<u8> = Vec::new();
        loop {
            line.clear();
            if input.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            let has_newline = line.ends_with(b"\n");
            let body = if has_newline {
                &line[..line.len() - 1]
            } else {
                &line
            };
            let mut value: Value = match serde_json::from_slice(body) {
                Ok(value) => value,
                Err(_) if !has_newline => {
                    owner_writer.write_all(&line)?;
                    continue;
                }
                Err(error) => return Err(error).context("parse relocation transcript"),
            };
            if value.get("type").and_then(Value::as_str) != Some("child_ref") {
                if roots.structured(&mut value) {
                    changed = true;
                    serde_json::to_writer(&mut owner_writer, &value)?;
                    if has_newline {
                        owner_writer.write_all(b"\n")?;
                    }
                } else {
                    owner_writer.write_all(&line)?;
                }
                continue;
            }
            saw_ref = true;
            let line_text =
                std::str::from_utf8(body).context("relocation child_ref line is not UTF-8")?;
            let reference = child_pack::parse_ref_line(line_text)?;
            let meta = reference.meta_index();
            let record = pack_reader.read_record(&meta, &reference.id)?;
            let mut original_frame: Value =
                serde_json::from_str(&pack_reader.read_frame_bytes(&meta)?)
                    .context("parse relocation child frame")?;
            if let Some(object) = original_frame.as_object_mut() {
                object.remove(child_pack::HINT_BIND_KEY);
            }
            let mut frame_value = tagged_value("message", serde_json::to_value(&record)?);
            let structured_changed = roots.structured(&mut frame_value);
            let remapped: MessageRecord = serde_json::from_value(frame_value.clone())?;
            child_pack::refuse_shell(&remapped)?;
            if structured_changed || frame_value != original_frame {
                changed = true;
            }
            let child_pack::PreparedPackFrame { frame, hint } =
                child_pack::prepare_frame_value(&remapped, &mut frame_value)?;
            pack_writer.write_all(frame.as_bytes())?;
            let rebuilt = child_pack::build_ref(
                &remapped,
                generation,
                pack_off,
                frame.len() as u64,
                &child_pack::sha256_hex(frame.as_bytes()),
                hint,
            );
            pack_off = pack_off
                .checked_add(frame.len() as u64)
                .ok_or_else(|| anyhow::anyhow!("relocation pack offset overflow"))?;
            let ref_value = tagged_value("child_ref", serde_json::to_value(&rebuilt)?);
            // Compare ignoring gen: the rebuilt ref always carries the next
            // generation, which alone must not count as a change on retry.
            let mut rebuilt_cmp = ref_value.clone();
            let mut original_cmp = value.clone();
            if let Some(object) = rebuilt_cmp.as_object_mut() {
                object.remove("gen");
            }
            if let Some(object) = original_cmp.as_object_mut() {
                object.remove("gen");
            }
            if rebuilt_cmp != original_cmp {
                changed = true;
            }
            serde_json::to_writer(&mut owner_writer, &ref_value)?;
            if has_newline {
                owner_writer.write_all(b"\n")?;
            }
        }
        pack_writer.flush()?;
        pack_writer.get_ref().sync_data()?;
        owner_writer.flush()?;
        owner_writer.get_ref().sync_data()?;
        Ok((changed, saw_ref))
    })();
    let (changed, saw_ref) = match rewritten {
        Ok(done) => done,
        Err(error) => {
            let _ = fs::remove_file(&pack_tmp);
            let _ = fs::remove_file(&owner_tmp);
            return Err(error);
        }
    };
    if !changed {
        let _ = fs::remove_file(&pack_tmp);
        let _ = fs::remove_file(&owner_tmp);
        return Ok(());
    }
    if saw_ref {
        child_pack::publish_rewrite(
            data_dir, session_id, generation, true, &pack_tmp, &owner_tmp, false,
        )?;
    } else {
        let _ = fs::remove_file(&pack_tmp);
        fs::rename(&owner_tmp, owner)?;
    }
    Ok(())
}

/// Called only after every writer has exited and the complete copy was verified.
/// Failure leaves an unpublished destination; the bootstrap keeps the old root.
pub fn relocate(source: &Path, destination: &Path) -> Result<()> {
    if !source.is_absolute() || !destination.is_absolute() {
        bail!("relocation roots must be absolute");
    }
    if !regular_directory(source)? || !regular_directory(destination)? {
        bail!("relocation roots must exist");
    }
    let canonical_source = source.canonicalize()?;
    let canonical_destination = destination.canonicalize()?;
    if canonical_source.starts_with(&canonical_destination)
        || canonical_destination.starts_with(&canonical_source)
    {
        bail!("relocation roots must be disjoint");
    }
    let roots = Roots {
        source: source.to_path_buf(),
        canonical_source,
        destination: destination.to_path_buf(),
    };
    let sessions = roots.destination.join("sessions");
    if regular_directory(&sessions)? {
        // Snapshot the listing before writing anything: child packs are
        // excluded from the owner scan, and packs published during this
        // relocation must not be revisited.
        let mut packs: Vec<(String, Option<u64>, PathBuf)> = Vec::new();
        let mut owners: Vec<PathBuf> = Vec::new();
        let mut sidecars: Vec<PathBuf> = Vec::new();
        let mut inflights: Vec<PathBuf> = Vec::new();
        for entry in fs::read_dir(&sessions)? {
            let path = entry?.path();
            let Some(file_name) = path
                .file_name()
                .and_then(|name| name.to_str())
                .map(str::to_owned)
            else {
                continue;
            };
            if let Some((id, generation)) = pack_file_id(&file_name) {
                packs.push((id.to_owned(), generation, path));
            } else if file_name.ends_with(".inflight.json") {
                inflights.push(path);
            } else if file_name.ends_with(".revisions.jsonl")
                || file_name.ends_with(".snapshots.jsonl")
            {
                sidecars.push(path);
            } else if file_name.ends_with(".jsonl") {
                owners.push(path);
            }
        }
        for owner in &owners {
            let session_id = owner
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_suffix(".jsonl"))
                .unwrap_or_default()
                .to_owned();
            let session_packs: Vec<(&str, Option<u64>, &Path)> = packs
                .iter()
                .filter(|(id, _, _)| id == &session_id)
                .map(|(id, generation, path)| (id.as_str(), *generation, path.as_path()))
                .collect();
            if !session_packs.is_empty() || contains_child_ref(owner)? {
                rewrite_pack_session(owner, &session_id, &roots)?;
            } else {
                rewrite_transcript(owner, &roots)?;
            }
        }
        for sidecar in &sidecars {
            rewrite_transcript(sidecar, &roots)?;
        }
        for inflight in &inflights {
            rewrite_json(inflight, |value| roots.structured(value))?;
        }
    }
    rewrite_json(
        &roots.destination.join("session-message-outbox.json"),
        |value| roots.structured(value),
    )?;
    let capabilities = roots.destination.join("agent-capabilities");
    if regular_directory(&capabilities)? {
        for name in ["mcp", "skills", "subagents", "subagent-builtins"] {
            rewrite_capability_state(&capabilities.join(format!("{name}.json")), &roots)?;
        }
    }
    let plugins = roots.destination.join("plugins");
    if regular_directory(&plugins)? {
        rewrite_json(&plugins.join("registry.json"), |value| {
            let mut changed = false;
            if let Some(entries) = value.as_array_mut() {
                for entry in entries {
                    if matches!(
                        entry.get("source").and_then(Value::as_str),
                        Some("installed" | "marketplace")
                    ) {
                        if let Some(path) = entry.get_mut("path") {
                            changed |= roots.string(path);
                        }
                    }
                }
            }
            changed
        })?;
    }
    relocate_database(&roots)?;
    Ok(())
}

fn column_exists(connection: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement.query_map([], |row| row.get::<_, String>(1))?;
    for name in names {
        if name? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn relocate_database(roots: &Roots) -> Result<()> {
    let path = roots.destination.join("pi.sqlite");
    if !regular_file(&path)? {
        return Ok(());
    }
    for extension in ["pi.sqlite-wal", "pi.sqlite-shm"] {
        regular_file(&roots.destination.join(extension))?;
    }
    let mut connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    let transaction = connection.transaction()?;
    for (table, column, json) in [
        ("projects", "path", false),
        ("artifacts", "path", false),
        ("turn_queue", "attachments_json", true),
        ("scheduled_tasks", "config_json", true),
        // Isolated-session worktrees live under the data directory (ADR 0329);
        // host-core repairs git's back-links on the next start.
        ("worktrees", "path", false),
    ] {
        if !column_exists(&transaction, table, column)? {
            continue;
        }
        let rows = {
            let mut statement = transaction.prepare(&format!(
                "SELECT DISTINCT {column} FROM {table} WHERE {column} IS NOT NULL"
            ))?;
            let rows = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for text in rows {
            let next = if json {
                let mut value: Value =
                    serde_json::from_str(&text).context("parse relocation database metadata")?;
                roots.structured(&mut value).then(|| value.to_string())
            } else {
                roots.remap(&text)
            };
            if let Some(next) = next {
                transaction.execute(
                    &format!("UPDATE {table} SET {column} = ?1 WHERE {column} = ?2"),
                    params![next, text],
                )?;
            }
        }
    }
    if column_exists(&transaction, "kv", "value_json")? {
        let rows = {
            let mut statement = transaction.prepare("SELECT ns, key, value_json FROM kv WHERE ns IN ('app','ui','projectGroups','projectMemory','projectInstructions')")?;
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (namespace, key, text) in rows {
            let next_key = if matches!(namespace.as_str(), "projectMemory" | "projectInstructions")
            {
                roots.remap(&key).unwrap_or_else(|| key.clone())
            } else {
                key.clone()
            };
            let mut value: Value =
                serde_json::from_str(&text).context("parse relocation settings metadata")?;
            let changed = if namespace == "app" && key == "currentProjectId" {
                roots.string(&mut value)
            } else if matches!(namespace.as_str(), "app" | "ui" | "projectGroups") {
                roots.structured(&mut value)
            } else {
                false
            };
            if changed || next_key != key {
                transaction.execute(
                    "UPDATE kv SET key = ?1, value_json = ?2 WHERE ns = ?3 AND key = ?4",
                    params![next_key, value.to_string(), namespace, key],
                )?;
            }
        }
    }
    transaction.commit()?;
    let (busy, _, _): (i64, i64, i64) =
        connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
    if busy != 0 {
        bail!("relocated database checkpoint is busy");
    }
    Ok(())
}
