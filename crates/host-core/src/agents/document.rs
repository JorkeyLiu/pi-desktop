//! The Markdown document the registry reads and writes.
//!
//! The document is a small, deliberately shallow frontmatter block plus a
//! Markdown body:
//!
//! ```text
//! ---
//! id: scout
//! name: Scout
//! description: Finds things.
//! ---
//!
//! You scout.
//! ```
//!
//! `id` is the definition's identity and is always written; `name` and
//! `description` are optional display text. Readers use the shared
//! `parse_front_matter` in `agent_capabilities` for the document body, and
//! decode the owned scalar fields (`id`, `name`, `description`) themselves:
//! the shared splitter strips YAML quoting at the edge of a value, so a
//! display string that begins or ends with `"` or `'` would lose those
//! characters. This module writes a display value as a plain scalar when the
//! plain form already round-trips, and as a double-quoted scalar with `\` and
//! `"` escaped otherwise; `read_scalar` decodes the quoted form exactly and
//! falls back to the shared parser's value for everything else (`name: "Scout"`
//! from a hand-written file included).
//!
//! This format is the host's own shallow frontmatter, not a general YAML
//! serializer: only the owned scalar fields are written, nested maps and
//! block scalars are never emitted, and the quoted form decodes only `\`,
//! `"`, `\n`, `\t`, and `\r`. Unknown escapes are kept verbatim rather than
//! reinterpreted. A bare block scalar indicator as the whole value is rejected
//! instead of written.

use anyhow::{bail, Result};

pub(super) const MAX_NAME_CHARS: usize = 80;
pub(super) const MAX_DESCRIPTION_CHARS: usize = 400;

/// Frontmatter values that the reader would treat as a block scalar start.
pub(super) fn is_block_scalar_indicator(value: &str) -> bool {
    matches!(value, "|" | "|-" | "|+" | ">" | ">-" | ">+")
}

pub(super) fn clip(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

/// Display text is written into single-line frontmatter. Fold control
/// characters (newlines included) into spaces and collapse whitespace so a
/// name can never break the document it is written into.
pub(super) fn single_line(value: &str) -> String {
    value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Normalize one display value for storage, rejecting the single shape the
/// document format cannot carry.
pub(super) fn display_text(value: &str, max_chars: usize, label: &str) -> Result<String> {
    let normalized = clip(&single_line(value), max_chars);
    if is_block_scalar_indicator(&normalized) {
        bail!(
            "AGENT_INVALID: {label} \"{normalized}\" is a block scalar indicator and cannot be stored as a frontmatter value"
        );
    }
    Ok(normalized)
}

/// Characters that force the quoted form: a quote character anywhere (the
/// reader would strip it at the edge), a mapping or comment separator, or a
/// leading character an external YAML reader would take as an indicator
/// rather than as scalar text.
fn needs_quoting(value: &str) -> bool {
    let indicator_start = matches!(
        value.chars().next(),
        Some(
            '#' | '&'
                | '*'
                | '!'
                | '|'
                | '>'
                | '%'
                | '@'
                | '`'
                | '['
                | ']'
                | '{'
                | '}'
                | ','
                | '-'
                | '?'
                | ':'
                | '"'
                | '\''
        )
    );
    indicator_start
        || value.chars().any(|ch| ch == '"' || ch == '\'')
        || value.contains(": ")
        || value.contains(" #")
}

/// Encode one display value as the frontmatter scalar this module writes.
///
/// The plain form is kept for ordinary text so the document looks like the
/// Markdown a user writes by hand; the quoted form is used only when plain
/// text cannot represent the value.
pub(super) fn scalar(value: &str) -> String {
    if !needs_quoting(value) {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// Decode one balanced quoted scalar; `None` means "not a quoted scalar" and
/// the caller keeps the shared parser's historical value.
fn decode_scalar(value: &str) -> Option<String> {
    if value.len() < 2 {
        return None;
    }
    if let Some(inner) = value
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    {
        return Some(unescape_double(inner));
    }
    value
        .strip_prefix('\'')
        .and_then(|rest| rest.strip_suffix('\''))
        .map(|inner| inner.replace("''", "'"))
}

fn unescape_double(inner: &str) -> String {
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('\\') => out.push('\\'),
            Some('"') => out.push('"'),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            // Never reinterpret an escape this writer did not produce.
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// Lines between the two `---` delimiters, using the same boundary rules as
/// the shared parser: a first line that is `---` plus only whitespace, and a
/// later line whose trimmed text is `---`.
fn front_matter_lines(raw: &str) -> Option<Vec<&str>> {
    let text = raw.trim_start_matches('\u{feff}');
    let mut lines = text.split('\n');
    let head = lines.next()?.trim_end();
    head.strip_prefix("---")
        .filter(|rest| rest.trim().is_empty())?;
    let mut block = Vec::new();
    for line in lines {
        if line.trim() == "---" {
            return Some(block);
        }
        block.push(line);
    }
    None
}

/// The raw, undecoded text of one top-level `key: value` line. The last
/// occurrence wins, matching the shared parser's map insert order. A value
/// that starts a block scalar has no scalar text and yields `None`.
fn raw_scalar<'a>(raw: &'a str, key: &str) -> Option<&'a str> {
    let block = front_matter_lines(raw)?;
    let mut found = None;
    for line in block {
        let content = line.trim();
        if content.is_empty() || content.starts_with('#') {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            continue;
        }
        let Some((line_key, value)) = line.split_once(':') else {
            continue;
        };
        if line_key.trim().to_lowercase() != key {
            continue;
        }
        let value = value.trim();
        if is_block_scalar_indicator(value) {
            found = None;
            continue;
        }
        found = Some(value);
    }
    found
}

/// Read one owned display field: the exact value this writer stored when the
/// line is a balanced quoted scalar, otherwise the value the shared parser
/// produced (which is how every earlier file was read).
pub(super) fn read_scalar(raw: &str, key: &str, shared: Option<&String>) -> Option<String> {
    raw_scalar(raw, key)
        .and_then(decode_scalar)
        .or_else(|| shared.cloned())
}

/// One frontmatter value: a scalar or a list (inline `[...]` kept as scalar
/// text until `fm_list` splits it, mirroring the shared parser).
pub(super) type FrontValueMap = std::collections::BTreeMap<String, FrontValue>;

#[derive(Debug, Clone, PartialEq)]
pub(super) enum FrontValue {
    Scalar(String),
    List(Vec<String>),
}

fn normalize_key(key: &str) -> String {
    key.trim()
        .to_lowercase()
        .chars()
        .filter(|ch| *ch != '-' && *ch != '_' && !ch.is_whitespace())
        .collect()
}

fn unquote_simple(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2 {
        let first = trimmed.chars().next().unwrap();
        let last = trimmed.chars().last().unwrap();
        if (first == '"' || first == '\'') && first == last {
            return trimmed[1..trimmed.len() - 1].to_string();
        }
    }
    trimmed.to_string()
}

/// Flat frontmatter subset mirroring the shared `splitFrontmatter`: keys are
/// normalized (lowercase, `-`/space/`_` removed), `- item` lines attach to
/// the last key, and an empty value starts a block list.
pub(super) fn front_value_map(raw: &str) -> (FrontValueMap, String) {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    if !normalized.starts_with("---\n") {
        return (Default::default(), normalized.trim().to_string());
    }
    let Some(end) = normalized[3..].find("\n---") else {
        return (Default::default(), normalized.trim().to_string());
    };
    let block = &normalized[4..3 + end];
    let after = &normalized[3 + end + 4..];
    let body = after
        .trim_start_matches([' ', '\t'])
        .trim_start_matches('\n');
    let mut map: FrontValueMap = Default::default();
    let mut last_key: Option<String> = None;
    for line in block.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let stripped = line.trim_start_matches([' ', '\t']);
        let item = stripped
            .strip_prefix("- ")
            .or_else(|| stripped.strip_prefix("-\t"));
        if let (Some(item), Some(key)) = (item, last_key.clone()) {
            let value = unquote_simple(item);
            let entry = map
                .entry(key)
                .or_insert_with(|| FrontValue::List(Vec::new()));
            if !matches!(entry, FrontValue::List(_)) {
                *entry = FrontValue::List(Vec::new());
            }
            if let FrontValue::List(list) = entry {
                if !value.is_empty() {
                    list.push(value);
                }
            }
            continue;
        }
        let Some((raw_key, raw_value)) = line.split_once(':') else {
            continue;
        };
        let k = raw_key.trim();
        let key_ok = !k.is_empty()
            && k.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic())
            && k.chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | ' '));
        if !key_ok {
            continue;
        }
        let key = normalize_key(raw_key);
        last_key = Some(key.clone());
        let value = raw_value.trim();
        if value.is_empty() {
            map.insert(key, FrontValue::List(Vec::new()));
        } else {
            map.insert(key, FrontValue::Scalar(unquote_simple(value)));
        }
    }
    (map, body.trim().to_string())
}

/// Mirror of the shared `asScalar`.
pub(super) fn fm_scalar(map: &FrontValueMap, key: &str) -> Option<String> {
    match map.get(key) {
        Some(FrontValue::Scalar(value)) if !value.is_empty() => Some(value.clone()),
        Some(FrontValue::List(list)) if list.len() == 1 => Some(list[0].clone()),
        _ => None,
    }
}

/// Mirror of the shared `asList`.
pub(super) fn fm_list(map: &FrontValueMap, key: &str) -> Vec<String> {
    match map.get(key) {
        Some(FrontValue::List(list)) => list.clone(),
        Some(FrontValue::Scalar(value)) => {
            let inner = value.strip_prefix('[').unwrap_or(value);
            let inner = inner.strip_suffix(']').unwrap_or(inner);
            inner
                .split(',')
                .map(unquote_simple)
                .filter(|entry| !entry.is_empty())
                .collect()
        }
        None => Vec::new(),
    }
}

/// One edit to the optional `name` field of an existing document.
#[derive(Debug, Clone)]
pub(super) enum NameEdit {
    /// Leave the document's `name` line (or its absence) exactly as it is.
    Keep,
    /// Remove the field entirely.
    Remove,
    /// Replace it with this display text.
    Set(String),
}

fn tools_line(tools: &crate::agents::AgentTools) -> String {
    match tools {
        crate::agents::AgentTools::Star => "tools: \"*\"".to_string(),
        crate::agents::AgentTools::List(list) => format!("tools: [{}]", list.join(", ")),
    }
}

fn pin_text(pin: &crate::agents::AgentModelPin) -> String {
    format!("{}/{}", pin.provider_id, pin.model_id)
}

/// One update's edits beyond `id`/`name`/`description`/prompt. `None` keeps
/// the stored line verbatim; `Some(None)` removes the key; `Some(Some(v))`
/// writes `v`. Tools/idle/duration have no clear state (`None` keeps).
#[derive(Debug, Clone)]
pub(super) struct AgentDocEdit {
    pub name: NameEdit,
    pub description: String,
    pub tools: Option<crate::agents::AgentTools>,
    pub model: Option<Option<crate::agents::AgentModelPin>>,
    pub fallback_models: Option<Option<Vec<crate::agents::AgentModelPin>>>,
    pub thinking_level: Option<Option<String>>,
    pub max_tokens: Option<Option<u32>>,
    pub idle_timeout_seconds: Option<u32>,
    pub max_duration_seconds: Option<u32>,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn render_document(
    id: &str,
    name: Option<&str>,
    description: &str,
    prompt: &str,
    tools: &crate::agents::AgentTools,
    model: Option<&crate::agents::AgentModelPin>,
    fallback_models: &[crate::agents::AgentModelPin],
    thinking_level: Option<&str>,
    max_tokens: Option<u32>,
    idle_timeout_seconds: u32,
    max_duration_seconds: u32,
) -> String {
    let mut output = String::from("---\n");
    output.push_str(&format!("id: {}\n", scalar(id)));
    if let Some(name) = name {
        output.push_str(&format!("name: {}\n", scalar(name)));
    }
    output.push_str(&format!("description: {}\n", scalar(description)));
    output.push_str(&tools_line(tools));
    output.push('\n');
    if let Some(pin) = model {
        output.push_str(&format!("model: {}\n", scalar(&pin_text(pin))));
    }
    if !fallback_models.is_empty() {
        let pins: Vec<String> = fallback_models.iter().map(pin_text).collect();
        output.push_str(&format!("fallbackModels: [{}]\n", pins.join(", ")));
    }
    if let Some(level) = thinking_level {
        output.push_str(&format!("thinkingLevel: {level}\n"));
    }
    if let Some(cap) = max_tokens {
        output.push_str(&format!("maxTokens: {cap}\n"));
    }
    output.push_str(&format!("idleTimeoutSeconds: {idle_timeout_seconds}\n"));
    output.push_str(&format!("maxDurationSeconds: {max_duration_seconds}\n"));
    output.push_str("---\n\n");
    output.push_str(prompt.trim());
    output.push('\n');
    output
}

fn key_norm(key: &str) -> String {
    normalize_key(key)
}

/// Rewrite the owned fields and the Markdown body of an existing document
/// while leaving every other frontmatter line — unknown keys, comments,
/// ordering, quoting — exactly as the user wrote it. A replaced field drops
/// its continuation lines (block scalar content, block-list items). When a
/// `model` edit is present, a stray `provider:` line is dropped with it: the
/// canonical writer never emits the pair form. A file with no readable
/// frontmatter block is rendered fresh.
pub(super) fn update_document(
    current: &str,
    id: &str,
    edit: &AgentDocEdit,
    prompt: &str,
) -> String {
    let render_fresh = || {
        let name = match &edit.name {
            NameEdit::Set(value) => Some(value.as_str()),
            _ => None,
        };
        let tools = edit
            .tools
            .clone()
            .unwrap_or(crate::agents::AgentTools::Star);
        let model = edit.model.clone().flatten();
        let fallback = edit.fallback_models.clone().flatten().unwrap_or_default();
        let thinking = edit.thinking_level.clone().flatten();
        render_document(
            id,
            name,
            &edit.description,
            prompt,
            &tools,
            model.as_ref(),
            &fallback,
            thinking.as_deref(),
            edit.max_tokens.flatten(),
            edit.idle_timeout_seconds.unwrap_or(300),
            edit.max_duration_seconds.unwrap_or(21600),
        )
    };
    let text = current.trim_start_matches('\u{feff}');
    let mut lines = text.split_inclusive('\n');
    let Some(first) = lines.next() else {
        return render_fresh();
    };
    if first.trim_end_matches(['\n', '\r']).trim() != "---" {
        return render_fresh();
    }
    let mut block: Vec<String> = Vec::new();
    let mut closed = false;
    for line in lines {
        if line.trim_end_matches(['\r', '\n']).trim() == "---" {
            closed = true;
            break;
        }
        block.push(line.to_string());
    }
    if !closed {
        return render_fresh();
    }

    let mut out: Vec<String> = Vec::new();
    let mut wrote_id = false;
    let mut wrote_name = false;
    let mut wrote_description = false;
    let mut wrote_tools = false;
    let mut wrote_model = false;
    let mut wrote_fallback = false;
    let mut wrote_thinking = false;
    let mut wrote_max_tokens = false;
    let mut wrote_idle = false;
    let mut wrote_duration = false;
    let mut index = 0;
    while index < block.len() {
        let line = &block[index];
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let content = trimmed.trim();
        let indented = trimmed.starts_with(' ') || trimmed.starts_with('\t');
        let editable = !indented && !content.is_empty() && !content.starts_with('#');
        let field = editable.then(|| trimmed.split_once(':'));
        match field.flatten() {
            Some((raw_key, _value)) => {
                let key = key_norm(raw_key);
                let slot = match key.as_str() {
                    "id" => Some("id"),
                    "name" => Some("name"),
                    "description" => Some("description"),
                    "tools" => Some("tools"),
                    "model" => Some("model"),
                    "fallbackmodels" => Some("fallback"),
                    "thinkinglevel" => Some("thinking"),
                    "maxtokens" => Some("maxtokens"),
                    "idletimeout" | "idletimeoutseconds" => Some("idle"),
                    "maxduration" | "maxdurationseconds" => Some("duration"),
                    "provider" => Some("provider"),
                    _ => None,
                };
                let Some(slot) = slot else {
                    out.push(format!("{trimmed}\n"));
                    index += 1;
                    continue;
                };
                index += 1;
                // Drop continuation lines only when this edit replaces or
                // clears the value: indented block-scalar content and
                // block-list items belong to it. A kept value (including a
                // hand-written block list) survives byte-for-byte.
                let replacing = match slot {
                    "id" | "description" => true,
                    "name" => !matches!(edit.name, NameEdit::Keep),
                    "tools" => edit.tools.is_some(),
                    "model" | "provider" => edit.model.is_some(),
                    "fallback" => edit.fallback_models.is_some(),
                    "thinking" => edit.thinking_level.is_some(),
                    "maxtokens" => edit.max_tokens.is_some(),
                    "idle" => edit.idle_timeout_seconds.is_some(),
                    "duration" => edit.max_duration_seconds.is_some(),
                    _ => false,
                };
                if replacing {
                    while index < block.len() {
                        let next = block[index].trim_end_matches(['\r', '\n']);
                        if next.starts_with(' ') || next.starts_with('\t') {
                            index += 1;
                        } else {
                            break;
                        }
                    }
                }
                match slot {
                    "id" => {
                        out.push(format!("id: {}\n", scalar(id)));
                        wrote_id = true;
                    }
                    "name" => match &edit.name {
                        NameEdit::Keep => {
                            out.push(format!("{trimmed}\n"));
                            wrote_name = true;
                        }
                        NameEdit::Remove => {}
                        NameEdit::Set(value) => {
                            out.push(format!("name: {}\n", scalar(value)));
                            wrote_name = true;
                        }
                    },
                    "description" => {
                        wrote_description = true;
                        if !edit.description.trim().is_empty() {
                            out.push(format!("description: {}\n", scalar(&edit.description)));
                        }
                    }
                    "tools" => match &edit.tools {
                        Some(tools) => {
                            out.push(format!("{}\n", tools_line(tools)));

                            wrote_tools = true;
                        }
                        None => out.push(format!("{trimmed}\n")),
                    },
                    "model" => match &edit.model {
                        Some(Some(pin)) => {
                            out.push(format!("model: {}\n", scalar(&pin_text(pin))));
                            wrote_model = true;
                        }
                        Some(None) => {}
                        None => out.push(format!("{trimmed}\n")),
                    },
                    "fallback" => match &edit.fallback_models {
                        Some(Some(pins)) => {
                            // An empty list clears the field: omit the line
                            // entirely, matching the append path below and
                            // `render_document`, instead of writing `[]`.
                            if !pins.is_empty() {
                                let texts: Vec<String> = pins.iter().map(pin_text).collect();
                                out.push(format!("fallbackModels: [{}]\n", texts.join(", ")));
                            }
                            wrote_fallback = true;
                        }
                        Some(None) => {}
                        None => out.push(format!("{trimmed}\n")),
                    },
                    "thinking" => match &edit.thinking_level {
                        Some(Some(level)) => {
                            out.push(format!("thinkingLevel: {level}\n"));
                            wrote_thinking = true;
                        }
                        Some(None) => {}
                        None => out.push(format!("{trimmed}\n")),
                    },
                    "maxtokens" => match &edit.max_tokens {
                        Some(Some(cap)) => {
                            out.push(format!("maxTokens: {cap}\n"));
                            wrote_max_tokens = true;
                        }
                        Some(None) => {}
                        None => out.push(format!("{trimmed}\n")),
                    },
                    "idle" => match edit.idle_timeout_seconds {
                        Some(value) => {
                            out.push(format!("idleTimeoutSeconds: {value}\n"));
                            wrote_idle = true;
                        }
                        None => out.push(format!("{trimmed}\n")),
                    },
                    "duration" => match edit.max_duration_seconds {
                        Some(value) => {
                            out.push(format!("maxDurationSeconds: {value}\n"));
                            wrote_duration = true;
                        }
                        None => out.push(format!("{trimmed}\n")),
                    },
                    // `provider` only pairs with `model`; an edit to `model`
                    // supersedes it, otherwise the hand-written pair survives.
                    "provider" => {
                        if edit.model.is_none() {
                            out.push(format!("{trimmed}\n"));
                        }
                    }
                    _ => unreachable!(),
                }
                continue;
            }
            None => {
                out.push(format!("{trimmed}\n"));
                index += 1;
            }
        }
    }
    if !wrote_id {
        out.insert(0, format!("id: {}\n", scalar(id)));
    }
    if let NameEdit::Set(value) = &edit.name {
        if !wrote_name {
            out.insert(1, format!("name: {}\n", scalar(value)));
        }
    }
    if !wrote_description && !edit.description.trim().is_empty() {
        out.push(format!("description: {}\n", scalar(&edit.description)));
    }
    if let Some(tools) = &edit.tools {
        if !wrote_tools {
            out.push(format!("{}\n", tools_line(tools)));
        }
    }
    if let Some(Some(pin)) = &edit.model {
        if !wrote_model {
            out.push(format!("model: {}\n", scalar(&pin_text(pin))));
        }
    }
    if let Some(Some(pins)) = &edit.fallback_models {
        if !wrote_fallback && !pins.is_empty() {
            let texts: Vec<String> = pins.iter().map(pin_text).collect();
            out.push(format!("fallbackModels: [{}]\n", texts.join(", ")));
        }
    }
    if let Some(Some(level)) = &edit.thinking_level {
        if !wrote_thinking {
            out.push(format!("thinkingLevel: {level}\n"));
        }
    }
    if let Some(Some(cap)) = &edit.max_tokens {
        if !wrote_max_tokens {
            out.push(format!("maxTokens: {cap}\n"));
        }
    }
    if let Some(value) = edit.idle_timeout_seconds {
        if !wrote_idle {
            out.push(format!("idleTimeoutSeconds: {value}\n"));
        }
    }
    if let Some(value) = edit.max_duration_seconds {
        if !wrote_duration {
            out.push(format!("maxDurationSeconds: {value}\n"));
        }
    }

    let mut document = String::from("---\n");
    for line in &out {
        document.push_str(line);
    }
    document.push_str("---\n\n");
    document.push_str(prompt.trim());
    document.push('\n');
    document
}
