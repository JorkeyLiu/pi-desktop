//! Bounded app-local compatibility metadata for primary Agent ids.
//!
//! Identity is the file stem, and the frontmatter display name is never
//! authoritative. Ids that *earlier* builds derived from the display name still
//! have to resolve: a stored session reference, a scheduled task, or a saved
//! default may name a definition by the id the old build gave it.
//!
//! A definition's current display name covers the common case, but the name is
//! editable: once the user renames `Reviewer` to `审查专家` in Settings, no scan
//! can reconstruct `reviewer` from the file. This module therefore keeps a
//! small app-local record of the aliases that resolved to a definition
//! (`<data-dir>/agent-capabilities/primary-agent-aliases.json`), written when
//! Settings edits a definition and when this build creates one. Every entry
//! stores a digest of the document it was recorded for, so an alias re-attaches
//! only to the bytes it was recorded against: rewriting the file externally is
//! a different persona, and the stale alias then goes inert instead of
//! pointing at the wrong prompt.
//!
//! Each definition this build wrote also carries one ownership marker, an
//! entry whose alias is the definition's own id. The marker is never exposed
//! as an alias; it only records that the display name of a build-written
//! definition must not compete for a manually authored file's name-derived
//! reference.
//!
//! This is host-internal state, not a user-facing configuration surface: it
//! carries no semantics a user can edit, is capped, and is rebuilt by usage.
//! `resolve` is the single rule that decides which definition owns an address
//! and is shared by catalog, lookup, conflict checks, and therefore by the
//! launcher, which reads the same catalog.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::agent_capabilities::{capability_dir, normalize_project_path, CapabilityLevel};

use super::identity;
use super::{ScannedAgent, PRIMARY_AGENT_LEAF};

const STORE_DIR: &str = "agent-capabilities";
const STORE_FILE: &str = "primary-agent-aliases.json";
/// Upper bound on the file. 64 definitions × 4 remembered references each is
/// the largest live set the registry itself can produce.
const MAX_STORED_ALIASES: usize = 256;
/// How many legacy references one definition may remember.
const MAX_ALIASES_PER_DEFINITION: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AliasRecord {
    pub alias: String,
    /// `global` or `project`; the same address may exist in both scopes.
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    /// Canonical id of the definition the alias resolves to.
    pub target: String,
    /// Digest of the document the alias was recorded against.
    pub digest: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    aliases: Vec<AliasRecord>,
}

fn default_version() -> u32 {
    1
}

/// The app-local alias store. Reads are cheap and tolerate a missing or
/// unreadable file (the metadata is an accelerator for compatibility, never the
/// source of truth for what exists).
pub(super) struct AliasStore {
    path: PathBuf,
}

impl AliasStore {
    pub(super) fn new(data_dir: &Path) -> Self {
        Self {
            path: data_dir.join(STORE_DIR).join(STORE_FILE),
        }
    }

    pub(super) fn load(&self) -> Vec<AliasRecord> {
        let Ok(raw) = fs::read_to_string(&self.path) else {
            return Vec::new();
        };
        let Ok(file) = serde_json::from_str::<StoreFile>(&raw) else {
            return Vec::new();
        };
        file.aliases.into_iter().filter(well_formed).collect()
    }

    fn save(&self, entries: &[AliasRecord]) -> Result<()> {
        let parent = self
            .path
            .parent()
            .context("alias store path has no parent directory")?;
        fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        let file = StoreFile {
            version: 1,
            aliases: entries.to_vec(),
        };
        let body = serde_json::to_vec_pretty(&file)?;
        // Write then rename so a crash cannot leave a half-written store behind.
        let temp = self.path.with_extension("json.tmp");
        fs::write(&temp, &body).with_context(|| format!("write {}", temp.display()))?;
        fs::rename(&temp, &self.path).with_context(|| format!("replace {}", self.path.display()))
    }

    /// Remember `aliases` as references to `target` in this scope, replacing
    /// whatever this definition remembered before.
    ///
    /// The record always includes the definition's own id as an ownership
    /// marker, so a later scan can tell "this build wrote this file" (nothing
    /// in the past could have referenced its display name) from a manual or
    /// older file whose name-derived reference must stay alive. The marker is
    /// never exposed as an alias (`aliases_for` filters it).
    pub(super) fn record(
        &self,
        scope: &str,
        project_path: Option<&str>,
        target: &str,
        digest: u64,
        aliases: &[String],
    ) -> Result<()> {
        let project = project_key(project_path);
        let mut entries = self.load();
        entries.retain(|entry| {
            !(entry.scope == scope && entry.project_path == project && entry.target == target)
        });
        let mut remembered: Vec<String> = aliases
            .iter()
            .filter(|alias| identity::normalize_reference(alias) == alias.as_str())
            .filter(|alias| alias.as_str() != target)
            .cloned()
            .collect();
        remembered.sort();
        remembered.dedup();
        remembered.truncate(MAX_ALIASES_PER_DEFINITION);
        entries.push(AliasRecord {
            alias: target.to_string(),
            scope: scope.to_string(),
            project_path: project.clone(),
            target: target.to_string(),
            digest,
        });
        entries.extend(remembered.into_iter().map(|alias| AliasRecord {
            alias,
            scope: scope.to_string(),
            project_path: project.clone(),
            target: target.to_string(),
            digest,
        }));
        // A definition that no longer exists cannot be resolved anyway; pruning
        // keeps the cap meaningful without ever resurrecting a persona.
        entries.retain(live_target);
        entries.sort();
        entries.dedup();
        entries.truncate(MAX_STORED_ALIASES);
        self.save(&entries)
    }

    /// Drop everything remembered for one definition (it was deleted).
    pub(super) fn forget(
        &self,
        scope: &str,
        project_path: Option<&str>,
        target: &str,
    ) -> Result<()> {
        let project = project_key(project_path);
        let mut entries = self.load();
        let before = entries.len();
        entries.retain(|entry| {
            !(entry.scope == scope && entry.project_path == project && entry.target == target)
        });
        if entries.len() == before {
            return Ok(());
        }
        self.save(&entries)
    }
}

/// Aliases recorded for exactly this definition *and* this document.
pub(super) fn aliases_for(
    entries: &[AliasRecord],
    scope: &str,
    project_path: Option<&str>,
    target: &str,
    digest: u64,
) -> Vec<String> {
    let project = project_key(project_path);
    let mut aliases: Vec<String> = entries
        .iter()
        .filter(|entry| {
            entry.scope == scope
                && entry.project_path == project
                && entry.target == target
                && entry.digest == digest
                && entry.alias != entry.target
        })
        .map(|entry| entry.alias.clone())
        .collect();
    aliases.sort();
    aliases.dedup();
    aliases
}
/// True when this build wrote exactly these bytes for this definition. Such a
/// definition has no name-derived legacy reference — no stored session could
/// predate it — so its display name must not compete with a manual file's
/// reference for the same address.
pub(super) fn owned(
    entries: &[AliasRecord],
    scope: &str,
    project_path: Option<&str>,
    target: &str,
    digest: u64,
) -> bool {
    let project = project_key(project_path);
    entries.iter().any(|entry| {
        entry.scope == scope
            && entry.project_path == project
            && entry.target == target
            && entry.digest == digest
    })
}

/// Legacy references a definition answers to right now: the id an earlier build
/// would have derived from its current display name, plus the ones remembered
/// by an earlier Settings edit.
fn candidates(agent: &ScannedAgent) -> Vec<String> {
    let mut aliases: Vec<String> = agent.stored_aliases.clone();
    if let Some(alias) = agent.legacy_alias.clone() {
        aliases.push(alias);
    }
    aliases.retain(|alias| alias != &agent.record.id);
    aliases.sort();
    aliases.dedup();
    aliases
}

/// Decide which definition owns each address, then keep only the aliases that
/// actually resolve to their own definition.
///
/// Priority is project canonical id, global canonical id, project alias,
/// global alias. A canonical id is the address the UI, a session row, and a
/// picker entry actually name, so an alias never overrides a canonical owner
/// in any scope: legacy references that once *shadowed* another definition
/// simply stop being listed, and nothing silently launches a different
/// persona than the one the user selected. Project-before-global applies
/// inside each of the two kinds.
///
/// Two definitions claiming one address at the same priority make it
/// ambiguous, and an ambiguous address resolves to nothing rather than to
/// whichever definition happened to be scanned first: a stored reference must
/// never silently switch persona.
pub(super) fn resolve(agents: &mut [ScannedAgent]) {
    let mut winners: HashMap<String, (u8, Option<usize>)> = HashMap::new();
    for (index, agent) in agents.iter().enumerate() {
        for (address, tier) in claims(agent) {
            match winners.get_mut(&address) {
                None => {
                    winners.insert(address, (tier, Some(index)));
                }
                Some((winner_tier, winner)) => {
                    if tier < *winner_tier {
                        *winner_tier = tier;
                        *winner = Some(index);
                    } else if tier == *winner_tier && *winner != Some(index) {
                        *winner = None;
                    }
                }
            }
        }
    }
    for (index, agent) in agents.iter_mut().enumerate() {
        agent.record.aliases = candidates(agent)
            .into_iter()
            .filter(|alias| matches!(winners.get(alias), Some((_, Some(owner))) if *owner == index))
            .collect();
    }
}

fn claims(agent: &ScannedAgent) -> Vec<(String, u8)> {
    let mut claims = Vec::new();
    claims.push((agent.record.id.clone(), canonical_tier(&agent.record.scope)));
    for alias in candidates(agent) {
        claims.push((alias, alias_tier(&agent.record.scope)));
    }
    claims
}
fn canonical_tier(scope: &str) -> u8 {
    match scope {
        "project" => 0,
        _ => 1,
    }
}

fn alias_tier(scope: &str) -> u8 {
    match scope {
        "project" => 2,
        _ => 3,
    }
}

fn project_key(project_path: Option<&str>) -> Option<String> {
    project_path
        .map(normalize_project_path)
        .filter(|value| !value.is_empty())
}

fn well_formed(entry: &AliasRecord) -> bool {
    matches!(entry.scope.as_str(), "global" | "project")
        && identity::valid_id(&entry.target)
        && identity::normalize_reference(&entry.alias) == entry.alias
}

/// Only a file that still exists can own an address.
fn live_target(entry: &AliasRecord) -> bool {
    let level = match entry.scope.as_str() {
        "global" => CapabilityLevel::Global,
        "project" => CapabilityLevel::Project,
        _ => return false,
    };
    let Ok(dir) = capability_dir(level, entry.project_path.as_deref(), PRIMARY_AGENT_LEAF) else {
        return false;
    };
    dir.join(format!("{}.md", entry.target)).is_file()
}

/// Addresses already claimed inside one scope: canonical ids plus the aliases
/// that resolve there. A project definition may deliberately override a global
/// one, so scopes are addressed independently.
pub(super) fn scope_addresses(scope: &str, agents: &mut [ScannedAgent]) -> HashSet<String> {
    let mut scoped: Vec<ScannedAgent> = agents
        .iter()
        .filter(|agent| agent.record.scope == scope)
        .cloned()
        .collect();
    resolve(&mut scoped);
    let mut addresses = HashSet::new();
    for agent in scoped {
        addresses.insert(agent.record.id);
        addresses.extend(agent.record.aliases);
    }
    addresses
}

/// `hint` with an attempt number, for a Create whose preferred handle is
/// already taken in the target scope. Attempt 1 is the bare hint, so this is
/// the only place the numeric-suffix rule lives and every derived id keeps
/// the shared grammar (see `identity`): ASCII-only, hyphen-separated, and
/// truncated to the id bound before the suffix is appended.
pub(super) fn suffixed(hint: &str, attempt: usize) -> String {
    if attempt <= 1 {
        return hint.to_string();
    }
    let suffix = format!("-{attempt}");
    let keep = identity::MAX_ID_CHARS.saturating_sub(suffix.len());
    let mut base = hint.to_string();
    base.truncate(keep);
    while base.ends_with('-') {
        base.pop();
    }
    if base.is_empty() {
        // A hint that cannot survive its own suffix still needs an address the
        // grammar accepts, and the builtin id is always a valid stem.
        return format!("{}{suffix}", super::BUILTIN_PRIMARY_AGENT_ID);
    }
    format!("{base}{suffix}")
}
