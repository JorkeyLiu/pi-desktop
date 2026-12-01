//! Reading one Markdown file into a definition and its legacy references.
//!
//! A scan adopts only regular `.md` files it lists itself: symlinks are
//! rejected (they could point outside the agents root), metadata and read
//! failures become diagnostics instead of dropping the file silently, and the
//! identity comes from the file name while frontmatter `name` is display text.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;

use crate::agent_capabilities::{
    capability_dir, file_timestamp, parse_front_matter, CapabilityLevel,
};

use super::document::{self, MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS};
use super::identity::{digest, hint, normalize_reference, reserved_stem};
use super::{
    PrimaryAgentDiagnostic, UserPrimaryAgentRecord, BUILTIN_PRIMARY_AGENT_ID,
    BUILTIN_PRIMARY_AGENT_PROMPT, MAX_PRIMARY_AGENT_BYTES, PRIMARY_AGENT_LEAF,
};

/// One parsed file plus the legacy references it can answer to.
#[derive(Clone)]
pub(super) struct ScannedAgent {
    pub(super) record: UserPrimaryAgentRecord,
    /// Id an earlier build would derive from the current display name.
    pub(super) legacy_alias: Option<String>,
    /// Ids Settings remembered for this exact document (see `aliases`).
    pub(super) stored_aliases: Vec<String>,
    /// Digest of the file bytes, so remembered ids only attach to the
    /// document they were recorded against.
    pub(super) digest: u64,
}

pub(super) fn parse_record(
    path: &Path,
    scope: &str,
    diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
) -> Option<ScannedAgent> {
    let display = path.to_string_lossy().to_string();
    let reject = |message: String, diagnostics: &mut Vec<PrimaryAgentDiagnostic>| {
        diagnostics.push(PrimaryAgentDiagnostic {
            path: display.clone(),
            scope: scope.to_string(),
            message,
        });
        None
    };
    // Symlinks (including ones that escape the agents directory) are never
    // followed: the scan only adopts regular files it lists itself.
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) => {
            return reject(
                format!("unreadable agent file metadata: {error}"),
                diagnostics,
            )
        }
    };
    if metadata.file_type().is_symlink() {
        return reject("symbolic links are not adopted".into(), diagnostics);
    }
    if metadata.len() > MAX_PRIMARY_AGENT_BYTES as u64 {
        return reject(
            "file exceeds the 32KB persona prompt bound".into(),
            diagnostics,
        );
    }
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) => return reject(format!("unreadable persona file: {error}"), diagnostics),
    };
    if raw.len() > MAX_PRIMARY_AGENT_BYTES {
        return reject(
            "file exceeds the 32KB persona prompt bound".into(),
            diagnostics,
        );
    }
    let (front, body) = parse_front_matter(&raw);
    let prompt = body.trim();
    if prompt.is_empty() {
        return reject("empty persona prompt".into(), diagnostics);
    }
    let stem = match path
        .file_stem()
        .and_then(|value| value.to_str())
        .map(str::trim)
    {
        Some(stem) if !stem.is_empty() => stem,
        _ => return reject("unusable file name for agent id".into(), diagnostics),
    };
    // The file name owns the identity. Frontmatter `name` is display text.
    let id = hint(stem);
    if reserved_stem(stem) {
        diagnostics.push(PrimaryAgentDiagnostic {
            path: display.clone(),
            scope: scope.to_string(),
            message: format!(
                "file name \"{stem}\" is a legacy session mode word that always means the builtin agent; this definition is listed as \"{id}\""
            ),
        });
    }
    // The two display fields are decoded by `document`, which owns the
    // quoting this writer emits; the shared parser's value is the fallback for
    // every file an earlier build or a user wrote by hand.
    let front_name = document::read_scalar(&raw, "name", front.get("name")).unwrap_or_default();
    let description =
        document::read_scalar(&raw, "description", front.get("description")).unwrap_or_default();
    // The id an earlier build would have derived from that display name.
    let legacy_alias = normalize_reference(&front_name);
    let legacy_alias = if legacy_alias.is_empty() || legacy_alias == id {
        None
    } else {
        Some(legacy_alias)
    };
    let name = document::clip(
        &document::single_line(if front_name.trim().is_empty() {
            stem
        } else {
            front_name.as_str()
        }),
        MAX_NAME_CHARS,
    );
    let name = if name.is_empty() { id.clone() } else { name };
    let description = document::clip(&document::single_line(&description), MAX_DESCRIPTION_CHARS);
    let updated_at = file_timestamp(path);
    Some(ScannedAgent {
        record: UserPrimaryAgentRecord {
            id,
            name,
            description,
            prompt: prompt.to_string(),
            scope: scope.to_string(),
            path: Some(display),
            aliases: Vec::new(),
            size_bytes: raw.len() as u64,
            created_at: updated_at.clone(),
            updated_at,
        },
        legacy_alias,
        stored_aliases: Vec::new(),
        digest: digest(&raw),
    })
}

pub(super) fn builtin_definition() -> UserPrimaryAgentRecord {
    let now = Utc::now().to_rfc3339();
    UserPrimaryAgentRecord {
        id: BUILTIN_PRIMARY_AGENT_ID.into(),
        name: "Agent".into(),
        description: "The default primary Agent persona.".into(),
        prompt: BUILTIN_PRIMARY_AGENT_PROMPT.into(),
        scope: "builtin".into(),
        path: None,
        aliases: Vec::new(),
        size_bytes: BUILTIN_PRIMARY_AGENT_PROMPT.len() as u64,
        created_at: now.clone(),
        updated_at: now,
    }
}

/// Best-effort project root for a file inside `<project>/.agents/agents/`.
pub(super) fn path_project(path: &Path) -> Option<&str> {
    let dot_agents = path.parent()?.parent()?;
    if dot_agents.file_name()?.to_str()? != ".agents" {
        return None;
    }
    dot_agents.parent()?.to_str()
}

pub(super) fn project_dir(project_path: Option<&str>) -> Option<PathBuf> {
    let path = project_path
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    capability_dir(CapabilityLevel::Project, Some(path), PRIMARY_AGENT_LEAF).ok()
}

/// The id an earlier build would derive from `name`, when it is a usable
/// reference and not the definition's own id.
pub(super) fn legacy_reference(name: &str, id: &str) -> Option<String> {
    let alias = normalize_reference(name);
    (alias != id && !alias.is_empty()).then_some(alias)
}
