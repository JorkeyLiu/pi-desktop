//! Reading one Markdown file into a definition.
//!
//! A scan adopts only regular `.md` files it lists itself: symlinks are
//! rejected (they could point outside the agents root), and every unreadable,
//! oversize, empty-prompt, or `id`-less document is simply not a primary Agent
//! definition and is skipped without a diagnostic. Identity comes from the
//! document's own `id` frontmatter field; the file name is arbitrary and
//! carries no meaning.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;

use crate::agent_capabilities::{
    capability_dir, file_timestamp, parse_front_matter, CapabilityLevel,
};

use super::document::{self, MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS};
use super::identity::normalize_stored;
use super::{
    UserPrimaryAgentRecord, BUILTIN_PRIMARY_AGENT_ID, BUILTIN_PRIMARY_AGENT_PROMPT,
    MAIN_PRIMARY_AGENT_ID, MAIN_PRIMARY_AGENT_PROMPT, MAX_PRIMARY_AGENT_BYTES, PRIMARY_AGENT_LEAF,
};

pub(super) fn parse_record(path: &Path, scope: &str) -> Option<UserPrimaryAgentRecord> {
    // Symlinks (including ones that escape the agents directory) are never
    // followed: the scan only adopts regular files it lists itself.
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || metadata.len() > MAX_PRIMARY_AGENT_BYTES as u64 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    if raw.len() > MAX_PRIMARY_AGENT_BYTES {
        return None;
    }
    let (front, body) = parse_front_matter(&raw);
    let prompt = body.trim();
    if prompt.is_empty() {
        return None;
    }
    // Identity is the document's own `id` field, read exactly. A document
    // without a usable `id` is not a primary Agent definition at all: no
    // display name, file name, slug, or hash is ever substituted.
    let id = document::read_scalar(&raw, "id", front.get("id"))
        .and_then(|value| normalize_stored(&value))?;
    // The two display fields are decoded by `document`, which owns the
    // quoting this writer emits; the shared parser's value is the fallback for
    // every hand-written file. A missing `name` stays missing.
    let name = document::read_scalar(&raw, "name", front.get("name"))
        .map(|value| document::clip(&document::single_line(&value), MAX_NAME_CHARS))
        .filter(|value| !value.is_empty());
    let description = document::read_scalar(&raw, "description", front.get("description"))
        .map(|value| document::clip(&document::single_line(&value), MAX_DESCRIPTION_CHARS))
        .unwrap_or_default();
    let updated_at = file_timestamp(path);
    let display = path.to_string_lossy().to_string();
    Some(UserPrimaryAgentRecord {
        id,
        name,
        description,
        prompt: prompt.to_string(),
        scope: scope.to_string(),
        project_path: if scope == "project" {
            path_project(path).map(str::to_string)
        } else {
            None
        },
        path: Some(display),
        // Activation lives in capability state, never in the document. A scan
        // only records the definition; the registry fills in `enabled` when it
        // answers a catalog or lookup request.
        enabled: true,
        enabled_source: None,
        global_enabled: None,
        size_bytes: raw.len() as u64,
        created_at: updated_at.clone(),
        updated_at,
    })
}

fn builtin_record(id: &str, name: &str, description: &str, prompt: &str) -> UserPrimaryAgentRecord {
    let now = Utc::now().to_rfc3339();
    UserPrimaryAgentRecord {
        id: id.into(),
        name: Some(name.into()),
        description: description.into(),
        prompt: prompt.into(),
        scope: "builtin".into(),
        project_path: None,
        path: None,
        // A builtin is always available; it has no file and no toggle, so no
        // state entry can switch it off. A user file shadows it by id.
        enabled: true,
        enabled_source: None,
        global_enabled: None,
        size_bytes: prompt.len() as u64,
        created_at: now.clone(),
        updated_at: now,
    }
}

pub(super) fn builtin_definition() -> UserPrimaryAgentRecord {
    builtin_record(
        BUILTIN_PRIMARY_AGENT_ID,
        "Default",
        "The default primary Agent persona.",
        BUILTIN_PRIMARY_AGENT_PROMPT,
    )
}

pub(super) fn main_builtin_definition() -> UserPrimaryAgentRecord {
    builtin_record(
        MAIN_PRIMARY_AGENT_ID,
        "Main",
        "Root coordinator: global judgment, delegates local coordination to Nexus and execution to leaf subagents.",
        MAIN_PRIMARY_AGENT_PROMPT,
    )
}

/// Every builtin seed row (default first, then main). User documents shadow
/// either by id through the catalog's normal slot replacement.
pub(super) fn builtin_definitions() -> Vec<UserPrimaryAgentRecord> {
    vec![builtin_definition(), main_builtin_definition()]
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
