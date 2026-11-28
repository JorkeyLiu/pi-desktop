//! Prompt-only primary Agent definitions backed by user Markdown files.
//!
//! A primary Agent is a user-owned persona prompt: definition fields are only
//! `id`, `name`, `description`, `prompt`, and `scope` — no tools, model,
//! permission, or thinking configuration. Files live at
//! `~/.agents/agents/*.md` (global) and `<project>/.agents/agents/*.md`
//! (project). The Markdown body is the complete persona prompt; frontmatter
//! `name` is optional (filename fallback) and `description` is optional.
//!
//! Precedence is project > global > builtin. The builtin default id is
//! `agent`. Invalid files produce diagnostics and do not fail the catalog
//! (or the session launch that reads it).

use crate::agent_capabilities::{
    capability_dir, file_timestamp, parse_front_matter, slugify, sorted_files, valid_capability_id,
    CapabilityLevel,
};
use anyhow::{bail, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;

pub const BUILTIN_PRIMARY_AGENT_ID: &str = "agent";
const MAX_USER_PRIMARY_AGENTS: usize = 64;
pub const MAX_PRIMARY_AGENT_BYTES: usize = 32 * 1024;
const MAX_ID_CHARS: usize = 64;
const MAX_NAME_CHARS: usize = 80;
const MAX_DESCRIPTION_CHARS: usize = 400;
const PRIMARY_AGENT_LEAF: &str = "agents";

/// Builtin default persona. Mirrors `DEFAULT_RUNTIME_SYSTEM_PROMPT` in
/// `packages/agent-runtime/src/mode-prompts.ts`; the canonical text lives
/// there, and this copy lets the host resolve a launch prompt without a TS
/// call.
pub const BUILTIN_PRIMARY_AGENT_PROMPT: &str =
    "You are PI-Desktop, a coding agent. Answer in the user's language. Be concise, direct, and actionable.";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserPrimaryAgentRecord {
    pub id: String,
    pub name: String,
    pub description: String,
    /// Complete persona prompt: the Markdown body of the user file.
    pub prompt: String,
    /// One of `builtin`, `global`, or `project`.
    pub scope: String,
    /// Absolute file path for file-backed definitions; absent for builtin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default)]
    pub size_bytes: u64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryAgentDiagnostic {
    pub path: String,
    pub scope: String,
    pub message: String,
}

/// Create/update payload. `scope` selects the file location for create
/// (`global` default, or `project` with `projectPath`); update keeps the
/// stored scope unless both are given. File paths are always derived —
/// callers never supply one.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserPrimaryAgentInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    #[serde(alias = "body")]
    pub prompt: Option<String>,
    pub scope: Option<String>,
    #[serde(alias = "projectPath")]
    pub project_path: Option<String>,
}

pub struct UserPrimaryAgentRegistry;

fn clip(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

fn normalize_id(value: &str) -> String {
    let slug = slugify(value, MAX_ID_CHARS);
    if valid_capability_id(&slug, MAX_ID_CHARS) {
        slug
    } else {
        String::new()
    }
}

fn parse_record(
    path: &std::path::Path,
    scope: &str,
    diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
) -> Option<UserPrimaryAgentRecord> {
    let display = path.to_string_lossy().to_string();
    let reject = |message: &str, diagnostics: &mut Vec<PrimaryAgentDiagnostic>| {
        diagnostics.push(PrimaryAgentDiagnostic {
            path: display.clone(),
            scope: scope.to_string(),
            message: message.to_string(),
        });
        None
    };
    // Symlinks (including ones that escape the agents directory) are never
    // followed: the scan only adopts regular files it lists itself.
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() {
        return reject("symbolic links are not adopted", diagnostics);
    }
    if metadata.len() > MAX_PRIMARY_AGENT_BYTES as u64 {
        return reject("file exceeds the 32KB persona prompt bound", diagnostics);
    }
    let raw = fs::read_to_string(path).ok()?;
    if raw.len() > MAX_PRIMARY_AGENT_BYTES {
        return reject("file exceeds the 32KB persona prompt bound", diagnostics);
    }
    let (front, body) = parse_front_matter(&raw);
    let prompt = body.trim();
    if prompt.is_empty() {
        return reject("empty persona prompt", diagnostics);
    }
    let stem = path.file_stem()?.to_str().unwrap_or_default();
    let front_name = front.get("name").map(String::as_str).unwrap_or_default();
    let mut id = normalize_id(front_name);
    if id.is_empty() {
        id = normalize_id(stem);
    }
    if id.is_empty() {
        return reject("unusable file name for agent id", diagnostics);
    }
    let fallback = stem;
    let updated_at = file_timestamp(path);
    Some(UserPrimaryAgentRecord {
        name: {
            let name = clip(
                if front_name.trim().is_empty() {
                    fallback
                } else {
                    front_name
                },
                MAX_NAME_CHARS,
            );
            if name.is_empty() {
                id.clone()
            } else {
                name
            }
        },
        description: clip(
            front
                .get("description")
                .map(String::as_str)
                .unwrap_or_default(),
            MAX_DESCRIPTION_CHARS,
        ),
        prompt: prompt.to_string(),
        scope: scope.to_string(),
        path: Some(display),
        size_bytes: raw.len() as u64,
        created_at: updated_at.clone(),
        updated_at,
        id,
    })
}

fn render_document(name: &str, description: &str, prompt: &str) -> String {
    let mut output = String::from("---\n");
    output.push_str(&format!("name: {name}\n"));
    if !description.trim().is_empty() {
        output.push_str(&format!(
            "description: {}\n",
            description.replace('\n', " ")
        ));
    }
    output.push_str("---\n\n");
    output.push_str(prompt.trim());
    output.push('\n');
    output
}

fn builtin_definition() -> UserPrimaryAgentRecord {
    let now = Utc::now().to_rfc3339();
    UserPrimaryAgentRecord {
        id: BUILTIN_PRIMARY_AGENT_ID.into(),
        name: "Agent".into(),
        description: "The default primary Agent persona.".into(),
        prompt: BUILTIN_PRIMARY_AGENT_PROMPT.into(),
        scope: "builtin".into(),
        path: None,
        size_bytes: BUILTIN_PRIMARY_AGENT_PROMPT.len() as u64,
        created_at: now.clone(),
        updated_at: now,
    }
}

/// Best-effort project root for a file inside `<project>/.agents/agents/`.
fn path_project(path: &std::path::Path) -> Option<&str> {
    let dot_agents = path.parent()?.parent()?;
    if dot_agents.file_name()?.to_str()? != ".agents" {
        return None;
    }
    dot_agents.parent()?.to_str()
}

fn project_dir(project_path: Option<&str>) -> Option<std::path::PathBuf> {
    let path = project_path
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    capability_dir(CapabilityLevel::Project, Some(path), PRIMARY_AGENT_LEAF).ok()
}

impl UserPrimaryAgentRegistry {
    pub fn new() -> Self {
        Self
    }

    fn scan_level(
        &self,
        level: CapabilityLevel,
        project_path: Option<&str>,
        scope: &str,
        diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
    ) -> Vec<UserPrimaryAgentRecord> {
        let dir = match level {
            CapabilityLevel::Global => {
                capability_dir(CapabilityLevel::Global, None, PRIMARY_AGENT_LEAF).ok()
            }
            CapabilityLevel::Project => project_dir(project_path),
        };
        let Some(dir) = dir else {
            return Vec::new();
        };
        let mut records = Vec::new();
        let mut seen = HashSet::new();
        for path in sorted_files(&dir, "md") {
            let Some(record) = parse_record(&path, scope, diagnostics) else {
                continue;
            };
            if seen.insert(record.id.clone()) {
                records.push(record);
            }
        }
        records
    }

    fn merged(
        &self,
        project_path: Option<&str>,
        diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
    ) -> Vec<UserPrimaryAgentRecord> {
        // Project shadows global by id; user files shadow the builtin by id.
        let mut merged: std::collections::BTreeMap<String, UserPrimaryAgentRecord> =
            std::collections::BTreeMap::new();
        for record in self.scan_level(CapabilityLevel::Global, None, "global", diagnostics) {
            merged.insert(record.id.clone(), record);
        }
        for record in self.scan_level(
            CapabilityLevel::Project,
            project_path,
            "project",
            diagnostics,
        ) {
            merged.insert(record.id.clone(), record);
        }
        let mut records: Vec<_> = merged.into_values().collect();
        records.sort_by(|a, b| a.id.cmp(&b.id));
        records
    }

    /// Resolved definitions: builtin plus user files, project shadowing
    /// global, user shadowing the builtin by id. Sorted by id.
    pub fn list(&self, project_path: Option<&str>) -> Result<Vec<UserPrimaryAgentRecord>> {
        let mut diagnostics = Vec::new();
        let mut agents = vec![builtin_definition()];
        for record in self.merged(project_path, &mut diagnostics) {
            if let Some(slot) = agents.iter_mut().find(|agent| agent.id == record.id) {
                *slot = record;
            } else {
                agents.push(record);
            }
        }
        agents.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(agents)
    }

    /// `list` plus the per-file diagnostics collected along the way.
    pub fn catalog(
        &self,
        project_path: Option<&str>,
    ) -> Result<(Vec<UserPrimaryAgentRecord>, Vec<PrimaryAgentDiagnostic>)> {
        let mut diagnostics = Vec::new();
        let mut agents = vec![builtin_definition()];
        for record in self.merged(project_path, &mut diagnostics) {
            if let Some(slot) = agents.iter_mut().find(|agent| agent.id == record.id) {
                *slot = record;
            } else {
                agents.push(record);
            }
        }
        agents.sort_by(|a, b| a.id.cmp(&b.id));
        Ok((agents, diagnostics))
    }

    /// Persona prompt for a session launch. Unknown ids fall back to the
    /// builtin, so an invalid file never fails the launch. Used by the
    /// launch path; kept alongside the catalog for that integration.
    #[allow(dead_code)]
    pub fn resolve_prompt(
        &self,
        agent_id: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<String> {
        let wanted = agent_id
            .map(str::trim)
            .map(str::to_lowercase)
            .filter(|value| !value.is_empty());
        let agents = self.list(project_path)?;
        let builtin = BUILTIN_PRIMARY_AGENT_PROMPT.to_string();
        let Some(wanted) = wanted else {
            return Ok(builtin);
        };
        Ok(agents
            .iter()
            .find(|agent| agent.id == wanted)
            .map(|agent| agent.prompt.clone())
            .unwrap_or(builtin))
    }

    fn target_dir(input: &UserPrimaryAgentInput) -> Result<(CapabilityLevel, Option<String>)> {
        match input.scope.as_deref().map(str::trim) {
            Some("project") => {
                let project = input
                    .project_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        anyhow::anyhow!("PRIMARY_AGENT_INVALID: project scope needs projectPath")
                    })?;
                Ok((CapabilityLevel::Project, Some(project.to_string())))
            }
            _ => Ok((CapabilityLevel::Global, None)),
        }
    }

    fn find(&self, id: &str, project_path: Option<&str>) -> Result<Option<UserPrimaryAgentRecord>> {
        // Project resolution wins: a shadowed global file stays untouched.
        if let Some(project) = project_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let mut diagnostics = Vec::new();
            if let Some(record) = self
                .scan_level(
                    CapabilityLevel::Project,
                    Some(project),
                    "project",
                    &mut diagnostics,
                )
                .into_iter()
                .find(|record| record.id == id)
            {
                return Ok(Some(record));
            }
        }
        let mut diagnostics = Vec::new();
        Ok(self
            .scan_level(CapabilityLevel::Global, None, "global", &mut diagnostics)
            .into_iter()
            .find(|record| record.id == id))
    }

    pub fn create(&self, input: UserPrimaryAgentInput) -> Result<UserPrimaryAgentRecord> {
        let (level, project) = Self::target_dir(&input)?;
        let raw_id = input
            .id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .or(input.name.as_deref())
            .unwrap_or_default();
        let id = normalize_id(raw_id);
        if id.is_empty() {
            bail!("PRIMARY_AGENT_INVALID: a usable id or name is required");
        }
        let project_ref = project.as_deref();
        if self
            .merged(project_ref, &mut Vec::new())
            .iter()
            .any(|record| record.id == id)
            && self.find(&id, project_ref)?.is_some()
        {
            bail!("PRIMARY_AGENT_INVALID: a primary agent named \"{id}\" already exists");
        }
        if self.merged(project_ref, &mut Vec::new()).len() >= MAX_USER_PRIMARY_AGENTS {
            bail!("PRIMARY_AGENT_INVALID: at most {MAX_USER_PRIMARY_AGENTS} primary agents");
        }
        let prompt = input.prompt.as_deref().map(str::trim).unwrap_or_default();
        if prompt.is_empty() {
            bail!("PRIMARY_AGENT_INVALID: prompt is required");
        }
        let name = clip(
            input
                .name
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or(&id),
            MAX_NAME_CHARS,
        );
        let description = clip(
            input.description.as_deref().unwrap_or_default(),
            MAX_DESCRIPTION_CHARS,
        );
        let dir = match level {
            CapabilityLevel::Global => {
                capability_dir(CapabilityLevel::Global, None, PRIMARY_AGENT_LEAF)?
            }
            CapabilityLevel::Project => project_dir(project_ref)
                .ok_or_else(|| anyhow::anyhow!("PRIMARY_AGENT_INVALID: projectPath is required"))?,
        };
        fs::create_dir_all(&dir)?;
        let document = render_document(&name, &description, prompt);
        if document.len() > MAX_PRIMARY_AGENT_BYTES {
            bail!("PRIMARY_AGENT_INVALID: document exceeds {MAX_PRIMARY_AGENT_BYTES} bytes");
        }
        let path = dir.join(format!("{id}.md"));
        fs::write(&path, &document).with_context(|| format!("write {}", path.display()))?;
        self.find(&id, project_ref)?
            .ok_or_else(|| anyhow::anyhow!("PRIMARY_AGENT_INVALID: created agent was not found"))
    }

    pub fn update(
        &self,
        id: &str,
        input: UserPrimaryAgentInput,
    ) -> Result<Option<UserPrimaryAgentRecord>> {
        let id = normalize_id(id);
        if id.is_empty() {
            bail!("PRIMARY_AGENT_INVALID: id is required");
        }
        // An explicit scope selects the file; otherwise the resolved (project
        // first) record decides.
        let scope_hint = input.scope.as_deref().map(str::trim);
        let project_hint = input
            .project_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let current = if scope_hint.is_some() || project_hint.is_some() {
            let (level, project) = Self::target_dir(&input)?;
            let mut diagnostics = Vec::new();
            let project_ref = project.as_deref();
            self.scan_level(
                level,
                project_ref,
                if project_ref.is_some() {
                    "project"
                } else {
                    "global"
                },
                &mut diagnostics,
            )
            .into_iter()
            .find(|record| record.id == id)
        } else {
            self.find(&id, None)?
        };
        let Some(current) = current else {
            return Ok(None);
        };
        let next_id = input
            .id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(normalize_id)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| current.id.clone());
        if next_id != current.id && self.find(&next_id, project_hint)?.is_some() {
            bail!("PRIMARY_AGENT_INVALID: a primary agent named \"{next_id}\" already exists");
        }
        let name = input
            .name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|value| clip(value, MAX_NAME_CHARS))
            .unwrap_or_else(|| current.name.clone());
        let description = input
            .description
            .as_deref()
            .map(|value| clip(value, MAX_DESCRIPTION_CHARS))
            .unwrap_or_else(|| current.description.clone());
        let prompt = input
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| current.prompt.clone());
        let document = render_document(&name, &description, &prompt);
        if document.len() > MAX_PRIMARY_AGENT_BYTES {
            bail!("PRIMARY_AGENT_INVALID: document exceeds {MAX_PRIMARY_AGENT_BYTES} bytes");
        }
        let current_path = std::path::PathBuf::from(&current.path.clone().unwrap_or_default());
        let dir = current_path
            .parent()
            .ok_or_else(|| anyhow::anyhow!("PRIMARY_AGENT_INVALID: stored path has no parent"))?;
        let next_path = dir.join(format!("{next_id}.md"));
        fs::write(&next_path, &document)?;
        if next_path != current_path {
            fs::remove_file(&current_path).ok();
        }
        // Re-read from the level just written: the same id may also exist
        // shadowed at the other level, and the stored scope decides.
        let mut diagnostics = Vec::new();
        let (level, scope_name) = match current.scope.as_str() {
            "project" => (CapabilityLevel::Project, "project"),
            _ => (CapabilityLevel::Global, "global"),
        };
        let project_ref = if current.scope == "project" {
            project_hint.or_else(|| path_project(&current_path))
        } else {
            None
        };
        Ok(self
            .scan_level(level, project_ref, scope_name, &mut diagnostics)
            .into_iter()
            .find(|record| record.id == next_id))
    }

    pub fn read(
        &self,
        id: &str,
        project_path: Option<&str>,
    ) -> Result<Option<(UserPrimaryAgentRecord, String)>> {
        let id = normalize_id(id);
        Ok(self
            .find(&id, project_path)?
            .map(|record| (record.prompt.clone(), record))
            .map(|(prompt, record)| (record, prompt)))
    }

    pub fn remove(
        &self,
        id: &str,
        scope: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<bool> {
        let id = normalize_id(id);
        if id.is_empty() {
            return Ok(false);
        }
        let current = match scope.map(str::trim) {
            Some("project") => {
                let mut diagnostics = Vec::new();
                self.scan_level(
                    CapabilityLevel::Project,
                    project_path,
                    "project",
                    &mut diagnostics,
                )
                .into_iter()
                .find(|record| record.id == id)
            }
            Some("global") => {
                let mut diagnostics = Vec::new();
                self.scan_level(CapabilityLevel::Global, None, "global", &mut diagnostics)
                    .into_iter()
                    .find(|record| record.id == id)
            }
            _ => self.find(&id, project_path)?,
        };
        let Some(record) = current else {
            return Ok(false);
        };
        if record.scope == "builtin" || record.path.is_none() {
            return Ok(false);
        }
        fs::remove_file(record.path.unwrap_or_default()).ok();
        Ok(true)
    }
}

impl Default for UserPrimaryAgentRegistry {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_capabilities::test_support::with_global_agents;
    use tempfile::tempdir;

    fn write(dir: &std::path::Path, name: &str, content: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(name), content).unwrap();
    }

    #[test]
    fn builtin_is_the_only_seed() {
        let registry = UserPrimaryAgentRegistry::new();
        let agents = with_global_agents(tempdir().unwrap().path(), || registry.list(None).unwrap());
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "agent");
        assert_eq!(agents[0].scope, "builtin");
        assert_eq!(agents[0].prompt, BUILTIN_PRIMARY_AGENT_PROMPT);
    }

    #[test]
    fn user_file_shadows_builtin_by_id() {
        let global = tempdir().unwrap();
        let dir = global.path().join("agents");
        write(
            &dir,
            "agent.md",
            "---\ndescription: Mine\n---\n\nCustom persona.\n",
        );
        let registry = UserPrimaryAgentRegistry::new();
        let agents = with_global_agents(global.path(), || registry.list(None).unwrap());
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].scope, "global");
        assert_eq!(agents[0].prompt, "Custom persona.");
    }

    #[test]
    fn project_shadows_global() {
        let global = tempdir().unwrap();
        let project = tempdir().unwrap();
        write(
            &global.path().join("agents"),
            "scout.md",
            "---\ndescription: g\n---\n\nGlobal scout.\n",
        );
        write(
            &project.path().join(".agents").join("agents"),
            "scout.md",
            "---\ndescription: p\n---\n\nProject scout.\n",
        );
        let registry = UserPrimaryAgentRegistry::new();
        let agents = with_global_agents(global.path(), || {
            registry
                .list(Some(project.path().to_str().unwrap()))
                .unwrap()
        });
        let scout = agents.iter().find(|agent| agent.id == "scout").unwrap();
        assert_eq!(scout.scope, "project");
        assert_eq!(scout.prompt, "Project scout.");
        // Without the project only the global file resolves.
        let agents = with_global_agents(global.path(), || registry.list(None).unwrap());
        let scout = agents.iter().find(|agent| agent.id == "scout").unwrap();
        assert_eq!(scout.scope, "global");
    }

    #[test]
    fn invalid_files_produce_diagnostics_not_failures() {
        let global = tempdir().unwrap();
        let dir = global.path().join("agents");
        write(&dir, "empty.md", "---\nname: empty\n---\n\n   \n");
        write(&dir, "ok.md", "---\ndescription: d\n---\n\nPersona.\n");
        let registry = UserPrimaryAgentRegistry::new();
        let (agents, diagnostics) =
            with_global_agents(global.path(), || registry.catalog(None).unwrap());
        assert!(agents.iter().any(|agent| agent.id == "ok"));
        assert!(!agents.iter().any(|agent| agent.id == "empty"));
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].scope, "global");
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_rejected() {
        use std::os::unix::fs::symlink;
        let global = tempdir().unwrap();
        let dir = global.path().join("agents");
        fs::create_dir_all(&dir).unwrap();
        let outside = tempdir().unwrap();
        let target = outside.path().join("evil.md");
        fs::write(&target, "---\ndescription: x\n---\n\nEscape.\n").unwrap();
        symlink(&target, dir.join("link.md")).unwrap();
        let registry = UserPrimaryAgentRegistry::new();
        let (agents, diagnostics) =
            with_global_agents(global.path(), || registry.catalog(None).unwrap());
        assert!(!agents.iter().any(|agent| agent.id == "link"));
        assert!(diagnostics.iter().any(|d| d.path.ends_with("link.md")));
    }

    #[test]
    fn oversized_files_are_rejected() {
        let global = tempdir().unwrap();
        let dir = global.path().join("agents");
        let big = format!(
            "---\ndescription: d\n---\n\n{}",
            "x".repeat(MAX_PRIMARY_AGENT_BYTES)
        );
        write(&dir, "big.md", &big);
        let registry = UserPrimaryAgentRegistry::new();
        let (agents, diagnostics) =
            with_global_agents(global.path(), || registry.catalog(None).unwrap());
        assert!(!agents.iter().any(|agent| agent.id == "big"));
        assert_eq!(diagnostics.len(), 1);
    }

    #[test]
    fn resolve_prompt_falls_back_to_builtin() {
        let registry = UserPrimaryAgentRegistry::new();
        let prompt = with_global_agents(tempdir().unwrap().path(), || {
            registry.resolve_prompt(Some("missing"), None).unwrap()
        });
        assert_eq!(prompt, BUILTIN_PRIMARY_AGENT_PROMPT);
    }

    #[test]
    fn create_update_read_remove_round_trip() {
        let global = tempdir().unwrap();
        let registry = UserPrimaryAgentRegistry::new();
        let created = with_global_agents(global.path(), || {
            registry
                .create(UserPrimaryAgentInput {
                    name: Some("Scout".into()),
                    description: Some("Finds things.".into()),
                    prompt: Some("You scout.".into()),
                    ..Default::default()
                })
                .unwrap()
        });
        assert_eq!(created.id, "scout");
        assert_eq!(created.scope, "global");
        let (record, body) = with_global_agents(global.path(), || {
            registry.read("scout", None).unwrap().unwrap()
        });
        assert_eq!(record.prompt, "You scout.");
        assert_eq!(body, "You scout.");
        let updated = with_global_agents(global.path(), || {
            registry
                .update(
                    "scout",
                    UserPrimaryAgentInput {
                        prompt: Some("You scout harder.".into()),
                        ..Default::default()
                    },
                )
                .unwrap()
                .unwrap()
        });
        assert_eq!(updated.prompt, "You scout harder.");
        let removed = with_global_agents(global.path(), || {
            registry.remove("scout", Some("global"), None).unwrap()
        });
        assert!(removed);
    }

    #[test]
    fn create_rejects_blank_prompt_and_duplicates() {
        let global = tempdir().unwrap();
        let registry = UserPrimaryAgentRegistry::new();
        let blank = with_global_agents(global.path(), || {
            registry.create(UserPrimaryAgentInput {
                name: Some("blank".into()),
                prompt: Some("   ".into()),
                ..Default::default()
            })
        });
        assert!(blank.is_err());
        with_global_agents(global.path(), || {
            registry
                .create(UserPrimaryAgentInput {
                    name: Some("dup".into()),
                    prompt: Some("one".into()),
                    ..Default::default()
                })
                .unwrap()
        });
        let dup = with_global_agents(global.path(), || {
            registry.create(UserPrimaryAgentInput {
                name: Some("dup".into()),
                prompt: Some("two".into()),
                ..Default::default()
            })
        });
        assert!(dup.is_err());
    }
}
