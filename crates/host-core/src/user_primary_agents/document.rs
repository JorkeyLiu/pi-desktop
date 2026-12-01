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
            "PRIMARY_AGENT_INVALID: {label} \"{normalized}\" is a block scalar indicator and cannot be stored as a frontmatter value"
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

/// One edit to the optional `name` field of an existing document.
pub(super) enum NameEdit {
    /// Leave the document's `name` line (or its absence) exactly as it is.
    Keep,
    /// Remove the field entirely.
    Remove,
    /// Replace it with this display text.
    Set(String),
}

pub(super) fn render_document(
    id: &str,
    name: Option<&str>,
    description: &str,
    prompt: &str,
) -> String {
    let mut output = String::from("---\n");
    output.push_str(&format!("id: {}\n", scalar(id)));
    if let Some(name) = name {
        output.push_str(&format!("name: {}\n", scalar(name)));
    }
    if !description.trim().is_empty() {
        output.push_str(&format!("description: {}\n", scalar(description)));
    }
    output.push_str("---\n\n");
    output.push_str(prompt.trim());
    output.push('\n');
    output
}

/// Rewrite the owned fields (`id`, the requested `name` edit, `description`)
/// and the Markdown body of an existing user document while leaving every
/// other frontmatter line — unknown keys, comments, ordering, quoting —
/// exactly as the user wrote it. A field that uses a block scalar
/// (`description: |`) is replaced together with its continuation lines
/// instead of leaving them orphaned. A file with no readable frontmatter
/// block is rendered fresh: there is nothing structured to preserve, so a
/// `NameEdit::Keep` becomes an absent name.
pub(super) fn update_document(
    current: &str,
    id: &str,
    name: &NameEdit,
    description: &str,
    prompt: &str,
) -> String {
    let render_fresh = || {
        let name = match name {
            NameEdit::Set(value) => Some(value.as_str()),
            _ => None,
        };
        render_document(id, name, description, prompt)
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
    let mut index = 0;
    while index < block.len() {
        let line = &block[index];
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let content = trimmed.trim();
        let indented = trimmed.starts_with(' ') || trimmed.starts_with('\t');
        let editable = !indented && !content.is_empty() && !content.starts_with('#');
        let field = editable.then(|| trimmed.split_once(':'));
        match field.flatten() {
            Some((key, raw_value)) => {
                let key = key.trim().to_lowercase();
                if matches!(key.as_str(), "id" | "name" | "description") {
                    index += 1;
                    if is_block_scalar_indicator(raw_value.trim()) {
                        // Drop the scalar's continuation lines: they belong to
                        // the value being replaced.
                        while index < block.len() {
                            let next = block[index].trim_end_matches(['\r', '\n']);
                            let next_indented = next.starts_with(' ') || next.starts_with('\t');
                            if next_indented || next.trim().is_empty() {
                                index += 1;
                            } else {
                                break;
                            }
                        }
                    }
                    match key.as_str() {
                        "id" => {
                            out.push(format!("id: {}\n", scalar(id)));
                            wrote_id = true;
                        }
                        "name" => match name {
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
                        _ => {
                            wrote_description = true;
                            if !description.trim().is_empty() {
                                out.push(format!("description: {}\n", scalar(description)));
                            }
                        }
                    }
                    continue;
                }
                out.push(format!("{trimmed}\n"));
                index += 1;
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
    if let NameEdit::Set(value) = name {
        if !wrote_name {
            out.insert(1, format!("name: {}\n", scalar(value)));
        }
    }
    if !wrote_description && !description.trim().is_empty() {
        out.push(format!("description: {}\n", scalar(description)));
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
