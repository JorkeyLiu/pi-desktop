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
use std::path::Path;

use anyhow::Result;
use serde_json::Value;

use super::{
    dedupe_records, ensure_scoped_delete_recovered, fill_canonical_positions, first_position_map,
    reproject_compactions, session_summary, structured_delegation_id, ChildPayloadSummary,
    DelegationRunHistoryEntry, SessionDetail, SessionReadOptions, TranscriptPreimage, UiMessage,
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
    data_dir: &Path,
    id: &str,
    raw_runtime: &[MessageRecord],
) -> Option<LayoutZip> {
    let layout = transcripts::layout::session_layout(data_dir, id).ok()?;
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

/// Keep, in filing order, only the records `resolve_chain` validated
/// — the same filter `project_compactions` applies. Source-less
/// records never resolve, so they (and any dependent chained on them)
/// are excluded here exactly as on every other effective read.
fn filter_validated(
    filed: &[CompactionRecord],
    validated: &[CompactionRecord],
) -> Vec<CompactionRecord> {
    filed
        .iter()
        .filter(|record| validated.iter().any(|valid| valid.id == record.id))
        .cloned()
        .collect()
}

/// Coordinates + validated chain for one runtime read. Fast path when
/// the checkpoint proof decides from the parent slice alone and the
/// layout zip held (coordinates, coord-bearing records included, are
/// reprojected from the zip); otherwise the full mixed preimage
/// decides proofs and coordinates exactly as the uncapped read does.
fn runtime_coords_and_compactions(
    data_dir: &Path,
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
    let layout_coords = probe_layout_coords(data_dir, id, raw_runtime);
    let fast = layout_coords.is_some()
        && !super::checkpoint_proof::needs_full_read(&main_slice, filed, None);
    if fast {
        let zip = layout_coords.expect("fast path holds the layout zip");
        // Raw derivation for proofs filed before a covered Task row
        // settled (see resolve_chain_with_overlay): the deduped durable
        // parent slice before snapshot overlay.
        let raw_main_slice: Vec<MessageRecord> = dedupe_records(raw_runtime.to_vec())
            .into_iter()
            .filter(is_parent_record)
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
    let preimage = TranscriptPreimage::read_dir(data_dir, id)?;
    let coords = first_position_map(&preimage.records);
    let full_live = preimage.live_records_dir(data_dir, id)?;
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

/// Seed agent name for one Task call: `toolResult.details.agent`
/// (trimmed, non-empty) is authoritative, matching
/// `persistedTaskIdentity` in delegation-history.ts.
fn task_seed_agent_name(task: &UiMessage) -> Option<String> {
    task.tool_result
        .as_ref()?
        .get("details")?
        .get("agent")?
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

/// Recovery-final gate for one record: the stored final assistant row
/// must be a non-error, trimmed-non-empty assistant whose `agentName`
/// exactly equals the seed name from its Task row
/// (delegation-recovery.ts). Any mismatch serves no final row for the
/// call (conservative fallback); it never guesses another row.
fn gated_final(
    record: &transcripts::delegation_runs::DelegationRunRecord,
    seed: Option<&str>,
) -> Option<MessageRecord> {
    let row = record.final_assistant.as_ref()?;
    let seed = seed?;
    if row.role != "assistant" || row.is_error {
        return None;
    }
    if row
        .meta
        .as_ref()
        .and_then(|meta| meta.get("status"))
        .and_then(Value::as_str)
        == Some("error")
        || row
            .meta
            .as_ref()
            .and_then(|meta| meta.get("error"))
            .is_some_and(|error| !error.is_null())
    {
        return None;
    }
    let content_nonempty = match &row.blocks {
        Value::Array(blocks) => blocks.iter().any(|block| {
            block.get("type").and_then(Value::as_str) == Some("text")
                && block
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| !text.trim().is_empty())
        }),
        _ => false,
    };
    if !content_nonempty {
        return None;
    }
    let agent_name = row.meta.as_ref()?.get("agentName")?.as_str()?;
    (agent_name == seed).then(|| row.clone())
}

/// Load a session detail through the Runtime projection: the uncapped
/// read's shape and live-row semantics over the storage Runtime slice.
/// `Ok(None)` for an unknown session, matching `session.get`.
///
/// With `delegation_runs`, a verified per-call run view (when present,
/// fence-fresh, and carrying at least one eligible record) shortens
/// each eligible call instead: parent chronology and structural
/// `Task`/`TaskWait` rows stay, ordinary child chatter is omitted
/// entirely (no shells, no pack frame IO, no per-child plan), and each
/// call's gated final assistant row is served verbatim from its
/// record. The answer then echoes `delegationRuns` plus
/// `delegationRunHistory` metadata from the record fields. Absent,
/// stale, or wholly ineligible records take the exact legacy runtime
/// path below with no echo; a present-but-invalid record set errors
/// from `load_runs` before any fallback (fail closed).
pub(crate) fn get_session_runtime_projection(
    db: &Database,
    id: &str,
    delegation_runs: bool,
    compaction_provenance: bool,
) -> Result<Option<RuntimeProjectionDetail>> {
    ensure_scoped_delete_recovered(db, id)?;
    let Some(summary) = session_summary(db, id)? else {
        return Ok(None);
    };
    Ok(Some(get_session_runtime_projection_captured(
        db.data_dir(),
        id,
        summary,
        delegation_runs,
        compaction_provenance,
        None,
    )?))
}

/// The runtime projection over an already-captured summary and data
/// directory, for finishes that run outside the state lock: the summary
/// lookup is the only database work and it already happened under the
/// lock, so this half touches the filesystem only. `expected` gates the
/// delegation-runs fold on the caller's captured source epoch (see
/// `runtime_runs_detail`); `None` is the existing wrapper behaviour.
pub(crate) fn get_session_runtime_projection_captured(
    data_dir: &Path,
    id: &str,
    summary: super::SessionSummary,
    delegation_runs: bool,
    compaction_provenance: bool,
    expected: Option<&transcripts::delegation_runs::SourceVersion>,
) -> Result<RuntimeProjectionDetail> {
    if delegation_runs {
        if let Some(detail) = runtime_runs_detail(
            data_dir,
            id,
            summary.clone(),
            compaction_provenance,
            expected,
        )? {
            return Ok(RuntimeProjectionDetail {
                detail: detail.detail,
                read_result_line_counts: HashMap::new(),
            });
        }
    }
    let read = transcripts::read_session_projection(
        data_dir,
        id,
        transcripts::SessionProjection::Runtime,
    )?;
    let raw_runtime = read.messages;
    let mut live = dedupe_records(raw_runtime.clone());
    transcripts::snapshots::overlay(data_dir, id, &mut live)?;
    let (coords, mut compactions) =
        runtime_coords_and_compactions(data_dir, id, &raw_runtime, &live, &read.compactions)?;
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
    // Opt-in provenance echo: only beside the nonempty chain this
    // read's validated filter actually served (strict refusal in the
    // runtime trust gate means an empty/unproven answer must stay
    // field-less, never affirmative).
    let compaction_provenance_echo = compaction_provenance && !compactions.is_empty();
    Ok(RuntimeProjectionDetail {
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
            delegation_runs: None,
            delegation_run_history: None,
            compaction_provenance: compaction_provenance_echo.then_some(true),
        },
        read_result_line_counts,
    })
}

/// Whether `value` is a canonical agent id (`isValidAgentId` in
/// shared agent-tools: lowercase/digit start, lowercase/digits/dashes,
/// at most 64 chars, and not a reserved session-mode word).
fn is_valid_agent_id(value: &str) -> bool {
    !matches!(value, "plan" | "goal" | "chat")
        && !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// The persisted agent identity a served `Task` row records, mirroring
/// `persistedTaskIdentity` (delegation-history.ts): display name from
/// `details.agent` when trimmed-non-empty, else the legacy slug of
/// `args.agent`; `None` when the row recorded no usable identity. (The
/// identity's agent-id half only gates chain *linkage*, which the
/// caller resolves via the resume edge below, never emission.)
fn persisted_task_agent_name(task: &UiMessage) -> Option<String> {
    if let Some(name) = task_seed_agent_name(task) {
        return Some(name);
    }
    let raw = task.tool_args.as_ref()?.get("agent")?.as_str()?;
    let basename = raw.replace('\\', "/");
    let basename = basename.trim_end_matches('/');
    let basename = basename.rsplit('/').next().unwrap_or_default();
    let basename = basename.strip_suffix(".md").unwrap_or(basename);
    // `.md` strip is case-insensitive in TS; approximate with a lowercased
    // check on the final segment before slugging.
    let lowered = basename.to_lowercase();
    let slug_source = lowered.strip_suffix(".md").unwrap_or(&lowered);
    let slug: String = slug_source
        .split(|c: char| c.is_whitespace() || c == '_')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .trim()
        .to_string();
    (!slug.is_empty()).then_some(slug)
}

/// Delegation id a served `Task` row records (`details.delegationId`,
/// non-empty). A row without one never dispatched a delegate.
fn task_delegation_id(task: &UiMessage) -> Option<String> {
    task.tool_result
        .as_ref()?
        .get("details")?
        .get("delegationId")?
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// Resume target a served `Task` row records (`args.resume`, trimmed).
fn task_resume_target(task: &UiMessage) -> Option<String> {
    task.tool_args
        .as_ref()?
        .get("resume")?
        .as_str()
        .map(str::trim)
        .filter(|resume| !resume.is_empty())
        .map(str::to_string)
}

/// Internal runtime-projection detail; boxed so an `Option` of it stays
/// the size of a pointer (clippy `large_enum_variant`).
struct RuntimeRunsDetail {
    detail: SessionDetail,
}

/// The run-record runtime answer, or `None` for the exact legacy path
/// (absent/stale view, or no eligible call). Sources are layout +
/// parent-inline rows only: eligible calls' children are never
/// resolved from packs, so a body-only pack corruption cannot fail
/// (or be consulted by) this read.
fn runtime_runs_detail(
    data_dir: &Path,
    id: &str,
    summary: super::SessionSummary,
    compaction_provenance: bool,
    expected: Option<&transcripts::delegation_runs::SourceVersion>,
) -> Result<Option<Box<RuntimeRunsDetail>>> {
    use transcripts::delegation_runs::ensure_preexisting_runs;
    let layout = transcripts::layout::session_layout(data_dir, id)?;
    // Backfill settled preexisting calls on this opt-in read; stale or an
    // aborted publish falls back to the exact legacy path. A present-but
    // invalid log fails closed inside `ensure_preexisting_runs`.
    let wanted: Vec<String> = layout
        .task_calls()
        .iter()
        .map(|task| task.call_id.clone())
        .collect();
    let ensured = match expected {
        Some(expected) => transcripts::delegation_runs::ensure_runs_expected(
            data_dir, id, &layout, &wanted, expected,
        )?,
        None => ensure_preexisting_runs(data_dir, id, &layout, &wanted)?,
    };
    let view = match ensured {
        Some(view) => view,
        None => return Ok(None),
    };
    let eligible: HashMap<String, &transcripts::delegation_runs::DelegationRunRecord> = view
        .by_call
        .iter()
        .filter(|(call, record)| record.eligible && !view.preexisting_calls.contains(call.as_str()))
        .map(|(call, record)| (call.clone(), record))
        .collect();
    if eligible.is_empty() {
        return Ok(None);
    }
    // Parent + structural rows in physical order, inline only.
    let total = layout.message_count();
    let mut selected: Vec<usize> = Vec::new();
    for index in 0..total {
        if layout.parent_call_id(index).is_none() {
            selected.push(index);
        }
    }
    // Structural child rows (`Task`/`TaskWait` children) resolve from
    // their refs, never from run packs; keep them at their physical
    // slots. Ref classification is body-free (tool name on the ref).
    let task_calls: HashSet<usize> = layout
        .task_calls()
        .iter()
        .map(|task| task.message_index)
        .filter(|&index| layout.parent_call_id(index).is_some())
        .collect();
    for index in 0..total {
        let is_structural_child = task_calls.contains(&index)
            || layout
                .child_ref(index)
                .and_then(|reference| reference.tool_name.as_deref())
                .is_some_and(|name| matches!(name, "Task" | "TaskWait"));
        if is_structural_child && !selected.contains(&index) {
            selected.push(index);
        }
    }
    selected.sort_unstable();
    let read = transcripts::read_transcript_indices_with_layout(
        data_dir,
        id,
        &layout,
        &selected,
        &layout.compaction_offsets.clone(),
    )?;
    // Dedupe keep-last BUT remember each survivor's physical slot:
    // `dedupe_records` keeps content at the FIRST slot, so zip the
    // pre-dedupe rows against `selected` for coords/order, and emit
    // survivors in ascending first-slot order.
    let slot_by_id: HashMap<String, usize> = {
        let mut slots: HashMap<String, usize> = HashMap::new();
        for (record, &physical) in read.messages.iter().zip(selected.iter()) {
            slots.entry(record.id.clone()).or_insert(physical);
        }
        slots
    };
    // Raw derivation for proofs filed before a covered Task row
    // settled (see `checkpoint_proof::resolve_chain_with_overlay`):
    // the deduped durable slice before snapshot overlay, exactly as
    // the legacy runtime read beside this path derives it. Kept
    // only when a running row is present - with none, the overlay
    // below cannot change any row, so the live slice alone decides
    // and resolution stays single-pass (no extra clone, no second
    // digest pass). The probe runs over the deduped slice itself -
    // the exact slice the overlay below mutates - so it is exact,
    // not a stand-in: no running row there means no row the overlay
    // can rewrite.
    let raw_deduped = dedupe_records(read.messages);
    let raw_proof_records =
        super::bounded_compaction_memo::overlay_may_change_records(&raw_deduped)
            .then(|| raw_deduped.clone());
    let mut parent_records = raw_deduped;
    transcripts::snapshots::overlay(data_dir, id, &mut parent_records)?;
    let parent_records = dedupe_records(parent_records);
    let mut indexed: Vec<(usize, MessageRecord)> = parent_records
        .into_iter()
        .map(|record| {
            let slot = slot_by_id.get(&record.id).copied().unwrap_or(usize::MAX);
            (slot, record)
        })
        .collect();
    indexed.sort_by_key(|(slot, _)| *slot);
    let parent_records: Vec<MessageRecord> =
        indexed.iter().map(|(_, record)| record.clone()).collect();
    // Served Task rows by call (last copy wins, matching dedupe), and
    // the replayable-identity facts the runtime's chain rebuild derives
    // from them. A summary may be emitted ONLY for a call the rebuild
    // would chain: the row is a served exact-Task row carrying a
    // non-empty delegation id and a persisted agent identity, and either
    // it opens a chain (no resume) or its resume target resolves to a
    // chained call with a compatible identity. A dispatch-refused Task
    // (no delegation id, no chain) is served as an ordinary parent row
    // and NEVER gets a summary — the strict boot refuses unknown calls.
    let parent_messages =
        super::records_to_messages(parent_records.clone(), &SessionReadOptions::default());
    #[derive(Clone)]
    struct ServedTask {
        delegation_id: Option<String>,
        agent_name: Option<String>,
        agent_id: Option<String>,
        resume: Option<String>,
    }
    let mut served_tasks: HashMap<String, ServedTask> = HashMap::new();
    for task in parent_messages
        .iter()
        .filter(|m| m.tool_name.as_deref() == Some("Task"))
    {
        let Some(call) = task.tool_call_id.as_deref().filter(|call| !call.is_empty()) else {
            continue;
        };
        let agent_id = task
            .tool_result
            .as_ref()
            .and_then(|result| result.get("details"))
            .and_then(|details| details.get("agentId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| {
                task.tool_args
                    .as_ref()
                    .and_then(|args| args.get("agent"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|agent| is_valid_agent_id(agent))
                    .map(str::to_string)
            });
        served_tasks.insert(
            call.to_string(),
            ServedTask {
                delegation_id: task_delegation_id(task),
                agent_name: persisted_task_agent_name(task),
                agent_id,
                resume: task_resume_target(task),
            },
        );
    }
    // Fixpoint over resume edges, mirroring `rebuildChainsFromTranscript`:
    // roots are served calls with a delegation id, an agent identity, and
    // no resume; a resume joins its parent's chain only when the parent
    // is chained and neither recorded identity contradicts the chain
    // root's. A call whose resume parent is not chained never chains.
    let mut chained: HashSet<String> = HashSet::new();
    let mut root_of: HashMap<String, String> = HashMap::new();
    let chainable = |task: &ServedTask| task.delegation_id.is_some() && task.agent_name.is_some();
    for (call, task) in &served_tasks {
        if task.resume.is_none() && chainable(task) {
            root_of.insert(call.clone(), call.clone());
            chained.insert(call.clone());
        }
    }
    let by_delegation: HashMap<String, String> = served_tasks
        .iter()
        .filter_map(|(call, task)| {
            task.delegation_id
                .as_ref()
                .map(|delegation| (delegation.clone(), call.clone()))
        })
        .collect();
    loop {
        let mut progressed = false;
        for (call, task) in &served_tasks {
            if chained.contains(call) || !chainable(task) {
                continue;
            }
            let Some(resume) = &task.resume else { continue };
            let Some(parent_call) = by_delegation.get(resume) else {
                continue;
            };
            let Some(root_call) = root_of.get(parent_call).cloned() else {
                continue;
            };
            let root = &served_tasks[&root_call];
            let same_by_id = match (&root.agent_id, &task.agent_id) {
                (Some(root_id), Some(task_id)) => Some(root_id == task_id),
                _ => None,
            };
            let same_by_name = match (&root.agent_name, &task.agent_name) {
                (Some(root_name), Some(task_name)) => Some(root_name == task_name),
                _ => None,
            };
            if same_by_id == Some(false) || same_by_name == Some(false) {
                continue;
            }
            if same_by_id != Some(true) && same_by_name != Some(true) {
                continue;
            }
            root_of.insert(call.clone(), root_call);
            chained.insert(call.clone());
            progressed = true;
        }
        if !progressed {
            break;
        }
    }
    // Gated finals keyed by call, with their physical index. History
    // summaries only for chained (actually shortened, replayable) calls.
    let mut final_by_index: HashMap<usize, MessageRecord> = HashMap::new();
    let mut history: Vec<DelegationRunHistoryEntry> = Vec::new();
    for (call, record) in &eligible {
        if !chained.contains(call.as_str()) {
            continue;
        }
        let served = &served_tasks[call.as_str()];
        // The record must name this call's delegation: a record bound to
        // a different (or no) delegation than the served row's cannot be
        // the shortened form of a chain call.
        if record.delegation_id != served.delegation_id {
            continue;
        }
        history.push(DelegationRunHistoryEntry {
            call_id: call.clone(),
            child_count: record.child_count,
            read_files: record.read_files.clone(),
            read_line_count: record.read_line_count,
            last_row_at: record.last_row_at_ms,
        });
        let seed = served.agent_name.as_deref();
        if let Some(row) = gated_final(record, seed) {
            if let Some(index) = record.final_assistant_index {
                final_by_index.entry(index).or_insert(row);
            }
        }
    }
    history.sort_by(|a, b| a.call_id.cmp(&b.call_id));
    // Physical merge: parents/structural at their slots, finals at
    // theirs — the retained set in exact full-read order.
    let mut merged: Vec<(usize, MessageRecord)> = indexed;
    merged.extend(final_by_index);
    merged.sort_by_key(|(index, _)| *index);
    let records: Vec<MessageRecord> = merged.iter().map(|(_, record)| record.clone()).collect();
    let mut messages = super::records_to_messages(records, &SessionReadOptions::default());
    // Coordinates by id from the pre-dedupe zip + finals by index.
    let mut coords: CoordById = HashMap::new();
    for (message_id, &physical) in &slot_by_id {
        coords.entry(message_id.clone()).or_insert((
            layout.canonical_position(physical),
            layout.effective_coord(physical),
        ));
    }
    for (index, message) in messages.iter().enumerate() {
        if !coords.contains_key(&message.id) {
            if let Some(&physical) = merged.get(index).map(|(physical, _)| physical) {
                coords.entry(message.id.clone()).or_insert((
                    layout.canonical_position(physical),
                    layout.effective_coord(physical),
                ));
            }
        }
    }
    fill_canonical_positions(&mut messages, &coords);
    // Checkpoint chain: parent-slice proof when the parent slice can
    // decide it. A chain it cannot decide (legacy-mixed or unknown
    // proofs, child anchors) is resolved against the full live line
    // instead — the same full-preimage fallback the non-runs runtime
    // path takes — never served from the unvalidated filed records
    // (that would leak quarantined source-less records and their
    // dependents past every other gate) and never declined either
    // (the legacy fallthrough serves no run records, so declining
    // would silently drop the delegation-runs shape this read owes).
    let mut compactions = if read.compactions.is_empty() {
        Vec::new()
    } else if super::checkpoint_proof::needs_full_read(&parent_records, &read.compactions, None) {
        let preimage = TranscriptPreimage::read_dir(data_dir, id)?;
        let full_live = preimage.live_records_dir(data_dir, id)?;
        let validated = super::checkpoint_proof::resolve_chain_with_overlay(
            &full_live,
            Some(&dedupe_records(preimage.records.clone())),
            &read.compactions,
        )?;
        let mut projected = filter_validated(&read.compactions, &validated);
        reproject_compactions(&preimage.records, &mut projected);
        projected
    } else {
        let validated = super::checkpoint_proof::resolve_chain_with_overlay(
            &parent_records,
            raw_proof_records.as_deref(),
            &read.compactions,
        )?;
        filter_validated(&read.compactions, &validated)
    };
    if !compactions.is_empty() {
        for record in compactions.iter_mut() {
            if let Some((position, _)) = coords.get(&record.through_message_id) {
                record.through_position = Some(*position);
            }
            if layout.coords_overlap() && record.through_coord.is_some() {
                if let Some((_, coord)) = coords.get(&record.through_message_id) {
                    record.through_coord = Some(*coord);
                }
            }
            record.logical_through_position = record
                .logical_through_message_id
                .as_deref()
                .and_then(|logical| coords.get(logical).map(|(position, _)| *position));
            record.logical_through_coord = record
                .logical_through_message_id
                .as_deref()
                .and_then(|logical| coords.get(logical).map(|(_, coord)| *coord));
        }
    }
    let compaction = compactions.last().cloned();
    let compaction_provenance_echo = compaction_provenance && !compactions.is_empty();
    Ok(Some(Box::new(RuntimeRunsDetail {
        detail: SessionDetail {
            summary,
            messages,
            navigation_parent: None,
            message_start: None,
            message_end: None,
            has_more_after: None,
            has_more_before: None,
            compaction,
            compactions,
            history_scope: None,
            history_context: Vec::new(),
            history_runs: Vec::new(),
            order: None,
            main_display_projection: None,
            delegation_runs: Some(true),
            delegation_run_history: Some(history),
            compaction_provenance: compaction_provenance_echo.then_some(true),
        },
    })))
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
