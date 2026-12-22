//! Reading one Markdown file into a definition.
//!
//! A scan adopts only regular `.md` files it lists itself: symlinks are
//! rejected (they could point outside the agents root), and every unreadable,
//! oversize, empty-prompt, `id`-less, `description`-less, or otherwise
//! unparseable document is not adopted — but it is reported as a structured
//! diagnostic naming the file and the failure category (never prompt text),
//! mirroring the shared parser's error outcome in
//! `packages/shared/src/agent-definition-parse.ts`. Identity comes from the
//! document's own `id` frontmatter field; the file name is arbitrary.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;

use crate::agent_capabilities::{capability_dir, file_timestamp, CapabilityLevel};

use super::document::{self, fm_list, fm_scalar, MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS};
use super::identity::normalize_stored;
use super::{
    AgentDiagnostic, AgentModelPin, AgentRecord, AgentSource, AgentTools, AGENT_LEAF,
    BUILTIN_DEFAULT_AGENT_ID, BUILTIN_GENERAL_AGENT_ID, MAX_AGENT_BYTES,
};

pub(super) const DEFAULT_IDLE_TIMEOUT_SECONDS: u32 = 300;
pub(super) const DEFAULT_MAX_DURATION_SECONDS: u32 = 21600;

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
/// Retired frontmatter keys, diagnosed rather than honored. Keep in sync
/// with `RETIRED_AGENT_KEYS` in `packages/shared/src/agent-definition-parse.ts`.
const RETIRED_AGENT_KEYS: [&str; 5] = [
    "candelegate",
    "inherittools",
    "permission",
    "availability",
    "parent",
];
const THINKING_LEVELS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "omit",
];

fn timeout_value(
    map: &document::FrontValueMap,
    keys: &[&str],
    fallback: u32,
    min: u32,
    max: u32,
) -> u32 {
    let raw = keys.iter().find_map(|key| fm_scalar(map, key));
    let Some(raw) = raw else { return fallback };
    match raw.trim().parse::<i64>() {
        Ok(parsed) => parsed.clamp(i64::from(min), i64::from(max)) as u32,
        Err(_) => fallback,
    }
}

fn pin_from_text(text: &str) -> Option<AgentModelPin> {
    let (provider, model) = text.split_once('/')?;
    let provider = provider.trim();
    let model = model.trim();
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some(AgentModelPin {
        provider_id: provider.to_string(),
        model_id: model.to_string(),
    })
}

/// Parse the optional `model` preference. Returns `None` for "not adopted"
/// when the document declares a malformed pin the shared parser would error
/// on; the outer `Option` distinguishes that from "no pin".
pub(super) fn parse_model(map: &document::FrontValueMap) -> Option<Option<AgentModelPin>> {
    let declared_provider = fm_scalar(map, "provider").map(|v| v.trim().to_string());
    let declared_model = fm_scalar(map, "model").map(|v| v.trim().to_string());
    if declared_provider.is_none() && declared_model.is_none() {
        return Some(None);
    }
    let model = declared_model?;
    if let Some(provider) = declared_provider {
        if provider.is_empty() {
            return None;
        }
        return Some(Some(AgentModelPin {
            provider_id: provider,
            model_id: model,
        }));
    }
    pin_from_text(&model).map(Some)
}

fn scan_diagnostic(
    path: &Path,
    scope: &str,
    category: &str,
    agent_id: Option<String>,
) -> AgentDiagnostic {
    AgentDiagnostic {
        path: Some(path.to_string_lossy().to_string()),
        scope: Some(scope.to_string()),
        agent_id,
        message: format!("{category}: agent definition file was not adopted"),
    }
}

#[allow(dead_code)]
pub(super) fn parse_record(path: &Path, scope: &str) -> Option<AgentRecord> {
    parse_record_with_diagnostic(path, scope).0
}

pub(super) fn parse_record_with_diagnostic(
    path: &Path,
    scope: &str,
) -> (Option<AgentRecord>, Vec<AgentDiagnostic>) {
    // Symlinks (including ones that escape the agents directory) are never
    // followed: the scan only adopts regular files it lists itself.
    let reject = |category: &str, agent_id: Option<String>| {
        (None, vec![scan_diagnostic(path, scope, category, agent_id)])
    };
    let Some(metadata) = fs::symlink_metadata(path).ok() else {
        return reject("unreadable", None);
    };
    if metadata.file_type().is_symlink() {
        return reject("symlink", None);
    }
    if metadata.len() > MAX_AGENT_BYTES as u64 {
        return reject("too-large", None);
    }
    let Some(raw) = fs::read_to_string(path).ok() else {
        return reject("unreadable", None);
    };
    if raw.len() > MAX_AGENT_BYTES {
        return reject("too-large", None);
    }
    let (front, body) = document::front_value_map(&raw);
    let prompt = body.trim();
    if prompt.is_empty() {
        return reject("empty-prompt", None);
    }
    // Identity is the document's own `id` field, read exactly. A document
    // without a usable `id` is not an agent definition at all.
    let Some(id_value) =
        fm_scalar(&front, "id").or_else(|| document::read_scalar(&raw, "id", None))
    else {
        return reject("missing-id", None);
    };
    let Some(id) = normalize_stored(&id_value) else {
        return reject("invalid-id", None);
    };
    // Display name falls back to the id when absent or blank (shared parser).
    let name = document::read_scalar(&raw, "name", fm_scalar(&front, "name").as_ref())
        .map(|value| document::clip(&document::single_line(&value), MAX_NAME_CHARS))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| id.clone());
    // `description` is required: a document without one is not adopted.
    let Some(description) = document::read_scalar(
        &raw,
        "description",
        fm_scalar(&front, "description").as_ref(),
    )
    .map(|value| document::clip(&document::single_line(&value), MAX_DESCRIPTION_CHARS))
    .filter(|value| !value.is_empty()) else {
        return reject("missing-description", Some(id.clone()));
    };

    // Tools: absent means `"*"`; a lone `"*"` means every ordinary tool; a
    // `"*"` mixed with names is not adopted. `inherit` and non-ordinary tool
    // names are stripped, duplicates collapse.
    let tools = if !front.contains_key("tools") {
        AgentTools::Star
    } else {
        let declared = fm_list(&front, "tools");
        if declared.iter().any(|tool| tool == "*") {
            if declared.len() > 1 {
                return reject("invalid-tools", Some(id.clone()));
            }
            AgentTools::Star
        } else {
            let mut accepted: Vec<String> = Vec::new();
            for tool in declared {
                if tool == "inherit" || NON_ORDINARY_TOOLS.contains(&tool.as_str()) {
                    continue;
                }
                if !accepted.contains(&tool) {
                    accepted.push(tool);
                }
            }
            AgentTools::List(accepted)
        }
    };

    let Some(model) = parse_model(&front) else {
        return reject("invalid-model", Some(id.clone()));
    };
    let mut fallback_models: Vec<AgentModelPin> = Vec::new();
    for value in fm_list(&front, "fallbackmodels") {
        let Some(pin) = pin_from_text(&value) else {
            return reject("invalid-fallback-model", Some(id.clone()));
        };
        if !fallback_models.contains(&pin) {
            fallback_models.push(pin);
        }
    }

    let thinking_level = fm_scalar(&front, "thinkinglevel")
        .map(|value| value.trim().to_lowercase())
        .filter(|value| THINKING_LEVELS.contains(&value.as_str()));

    let max_tokens = fm_scalar(&front, "maxtokens").and_then(|value| {
        let trimmed = value.trim();
        if trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        match trimmed.parse::<i64>() {
            Ok(0) => None,
            Ok(parsed) if (1..=200_000).contains(&parsed) => Some(parsed as u32),
            Ok(parsed) if parsed > 200_000 => Some(200_000),
            _ => None,
        }
    });

    let idle_timeout_seconds = timeout_value(
        &front,
        &["idletimeout", "idletimeoutseconds"],
        DEFAULT_IDLE_TIMEOUT_SECONDS,
        10,
        21_600,
    );
    let max_duration_seconds = timeout_value(
        &front,
        &["maxduration", "maxdurationseconds"],
        DEFAULT_MAX_DURATION_SECONDS,
        60,
        21_600,
    );

    // Adopted records still diagnose retired keys, one per key, with no
    // prompt text in the message.
    let retired_diagnostics: Vec<AgentDiagnostic> = RETIRED_AGENT_KEYS
        .iter()
        .filter(|key| front.contains_key(**key))
        .map(|key| AgentDiagnostic {
            path: Some(path.to_string_lossy().to_string()),
            scope: Some(scope.to_string()),
            agent_id: Some(id.clone()),
            message: format!(
                "retired-key: ignoring retired `{key}` key: it is not part of an agent definition"
            ),
        })
        .collect();
    let updated_at = file_timestamp(path);
    let display = path.to_string_lossy().to_string();
    (
        Some(AgentRecord {
            id,
            name,
            description,
            prompt: prompt.to_string(),
            tools,
            model,
            fallback_models: if fallback_models.is_empty() {
                None
            } else {
                Some(fallback_models)
            },
            thinking_level,
            max_tokens,
            idle_timeout_seconds,
            max_duration_seconds,
            scope: scope.to_string(),
            source: Some(AgentSource {
                scope: scope.to_string(),
                path: Some(display.clone()),
            }),
            project_path: if scope == "project" {
                path_project(path).map(str::to_string)
            } else {
                None
            },
            path: Some(display),
            // Activation lives in capability state, never in the document. A scan
            // only records the definition; the registry fills in `enabled`.
            enabled: true,
            enabled_source: None,
            global_enabled: None,
            size_bytes: raw.len() as u64,
            created_at: updated_at.clone(),
            updated_at,
        }),
        retired_diagnostics,
    )
}

pub(super) fn builtin_definitions() -> Vec<AgentRecord> {
    let now = Utc::now().to_rfc3339();
    vec![
        builtin_record(
            BUILTIN_DEFAULT_AGENT_ID,
            "Default",
            "The default PI-Desktop agent.",
            super::BUILTIN_DEFAULT_AGENT_PROMPT,
            &now,
        ),
        builtin_record(
            BUILTIN_GENERAL_AGENT_ID,
            "General",
            "A general-purpose agent.",
            "You are a general-purpose agent. Do the work your current assignment names,\nread the files you will rely on or change first, keep changes scoped to the\nassignment, and run the validation it names.",
            &now,
        ),
    ]
}

fn builtin_record(id: &str, name: &str, description: &str, prompt: &str, now: &str) -> AgentRecord {
    AgentRecord {
        id: id.to_string(),
        name: name.to_string(),
        description: description.to_string(),
        prompt: prompt.to_string(),
        tools: AgentTools::Star,
        model: None,
        fallback_models: None,
        thinking_level: None,
        max_tokens: None,
        idle_timeout_seconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
        max_duration_seconds: DEFAULT_MAX_DURATION_SECONDS,
        scope: "builtin".to_string(),
        source: None,
        project_path: None,
        path: None,
        // Builtins have no file; the registry fills in `enabled` from
        // capability state like every other definition.
        enabled: true,
        enabled_source: None,
        global_enabled: None,
        size_bytes: prompt.len() as u64,
        created_at: now.to_string(),
        updated_at: now.to_string(),
    }
}

pub(super) fn builtin_definition() -> AgentRecord {
    builtin_definitions()
        .into_iter()
        .next()
        .expect("builtin definitions are never empty")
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
    capability_dir(CapabilityLevel::Project, Some(path), AGENT_LEAF).ok()
}
