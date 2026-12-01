//! Prompt-only primary Agent definitions backed by user Markdown files.
//!
//! A primary Agent is a user-owned persona prompt: definition fields are only
//! `id`, `name`, `description`, `prompt`, and `scope` — no tools, model,
//! permission, or thinking configuration. Files live at
//! `~/.agents/agents/*.md` (global) and `<project>/.agents/agents/*.md`
//! (project). The Markdown body is the complete persona prompt; frontmatter
//! `name` is optional (filename fallback) and `description` is optional.
//!
//! Identity and display text are separate facts. A definition's `id` comes
//! from the file it lives in — the only fact the registry can keep stable
//! while the user edits the persona — while frontmatter `name` is arbitrary
//! display text that is never authoritative for identity. A file's display
//! name can therefore be renamed, translated, or emptied without moving the
//! Agent, renaming its file, or orphaning a session that references it. Ids are
//! derived at creation and never renamed by an edit; the Settings UI has no id
//! field because there is nothing user-editable about identity.
//!
//! Ids that earlier builds derived from the frontmatter name stay addressable
//! as bounded legacy aliases (`aliases` on the record). They come from three
//! places: the id the old build would derive from the *current* display name
//! of a file this build did not write, the app-local compatibility record
//! written when Settings edits a definition (see `aliases`), and the ownership
//! marker that stops a definition this build created from competing for a
//! manual file's name-derived reference. A canonical id always outranks an
//! alias, and an ambiguous address resolves to nothing rather than to the
//! wrong persona.
//!
//! Precedence is project > global > builtin, and it applies inside each kind of
//! address: a project definition shadows a global one with the same id, a
//! canonical id never loses to an alias, and scopes are addressed explicitly so
//! an update can never write the other scope's file. Invalid files produce
//! diagnostics and do not fail the catalog (or the session launch that reads
//! it).
//!
//! Two legacy session words never identify a user definition: `plan`, `goal`,
//! and `chat` are folded onto the builtin `agent` by every client-side
//! compatibility boundary, so a definition is never listed under one of them
//! (`identity`). `agent` itself stays available, because a user file with that
//! id is the documented way to override the builtin persona.

mod aliases;
mod document;
mod identity;
mod scan;

#[cfg(test)]
mod tests;

use crate::agent_capabilities::{capability_dir, sorted_files, CapabilityLevel};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use aliases::{aliases_for, AliasStore};
use document::{
    display_text, render_document, update_document, MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS,
};
use identity::{digest, hint, normalize_new, normalize_reference};
use scan::{
    builtin_definition, legacy_reference, parse_record, path_project, project_dir, ScannedAgent,
};

pub const BUILTIN_PRIMARY_AGENT_ID: &str = "agent";
const MAX_USER_PRIMARY_AGENTS: usize = 64;
pub const MAX_PRIMARY_AGENT_BYTES: usize = 32 * 1024;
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
    /// Ids earlier builds derived from the frontmatter display name, or that
    /// Settings remembered while editing this definition. Every listed id
    /// resolves back to this definition and nothing else.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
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
/// stored scope unless both are given. `id` is a create-only hint: an update
/// may repeat the definition's own id (or one of its aliases) but may not
/// rename it. File paths are always derived — callers never supply one.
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

pub struct UserPrimaryAgentRegistry {
    aliases: AliasStore,
}

impl UserPrimaryAgentRegistry {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            aliases: AliasStore::new(data_dir),
        }
    }

    fn scan_level(
        &self,
        level: CapabilityLevel,
        project_path: Option<&str>,
        scope: &str,
        diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
    ) -> Vec<ScannedAgent> {
        let dir = match level {
            CapabilityLevel::Global => {
                capability_dir(CapabilityLevel::Global, None, PRIMARY_AGENT_LEAF).ok()
            }
            CapabilityLevel::Project => project_dir(project_path),
        };
        let Some(dir) = dir else {
            return Vec::new();
        };
        let stored = self.aliases.load();
        let mut records = Vec::new();
        let mut seen = HashSet::new();
        for path in sorted_files(&dir, "md") {
            let Some(mut agent) = parse_record(&path, scope, diagnostics) else {
                continue;
            };
            agent.stored_aliases =
                aliases_for(&stored, scope, project_path, &agent.record.id, agent.digest);
            if aliases::owned(&stored, scope, project_path, &agent.record.id, agent.digest) {
                // This build wrote these bytes, so no stored reference can
                // predate the definition: its display name is display text
                // only and must not compete with a manual file's reference.
                agent.legacy_alias = None;
            }
            if seen.insert(agent.record.id.clone()) {
                records.push(agent);
            } else {
                let display = path.to_string_lossy().to_string();
                diagnostics.push(PrimaryAgentDiagnostic {
                    path: display,
                    scope: scope.to_string(),
                    message: format!(
                        "duplicate id \"{}\" in this scope; a file that already owns the id was adopted first",
                        agent.record.id
                    ),
                });
            }
        }
        records
    }

    fn merged(
        &self,
        project_path: Option<&str>,
        diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
    ) -> Vec<ScannedAgent> {
        // Project shadows global by id; user files shadow the builtin by id.
        let mut merged: BTreeMap<String, ScannedAgent> = BTreeMap::new();
        for agent in self.scan_level(CapabilityLevel::Global, None, "global", diagnostics) {
            merged.insert(agent.record.id.clone(), agent);
        }
        for agent in self.scan_level(
            CapabilityLevel::Project,
            project_path,
            "project",
            diagnostics,
        ) {
            merged.insert(agent.record.id.clone(), agent);
        }
        merged.into_values().collect()
    }

    /// Resolved definitions: builtin plus user files, project shadowing
    /// global, user shadowing the builtin by id. Sorted by id.
    fn catalog_records(
        &self,
        project_path: Option<&str>,
        diagnostics: &mut Vec<PrimaryAgentDiagnostic>,
    ) -> Vec<UserPrimaryAgentRecord> {
        let mut agents = self.merged(project_path, diagnostics);
        aliases::resolve(&mut agents);
        let mut resolved = vec![builtin_definition()];
        for agent in agents {
            if let Some(slot) = resolved.iter_mut().find(|slot| slot.id == agent.record.id) {
                *slot = agent.record;
            } else {
                resolved.push(agent.record);
            }
        }
        resolved.sort_by(|a, b| a.id.cmp(&b.id));
        resolved
    }

    pub fn list(&self, project_path: Option<&str>) -> Result<Vec<UserPrimaryAgentRecord>> {
        Ok(self.catalog_records(project_path, &mut Vec::new()))
    }

    /// `list` plus the per-file diagnostics collected along the way.
    pub fn catalog(
        &self,
        project_path: Option<&str>,
    ) -> Result<(Vec<UserPrimaryAgentRecord>, Vec<PrimaryAgentDiagnostic>)> {
        let mut diagnostics = Vec::new();
        let agents = self.catalog_records(project_path, &mut diagnostics);
        Ok((agents, diagnostics))
    }

    /// Resolve one stored reference: canonical ids first (unique after the
    /// scope merge), then the bounded aliases that survived `resolve`.
    ///
    /// The two passes are what make this rule independent of catalog sort
    /// order, so Settings, a stored session id, and the launcher (which reads
    /// this catalog) all resolve the same reference to the same definition.
    fn lookup(&self, id: &str, project_path: Option<&str>) -> Option<UserPrimaryAgentRecord> {
        let wanted = normalize_reference(id);
        if wanted.is_empty() {
            return None;
        }
        let mut agents = self.merged(project_path, &mut Vec::new());
        aliases::resolve(&mut agents);
        if let Some(agent) = agents.iter().find(|agent| agent.record.id == wanted) {
            return Some(agent.record.clone());
        }
        agents
            .into_iter()
            .find(|agent| agent.record.aliases.iter().any(|alias| alias == &wanted))
            .map(|agent| agent.record)
    }

    /// Addresses already claimed inside one scope: canonical ids plus the
    /// aliases that resolve there. Scopes are addressed independently, so a
    /// project definition may deliberately override a global one.
    fn scope_addresses(
        &self,
        level: CapabilityLevel,
        project_path: Option<&str>,
    ) -> HashSet<String> {
        let mut agents = self.scan_level(level, project_path, level.as_str(), &mut Vec::new());
        aliases::scope_addresses(level.as_str(), &mut agents)
    }

    /// Record for exactly this file, with the same alias rules the catalog
    /// applies. Scope precedence is irrelevant here: the caller just wrote this
    /// path and wants the definition it produced.
    fn record_at(
        &self,
        path: &Path,
        level: CapabilityLevel,
        project_path: Option<&str>,
        scope_name: &str,
    ) -> Option<UserPrimaryAgentRecord> {
        let mut agents = self.scan_level(level, project_path, scope_name, &mut Vec::new());
        aliases::resolve(&mut agents);
        let display = path.to_string_lossy();
        agents
            .into_iter()
            .find(|agent| agent.record.path.as_deref() == Some(display.as_ref()))
            .map(|agent| agent.record)
    }

    fn target_dir(input: &UserPrimaryAgentInput) -> Result<(CapabilityLevel, Option<String>)> {
        match input.scope.as_deref().map(str::trim) {
            None | Some("") | Some("global") => Ok((CapabilityLevel::Global, None)),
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
            Some(other) => bail!("PRIMARY_AGENT_INVALID: unknown scope \"{other}\""),
        }
    }

    /// Collision-resistant handle for a new file: the display-name hint when
    /// that address is free in this scope, otherwise the hint with a numeric
    /// suffix. Two Agents may share a display name, so an already-used handle
    /// never blocks a new definition.
    fn unique_id(&self, hint: &str, taken: &HashSet<String>) -> Result<String> {
        for attempt in 1..=MAX_USER_PRIMARY_AGENTS {
            let candidate = aliases::suffixed(hint, attempt);
            if !taken.contains(&candidate) {
                return Ok(candidate);
            }
        }
        bail!("PRIMARY_AGENT_INVALID: no free id for this primary agent name")
    }

    pub fn create(&self, input: UserPrimaryAgentInput) -> Result<UserPrimaryAgentRecord> {
        let (level, project) = Self::target_dir(&input)?;
        let project_ref = project.as_deref();
        let prompt = input.prompt.as_deref().map(str::trim).unwrap_or_default();
        if prompt.is_empty() {
            bail!("PRIMARY_AGENT_INVALID: prompt is required");
        }
        if self.merged(project_ref, &mut Vec::new()).len() >= MAX_USER_PRIMARY_AGENTS {
            bail!("PRIMARY_AGENT_INVALID: at most {MAX_USER_PRIMARY_AGENTS} primary agents");
        }
        let requested = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let name_input = input
            .name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let taken = self.scope_addresses(level, project_ref);
        let id = match requested {
            // An explicit identity is honored or rejected, never rewritten.
            Some(raw) => {
                let id = normalize_new(raw)?;
                if taken.contains(&id) {
                    bail!(
                        "PRIMARY_AGENT_INVALID: a primary agent with id \"{id}\" already exists in this scope"
                    );
                }
                id
            }
            // The display name only suggests the new file's handle.
            None => {
                let hint = name_input.map(hint).ok_or_else(|| {
                    anyhow::anyhow!("PRIMARY_AGENT_INVALID: a name or id is required")
                })?;
                self.unique_id(&hint, &taken)?
            }
        };
        let name = display_text(name_input.unwrap_or(id.as_str()), MAX_NAME_CHARS, "name")?;
        let name = if name.is_empty() { id.clone() } else { name };
        let description = display_text(
            input.description.as_deref().unwrap_or_default(),
            MAX_DESCRIPTION_CHARS,
            "description",
        )?;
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
        if path.exists() {
            // Never overwrite a file this registry did not adopt.
            bail!("PRIMARY_AGENT_INVALID: {id}.md already exists");
        }
        fs::write(&path, &document).with_context(|| format!("write {}", path.display()))?;
        // Ownership marker: this definition exists only in this build, so a
        // scan must not resurrect a name-derived reference for it. Losing the
        // marker does not lose the persona, so a write failure is only warned.
        if let Err(error) =
            self.aliases
                .record(level.as_str(), project_ref, &id, digest(&document), &[])
        {
            tracing::warn!(%error, id = %id, "primary agent ownership marker not persisted");
        }
        self.record_at(&path, level, project_ref, level.as_str())
            .ok_or_else(|| anyhow::anyhow!("PRIMARY_AGENT_INVALID: created agent was not found"))
    }

    pub fn update(
        &self,
        id: &str,
        input: UserPrimaryAgentInput,
    ) -> Result<Option<UserPrimaryAgentRecord>> {
        if normalize_reference(id).is_empty() {
            bail!("PRIMARY_AGENT_INVALID: id is required");
        }
        let scope_hint = input.scope.as_deref().map(str::trim);
        let project_hint = input
            .project_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        // An explicit scope selects the file, and a record resolved through the
        // other scope is never written: a project definition is not silently
        // turned into a global file or vice versa.
        let current = match scope_hint {
            Some("project") => {
                let project = project_hint.ok_or_else(|| {
                    anyhow::anyhow!("PRIMARY_AGENT_INVALID: project scope needs projectPath")
                })?;
                self.lookup(id, Some(project))
                    .filter(|record| record.scope == "project")
            }
            // Explicit global scope resolves against the global directory only,
            // so a project definition that shadows the id is never written.
            Some("global") => self
                .lookup(id, None)
                .filter(|record| record.scope == "global"),
            // No scope means "the definition this reference resolves to", with
            // the catalog's own precedence; the resolved record's scope is the
            // one written, never a default.
            None => self.lookup(id, project_hint),
            Some(other) => bail!("PRIMARY_AGENT_INVALID: unknown scope \"{other}\""),
        };
        let Some(current) = current else {
            return Ok(None);
        };
        let current_path = PathBuf::from(&current.path.clone().unwrap_or_default());
        let level = if current.scope == "project" {
            CapabilityLevel::Project
        } else {
            CapabilityLevel::Global
        };
        let project_ref = if level == CapabilityLevel::Project {
            project_hint.or_else(|| path_project(&current_path))
        } else {
            None
        };
        // Identity is not user-editable. A payload may repeat the definition's
        // own id or one of its aliases; anything else would be a rename, and a
        // rename is refused rather than performed as a partial write.
        let requested_reference = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(normalize_reference)
            .filter(|value| !value.is_empty());
        if let Some(requested) = requested_reference.as_deref() {
            let own =
                current.id == requested || current.aliases.iter().any(|alias| alias == requested);
            if !own {
                bail!(
                    "PRIMARY_AGENT_INVALID: primary agent ids are fixed at creation; \"{requested}\" cannot rename \"{}\"",
                    current.id
                );
            }
        }
        let name = input
            .name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|value| display_text(value, MAX_NAME_CHARS, "name"))
            .transpose()?
            .unwrap_or_else(|| current.name.clone());
        let name = if name.is_empty() {
            current.id.clone()
        } else {
            name
        };
        let description = input
            .description
            .as_deref()
            .map(|value| display_text(value, MAX_DESCRIPTION_CHARS, "description"))
            .transpose()?
            .unwrap_or_else(|| current.description.clone());
        let prompt = input
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| current.prompt.clone());
        // Keep every frontmatter line this edit does not touch: user-authored
        // keys and comments survive a name/description/prompt change.
        let current_raw = fs::read_to_string(&current_path).unwrap_or_default();
        let document = update_document(&current_raw, &name, &description, &prompt);
        if document.len() > MAX_PRIMARY_AGENT_BYTES {
            bail!("PRIMARY_AGENT_INVALID: document exceeds {MAX_PRIMARY_AGENT_BYTES} bytes");
        }
        fs::write(&current_path, &document)
            .with_context(|| format!("write {}", current_path.display()))?;
        // A display-name edit is what makes a name-derived reference
        // unrecoverable later, so the references this definition answers to
        // right now are remembered against the document just written. Losing
        // this metadata would break stored session references; failing the
        // persona update over it would be worse, so a write failure is
        // reported but does not undo the saved persona.
        //
        // An address another definition in this scope already owns is not
        // recorded: two claims on one address make it ambiguous, and refusing
        // both is the wrong outcome for the definition that owned it first.
        let own_addresses: HashSet<&str> = current.aliases.iter().map(String::as_str).collect();
        let claimed_by_others: HashSet<String> = self
            .scope_addresses(level, project_ref)
            .into_iter()
            .filter(|address| address != &current.id && !own_addresses.contains(address.as_str()))
            .collect();
        let mut remembered: Vec<String> = current.aliases.clone();
        remembered.extend(legacy_reference(&current.name, &current.id));
        remembered.extend(requested_reference);
        remembered.retain(|alias| !claimed_by_others.contains(alias));
        if let Err(error) = self.aliases.record(
            &current.scope,
            project_ref,
            &current.id,
            digest(&document),
            &remembered,
        ) {
            tracing::warn!(%error, id = %current.id, "primary agent alias metadata not persisted");
        }
        // Re-read from the level just written: the same id may also exist
        // shadowed at the other level, and the stored scope decides.
        Ok(self.record_at(&current_path, level, project_ref, level.as_str()))
    }

    pub fn read(
        &self,
        id: &str,
        project_path: Option<&str>,
    ) -> Result<Option<(UserPrimaryAgentRecord, String)>> {
        Ok(self.lookup(id, project_path).map(|record| {
            let prompt = record.prompt.clone();
            (record, prompt)
        }))
    }

    pub fn remove(
        &self,
        id: &str,
        scope: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<bool> {
        let current = match scope.map(str::trim) {
            Some("project") => self
                .lookup(id, project_path)
                .filter(|record| record.scope == "project"),
            Some("global") => self
                .lookup(id, None)
                .filter(|record| record.scope == "global"),
            _ => self.lookup(id, project_path),
        };
        let Some(record) = current else {
            return Ok(false);
        };
        if record.scope == "builtin" || record.path.is_none() {
            return Ok(false);
        }
        let path = record.path.unwrap_or_default();
        // A file that is already gone was not removed by this call; any other
        // failure is a real error and must not be reported as success.
        let removed = match fs::remove_file(&path) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(error).with_context(|| format!("remove {path}")),
        };
        // The remembered references belonged to this definition; a leftover
        // entry could re-attach to a different file that later takes the id.
        let project = if record.scope == "project" {
            project_path
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .or_else(|| path_project(Path::new(&path)).map(str::to_string))
        } else {
            None
        };
        if let Err(error) = self
            .aliases
            .forget(&record.scope, project.as_deref(), &record.id)
        {
            tracing::warn!(%error, id = %record.id, "primary agent alias metadata not cleared");
        }
        Ok(removed)
    }
}
