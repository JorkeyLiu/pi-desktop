//! Unbounded runtime projection for sidecar cold start.
//!
//! Served only for the opted-in `session.get` shape parsed in
//! `rpc/mod.rs` (`runtimeProjection:true` with no scope and no window):
//! the same `SessionDetail` the uncapped read serves, but sourced from
//! `transcripts::read_session_projection(…, SessionProjection::Runtime)`
//! so the sidecar init path never materializes stripped child bodies.
//! Every other request shape keeps its existing answer exactly; this
//! module is unreachable from them.
//!
//! Row semantics are the uncapped read's, reused from the parent module:
//! summary first (unknown session → `None`), dedupe keep-last, Task
//! snapshot overlay, lossless `record_to_ui`, physical order. Canonical
//! coordinates and checkpoint reprojection are never derived by
//! enumerating the runtime subset alone (see `probe_layout_coords`,
//! which zips against every physical layout index, and the full
//! fallback): a subset enumeration would compress legacy barriers and
//! floored stamped runs, and a legacy (`sha256:`) prefix proof hashes
//! the full mixed line. Both therefore take either the layout zip the
//! scoped reads use or the full preimage, decided in
//! `runtime_coords_and_compactions`.
//!
//! Checkpoint validation goes through
//! `super::checkpoint_proof::{needs_full_read, resolve_chain_with_overlay}` (see
//! checkpoint-design.md): the fast path resolves the filed chain against
//! the parent slice of the runtime rows; any legacy/unknown scheme,
//! child anchor, or coordinate-bearing record falls back to resolving
//! against the full live line. Served messages stay the runtime subset
//! either way — only proof and coordinate work pay the full read.
//!
//! Child tool reduction mirrors the runtime agreement: non-tool child
//! rows and structural child tool rows (delegation starts, structured
//! delegation ids, referenced parents, duplicated calls) stay full;
//! storage shells already-reduced rows and marks them with the internal
//! `meta.runtimeChildPayload` carrier (consumed and removed here); the
//! four read-only tools (`Read`, `Glob`, `Grep`, `BrowserPreview`)
//! keep their exact `toolArgs`, lose only the result body, and earn a
//! `readResultLineCount` (JS `split("\n")` semantics, owned by
//! storage's `child_pack::read_result_line_count`) for the RPC wire
//! injection. Row shells are marked, never omitted, and never written
//! back (the RPC writers refuse `childPayloadSummary` rows).

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use serde_json::Value;

use super::{
    dedupe_records, fill_canonical_positions, first_position_map, reproject_compactions,
    session_summary, structured_delegation_id, ChildPayloadSummary, SessionDetail,
    SessionReadOptions, TranscriptPreimage, UiMessage,
};
use crate::db::Database;
use crate::transcripts::{self, CanonicalPosition, CompactionRecord, MessageRecord};

/// The internal meta key storage stamps on a ref-derived Runtime shell
/// (see rpc-design.md §6). Consumed here and removed before the record
/// reaches `record_to_ui`; never persisted, never on the wire.
const RUNTIME_CHILD_PAYLOAD_KEY: &str = transcripts::child_pack::RUNTIME_CHILD_PAYLOAD_KEY;

/// One served runtime detail plus the read-tool line counts the RPC
/// layer injects onto the wire `childPayloadSummary` objects (the
/// sessions-side `ChildPayloadSummary` has no such field yet).
pub(crate) struct RuntimeProjectionDetail {
    pub detail: SessionDetail,
    pub read_result_line_counts: HashMap<String, u64>,
}

/// Whether a tool name is one of the four read-only tools whose result
/// line count chain rebuilds preserve (exact match, mirroring the JS
/// `READ_TOOLS` set in `delegation-history.ts`).
pub(crate) fn is_read_tool_name(name: &str) -> bool {
    transcripts::child_pack::is_read_tool_name(Some(name))
}

/// Result line count with JS `text.split("\n").length` semantics,
/// delegated to storage's `child_pack::read_result_line_count` — the
/// one implementation (string result; else `content[]` block texts,
/// non-text blocks as `""`, joined with `"\n"`; else top-level
/// `text`; else none; `0` for none/empty, else newlines + 1) shared
/// with the shell carrier's precomputed count.
pub(crate) fn read_result_line_count_from_tool_result(raw: &Value) -> u64 {
    transcripts::child_pack::read_result_line_count(raw)
}

/// Facts storage stamped on a shell row before stripping it: the
/// original payload-presence summary (the `redact_child_payloads`
/// formula over the frame) plus, for a pre-stripped read-tool row, its
/// result line count.
#[derive(Default)]
struct ShellCarrier {
    has_content: bool,
    has_thinking: bool,
    read_result_line_count: Option<u64>,
}

/// Extract and remove every runtime carrier key from `record.meta`,
/// returning the shell facts it carried, or `None` when the row
/// arrived resolved and unstripped. Presence is the proof of
/// reduction, including a carrier that recorded `false`/`false`.
fn take_shell_carrier(record: &mut MessageRecord) -> Option<ShellCarrier> {
    let mut carrier = ShellCarrier::default();
    let mut present = false;
    let meta = record.meta.as_mut()?;
    let fields = meta.as_object_mut()?;
    if let Some(payload) = fields.remove(RUNTIME_CHILD_PAYLOAD_KEY) {
        present = true;
        carrier.has_content = payload
            .get("hasContent")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        carrier.has_thinking = payload
            .get("hasThinking")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        carrier.read_result_line_count = payload.get("readResultLineCount").and_then(Value::as_u64);
    }
    present.then_some(carrier)
}

/// Whether a live record is a parent (main) row under the checkpoint
/// definition: `meta.parentToolCallId` is not a string.
fn is_parent_record(record: &MessageRecord) -> bool {
    record
        .meta
        .as_ref()
        .and_then(|meta| meta.get("parentToolCallId"))
        .and_then(Value::as_str)
        .is_none()
}

/// First-occurrence canonical coordinates by message id:
/// `(canonical position, effective coord)`.
type CoordById = HashMap<String, (CanonicalPosition, i64)>;

/// The layout zip: first-occurrence coordinates plus whether the
/// line's effective coords overlap the raw stamp rule (the
/// `reproject_compactions` gate for overwriting a filed
/// `throughCoord`).
struct LayoutZip {
    coords: CoordById,
    overlaps: bool,
}

/// First-occurrence canonical coordinates for the pre-dedupe runtime
/// rows, zipped with the physical indexes the Runtime read itself
/// served: it merges shells and full rows back over
/// `0..layout.message_count()`, so every physical row must be
/// present exactly once, in order (children included — zipping only
/// `top_level_indices` would mismatch every delegated session and
/// force the full fallback). `None` on any mismatch (different row
/// count, a raced append, an unreadable layout); the caller then
/// takes the full fallback. First occurrence per id is the dedupe
/// guard: duplicated ids keep the earliest physical coordinate.
fn probe_layout_coords(
    db: &Database,
    id: &str,
    raw_runtime: &[MessageRecord],
) -> Option<LayoutZip> {
    let layout = transcripts::layout::session_layout(db.data_dir(), id).ok()?;
    if layout.message_count() != raw_runtime.len() {
        return None;
    }
    let mut coords: CoordById = HashMap::new();
    for (record, physical) in raw_runtime.iter().zip(0..layout.message_count()) {
        coords.entry(record.id.clone()).or_insert_with(|| {
            (
                layout.canonical_position(physical),
                layout.effective_coord(physical),
            )
        });
    }
    Some(LayoutZip {
        coords,
        overlaps: layout.coords_overlap(),
    })
}

/// Keep, in filing order, the source-less records and the source-bearing
/// records `resolve_chain` validated — the same filter
/// `project_compactions` applies.
fn filter_validated(
    filed: &[CompactionRecord],
    validated: &[CompactionRecord],
) -> Vec<CompactionRecord> {
    filed
        .iter()
        .filter(|record| {
            record.source.is_none() || validated.iter().any(|valid| valid.id == record.id)
        })
        .cloned()
        .collect()
}

/// Coordinates + validated chain for one runtime read. Fast path when
/// the checkpoint proof decides from the parent slice alone and the
/// layout zip held (coordinates, coord-bearing records included, are
/// reprojected from the zip); otherwise the full mixed preimage
/// decides proofs and coordinates exactly as the uncapped read does.
fn runtime_coords_and_compactions(
    db: &Database,
    id: &str,
    raw_runtime: &[MessageRecord],
    live_runtime: &[MessageRecord],
    filed: &[CompactionRecord],
) -> Result<(CoordById, Vec<CompactionRecord>)> {
    let main_slice: Vec<MessageRecord> = live_runtime
        .iter()
        .filter(|record| is_parent_record(record))
        .cloned()
        .collect();
    let layout_coords = probe_layout_coords(db, id, raw_runtime);
    let fast = layout_coords.is_some()
        && !super::checkpoint_proof::needs_full_read(&main_slice, filed, None);
    if fast {
        let zip = layout_coords.expect("fast path holds the layout zip");
        // Raw derivation for proofs filed before a covered Task row
        // settled (see resolve_chain_with_overlay): the deduped durable
        // parent slice before snapshot overlay.
        let raw_main_slice: Vec<MessageRecord> = dedupe_records(raw_runtime.to_vec())
            .into_iter()
            .filter(|record| is_parent_record(record))
            .collect();
        let validated = super::checkpoint_proof::resolve_chain_with_overlay(
            &main_slice,
            Some(&raw_main_slice),
            filed,
        )?;
        let mut projected = filter_validated(filed, &validated);
        // Coordinate-bearing records are reproducible from the zip
        // under the exact `reproject_compactions` rules (modern
        // appends stamp `throughCoord` at filing, so coord-bearing
        // is the normal case, not a fallback reason): through
        // position always by anchor id (missing anchor keeps filed);
        // through coord only on an overlapping line and only when
        // filed; logical coord/position always derived from the
        // logical id (unknown or absent serves None).
        for record in projected.iter_mut() {
            if let Some((position, _)) = zip.coords.get(&record.through_message_id) {
                record.through_position = Some(*position);
            }
            if zip.overlaps && record.through_coord.is_some() {
                if let Some((_, coord)) = zip.coords.get(&record.through_message_id) {
                    record.through_coord = Some(*coord);
                }
            }
            record.logical_through_position = record
                .logical_through_message_id
                .as_deref()
                .and_then(|logical| zip.coords.get(logical).map(|(position, _)| *position));
            record.logical_through_coord = record
                .logical_through_message_id
                .as_deref()
                .and_then(|logical| zip.coords.get(logical).map(|(_, coord)| *coord));
        }
        return Ok((zip.coords, projected));
    }
    let preimage = TranscriptPreimage::read(db, id)?;
    let coords = first_position_map(&preimage.records);
    let full_live = preimage.live_records(db, id)?;
    // Raw derivation alongside the live line, as in the uncapped read:
    // a proof filed against a still-running Task row settles under it.
    let validated = super::checkpoint_proof::resolve_chain_with_overlay(
        &full_live,
        Some(&dedupe_records(preimage.records.clone())),
        filed,
    )?;
    let mut projected = filter_validated(filed, &validated);
    reproject_compactions(&preimage.records, &mut projected);
    Ok((coords, projected))
}

/// Mark storage shells from their carriers and reduce resolved
/// read-tool child rows in place, returning the line counts for the
/// reduced read rows (carrier counts included). Guards mirror
/// `redact_child_payloads`: nested-parent, steering and other
/// non-plain shapes, referenced parents, and duplicated calls are
/// never reduced.
fn apply_runtime_reduction(
    messages: &mut [UiMessage],
    carriers: &HashMap<String, ShellCarrier>,
) -> HashMap<String, u64> {
    let mut counts: HashMap<String, u64> = HashMap::new();
    let referenced_parents: HashSet<String> = messages
        .iter()
        .filter_map(|message| message.parent_tool_call_id.clone())
        .collect();
    let mut call_rows: HashMap<String, usize> = HashMap::new();
    for message in messages.iter() {
        if let Some(call_id) = message
            .tool_call_id
            .as_deref()
            .filter(|call_id| !call_id.trim().is_empty())
        {
            *call_rows.entry(call_id.to_string()).or_insert(0) += 1;
        }
    }
    let duplicated_calls: HashSet<String> = call_rows
        .into_iter()
        .filter_map(|(call_id, rows)| (rows > 1).then_some(call_id))
        .collect();

    for message in messages.iter_mut() {
        // Storage shell: the carrier is the only proof it was reduced.
        if let Some(carrier) = carriers.get(&message.id) {
            if message.child_payload_summary.is_none() {
                message.child_payload_summary = Some(ChildPayloadSummary {
                    has_content: carrier.has_content,
                    has_thinking: carrier.has_thinking,
                });
            }
            if let Some(count) = carrier.read_result_line_count {
                counts.insert(message.id.clone(), count);
            }
            continue;
        }
        // Resolved read-tool child row: count, then strip only the
        // result body. `toolArgs` (the read target) stays verbatim.
        if message.child_payload_summary.is_some()
            || message.nested_parent_tool_call_id.is_some()
            || message.parent_tool_call_id.is_none()
            || message.role != "tool"
        {
            continue;
        }
        let Some(tool_name) = message.tool_name.as_deref() else {
            continue;
        };
        if !is_read_tool_name(tool_name) || structured_delegation_id(message).is_some() {
            continue;
        }
        if message.attachments.is_some()
            || message.command.is_some()
            || message.skill_mentions.is_some()
            || message.session_message.is_some()
            || message.voice_origin.is_some()
            || message.steering.is_some()
            || message.hosted_search.is_some()
            || message.model_system.is_some()
            || message.status.as_deref() == Some("streaming")
        {
            continue;
        }
        if let Some(call_id) = message.tool_call_id.as_deref() {
            if referenced_parents.contains(call_id) || duplicated_calls.contains(call_id) {
                continue;
            }
        }
        let Some(result) = message.tool_result.as_ref() else {
            continue;
        };
        let summary = ChildPayloadSummary {
            has_content: !message.content.trim().is_empty(),
            has_thinking: message
                .thinking
                .as_deref()
                .is_some_and(|thinking| !thinking.trim().is_empty()),
        };
        counts.insert(
            message.id.clone(),
            read_result_line_count_from_tool_result(result),
        );
        message.content.clear();
        message.thinking = None;
        message.thinking_signature = None;
        message.thinking_redacted = None;
        message.tool_result = None;
        message.provider_tool_call_id = None;
        message.child_payload_summary = Some(summary);
    }
    counts
}

/// Load a session detail through the Runtime projection: the uncapped
/// read's shape and live-row semantics over the storage Runtime slice.
/// `Ok(None)` for an unknown session, matching `session.get`.
pub(crate) fn get_session_runtime_projection(
    db: &Database,
    id: &str,
) -> Result<Option<RuntimeProjectionDetail>> {
    let Some(summary) = session_summary(db, id)? else {
        return Ok(None);
    };
    let read = transcripts::read_session_projection(
        db.data_dir(),
        id,
        transcripts::SessionProjection::Runtime,
    )?;
    let raw_runtime = read.messages;
    let mut live = dedupe_records(raw_runtime.clone());
    transcripts::snapshots::overlay(db.data_dir(), id, &mut live)?;
    let (coords, mut compactions) =
        runtime_coords_and_compactions(db, id, &raw_runtime, &live, &read.compactions)?;
    // Carriers are consumed off the live rows before conversion; keep
    // one copy of the parent slice's proofs untouched above (parent
    // rows never carry the carrier, and proofs ran on `live` already).
    let mut carriers: HashMap<String, ShellCarrier> = HashMap::new();
    for record in live.iter_mut() {
        if let Some(carrier) = take_shell_carrier(record) {
            carriers.insert(record.id.clone(), carrier);
        }
    }
    let mut messages = super::records_to_messages(live, &SessionReadOptions::default());
    let read_result_line_counts = apply_runtime_reduction(&mut messages, &carriers);
    fill_canonical_positions(&mut messages, &coords);
    let compaction = compactions.last().cloned();
    Ok(Some(RuntimeProjectionDetail {
        detail: SessionDetail {
            summary,
            messages,
            navigation_parent: None,
            message_start: None,
            message_end: None,
            has_more_after: None,
            has_more_before: None,
            compaction,
            compactions: std::mem::take(&mut compactions),
            history_scope: None,
            history_context: Vec::new(),
            history_runs: Vec::new(),
            order: None,
            main_display_projection: None,
        },
        read_result_line_counts,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_line_count_mirrors_js_split_semantics() {
        // JS: !text -> 0, else text.split("\n").length.
        assert_eq!(read_result_line_count_from_tool_result(&json!("")), 0);
        assert_eq!(read_result_line_count_from_tool_result(&json!("one")), 1);
        assert_eq!(
            read_result_line_count_from_tool_result(&json!("one\ntwo")),
            2
        );
        assert_eq!(
            read_result_line_count_from_tool_result(&json!("one\ntwo\n")),
            3
        );
        assert_eq!(read_result_line_count_from_tool_result(&json!("\n")), 2);
        // content[] blocks joined with "\n", non-text blocks as "".
        assert_eq!(
            read_result_line_count_from_tool_result(
                &json!({"content": [{"type": "text", "text": "a\nb"}, {"type": "image"}]})
            ),
            3 // "a\nb\n" splits to ["a", "b", ""]
        );
        assert_eq!(
            read_result_line_count_from_tool_result(&json!({"content": []})),
            0
        );
        // Top-level `text` fallback, and shapes with no text at all.
        assert_eq!(
            read_result_line_count_from_tool_result(&json!({"text": "x\ny"})),
            2
        );
        assert_eq!(
            read_result_line_count_from_tool_result(&json!({"content": "ignored-folder"})),
            0
        );
        assert_eq!(read_result_line_count_from_tool_result(&json!(42)), 0);
        assert_eq!(read_result_line_count_from_tool_result(&Value::Null), 0);
    }

    #[test]
    fn read_tool_names_are_exact() {
        for name in ["Read", "Glob", "Grep", "BrowserPreview"] {
            assert!(is_read_tool_name(name), "{name} must be a read tool");
        }
        for name in ["read", "functions.Read", "ReadFile", "Task", "Bash", ""] {
            assert!(!is_read_tool_name(name), "{name} must not be a read tool");
        }
    }

    #[test]
    fn carrier_extraction_removes_internal_keys() {
        let mut record: MessageRecord = serde_json::from_value(json!({
            "id": "m1",
            "role": "tool",
            "blocks": [],
            "createdAt": "2026-10-11T00:00:00.000Z",
            "meta": {
                "parentToolCallId": "call-1",
                "runtimeChildPayload": {
                    "hasContent": true,
                    "hasThinking": false,
                    "readResultLineCount": 7
                }
            }
        }))
        .unwrap();
        assert!(!is_parent_record(&record));
        let carrier = take_shell_carrier(&mut record).unwrap();
        assert!(carrier.has_content);
        assert!(!carrier.has_thinking);
        assert_eq!(carrier.read_result_line_count, Some(7));
        let meta = record.meta.unwrap();
        assert!(meta.get("runtimeChildPayload").is_none());
        assert_eq!(meta.get("parentToolCallId"), Some(&json!("call-1")));
    }
}
