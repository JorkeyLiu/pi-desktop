//! The user-owned agent organization: a strict single-parent forest
//! stored independently of definitions at `~/.agents/organization.json`.
//!
//! The file shape mirrors the shared contract
//! (`AgentOrganization { parents: Record<childId, parentId> }` in
//! `packages/shared/src/agent-definition.ts`). Roots are absent keys.
//! Dangling references (child or parent not currently present) are legal
//! state and are never pruned. Only invalid ids, self-parentage, and
//! cycles are invalid.
//!
//! Reads are tolerant: a malformed file or a structurally bad edge is
//! diagnosed and that edge is isolated, while every remaining valid edge
//! keeps working. Writes are strict: `set` runs the same full validation
//! as the shared `validateAgentOrganization` and rejects the whole
//! organization when any issue exists, so a saved file never contains a
//! cycle that a later read would have to repair.

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use crate::agent_capabilities::global_agents_dir;

use super::identity::valid_id;

pub const ORGANIZATION_FILE: &str = "organization.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentOrganization {
    #[serde(default)]
    pub parents: BTreeMap<String, String>,
}

/// The organization shipped with the builtins (`general` under `default`).
/// Returned only when no organization file exists at all; an explicitly
/// saved empty organization stays empty.
pub fn builtin_organization() -> AgentOrganization {
    let mut parents = BTreeMap::new();
    parents.insert(
        super::BUILTIN_GENERAL_AGENT_ID.to_string(),
        super::BUILTIN_DEFAULT_AGENT_ID.to_string(),
    );
    AgentOrganization { parents }
}

pub fn organization_path() -> PathBuf {
    global_agents_dir().join(ORGANIZATION_FILE)
}

/// One validation issue, mirroring the shared issue kinds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationIssue {
    pub kind: &'static str,
    pub agent_id: String,
    pub parent_id: Option<String>,
    pub cycle: Option<Vec<String>>,
    pub message: String,
}

/// Full validation over every mapped id, present or not, mirroring
/// `validateAgentOrganization`: invalid child ids, invalid parent ids,
/// self-parentage, and cycles. Dangling references are not issues.
pub fn validate(parents: &BTreeMap<String, String>) -> Vec<OrganizationIssue> {
    let mut issues = Vec::new();
    for (child, parent) in parents {
        if !valid_id(child) {
            issues.push(OrganizationIssue {
                kind: "invalid-id",
                agent_id: child.clone(),
                parent_id: None,
                cycle: None,
                message: format!("organization child id \"{child}\" is not a valid agent id"),
            });
        }
        if !valid_id(parent) {
            issues.push(OrganizationIssue {
                kind: "invalid-parent-id",
                agent_id: child.clone(),
                parent_id: Some(parent.clone()),
                cycle: None,
                message: format!(
                    "organization parent \"{parent}\" for \"{child}\" is not a valid agent id"
                ),
            });
        } else if child == parent && valid_id(child) {
            issues.push(OrganizationIssue {
                kind: "self-parent",
                agent_id: child.clone(),
                parent_id: Some(parent.clone()),
                cycle: None,
                message: format!("agent \"{child}\" cannot be its own parent"),
            });
        }
    }
    issues.extend(find_cycles(parents));
    issues.sort_by(|a, b| a.kind.cmp(b.kind).then_with(|| a.agent_id.cmp(&b.agent_id)));
    issues
}

/// Report each distinct cycle once, following parent links from every
/// mapped id. A self-loop shows up as a two-node path (`[a, a]`) and is
/// reported here as well; `validate` also flags it as `self-parent`.
fn find_cycles(parents: &BTreeMap<String, String>) -> Vec<OrganizationIssue> {
    let mut issues = Vec::new();
    let mut reported: BTreeSet<String> = BTreeSet::new();
    let mut nodes: BTreeSet<&String> = BTreeSet::new();
    nodes.extend(parents.keys());
    nodes.extend(parents.values());
    for start in nodes {
        let mut path: Vec<String> = Vec::new();
        let mut position: BTreeMap<String, usize> = BTreeMap::new();
        let mut current: Option<String> = Some(start.clone());
        while let Some(node) = current {
            if let Some(&seen_at) = position.get(&node) {
                let mut cycle_nodes: Vec<String> = path[seen_at..].to_vec();
                cycle_nodes.push(node.clone());
                let mut key_nodes = cycle_nodes.clone();
                key_nodes.sort();
                key_nodes.dedup();
                let key = key_nodes.join("\u{0}");
                if reported.insert(key) {
                    let first = key_nodes.first().cloned().unwrap_or_default();
                    issues.push(OrganizationIssue {
                        kind: "cycle",
                        agent_id: first,
                        parent_id: None,
                        cycle: Some(cycle_nodes.clone()),
                        message: format!("organization cycle: {}", cycle_nodes.join(" -> ")),
                    });
                }
                break;
            }
            position.insert(node.clone(), path.len());
            path.push(node.clone());
            current = parents.get(&node).cloned();
        }
    }
    issues
}

/// Load the organization for reading. A missing file yields the shipped
/// builtin organization. A present but malformed file — or one carrying
/// structurally bad edges — yields the valid remainder plus one
/// diagnostic message per isolated problem, so one bad edge never hides
/// the rest of the organization.
pub fn load() -> (AgentOrganization, Vec<String>) {
    let path = organization_path();
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return (builtin_organization(), Vec::new());
        }
        Err(error) => {
            return (
                AgentOrganization::default(),
                vec![format!(
                    "organization file {} could not be read ({error}); treating the organization as empty",
                    path.display()
                )],
            );
        }
    };
    let value: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            return (
                AgentOrganization::default(),
                vec![format!(
                    "organization file {} is not valid JSON ({error}); treating the organization as empty",
                    path.display()
                )],
            );
        }
    };
    sanitize(&value)
}

/// Keep only structurally valid edges from a decoded JSON value,
/// reporting every dropped edge. Cycle edges are isolated one at a time
/// (the edge that closes the reported cycle) until the remainder is
/// acyclic; the diagnostic names the cycle that was broken.
fn sanitize(value: &serde_json::Value) -> (AgentOrganization, Vec<String>) {
    let mut diagnostics = Vec::new();
    let Some(object) = value.as_object() else {
        diagnostics.push(
            "organization file is not a JSON object; treating the organization as empty"
                .to_string(),
        );
        return (AgentOrganization::default(), diagnostics);
    };
    let Some(raw_parents) = object.get("parents") else {
        // A bare parents map is tolerated by some hand-written files; an
        // object without the key at all is simply an empty organization.
        return (AgentOrganization::default(), diagnostics);
    };
    let Some(raw_parents) = raw_parents.as_object() else {
        diagnostics.push(
            "organization \"parents\" is not an object; treating the organization as empty"
                .to_string(),
        );
        return (AgentOrganization::default(), diagnostics);
    };
    let mut parents: BTreeMap<String, String> = BTreeMap::new();
    for (child, parent) in raw_parents {
        let Some(parent) = parent.as_str() else {
            diagnostics.push(format!(
                "organization parent for \"{child}\" is not a string; dropping that edge"
            ));
            continue;
        };
        if !valid_id(child) {
            diagnostics.push(format!(
                "organization child id \"{child}\" is not a valid agent id; dropping that edge"
            ));
            continue;
        }
        if !valid_id(parent) {
            diagnostics.push(format!(
                "organization parent \"{parent}\" for \"{child}\" is not a valid agent id; dropping that edge"
            ));
            continue;
        }
        if child == parent {
            diagnostics.push(format!(
                "agent \"{child}\" cannot be its own parent; dropping that edge"
            ));
            continue;
        }
        parents.insert(child.clone(), parent.to_string());
    }
    loop {
        let cycles = find_cycles(&parents);
        let Some(cycle) = cycles.first() else {
            break;
        };
        let Some(path) = &cycle.cycle else {
            break;
        };
        // The closing edge is the last node's link back to the cycle
        // start: path[-2] -> path[-1] where path[-1] == path[0].
        let closing_child = path.get(path.len().saturating_sub(2)).cloned();
        match closing_child {
            Some(child) => {
                parents.remove(&child);
                diagnostics.push(format!(
                    "organization cycle: {}; dropping the \"{child}\" edge",
                    path.join(" -> ")
                ));
            }
            None => break,
        }
    }
    (AgentOrganization { parents }, diagnostics)
}

/// Validate and persist `organization`. Rejects the whole write when the
/// organization carries any issue (invalid ids, self-parentage, cycles);
/// nothing is written in that case.
pub fn save(organization: &AgentOrganization) -> Result<AgentOrganization> {
    let issues = validate(&organization.parents);
    if !issues.is_empty() {
        let messages: Vec<String> = issues.into_iter().map(|issue| issue.message).collect();
        bail!("AGENT_INVALID: {}", messages.join("; "));
    }
    let path = organization_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let serialized = serde_json::to_string_pretty(organization)?;
    // Write through a sibling temp file so a crash mid-write cannot leave
    // a truncated organization behind.
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, format!("{serialized}\n"))?;
    fs::rename(&tmp_path, &path)?;
    Ok(organization.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parents(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(child, parent)| (child.to_string(), parent.to_string()))
            .collect()
    }

    #[test]
    fn validate_accepts_dangling_and_empty() {
        assert!(validate(&parents(&[("inspector", "nexus")])).is_empty());
        assert!(validate(&BTreeMap::new()).is_empty());
    }

    #[test]
    fn validate_rejects_self_cycle_and_invalid_ids() {
        let kinds = |issues: &[OrganizationIssue]| -> Vec<&'static str> {
            issues.iter().map(|issue| issue.kind).collect()
        };
        assert!(kinds(&validate(&parents(&[("nexus", "nexus")]))).contains(&"self-parent"));
        let cycle_issues = validate(&parents(&[("a", "c"), ("b", "a"), ("c", "b"), ("d", "a")]));
        assert!(cycle_issues.iter().any(|issue| issue.kind == "cycle"
            && issue
                .cycle
                .as_ref()
                .is_some_and(|cycle| cycle.contains(&"a".to_string()))));
        let invalid = validate(&parents(&[("Bad Id", "main"), ("scout", "Not Valid")]));
        assert!(kinds(&invalid).contains(&"invalid-id"));
        assert!(kinds(&invalid).contains(&"invalid-parent-id"));
    }

    #[test]
    fn sanitize_keeps_valid_edges_and_isolates_bad_ones() {
        let value = serde_json::json!({
            "parents": {
                "inspector": "nexus",
                "nexus": 42,
                "Bad Id": "main",
                "loop": "loop",
                "a": "b",
                "b": "a",
                "scout": "Not Valid"
            }
        });
        let (org, diagnostics) = sanitize(&value);
        assert_eq!(
            org.parents.get("inspector").map(String::as_str),
            Some("nexus")
        );
        assert!(!org.parents.contains_key("nexus"));
        assert!(!org.parents.contains_key("Bad Id"));
        assert!(!org.parents.contains_key("loop"));
        assert!(!org.parents.contains_key("scout"));
        // Exactly one of the two cycle edges survives.
        assert_eq!(
            ["a", "b"]
                .iter()
                .filter(|id| org.parents.contains_key(**id))
                .count(),
            1
        );
        assert!(diagnostics.len() >= 5, "{diagnostics:?}");
    }
}
