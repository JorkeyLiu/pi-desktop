//! Prompt-only primary Agent definitions backed by user Markdown files.
//!
//! A primary Agent is a user-owned persona prompt: definition fields are only
//! `id`, `name`, `description`, `prompt`, and `scope` — no tools, model,
//! permission, or thinking configuration. Files live at
//! `~/.agents/agents/*.md` (global) and `<project>/.agents/agents/*.md`
//! (project). The Markdown body is the complete persona prompt.
//!
//! **Identity** is the document's own frontmatter `id` field, and nothing
//! else. A file name is an arbitrary OS-valid `.md` name: it is never read as
//! identity, and no display name, file name, slug, hash, alias, or hidden
//! mapping participates in resolution. A document without a usable `id` — or
//! one that is unreadable, oversize, or has an empty prompt — is not a
//! primary Agent definition and is skipped, reported as a catalog
//! diagnostic. Retired frontmatter keys on an otherwise adopted document
//! are likewise diagnosed per key (`retired-key`) without changing adoption.
//!
//! `name` is optional display text. A document without a `name` line produces
//! a record without a name field; consumers fall back to the id for display.
//! `description` is optional and reads as an empty string when absent. Neither
//! optional field is ever serialized with a generated fallback, and a scan
//! never writes.
//!
//! **Duplicates** are per scope: an id declared by more than one document in
//! the same scope is ambiguous, so the whole group stays unpublished —
//! reported as catalog diagnostics, not first-file-wins. Cross-scope
//! precedence is unchanged: project shadows global, and a user document
//! shadows the builtin by id (so a user `default` document overrides the
//! builtin persona). A create or rename that
//! would collide with any other document's id in the same scope — including a
//! document the catalog hides because of a collision — is rejected before
//! anything is written.
//!
//! `plan`, `goal`, and `chat` never name a user definition: every
//! compatibility boundary folds those stored words onto the builtin
//! `default` instance (`identity`). `default` itself stays available.

mod document;
mod identity;
pub mod organization;
mod scan;

pub use organization::AgentOrganization;

#[cfg(test)]
mod tests;

use crate::agent_capabilities::{
    capability_dir, move_capability_file, normalize_project_path, set_moved_capability_state,
    sorted_files, CapabilityLevel, CapabilityState, CapabilityTarget,
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use document::{
    display_text, render_document, update_document, AgentDocEdit, NameEdit, MAX_DESCRIPTION_CHARS,
    MAX_NAME_CHARS,
};
use identity::{normalize_new, valid_id};
use scan::{
    builtin_definition, builtin_definitions, parse_record_with_diagnostic, path_project,
    project_dir,
};

/// The builtin instance of the Agent type. Canonical identity of the default
/// primary Agent; user files may shadow it by id.
pub const BUILTIN_DEFAULT_AGENT_ID: &str = "default";
pub const BUILTIN_GENERAL_AGENT_ID: &str = "general";
const MAX_AGENTS: usize = 64;
/// How many numeric file-name suffixes a create may try before giving up.
const MAX_FILENAME_ATTEMPTS: usize = 64;
/// Primary Agents use the capability-state file mechanism with their own kind,
/// so a skill toggle never changes an Agent and vice versa.
const AGENT_KIND: &str = "primary-agents";
pub const MAX_AGENT_BYTES: usize = 32 * 1024;
const AGENT_LEAF: &str = "agents";

/// Builtin default persona. Mirrors `DEFAULT_RUNTIME_SYSTEM_PROMPT` in
/// `packages/agent-runtime/src/mode-prompts.ts`; the canonical text lives
/// there, and this copy lets the host resolve a launch prompt without a TS
/// call.
pub const BUILTIN_DEFAULT_AGENT_PROMPT: &str =
    "You are PI-Desktop, a coding agent. Answer in the user's language. Be concise, direct, and actionable.";

/// Provider/model preference declared by a definition.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelPin {
    pub provider_id: String,
    pub model_id: String,
}

/// Read-only source metadata for a resolved definition.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentSource {
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Ordinary-tool selection: `"*"` for every applicable ordinary tool, or an
/// explicit list (`[]` = none). Serializes as `"*"` or a JSON array.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentTools {
    Star,
    List(Vec<String>),
}

impl Serialize for AgentTools {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        match self {
            AgentTools::Star => serializer.serialize_str("*"),
            AgentTools::List(list) => list.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for AgentTools {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Star(String),
            List(Vec<String>),
        }
        match Raw::deserialize(deserializer)? {
            Raw::Star(value) => {
                if value == "*" {
                    Ok(AgentTools::Star)
                } else {
                    Err(serde::de::Error::custom(
                        "tools must be \"*\" or a list of tool names",
                    ))
                }
            }
            Raw::List(list) => Ok(AgentTools::List(list)),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecord {
    /// Identity: the document's own `id` frontmatter field.
    pub id: String,
    /// Display name; falls back to `id` when the document has no `name` line.
    pub name: String,
    pub description: String,
    /// Complete persona prompt: the Markdown body of the user file.
    pub prompt: String,
    /// Ordinary tools only: `"*"` or an explicit list (`[]` = none).
    pub tools: AgentTools,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<AgentModelPin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_models: Option<Vec<AgentModelPin>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    pub idle_timeout_seconds: u32,
    pub max_duration_seconds: u32,
    /// One of `builtin`, `global`, or `project`.
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<AgentSource>,
    /// Project root for a `project` definition, absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    /// Internal file path (not serialized; the wire shape nests it under
    /// `source.path`).
    #[serde(default, skip_serializing)]
    pub path: Option<String>,
    /// Whether this definition is available in the current project.
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// How `enabled` resolved for a global row listed with a project context.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_source: Option<AgentEnabledSource>,
    /// The global default behind `enabled`, present with `enabled_source`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_enabled: Option<bool>,
    #[serde(default, skip_serializing)]
    pub size_bytes: u64,
    #[serde(default, skip_serializing)]
    pub created_at: String,
    #[serde(default, skip_serializing)]
    pub updated_at: String,
}

/// Compat alias for migrating callers/tests.
#[allow(dead_code)]
pub type UserPrimaryAgentRecord = AgentRecord;

/// How a global definition's toggle resolved in one project.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentEnabledSource {
    Inherited,
    Override,
}

#[allow(dead_code)]
pub type PrimaryAgentEnabledSource = AgentEnabledSource;

fn default_enabled() -> bool {
    true
}

/// A diagnostic for a definition file that could not be adopted, or an
/// organization problem isolated on load.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentDiagnostic {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    pub message: String,
}

#[allow(dead_code)]
pub type PrimaryAgentDiagnostic = AgentDiagnostic;

/// Resolved catalog for one project context.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCatalogData {
    pub agents: Vec<AgentRecord>,
    pub organization: AgentOrganization,
    pub diagnostics: Vec<AgentDiagnostic>,
}

/// Create/update payload. On update an absent field preserves the stored
/// value; `model`/`fallbackModels`/`thinkingLevel`/`maxTokens` set to `null`
/// clears the preference. `scope` selects the file location for create
/// (`global` default, or `project` with `projectPath`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    #[serde(alias = "body", default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub tools: Option<AgentTools>,
    #[serde(default)]
    pub model: Option<Option<AgentModelPin>>,
    #[serde(default)]
    pub fallback_models: Option<Option<Vec<AgentModelPin>>>,
    #[serde(default)]
    pub thinking_level: Option<Option<String>>,
    #[serde(default)]
    pub max_tokens: Option<Option<u32>>,
    #[serde(default)]
    pub idle_timeout_seconds: Option<u32>,
    #[serde(default)]
    pub max_duration_seconds: Option<u32>,
    pub scope: Option<String>,
    #[serde(alias = "projectPath", default)]
    pub project_path: Option<String>,
}

#[allow(dead_code)]
pub type UserPrimaryAgentInput = AgentInput;
#[allow(dead_code)]
pub type UserPrimaryAgentRegistry = AgentRegistry;

const THINKING_LEVELS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "omit",
];
const NON_ORDINARY_TOOLS: [&str; 11] = [
    "Task",
    "TaskWait",
    "TaskList",
    "TaskStop",
    "TaskSteer",
    "EnterPlanMode",
    "EnterGoalMode",
    "TodoWrite",
    "asktool",
    "new_context",
    "ToolSearch",
];

fn validate_pin(pin: &AgentModelPin, label: &str) -> Result<AgentModelPin> {
    let provider = pin.provider_id.trim();
    let model = pin.model_id.trim();
    let bad = |part: &str| {
        anyhow::anyhow!(
            "AGENT_INVALID: {label} {part} must be non-empty and contain no control characters, commas, brackets, or quotes"
        )
    };
    if provider.is_empty() {
        return Err(bad("providerId"));
    }
    if model.is_empty() {
        return Err(bad("modelId"));
    }
    let illegal = |value: &str| {
        value
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, ',' | '[' | ']' | '"' | '\''))
    };
    if illegal(provider) {
        return Err(bad("providerId"));
    }
    if illegal(model) {
        return Err(bad("modelId"));
    }
    Ok(AgentModelPin {
        provider_id: provider.to_string(),
        model_id: model.to_string(),
    })
}

fn normalize_tools_input(tools: AgentTools) -> Result<AgentTools> {
    match tools {
        AgentTools::Star => Ok(AgentTools::Star),
        AgentTools::List(list) => {
            if list.iter().any(|tool| tool.trim() == "*") {
                if list.len() == 1 {
                    return Ok(AgentTools::Star);
                }
                bail!("AGENT_INVALID: `*` cannot be combined with named tools");
            }
            let mut accepted: Vec<String> = Vec::new();
            for tool in list {
                let tool = tool.trim();
                if tool.is_empty() || tool == "inherit" || NON_ORDINARY_TOOLS.contains(&tool) {
                    continue;
                }
                if !accepted.iter().any(|existing| existing == tool) {
                    accepted.push(tool.to_string());
                }
            }
            Ok(AgentTools::List(accepted))
        }
    }
}

fn normalize_thinking_input(level: &str) -> Result<String> {
    let candidate = level.trim().to_lowercase();
    if THINKING_LEVELS.contains(&candidate.as_str()) {
        Ok(candidate)
    } else {
        bail!("AGENT_INVALID: unknown thinking level \"{level}\"")
    }
}

fn clamp_max_tokens(value: u32) -> Option<u32> {
    match value {
        0 => None,
        capped if capped > 200_000 => Some(200_000),
        kept => Some(kept),
    }
}

/// The user-owned catalog: files are re-scanned on every read; only the
/// toggles live in a small capability-state file.
pub struct AgentRegistry {
    state: CapabilityState,
}

impl AgentRegistry {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            state: CapabilityState::new(data_dir, AGENT_KIND),
        }
    }

    fn scan_level(
        &self,
        level: CapabilityLevel,
        project_path: Option<&str>,
        scope: &str,
    ) -> Vec<AgentRecord> {
        self.scan_level_with_diagnostics(level, project_path, scope)
            .0
    }

    fn scan_level_with_diagnostics(
        &self,
        level: CapabilityLevel,
        project_path: Option<&str>,
        scope: &str,
    ) -> (Vec<AgentRecord>, Vec<AgentDiagnostic>) {
        let dir = match level {
            CapabilityLevel::Global => {
                capability_dir(CapabilityLevel::Global, None, AGENT_LEAF).ok()
            }
            CapabilityLevel::Project => project_dir(project_path),
        };
        let Some(dir) = dir else {
            return (Vec::new(), Vec::new());
        };
        let mut records = Vec::new();
        let mut diagnostics = Vec::new();
        for path in sorted_files(&dir, "md") {
            let (record, file_diagnostics) = parse_record_with_diagnostic(&path, scope);
            if let Some(record) = record {
                records.push(record);
            }
            diagnostics.extend(file_diagnostics);
        }
        (records, diagnostics)
    }

    /// What a scope actually exposes: an id declared by more than one document
    /// in the same scope is ambiguous, so the whole group is dropped — never
    /// first-wins — and each dropped definition is reported as a diagnostic.
    fn unique_with_diagnostics(
        records: Vec<AgentRecord>,
    ) -> (Vec<AgentRecord>, Vec<AgentDiagnostic>) {
        let mut grouped: BTreeMap<String, Vec<AgentRecord>> = BTreeMap::new();
        for record in records {
            grouped.entry(record.id.clone()).or_default().push(record);
        }
        let mut kept = Vec::new();
        let mut diagnostics = Vec::new();
        for group in grouped.into_values() {
            if group.len() == 1 {
                kept.extend(group);
            } else {
                for record in group {
                    diagnostics.push(AgentDiagnostic {
                        path: record.path.clone(),
                        scope: Some(record.scope.clone()),
                        agent_id: Some(record.id.clone()),
                        message: format!(
                            "duplicate: agent id \"{}\" is declared by multiple files in one scope and was not adopted",
                            record.id
                        ),
                    });
                }
            }
        }
        (kept, diagnostics)
    }

    fn merged(&self, project_path: Option<&str>) -> Vec<AgentRecord> {
        self.merged_with_diagnostics(project_path).0
    }

    fn merged_with_diagnostics(
        &self,
        project_path: Option<&str>,
    ) -> (Vec<AgentRecord>, Vec<AgentDiagnostic>) {
        // Project shadows global by id; user documents shadow the builtin by
        // id. Only unshadowed, unambiguous definitions take part.
        let mut diagnostics = Vec::new();
        let mut merged: BTreeMap<String, AgentRecord> = BTreeMap::new();
        let (global, global_diagnostics) =
            self.scan_level_with_diagnostics(CapabilityLevel::Global, None, "global");
        diagnostics.extend(global_diagnostics);
        let (global, unique_diagnostics) = Self::unique_with_diagnostics(global);
        diagnostics.extend(unique_diagnostics);
        for record in global {
            merged.insert(record.id.clone(), record);
        }
        let (project, project_diagnostics) =
            self.scan_level_with_diagnostics(CapabilityLevel::Project, project_path, "project");
        diagnostics.extend(project_diagnostics);
        let (project, unique_diagnostics) = Self::unique_with_diagnostics(project);
        diagnostics.extend(unique_diagnostics);
        for record in project {
            merged.insert(record.id.clone(), record);
        }
        (merged.into_values().collect(), diagnostics)
    }

    /// Fill in activation for one record. The toggle is capability state, not
    /// frontmatter: a global row reads this project's override when one is
    /// stored, and a project row reads its owner's value. Presence of an
    /// override — never boolean equality — decides `enabledSource`. The
    /// builtin default has no file and no toggle, so it stays available.
    fn with_enabled(&self, mut record: AgentRecord, project_path: Option<&str>) -> AgentRecord {
        // Builtins carry no document, but their enable state lives in the
        // same capability state as every other definition (the former
        // subagent `general` builtin was toggleable the same way): a global
        // row with optional per-project overrides. User documents shadow a
        // builtin by id and keep their own scope's level.
        let level = if record.scope == "project" {
            CapabilityLevel::Project
        } else {
            CapabilityLevel::Global
        };
        let context = project_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(normalize_project_path);
        // For a global row the project path is an override context, not an
        // owner: it must be passed through so the override is actually read.
        let owner = if level == CapabilityLevel::Project {
            record.project_path.as_deref().or(context.as_deref())
        } else {
            context.as_deref()
        };
        record.enabled = self.state.enabled(AGENT_KIND, level, &record.id, owner);
        if level == CapabilityLevel::Global {
            if let Some(project) = context.as_deref() {
                record.enabled_source = Some(
                    if self
                        .state
                        .project_override(AGENT_KIND, &record.id, project)
                        .is_some()
                    {
                        AgentEnabledSource::Override
                    } else {
                        AgentEnabledSource::Inherited
                    },
                );
                record.global_enabled =
                    Some(self.state.enabled(AGENT_KIND, level, &record.id, None));
            }
        }
        record
    }

    /// Resolved definitions: builtin plus user files, project shadowing
    /// global, user shadowing the builtin by id. Sorted by id. The management
    /// catalog includes switched-off rows; consumers that only want active
    /// personas filter on `enabled`.
    fn catalog_records(&self, project_path: Option<&str>) -> Vec<AgentRecord> {
        self.catalog_records_with_diagnostics(project_path).0
    }

    fn catalog_records_with_diagnostics(
        &self,
        project_path: Option<&str>,
    ) -> (Vec<AgentRecord>, Vec<AgentDiagnostic>) {
        let mut resolved: Vec<AgentRecord> = builtin_definitions()
            .into_iter()
            .map(|record| self.with_enabled(record, project_path))
            .collect();
        let (merged, diagnostics) = self.merged_with_diagnostics(project_path);
        for record in merged {
            let record = self.with_enabled(record, project_path);
            if let Some(slot) = resolved.iter_mut().find(|slot| slot.id == record.id) {
                *slot = record;
            } else {
                resolved.push(record);
            }
        }
        resolved.sort_by(|a, b| a.id.cmp(&b.id));
        (resolved, diagnostics)
    }

    pub fn list(&self, project_path: Option<&str>) -> Result<Vec<AgentRecord>> {
        Ok(self.catalog_records(project_path))
    }

    /// Resolved catalog: definitions plus the user organization. Diagnostics
    /// carry scan problems (files that could not be adopted, duplicate-id
    /// groups) plus organization problems isolated on load.
    pub fn catalog(&self, project_path: Option<&str>) -> Result<AgentCatalogData> {
        let (organization, messages) = organization::load();
        let (agents, scan_diagnostics) = self.catalog_records_with_diagnostics(project_path);
        let mut diagnostics = scan_diagnostics;
        diagnostics.extend(messages.into_iter().map(|message| AgentDiagnostic {
            path: None,
            scope: None,
            agent_id: None,
            message,
        }));
        Ok(AgentCatalogData {
            agents,
            organization,
            diagnostics,
        })
    }

    /// The stored organization (builtin when no file exists yet).
    pub fn organization(&self) -> (AgentOrganization, Vec<String>) {
        organization::load()
    }

    /// Validate and persist the organization. Rejects the whole write when
    /// the organization carries any issue (invalid ids, self-parentage,
    /// cycles); nothing is written in that case.
    pub fn set_organization(&self, organization: AgentOrganization) -> Result<AgentOrganization> {
        organization::save(&organization)
    }

    /// Every document in one scope that declares exactly `id`. Raw on purpose:
    /// collision checks and one-document writes must see documents the catalog
    /// hides.
    fn in_scope(
        &self,
        level: CapabilityLevel,
        project_path: Option<&str>,
        id: &str,
    ) -> Vec<AgentRecord> {
        self.scan_level(level, project_path, level.as_str())
            .into_iter()
            .filter(|record| record.id == id)
            .collect()
    }

    /// Resolve one reference to exactly one document.
    ///
    /// `scope` addresses one level explicitly; without it the catalog's own
    /// precedence applies (project first, then global). An id declared by more
    /// than one document in the addressed level is ambiguous and is an error
    /// rather than a quietly picked file, so an explicit save, read, or remove
    /// never targets the wrong persona.
    fn resolve_single(
        &self,
        id: &str,
        scope: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<Option<AgentRecord>> {
        let wanted = id.trim();
        if !valid_id(wanted) {
            return Ok(None);
        }
        let project_hint = project_path
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let found = match scope.map(str::trim) {
            Some("project") => {
                let project = project_hint.ok_or_else(|| {
                    anyhow::anyhow!("AGENT_INVALID: project scope needs projectPath")
                })?;
                self.in_scope(CapabilityLevel::Project, Some(project), wanted)
            }
            // An explicit global scope addresses the global directory only, so
            // a project document that shadows the id is never written.
            Some("global") => self.in_scope(CapabilityLevel::Global, None, wanted),
            None => match project_hint {
                Some(project) => {
                    let project_level =
                        self.in_scope(CapabilityLevel::Project, Some(project), wanted);
                    if project_level.is_empty() {
                        self.in_scope(CapabilityLevel::Global, None, wanted)
                    } else {
                        project_level
                    }
                }
                None => self.in_scope(CapabilityLevel::Global, None, wanted),
            },
            Some(other) => bail!("AGENT_INVALID: unknown scope \"{other}\""),
        };
        match found.len() {
            // The builtin is a definition like any other in the catalog; an
            // exact request for its id resolves it when no user document
            // declares that id.
            0 if wanted == BUILTIN_DEFAULT_AGENT_ID || wanted == BUILTIN_GENERAL_AGENT_ID => {
                Ok(Some(
                    self.with_enabled(
                        builtin_definitions()
                            .into_iter()
                            .find(|record| record.id == wanted)
                            .unwrap_or_else(builtin_definition),
                        project_hint,
                    ),
                ))
            }
            0 => Ok(None),
            1 => Ok(found
                .into_iter()
                .next()
                .map(|record| self.with_enabled(record, project_hint))),
            _ => Err(ambiguous(wanted, &found)),
        }
    }

    /// Record for exactly this file. Scope precedence is irrelevant here: the
    /// caller just wrote this path and wants the definition it produced.
    fn record_at(
        &self,
        path: &Path,
        level: CapabilityLevel,
        project_path: Option<&str>,
    ) -> Option<AgentRecord> {
        let display = path.to_string_lossy();
        self.scan_level(level, project_path, level.as_str())
            .into_iter()
            .find(|record| record.path.as_deref() == Some(display.as_ref()))
            .map(|record| self.with_enabled(record, project_path))
    }

    fn target_dir(input: &AgentInput) -> Result<(CapabilityLevel, Option<String>)> {
        match input.scope.as_deref().map(str::trim) {
            None | Some("") | Some("global") => Ok((CapabilityLevel::Global, None)),
            Some("project") => {
                let project = input
                    .project_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        anyhow::anyhow!("AGENT_INVALID: project scope needs projectPath")
                    })?;
                Ok((CapabilityLevel::Project, Some(project.to_string())))
            }
            Some(other) => bail!("AGENT_INVALID: unknown scope \"{other}\""),
        }
    }

    pub fn create(&self, input: AgentInput) -> Result<AgentRecord> {
        let (level, project) = Self::target_dir(&input)?;
        let project_ref = project.as_deref();
        let prompt = input.prompt.as_deref().map(str::trim).unwrap_or_default();
        if prompt.is_empty() {
            bail!("AGENT_INVALID: prompt is required");
        }
        let id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "AGENT_INVALID: id is required to create an agent; no id or file name is derived from the name"
                )
            })?;
        // An explicit identity is honored or rejected, never rewritten.
        let id = normalize_new(id)?;
        let existing = self.scan_level(level, project_ref, level.as_str());
        if existing.iter().any(|record| record.id == id) {
            bail!("AGENT_INVALID: an agent with id \"{id}\" already exists in this scope");
        }
        if self.merged(project_ref).len() >= MAX_AGENTS {
            bail!("AGENT_INVALID: at most {MAX_AGENTS} agents");
        }
        let name = match input.name.as_deref() {
            None => None,
            Some(raw) => {
                let text = display_text(raw, MAX_NAME_CHARS, "name")?;
                (!text.is_empty()).then_some(text)
            }
        };
        let description = display_text(
            input.description.as_deref().unwrap_or_default(),
            MAX_DESCRIPTION_CHARS,
            "description",
        )?;
        if description.trim().is_empty() {
            bail!("AGENT_INVALID: description is required");
        }
        let tools = normalize_tools_input(input.tools.clone().unwrap_or(AgentTools::Star))?;
        let model = match &input.model {
            None | Some(None) => None,
            Some(Some(pin)) => Some(validate_pin(pin, "model")?),
        };
        let mut fallback_models: Vec<AgentModelPin> = Vec::new();
        if let Some(Some(pins)) = &input.fallback_models {
            for pin in pins {
                let pin = validate_pin(pin, "fallbackModels")?;
                if !fallback_models.contains(&pin) {
                    fallback_models.push(pin);
                }
            }
        }
        let thinking_level = match &input.thinking_level {
            None | Some(None) => None,
            Some(Some(level)) => Some(normalize_thinking_input(level)?),
        };
        let max_tokens = match input.max_tokens {
            None | Some(None) => None,
            Some(Some(cap)) => clamp_max_tokens(cap),
        };
        let idle_timeout_seconds = input.idle_timeout_seconds.unwrap_or(300).clamp(10, 21_600);
        let max_duration_seconds = input
            .max_duration_seconds
            .unwrap_or(21_600)
            .clamp(60, 21_600);
        let dir = match level {
            CapabilityLevel::Global => capability_dir(CapabilityLevel::Global, None, AGENT_LEAF)?,
            CapabilityLevel::Project => project_dir(project_ref)
                .ok_or_else(|| anyhow::anyhow!("AGENT_INVALID: projectPath is required"))?,
        };
        fs::create_dir_all(&dir)?;
        let document = render_document(
            &id,
            name.as_deref(),
            &description,
            prompt,
            &tools,
            model.as_ref(),
            &fallback_models,
            thinking_level.as_deref(),
            max_tokens,
            idle_timeout_seconds,
            max_duration_seconds,
        );
        if document.len() > MAX_AGENT_BYTES {
            bail!("AGENT_INVALID: document exceeds {MAX_AGENT_BYTES} bytes");
        }
        let path = free_path(&dir, &id)?;
        fs::write(&path, &document).with_context(|| format!("write {}", path.display()))?;
        self.record_at(&path, level, project_ref)
            .ok_or_else(|| anyhow::anyhow!("AGENT_INVALID: created agent was not found"))
    }

    pub fn update(&self, id: &str, input: AgentInput) -> Result<Option<AgentRecord>> {
        if id.trim().is_empty() {
            bail!("AGENT_INVALID: id is required");
        }
        let scope_hint = input.scope.as_deref().map(str::trim);
        let project_hint = input
            .project_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let Some(current) = self.resolve_single(id, scope_hint, project_hint)? else {
            return Ok(None);
        };
        let Some(current_path) = current.path.as_deref().map(PathBuf::from) else {
            return Ok(None);
        };
        let level = if current.scope == "project" {
            CapabilityLevel::Project
        } else {
            CapabilityLevel::Global
        };
        let project_ref_owned;
        let project_ref = if level == CapabilityLevel::Project {
            project_ref_owned = project_hint.or_else(|| path_project(&current_path));
            project_ref_owned
        } else {
            None
        };
        // A save may change the identity: the request addresses the document by
        // its current id, and `input.id` is the desired id. Absent keeps it.
        let desired = match input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(raw) => normalize_new(raw)?,
            None => current.id.clone(),
        };
        if desired != current.id {
            let occupied = self
                .scan_level(level, project_ref, level.as_str())
                .into_iter()
                .any(|record| {
                    record.id == desired && record.path.as_deref() != current.path.as_deref()
                });
            if occupied {
                bail!("AGENT_INVALID: an agent with id \"{desired}\" already exists in this scope");
            }
        }
        // `name` absent keeps whatever the document has; an empty value
        // removes the field (the record then falls back to the id).
        let name = match input.name.as_deref() {
            None => NameEdit::Keep,
            Some(raw) => {
                let text = display_text(raw, MAX_NAME_CHARS, "name")?;
                if text.is_empty() {
                    NameEdit::Remove
                } else {
                    NameEdit::Set(text)
                }
            }
        };
        let description = match input.description.as_deref() {
            Some(raw) => {
                let text = display_text(raw, MAX_DESCRIPTION_CHARS, "description")?;
                if text.is_empty() {
                    bail!("AGENT_INVALID: description is required");
                }
                text
            }
            None => current.description.clone(),
        };
        let prompt = input
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| current.prompt.clone());
        let tools = match &input.tools {
            None => None,
            Some(tools) => Some(normalize_tools_input(tools.clone())?),
        };
        let model = match &input.model {
            None => None,
            Some(None) => Some(None),
            Some(Some(pin)) => Some(Some(validate_pin(pin, "model")?)),
        };
        let fallback_models = match &input.fallback_models {
            None => None,
            Some(None) => Some(None),
            Some(Some(pins)) => {
                let mut normalized: Vec<AgentModelPin> = Vec::new();
                for pin in pins {
                    let pin = validate_pin(pin, "fallbackModels")?;
                    if !normalized.contains(&pin) {
                        normalized.push(pin);
                    }
                }
                Some(Some(normalized))
            }
        };
        let thinking_level = match &input.thinking_level {
            None => None,
            Some(None) => Some(None),
            Some(Some(level)) => Some(Some(normalize_thinking_input(level)?)),
        };
        let max_tokens = match input.max_tokens {
            None => None,
            Some(None) => Some(None),
            Some(Some(cap)) => Some(clamp_max_tokens(cap)),
        };
        let edit = AgentDocEdit {
            name,
            description,
            tools,
            model,
            fallback_models,
            thinking_level,
            max_tokens,
            idle_timeout_seconds: input
                .idle_timeout_seconds
                .map(|value| value.clamp(10, 21_600)),
            max_duration_seconds: input
                .max_duration_seconds
                .map(|value| value.clamp(60, 21_600)),
        };
        // Keep every frontmatter line this edit does not touch: user-authored
        // keys and comments survive. The file itself is rewritten in place —
        // a rename never moves it, and stored session references are not
        // rewritten here.
        let current_raw = fs::read_to_string(&current_path).unwrap_or_default();
        let document = update_document(&current_raw, &desired, &edit, &prompt);
        if document.len() > MAX_AGENT_BYTES {
            bail!("AGENT_INVALID: document exceeds {MAX_AGENT_BYTES} bytes");
        }
        fs::write(&current_path, &document)
            .with_context(|| format!("write {}", current_path.display()))?;
        Ok(self.record_at(&current_path, level, project_ref))
    }

    pub fn read(
        &self,
        id: &str,
        project_path: Option<&str>,
    ) -> Result<Option<(AgentRecord, String)>> {
        Ok(self.resolve_single(id, None, project_path)?.map(|record| {
            let prompt = record.prompt.clone();
            (record, prompt)
        }))
    }

    pub fn remove(
        &mut self,
        id: &str,
        scope: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<bool> {
        let Some(record) = self.resolve_single(id, scope, project_path)? else {
            return Ok(false);
        };
        let Some(path) = record.path.clone() else {
            return Ok(false);
        };
        // A file that is already gone was not removed by this call; any other
        // failure is a real error and must not be reported as success.
        let removed = match fs::remove_file(&path) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error).with_context(|| format!("remove {path}")),
        };
        // A toggle belongs to the definition, not to a later one that happens
        // to reuse its id. Only this record's own level and owner are cleared;
        // other projects' overrides of a global id are untouched.
        let level = if record.scope == "project" {
            CapabilityLevel::Project
        } else {
            CapabilityLevel::Global
        };
        let owner = project_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or(record.project_path.as_deref());
        self.state.forget(AGENT_KIND, level, &record.id, owner)?;
        Ok(removed)
    }

    /// Switch one definition on or off. Only capability state changes — the
    /// Markdown file is never rewritten, and no session already running is
    /// interrupted. `level` addresses the file, `projectPath` the toggle
    /// context: a global row can carry one project's override while a project
    /// row has one value for its owner.
    pub fn set_enabled(
        &mut self,
        id: &str,
        enabled: bool,
        level: Option<CapabilityLevel>,
        project_path: Option<&str>,
    ) -> Result<Option<AgentRecord>> {
        let Some(current) =
            self.resolve_single(id, level.map(CapabilityLevel::as_str), project_path)?
        else {
            return Ok(None);
        };
        let record_level = if current.scope == "project" {
            CapabilityLevel::Project
        } else {
            CapabilityLevel::Global
        };
        let owner = project_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or(current.project_path.as_deref());
        self.state
            .set_enabled(AGENT_KIND, record_level, &current.id, owner, enabled)?;
        self.resolve_single(&current.id, Some(record_level.as_str()), owner)
    }

    /// Drop one project's stored override of a global definition, restoring
    /// inheritance of the global default. Other projects are never touched.
    pub fn reset_project_override(
        &mut self,
        id: &str,
        project_path: &str,
    ) -> Result<Option<AgentRecord>> {
        let project = normalize_project_path(project_path);
        if project.is_empty() {
            bail!("AGENT_INVALID: projectPath is required to reset an override");
        }
        let Some(current) = self.resolve_single(id, Some("global"), Some(&project))? else {
            return Ok(None);
        };
        self.state
            .clear_project_override(AGENT_KIND, &current.id, &project)?;
        self.resolve_single(&current.id, Some("global"), Some(&project))
    }

    /// Move one definition to the other level. The document itself travels:
    /// its id, name, description, prompt, and any unknown frontmatter stay
    /// byte-for-byte intact. The destination refuses an id already declared
    /// there instead of overwriting another definition. Activation travels
    /// with the record, scoped to the destination's owner.
    pub fn transfer(
        &mut self,
        id: &str,
        from: &CapabilityTarget,
        to: &CapabilityTarget,
    ) -> Result<AgentRecord> {
        let Some(source) =
            self.resolve_single(id, Some(from.level.as_str()), from.project_path.as_deref())?
        else {
            bail!("AGENT_INVALID: unknown agent \"{id}\"");
        };
        if source.scope == "builtin" || source.path.is_none() {
            bail!("AGENT_INVALID: a builtin agent cannot be moved");
        }
        if from.same_directory(to) {
            return Ok(source);
        }
        let source_path = PathBuf::from(source.path.clone().unwrap_or_default());
        let raw = fs::read_to_string(&source_path)
            .with_context(|| format!("read {}", source_path.display()))?;
        if raw.len() > MAX_AGENT_BYTES {
            bail!("AGENT_INVALID: document exceeds {MAX_AGENT_BYTES} bytes");
        }
        let occupied = self
            .scan_level(to.level, to.project_path.as_deref(), to.level.as_str())
            .into_iter()
            .any(|record| record.id == source.id);
        if occupied {
            bail!(
                "AGENT_INVALID: a primary agent with id \"{}\" already exists in the destination scope",
                source.id
            );
        }
        let dir = capability_dir(to.level, to.project_path.as_deref(), AGENT_LEAF)?;
        fs::create_dir_all(&dir)?;
        let target_path = free_path(&dir, &source.id)?;
        let effective = self.state.enabled(
            AGENT_KIND,
            if source.scope == "project" {
                CapabilityLevel::Project
            } else {
                CapabilityLevel::Global
            },
            &source.id,
            from.project_path
                .as_deref()
                .or(source.project_path.as_deref()),
        );
        move_capability_file(&source_path, &target_path)?;
        if let Err(error) = set_moved_capability_state(
            &mut self.state,
            AGENT_KIND,
            if source.scope == "project" {
                CapabilityLevel::Project
            } else {
                CapabilityLevel::Global
            },
            &source.id,
            from.project_path
                .as_deref()
                .or(source.project_path.as_deref()),
            to,
            &source.id,
            effective,
        ) {
            // The document has moved, but its toggle could not follow: put the
            // file back so a failed move never leaves one level without it.
            let _ = move_capability_file(&target_path, &source_path);
            return Err(error);
        }
        self.record_at(&target_path, to.level, to.project_path.as_deref())
            .ok_or_else(|| anyhow::anyhow!("AGENT_INVALID: moved agent was not found"))
    }
}

/// A create's file name carries no identity, so an occupied name is skipped —
/// never overwritten — and the first free numeric suffix is used instead.
fn free_path(dir: &Path, id: &str) -> Result<PathBuf> {
    let preferred = dir.join(format!("{id}.md"));
    if !preferred.exists() {
        return Ok(preferred);
    }
    for attempt in 2..=MAX_FILENAME_ATTEMPTS {
        let candidate = dir.join(format!("{id}-{attempt}.md"));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    bail!("AGENT_INVALID: no free file name for primary agent \"{id}\"")
}

fn ambiguous(id: &str, records: &[AgentRecord]) -> anyhow::Error {
    let paths: Vec<&str> = records
        .iter()
        .filter_map(|record| record.path.as_deref())
        .collect();
    anyhow::anyhow!(
        "AGENT_INVALID: primary agent id \"{id}\" is declared by more than one document in this scope ({}); resolve the duplicate files before saving, reading, or removing one",
        paths.join(", ")
    )
}
