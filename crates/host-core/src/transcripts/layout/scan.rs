//! Scanning transcript lines into a layout: the bounded top-level probes
//! (parent, announce stamp, anchor, Task identity) that classify a line
//! without decoding its body, and the append-only scan that extends a
//! known complete-line prefix to EOF, torn tail excluded.

use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::Path,
};

use anyhow::{Context, Result};
use serde_json::Value;

use super::super::{sniff_line_kind, transcript_path};
use super::{identity::file_identity, TaskCallIndex, TranscriptLayout};

pub(super) fn scan_current_file(data_dir: &Path, session_id: &str) -> Result<TranscriptLayout> {
    let path = transcript_path(data_dir, session_id)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TranscriptLayout::default())
        }
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    let identity = file_identity(&path, &metadata);
    scan_layout(&path, TranscriptLayout::empty(identity))
}

/// What the append scan needs from one message line. Parent identity is found
/// with a bounded byte scan; only Task rows are decoded.
struct MessageProbe {
    parent_call_id: Option<String>,
    nested_parent: bool,
    announce_order: Option<i64>,
    context_anchor: Option<i64>,
    task: Option<ProbedTask>,
}

struct ProbedTask {
    call_id: Option<String>,
    delegation_id: Option<String>,
    resume: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskLineProbe {
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    blocks: Vec<TaskBlockProbe>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskBlockProbe {
    #[serde(rename = "type", default)]
    kind: Option<String>,
    #[serde(default)]
    call_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    args: Option<Value>,
    #[serde(default)]
    result: Option<Value>,
}

/// Read the JSON string value that follows `marker` (`"role":` etc.) without
/// decoding the rest of the line.
fn probe_string(line: &str, marker: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut index = line.find(marker)? + marker.len();
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'"' {
        return None;
    }
    let (_, next) = super::super::scan_json_string(bytes, index)?;
    serde_json::from_slice::<String>(&bytes[index..next]).ok()
}

/// Read a top-level JSON number field without decoding the message body.
///
/// Only a key at object depth one counts: a nested `result.meta.announceOrder`
/// must never shadow the record's own field. Quoted text is skipped, so a
/// marker inside message content cannot impersonate a field either.
fn probe_top_level_number(line: &str, marker: &str) -> Option<i64> {
    let bytes = line.as_bytes();
    let needle = marker.as_bytes();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut found = None;
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if depth == 1 && bytes[index..].starts_with(needle) {
            let mut cursor = index + needle.len();
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            let mut end = cursor;
            if end < bytes.len() && bytes[end] == b'-' {
                end += 1;
            }
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end > cursor && !(end == cursor + 1 && bytes[cursor] == b'-') {
                found = line[cursor..end].parse::<i64>().ok();
            }
            index = end.max(index + needle.len());
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
        index += 1;
    }
    found
}

fn probe_message(line: &str) -> MessageProbe {
    let parent_call_id = probe_string(line, "\"parentToolCallId\":");
    let nested_parent = line.contains("\"nestedParentToolCallId\":\"");
    let task = line
        .contains("\"toolName\":\"Task\"")
        .then(|| {
            serde_json::from_str::<TaskLineProbe>(line)
                .ok()
                .and_then(|probe| {
                    if probe.tool_name.as_deref() != Some("Task") {
                        return None;
                    }
                    let block = probe
                        .blocks
                        .iter()
                        .find(|block| block.kind.as_deref() == Some("tool_call"))?;
                    if block.name.as_deref() != Some("Task") {
                        return None;
                    }
                    Some(ProbedTask {
                        call_id: block.call_id.clone().filter(|id| !id.is_empty()),
                        delegation_id: block
                            .result
                            .as_ref()
                            .and_then(|result| result.get("details"))
                            .and_then(|details| details.get("delegationId"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned),
                        resume: block
                            .args
                            .as_ref()
                            .and_then(|args| args.get("resume"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned),
                    })
                })
        })
        .flatten();
    MessageProbe {
        parent_call_id,
        nested_parent,
        announce_order: probe_top_level_number(line, "\"announceOrder\":")
            .filter(|order| *order > 0),
        context_anchor: probe_top_level_number(line, "\"contextAnchor\":")
            .filter(|anchor| *anchor > 0),
        task,
    }
}

/// Scan from the known complete-line prefix to EOF, extending the offsets and
/// the ownership / Task index.
pub(super) fn scan_layout(path: &Path, mut layout: TranscriptLayout) -> Result<TranscriptLayout> {
    layout.invalidate_canonical_ranks();
    if layout.message_child.len() != layout.message_offsets.len() {
        layout
            .message_child
            .resize_with(layout.message_offsets.len(), || None);
    }
    // This scan is about to extend the layout in place (or refresh a
    // copy-on-write clone, which already starts with no proofs): any
    // proven last line from before the extension may no longer be the
    // last copy, so clear before changing anything. Old readers keep
    // their own snapshot and its proofs untouched.
    layout.clear_proven_last();
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TranscriptLayout::default())
        }
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let mut offset = layout.file_len;
    let announce_start = layout.message_announce.len();
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .with_context(|| format!("seek {}", path.display()))?;
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        // A torn append is excluded until its newline arrives.
        if !line.ends_with('\n') {
            break;
        }
        let trimmed = line.trim_end();
        match sniff_line_kind(trimmed) {
            Some("message") => {
                let message_index = layout.message_offsets.len();
                let probe = probe_message(trimmed);
                let ownership = layout.extend_parent_call_id(probe.parent_call_id.as_deref());
                layout.message_offsets.push(offset);
                layout.message_parent.push(ownership);
                layout
                    .message_announce
                    .push(probe.announce_order.unwrap_or(0));
                layout
                    .message_anchor
                    .push(probe.context_anchor.unwrap_or(0));
                if let Some(task) = probe.task {
                    if let Some(call_id) = task.call_id {
                        layout.task_calls.push(TaskCallIndex {
                            message_index,
                            call_id,
                            delegation_id: task.delegation_id,
                            resume: task.resume,
                            nested_parent: probe.nested_parent,
                        });
                    }
                }
                if ownership.is_none() {
                    layout.top_level.push(message_index);
                }
                layout.message_child.push(None);
            }
            Some("child_ref") => {
                let message_index = layout.message_offsets.len();
                // A ref line is small: decode it whole. A corrupt ref falls
                // back to the bounded probes (parentage still indexes; the
                // resolving readers fail closed on the line itself).
                let parsed = super::super::child_pack::parse_ref_line(trimmed).ok();
                let (parent, announce, anchor, task, meta) = match &parsed {
                    Some(reference) => (
                        Some(reference.parent_tool_call_id.clone()),
                        reference.announce_order.filter(|order| *order > 0),
                        reference.context_anchor.filter(|anchor| *anchor > 0),
                        (reference.tool_name.as_deref() == Some("Task"))
                            .then(|| {
                                reference.call_id.as_ref().map(|call_id| TaskCallIndex {
                                    message_index,
                                    call_id: call_id.clone(),
                                    delegation_id: reference.delegation_id.clone(),
                                    resume: reference.resume.clone(),
                                    nested_parent: reference.nested_parent_tool_call_id.is_some(),
                                })
                            })
                            .flatten(),
                        Some(reference.meta_index()),
                    ),
                    None => (
                        probe_string(trimmed, "\"parentToolCallId\""),
                        probe_top_level_number(trimmed, "\"announceOrder\"")
                            .filter(|order| *order > 0),
                        probe_top_level_number(trimmed, "\"contextAnchor\"")
                            .filter(|anchor| *anchor > 0),
                        None,
                        None,
                    ),
                };
                let ownership = layout.extend_parent_call_id(parent.as_deref());
                layout.message_offsets.push(offset);
                layout.message_parent.push(ownership);
                layout.message_announce.push(announce.unwrap_or(0));
                layout.message_anchor.push(anchor.unwrap_or(0));
                if let Some(task) = task {
                    layout.task_calls.push(task);
                }
                if ownership.is_none() {
                    layout.top_level.push(message_index);
                }
                layout.message_child.push(meta);
            }
            Some("compaction") => layout.compaction_offsets.push(offset),
            _ => {}
        }
        offset += read as u64;
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    layout.file_len = offset;
    layout.rebuild_top_level();
    layout.extend_effective_coords(announce_start);
    Ok(layout)
}
