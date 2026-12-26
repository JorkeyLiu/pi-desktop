//! Session projections over the physical transcript: `Main` (parent rows
//! plus every compaction, structurally zero child-body I/O) and `Runtime`
//! (the sidecar cold-start slice per the runtime/rpc agreement). Neither is
//! a filtered full read: selection comes from the layout index, and only
//! rows the projection actually serves are resolved.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::Result;
use serde_json::Value;

use super::child_pack::{self, ChildRefMeta, PackReader};
use super::layout::session_layout;
use super::{read_transcript_indices_with_layout, MessageRecord, TranscriptRead};

/// Which slice of a session a read serves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionProjection {
    /// Parent rows only, plus the complete compaction chain.
    Main,
    /// Cold-start runtime slice: parents and structural children full,
    /// plain child tool bodies reduced to marked shells.
    Runtime,
}

/// Meta keys whose presence keeps a child tool row full (no reduction):
/// directive/streaming/attachment shapes whose meaning reduction would
/// change. Nested-parent rows are guarded by their ref field.
const NO_REDUCTION_META_KEYS: [&str; 8] = [
    "steering",
    "attachments",
    "command",
    "skillMentions",
    "sessionMessage",
    "voiceOrigin",
    "hostedSearch",
    "modelSystem",
];

fn no_reduction(meta: &child_pack::ChildRef) -> bool {
    if meta.nested_parent_tool_call_id.is_some() {
        return true;
    }
    let Some(meta_value) = &meta.meta else {
        return false;
    };
    if meta_value.get("status").and_then(Value::as_str) == Some("streaming") {
        return true;
    }
    NO_REDUCTION_META_KEYS
        .iter()
        .any(|key| meta_value.get(*key).is_some_and(|value| !value.is_null()))
}

pub fn read_session_projection(
    data_dir: &Path,
    session_id: &str,
    view: SessionProjection,
) -> Result<TranscriptRead> {
    match view {
        SessionProjection::Main => read_main(data_dir, session_id),
        SessionProjection::Runtime => read_runtime(data_dir, session_id),
    }
}

fn read_main(data_dir: &Path, session_id: &str) -> Result<TranscriptRead> {
    // Layout only: top-level indexes select owner-inline parent lines, and
    // the pack is never opened. A corrupt or missing pack (or an inline
    // child body on a legacy file) cannot fail this read.
    let layout = session_layout(data_dir, session_id)?;
    let selected: Vec<usize> = layout.top_level_indices().to_vec();
    let compactions = layout.compaction_offsets.clone();
    read_transcript_indices_with_layout(data_dir, session_id, &layout, &selected, &compactions)
}

fn read_runtime(data_dir: &Path, session_id: &str) -> Result<TranscriptRead> {
    // First-use migration makes every child a body-free ref, so shell facts
    // and kept-class facts come from the ref; frames are read only for
    // full rows. The validated layout answers the childless-v1 negative
    // without a stream rescan; when migration does run it invalidates
    // the layout, so refetch before deriving anything from it.
    let mut layout = session_layout(data_dir, session_id)?;
    if child_pack::migrate_if_needed_with_layout(data_dir, session_id, "", &layout)? {
        layout = session_layout(data_dir, session_id)?;
    }
    let total = layout.message_count();

    // Referenced parents and duplicated calls, derived from the layout
    // index (parent pool + indexed Task/ref call ids), never body scans.
    let referenced_parents: HashSet<String> = layout.parent_call_pool().iter().cloned().collect();
    // Count each PHYSICAL row's call id once: a nested Task child row is
    // both a task_calls entry and a child_ref, and counting both sources
    // would manufacture a duplicate that keeps it full forever.
    let task_call_by_index: HashMap<usize, &str> = layout
        .task_calls()
        .iter()
        .map(|task| (task.message_index, task.call_id.as_str()))
        .collect();
    let mut call_counts: HashMap<String, usize> = HashMap::new();
    for index in 0..total {
        let call_id = layout
            .child_call_id(index)
            .or_else(|| task_call_by_index.get(&index).copied());
        if let Some(call_id) = call_id {
            *call_counts.entry(call_id.to_string()).or_default() += 1;
        }
    }
    let duplicated_calls: HashSet<String> = call_counts
        .into_iter()
        .filter_map(|(call_id, count)| (count > 1).then_some(call_id))
        .collect();

    let path = super::transcript_path(data_dir, session_id)?;
    let mut reduced: HashMap<usize, MessageRecord> = HashMap::new();
    let mut full_indices: Vec<usize> = Vec::new();
    let mut reader: Option<super::LayoutLineReader> = None;
    let mut line = String::new();
    for index in 0..total {
        let Some(meta) = layout.child_ref(index) else {
            full_indices.push(index);
            continue;
        };
        let meta = meta.clone();
        // Classification needs the ref line itself (shell facts, guards);
        // the frame is read only when the row is served full.
        if reader.is_none() {
            match std::fs::File::open(&path) {
                Ok(file) => reader = Some(super::LayoutLineReader::new(file)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    full_indices.push(index);
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
        }
        let reader = reader.as_mut().expect("reader opened above");
        let offset = layout.message_offsets[index];
        reader.read_at(offset, "child_ref", &mut line)?;
        let reference = child_pack::parse_ref_line(&line)?;
        if reference.meta_index() != meta {
            return Err(super::layout::invalid_boundary());
        }
        let kept_full = reference.role != "tool"
            || no_reduction(&reference)
            || reference.tool_name.as_deref() == Some("Task")
            || reference.tool_name.as_deref() == Some("TaskWait")
            || reference.delegation_id.is_some()
            || reference.resume.is_some()
            || reference
                .call_id
                .as_deref()
                .is_some_and(|call_id| referenced_parents.contains(call_id))
            || reference
                .call_id
                .as_deref()
                .is_some_and(|call_id| duplicated_calls.contains(call_id));
        if kept_full {
            full_indices.push(index);
        } else {
            reduced.insert(index, child_pack::shell_record(&reference));
        }
    }

    let compactions = layout.compaction_offsets.clone();
    let mut read = read_transcript_indices_with_layout(
        data_dir,
        session_id,
        &layout,
        &full_indices,
        &compactions,
    )?;
    if reduced.is_empty() {
        return Ok(read);
    }
    // Merge shells back at their physical positions; full rows arrive in
    // physical order from the indices reader.
    let mut full_iter = read.messages.into_iter();
    let mut messages = Vec::with_capacity(total);
    for index in 0..total {
        if let Some(shell) = reduced.remove(&index) {
            messages.push(shell);
        } else {
            match full_iter.next() {
                Some(record) => messages.push(record),
                None => {
                    return Err(anyhow::anyhow!(
                        "runtime projection lost row {index} during merge"
                    ))
                }
            }
        }
    }
    read.messages = messages;
    Ok(read)
}

/// Resolve one indexed row's full record (projection helper for tests and
/// kept-class verification paths).
#[allow(dead_code)]
pub(crate) fn resolve_indexed(
    data_dir: &Path,
    session_id: &str,
    layout: &super::TranscriptLayout,
    index: usize,
    pack: &mut PackReader,
) -> Result<MessageRecord> {
    let meta: &ChildRefMeta = layout
        .child_ref(index)
        .ok_or_else(|| anyhow::anyhow!("row {index} is not a packed child"))?;
    let read = read_transcript_indices_with_layout(data_dir, session_id, layout, &[index], &[])?;
    let _ = (meta, pack);
    read.messages
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("row {index} missing"))
}
