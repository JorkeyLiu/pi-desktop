//! Streamed light projection for `delete_message_options`.
//!
//! The menu probe only needs, per transcript row, the identity fields the
//! anchor rule, the turn-boundary rule, and the protected-row guard read:
//! id, role, steering, the two parent markers, `sessionMessage` presence,
//! and the revision stamps. The full path parses every block tree into
//! `Value`s, clones the record set for dedupe, overlays snapshots over every
//! row, hydrates a `UiMessage` per row, parses every compaction, and loads
//! turn ownership for the whole session — all to answer for one anchor.
//!
//! This module instead walks the validated transcript layout once, in file
//! order to EOF, decoding only those light fields (serde skips the block
//! payloads without materializing them) and collapsing duplicate ids onto
//! their first slot with the newest content exactly as `dedupe_records`
//! does. The turn boundary is computed from that final deduped sequence.
//! Ownership is queried per relevant id, never loaded whole.
//!
//! Every doubt returns `None` and the caller runs the original full
//! hydration, which remains the semantic oracle. Doubts include: layout or
//! file-shape mismatch, any line the light decode rejects, ambiguous turn
//! ownership, a snapshot overlay that changes a relevant row's light
//! fields, and a relevant window too large to retain for overlay validation.
//!
//! A packed child's frame body is retained only when a snapshot overlay
//! could change that row. The overlay applies only to a running Task row
//! whose `(callId, delegationId)` identity has an accepted sidecar line,
//! so a packed row whose identity is proven complete and consistent
//! across the layout task index and the child ref — and named by no
//! accepted sidecar line — retains nothing and its frame is never read.
//! Any missing, incomplete, or disagreeing identity reads the frame and
//! lets the overlay validation below decide, falling back on divergence.

use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};

use crate::db::Database;
use crate::transcripts::{self, MessageRecord};

use super::{
    resolve_current_revision_from_stamp, revision_family_root_from, revision_family_rows,
    session_layout, session_summary, DeleteMessageOptionsResult,
};

/// Rows retained (with their raw lines) for snapshot-overlay validation.
/// Past this window the caller falls back to the full hydration.
const MAX_RETAINED_ROWS: usize = 2048;
/// Bytes of retained raw lines for overlay validation; same fallback.
const MAX_RETAINED_BYTES: usize = 16 * 1024 * 1024;
#[cfg(test)]
thread_local! {
    static LIGHT_LINES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PACKED_FRAMES_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PACKED_FRAMES_SKIPPED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(super) fn reset_counters() {
    #[cfg(test)]
    {
        LIGHT_LINES.with(|counter| counter.set(0));
        PACKED_FRAMES_READ.with(|counter| counter.set(0));
        PACKED_FRAMES_SKIPPED.with(|counter| counter.set(0));
    }
}

#[cfg(test)]
pub(super) fn light_lines_parsed() -> usize {
    LIGHT_LINES.with(|counter| counter.get())
}

#[cfg(test)]
pub(super) fn packed_frames_read() -> usize {
    PACKED_FRAMES_READ.with(|counter| counter.get())
}

#[cfg(test)]
pub(super) fn packed_frames_skipped() -> usize {
    PACKED_FRAMES_SKIPPED.with(|counter| counter.get())
}

fn count_packed_frame_read() {
    #[cfg(test)]
    PACKED_FRAMES_READ.with(|counter| counter.set(counter.get() + 1));
}

fn count_packed_frame_skipped() {
    #[cfg(test)]
    PACKED_FRAMES_SKIPPED.with(|counter| counter.set(counter.get() + 1));
}

fn count_light_line() {
    #[cfg(test)]
    LIGHT_LINES.with(|counter| counter.set(counter.get() + 1));
}

/// One transcript message line decoded for identity fields only. The
/// required-field shape mirrors `MessageRecord` exactly (including the
/// typed optional fields), so a line this accepts is a line the full parse
/// accepts; `blocks` is required but discarded token-by-token, never
/// materialized. Anything stricter-deficient fails here and the caller
/// falls back, preserving the full reader's skip-and-warn semantics.
// `tool_name`/`is_error`/`blocks`/`created_at`/stamps are shape validation
// only (their presence and types gate the full parse); nothing reads them.
#[allow(dead_code)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LightLine {
    #[serde(rename = "type", default)]
    kind: Option<String>,
    id: String,
    role: String,
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    is_error: bool,
    blocks: serde::de::IgnoredAny,
    #[serde(default)]
    meta: Option<Map<String, Value>>,
    created_at: String,
    #[serde(default)]
    announce_order: Option<i64>,
    #[serde(default)]
    context_anchor: Option<i64>,
}

/// The light fields every delete-options decision reads, comparable across
/// the streamed decode and a fully parsed record after snapshot overlay.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct LightProjection {
    pub(super) id: String,
    pub(super) role: String,
    pub(super) parent_present: bool,
    pub(super) nested_present: bool,
    pub(super) steering: Option<bool>,
    pub(super) session_message_present: bool,
    pub(super) revision_root_id: Option<String>,
    pub(super) active_revision: Option<i64>,
}

pub(super) struct LightRow {
    pub(super) projection: LightProjection,
    /// Raw line, retained only for rows from the anchor slot onward so the
    /// snapshot overlay can be re-run over exactly the relevant window.
    line: Option<String>,
    /// Proven snapshot irrelevance for a packed-child row: no accepted
    /// sidecar line can overlay it, so it needs no retained line. Inline
    /// rows are never marked (their line is already in hand).
    overlay_irrelevant: bool,
}

impl LightRow {
    pub(super) fn from_light_line(line: &LightLine) -> Self {
        let meta_get = |key: &str| line.meta.as_ref().and_then(|meta| meta.get(key));
        Self {
            projection: LightProjection {
                id: line.id.clone(),
                role: line.role.clone(),
                parent_present: meta_get("parentToolCallId")
                    .and_then(Value::as_str)
                    .is_some(),
                nested_present: meta_get("nestedParentToolCallId")
                    .and_then(Value::as_str)
                    .is_some(),
                steering: meta_get("steering").and_then(Value::as_bool),
                session_message_present: line
                    .meta
                    .as_ref()
                    .is_some_and(|meta| meta.contains_key("sessionMessage")),
                revision_root_id: meta_get("revisionRootId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                active_revision: meta_get("activeRevision").and_then(Value::as_i64),
            },
            line: None,
            overlay_irrelevant: false,
        }
    }
}

/// The same projection taken from a fully parsed record, extracting meta
/// fields exactly as `record_to_ui` does (missing or non-object meta reads
/// as every field absent; `sessionMessage` counts by key presence).
pub(super) fn projection_from_record(record: &MessageRecord) -> LightProjection {
    let meta_get = |key: &str| record.meta.as_ref().and_then(|meta| meta.get(key));
    LightProjection {
        id: record.id.clone(),
        role: record.role.clone(),
        parent_present: meta_get("parentToolCallId")
            .and_then(Value::as_str)
            .is_some(),
        nested_present: meta_get("nestedParentToolCallId")
            .and_then(Value::as_str)
            .is_some(),
        steering: meta_get("steering").and_then(Value::as_bool),
        session_message_present: meta_get("sessionMessage").is_some(),
        revision_root_id: meta_get("revisionRootId")
            .and_then(Value::as_str)
            .map(str::to_string),
        active_revision: meta_get("activeRevision").and_then(Value::as_i64),
    }
}

/// Light projection of a packed-child row, taken from its `child_ref` line
/// through the transcripts-owned parser (`child_pack::parse_ref_line`); the
/// ref field layout is never re-derived here. Meta fields read exactly as
/// `projection_from_record` reads the resolved record's meta (the ref stores
/// the original meta verbatim), so empty-string parentage semantics match
/// the full-read oracle. The pack frame body is not touched.
pub(super) fn projection_from_child_ref(
    reference: &transcripts::child_pack::ChildRef,
) -> LightProjection {
    let meta_get = |key: &str| reference.meta.as_ref().and_then(|meta| meta.get(key));
    LightProjection {
        id: reference.id.clone(),
        role: reference.role.clone(),
        parent_present: meta_get("parentToolCallId")
            .and_then(Value::as_str)
            .is_some(),
        nested_present: meta_get("nestedParentToolCallId")
            .and_then(Value::as_str)
            .is_some(),
        steering: meta_get("steering").and_then(Value::as_bool),
        session_message_present: meta_get("sessionMessage").is_some(),
        revision_root_id: meta_get("revisionRootId")
            .and_then(Value::as_str)
            .map(str::to_string),
        active_revision: meta_get("activeRevision").and_then(Value::as_i64),
    }
}

/// Accepted snapshot identities from the sidecar, for the prefilter.
///
/// Mirrors the overlay cache's acceptance exactly: a complete line that
/// parses as schema 1 for this session contributes its
/// `(callId, delegationId)` key; garbage, foreign-session, newer-schema,
/// and torn-tail lines contribute nothing. `None` (any I/O failure other
/// than a missing sidecar, which proves an empty key set) means the
/// prefilter cannot prove anything and every packed frame is read.
#[allow(dead_code)] // `message` presence gates acceptance; its body is never read here.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotLineKeyProbe {
    schema: i64,
    session_id: String,
    call_id: String,
    delegation_id: String,
    message: serde::de::IgnoredAny,
}

fn snapshot_overlay_keys(
    db: &Database,
    session_id: &str,
) -> Option<std::collections::HashSet<String>> {
    let path = transcripts::snapshots::snapshot_path(db.data_dir(), session_id).ok()?;
    let mut file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Some(std::collections::HashSet::new());
        }
        Err(_) => return None,
    };
    let mut keys = std::collections::HashSet::new();
    let mut reader = std::io::BufReader::with_capacity(64 * 1024, &mut file);
    let mut line: Vec<u8> = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return None,
        }
        // A torn tail is never an accepted overlay (the cache leaves it
        // for a completed append), so nothing past it can be accepted
        // either: it is the final line.
        if line.last() != Some(&b'\n') {
            break;
        }
        let Ok(text) = std::str::from_utf8(&line) else {
            continue;
        };
        if let Ok(probe) = serde_json::from_str::<SnapshotLineKeyProbe>(text.trim()) {
            if probe.schema == transcripts::snapshots::SNAPSHOT_SCHEMA
                && probe.session_id == session_id
            {
                keys.insert(format!("{}\u{0}{}", probe.call_id, probe.delegation_id));
                // Either identity alone also blocks the prefilter: a
                // proven row key is a pair, and a sidecar line naming
                // only its call or only its delegation hints at a row
                // whose other identity field the ref may have lost.
                keys.insert(probe.call_id);
                keys.insert(probe.delegation_id);
            }
        }
    }
    Some(keys)
}

/// Whether no accepted snapshot line can overlay this packed-child row.
///
/// Identity must be *proven*, never assumed from one source: the ref
/// line just parsed, the layout's indexed child meta (already required
/// to equal the ref's meta index by the caller), and the layout task
/// index must all agree, with non-empty call and delegation ids for a
/// Task row. A non-Task row is overlay-irrelevant when the indexed meta
/// agrees with the ref and no task index entry claims the row. In every
/// other shape — missing or incomplete identity, disagreement between
/// sources, a matched sidecar key — the answer is `false` and the frame
/// is read, exactly as before the prefilter existed.
fn packed_child_overlay_irrelevant(
    layout: &transcripts::TranscriptLayout,
    index: usize,
    reference: &transcripts::child_pack::ChildRef,
    meta: &transcripts::child_pack::ChildRefMeta,
    sidecar_keys: &std::collections::HashSet<String>,
) -> bool {
    // The indexed meta is the layout-time copy of the ref's identity
    // fields; disagreement means the layout is stale for this row.
    if meta.id != reference.id
        || meta.call_id != reference.call_id
        || meta.tool_name != reference.tool_name
    {
        return false;
    }
    let task_entries: Vec<&transcripts::layout::TaskCallIndex> = layout
        .task_calls()
        .iter()
        .filter(|task| task.message_index == index)
        .collect();
    if reference.tool_name.as_deref() == Some("Task") {
        if reference.role != "tool" || task_entries.len() != 1 {
            return false;
        }
        let (Some(call_id), Some(delegation_id)) = (&reference.call_id, &reference.delegation_id)
        else {
            return false;
        };
        if call_id.is_empty() || delegation_id.is_empty() {
            return false;
        }
        let task = task_entries[0];
        if task.call_id != *call_id
            || task.delegation_id.as_ref() != Some(delegation_id)
            || task.call_id.is_empty()
        {
            return false;
        }
        let pair_key = format!("{call_id}\u{0}{delegation_id}");
        !sidecar_keys.contains(&pair_key)
            && !sidecar_keys.contains(call_id.as_str())
            && !sidecar_keys.contains(delegation_id.as_str())
    } else {
        // The overlay's identity gate is Task-only, so a row both of
        // whose proven identities say non-Task (and which the task
        // index never claimed) cannot be overlaid.
        task_entries.is_empty()
    }
}

/// The retained raw line for one row in the overlay-validation window.
/// Outer `None` falls back to the full path. Inline rows retain their literal
/// line; a packed-child row retains its resolved frame line (via the existing
/// indexed transcript reader, the one transcripts resolver) re-serialized, so
/// the snapshot overlay re-runs over the same record the full path sees. A
/// packed child proven overlay-irrelevant (see
/// [`packed_child_overlay_irrelevant`]) — including every child when no
/// snapshot sidecar exists — retains nothing and its frame is never read.
fn retained_line(
    db: &Database,
    session_id: &str,
    layout: &transcripts::TranscriptLayout,
    index: usize,
    is_child: bool,
    raw_line: &str,
    overlay_irrelevant: bool,
) -> Option<Option<String>> {
    if !is_child {
        return Some(Some(raw_line.to_string()));
    }
    if overlay_irrelevant {
        count_packed_frame_skipped();
        return Some(None);
    }
    count_packed_frame_read();
    let read = transcripts::read_transcript_indices_with_layout(
        db.data_dir(),
        session_id,
        layout,
        &[index],
        &[],
    )
    .ok()?;
    let record = read.messages.first()?;
    Some(Some(serde_json::to_string(record).ok()?))
}

/// Sequential reader over layout message offsets, reusing its buffer across
/// physically adjacent rows the same way the indexed transcript reader
/// does. Any read or shape failure reports `None` (fall back).
struct OffsetReader {
    inner: BufReader<File>,
    next_offset: Option<u64>,
    line: String,
}

impl OffsetReader {
    fn new(path: &std::path::Path) -> Option<Self> {
        Some(Self {
            inner: BufReader::new(File::open(path).ok()?),
            next_offset: None,
            line: String::new(),
        })
    }

    fn read_at(&mut self, offset: u64) -> Option<()> {
        if self.next_offset != Some(offset) {
            self.inner.seek(SeekFrom::Start(offset)).ok()?;
        }
        self.line.clear();
        let read = self.inner.read_line(&mut self.line).ok()?;
        if read == 0 || !self.line.ends_with('\n') {
            return None;
        }
        self.next_offset = offset.checked_add(read as u64);
        Some(())
    }

    fn shrink_if_huge(&mut self) {
        if self.line.capacity() > 1024 * 1024 {
            self.line = String::new();
        }
    }
}

enum OwnerLookup {
    Absent,
    One(String),
    /// More than one distinct owning turn (or a database failure): the
    /// whole-session map the full path builds would pick one arbitrarily,
    /// so the caller falls back instead of guessing.
    Ambiguous,
}

/// The reliable owning turn for one message id, by the same join the
/// whole-session ownership load uses. Duplicate index rows naming the same
/// turn stay unambiguous; distinct turns refuse.
fn targeted_owner(db: &Database, session_id: &str, message_id: &str) -> OwnerLookup {
    let conn = db.conn();
    let mut stmt = match conn.prepare_cached(
        "SELECT m.turn_id
         FROM messages m
         JOIN turns t ON t.id = m.turn_id AND t.session_id = m.session_id
         WHERE m.session_id = ?1 AND m.id = ?2 AND m.turn_id IS NOT NULL",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return OwnerLookup::Ambiguous,
    };
    let rows = match stmt.query_map(params![session_id, message_id], |row| {
        row.get::<_, String>(0)
    }) {
        Ok(rows) => rows,
        Err(_) => return OwnerLookup::Ambiguous,
    };
    let mut distinct: HashSet<String> = HashSet::new();
    for row in rows {
        match row {
            Ok(turn_id) => distinct.insert(turn_id),
            Err(_) => return OwnerLookup::Ambiguous,
        };
        if distinct.len() > 1 {
            return OwnerLookup::Ambiguous;
        }
    }
    match distinct.into_iter().next() {
        Some(turn_id) => OwnerLookup::One(turn_id),
        None => OwnerLookup::Absent,
    }
}

/// Cached per-id ownership for boundary candidates. `None` (outer) means
/// fall back; the inner `Option` is the `turn_range_end` lookup result.
fn owner_for(
    db: &Database,
    session_id: &str,
    message_id: &str,
    cache: &mut HashMap<String, Option<String>>,
) -> Option<Option<String>> {
    if let Some(owner) = cache.get(message_id) {
        return Some(owner.clone());
    }
    let owner = match targeted_owner(db, session_id, message_id) {
        OwnerLookup::Absent => None,
        OwnerLookup::One(turn_id) => Some(turn_id),
        OwnerLookup::Ambiguous => return None,
    };
    cache.insert(message_id.to_string(), owner.clone());
    Some(owner)
}

/// Whether one turn id is currently running. `None` is a database failure
/// (fall back so the full path surfaces its own error).
fn turn_is_running(db: &Database, session_id: &str, turn_id: &str) -> Option<bool> {
    let status: Option<String> = db
        .conn()
        .query_row(
            "SELECT status FROM turns WHERE session_id = ?1 AND id = ?2",
            params![session_id, turn_id],
            |row| row.get(0),
        )
        .optional()
        .ok()?;
    Some(status.as_deref() == Some("running"))
}

/// The `turn_range_end` boundary rule for one candidate row, given the
/// anchor's owning turn (when proven) and the candidate's.
fn is_boundary(row: &LightProjection, anchor_owner: Option<&str>, row_owner: Option<&str>) -> bool {
    match (anchor_owner, row_owner) {
        (Some(anchor), Some(candidate)) => anchor != candidate,
        _ => row.steering != Some(true),
    }
}

fn is_hidden(row: &LightProjection) -> bool {
    row.parent_present || row.nested_present
}

/// The first boundary slot after the anchor in a completed light sequence,
/// or `None` when the anchor turn runs to the end. Outer `None` falls back.
fn compute_boundary(
    db: &Database,
    session_id: &str,
    rows: &[LightRow],
    anchor_slot: usize,
    anchor_owner: &Option<String>,
    owner_cache: &mut HashMap<String, Option<String>>,
) -> Option<Option<usize>> {
    for (slot, candidate) in rows.iter().enumerate().skip(anchor_slot + 1) {
        let row = &candidate.projection;
        if row.role != "user" || is_hidden(row) {
            continue;
        }
        let boundary = match anchor_owner.as_deref() {
            Some(_) => {
                let row_owner = owner_for(db, session_id, &row.id, owner_cache)?;
                is_boundary(row, anchor_owner.as_deref(), row_owner.as_deref())
            }
            None => is_boundary(row, None, None),
        };
        if boundary {
            return Some(Some(slot));
        }
    }
    Some(None)
}

/// Whether the snapshot sidecar holds any bytes. A missing or empty sidecar
/// proves the overlay is a no-op without parsing any relevant body.
fn snapshot_sidecar_nonempty(db: &Database, session_id: &str) -> bool {
    let path = match transcripts::transcript_path(db.data_dir(), session_id) {
        Ok(path) => path.with_extension("snapshots.jsonl"),
        Err(_) => return true,
    };
    match std::fs::metadata(&path) {
        Ok(metadata) => metadata.len() > 0,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Re-run the real snapshot overlay over the retained relevant rows and
/// report whether it changes (or might change) any light field. A parse
/// failure, a missing retained line, or an overlay error all count as
/// "may change": the caller falls back and the full path decides.
fn overlay_may_change_light(db: &Database, session_id: &str, rows: &[LightRow]) -> bool {
    if !snapshot_sidecar_nonempty(db, session_id) {
        return false;
    }
    if rows.iter().all(|row| row.overlay_irrelevant) {
        return false;
    }
    let mut records: Vec<MessageRecord> = Vec::with_capacity(rows.len());
    for row in rows {
        if row.overlay_irrelevant {
            continue;
        }
        let Some(line) = &row.line else {
            return true;
        };
        match serde_json::from_str::<MessageRecord>(line.trim()) {
            Ok(record) => records.push(record),
            Err(_) => return true,
        }
    }
    if transcripts::snapshots::overlay(db.data_dir(), session_id, &mut records).is_err() {
        return true;
    }
    // Records were built in row order with irrelevant rows skipped, so
    // they zip exactly against the retained rows.
    records
        .iter()
        .zip(rows.iter().filter(|row| !row.overlay_irrelevant))
        .any(|(record, row)| projection_from_record(record) != row.projection)
}

/// Decide the answer from a completed light sequence. `Some(Err)` is a
/// proven semantic refusal (anchor rule, running guard, revision
/// resolution) with the full path's exact wording; `None` falls back.
#[allow(clippy::too_many_arguments)]
fn finalize(
    db: &Database,
    session_id: &str,
    message_id: &str,
    rows: &[LightRow],
    anchor_slot: usize,
    boundary: Option<usize>,
    anchor_owner: &Option<String>,
) -> Option<Result<DeleteMessageOptionsResult>> {
    let relevant_end = boundary.map(|slot| slot + 1).unwrap_or(rows.len());
    if overlay_may_change_light(db, session_id, &rows[anchor_slot..relevant_end]) {
        return None;
    }
    let anchor = &rows[anchor_slot].projection;
    // The anchor rule, in the full path's order and wording.
    if anchor.role != "user" {
        return Some(Err(anyhow!(
            "INVALID_PARAMS: messageId must reference a user message"
        )));
    }
    if anchor.parent_present || anchor.nested_present {
        return Some(Err(anyhow!(
            "INVALID_PARAMS: messageId must reference a top-level user message"
        )));
    }
    if anchor.steering == Some(true) {
        return Some(Err(anyhow!(
            "INVALID_PARAMS: messageId must reference an independent user message"
        )));
    }
    if anchor.session_message_present {
        return Some(Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        )));
    }
    // The running-turn guard for the anchor alone (the full path guards the
    // one-row discard `[target]` identically).
    if let Some(owner) = anchor_owner {
        match turn_is_running(db, session_id, owner) {
            Some(true) => {
                return Some(Err(anyhow!(
                    "CONFLICT: cannot delete messages owned by a running turn"
                )));
            }
            Some(false) => {}
            None => return None,
        }
    }
    let root_user_id =
        revision_family_root_from(anchor.revision_root_id.as_deref(), anchor.id.as_str());
    let family_rows = match revision_family_rows(db, session_id, &root_user_id) {
        Ok(rows) => rows,
        Err(_) => return None,
    };
    let (revision_count, active_revision) = if family_rows.is_empty() {
        (1, 1)
    } else {
        match resolve_current_revision_from_stamp(anchor.active_revision.unwrap_or(0), &family_rows)
        {
            Ok(active) => (family_rows.len() as i64, active),
            Err(error) => return Some(Err(error)),
        }
    };
    let mut scopes = Vec::new();
    if revision_count > 1 {
        scopes.push("revision".to_string());
    }
    scopes.push("turn".to_string());
    if boundary.is_some() {
        scopes.push("after".to_string());
    }
    Some(Ok(DeleteMessageOptionsResult {
        ok: true,
        session_id: session_id.to_string(),
        message_id: message_id.to_string(),
        scopes,
        revision_count,
        active_revision,
    }))
}

/// Try to answer `delete_message_options` from the light projection.
/// `None` means "cannot prove it here" and the caller runs the full path.
pub(super) fn try_delete_message_options(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Option<Result<DeleteMessageOptionsResult>> {
    reset_counters();
    // Same session gate as the full path; any doubt falls back to it.
    match session_summary(db, session_id) {
        Ok(Some(_)) => {}
        _ => return None,
    }
    let layout = session_layout(db, session_id).ok()?;
    if layout.message_offsets.is_empty() {
        return None;
    }
    let path = transcripts::transcript_path(db.data_dir(), session_id).ok()?;
    // The layout must describe the file as it stands: a torn tail the
    // layout excluded (but the sequential full reader would include) or
    // any concurrent size change falls back to the sequential read.
    let metadata = std::fs::metadata(&path).ok()?;
    if metadata.len() == 0 || metadata.len() != layout.file_len {
        return None;
    }
    let mut reader = OffsetReader::new(&path)?;
    // Accepted snapshot identities, scanned lazily on the first packed
    // child: an inline-only transcript never pays for the sidecar scan,
    // and a sidecar read failure (outer `None`) disables the prefilter.
    let mut snapshot_keys: Option<Option<std::collections::HashSet<String>>> = None;

    let mut rows: Vec<LightRow> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut anchor_slot: Option<usize> = None;
    let mut anchor_owner: Option<Option<String>> = None;
    let mut owner_cache: HashMap<String, Option<String>> = HashMap::new();
    let mut retained_bytes: usize = 0;
    // The first boundary in the deduped-so-far sequence. It only bounds
    // raw-line retention and owner queries while streaming; the
    // authoritative boundary is recomputed from the final deduped
    // sequence below, reusing the cached owners. A later duplicate can
    // move that boundary; if it moves past this slot, rows in between
    // hold no retained line and overlay validation falls back.
    let mut provisional_boundary: Option<usize> = None;

    // Single light pass to EOF: serde sees every spelling of an id
    // (escapes, whitespace) exactly as the full reader does, so a later
    // duplicate reliably lands on its first slot below.
    for (index, &offset) in layout.message_offsets.iter().enumerate() {
        reader.read_at(offset)?;
        // A packed-child physical row carries a `child_ref` line, not a
        // literal message line: parse it through the transcripts-owned ref
        // parser and take the light fields from its verbatim meta. The
        // layout index and the ref line must agree, or fall back.
        let child_meta = layout.child_ref(index).cloned();
        let mut overlay_irrelevant = false;
        let mut row = if let Some(meta) = &child_meta {
            let reference = transcripts::child_pack::parse_ref_line(reader.line.trim()).ok()?;
            if reference.meta_index() != *meta {
                return None;
            }
            if snapshot_keys.is_none() {
                snapshot_keys = Some(snapshot_overlay_keys(db, session_id));
            }
            overlay_irrelevant = match snapshot_keys.as_ref() {
                Some(Some(keys)) => {
                    packed_child_overlay_irrelevant(&layout, index, &reference, meta, keys)
                }
                _ => false,
            };
            LightRow {
                projection: projection_from_child_ref(&reference),
                line: None,
                overlay_irrelevant,
            }
        } else {
            let light: LightLine = serde_json::from_str(reader.line.trim()).ok()?;
            if light.kind.as_deref() != Some("message") {
                return None;
            }
            LightRow::from_light_line(&light)
        };
        count_light_line();
        let is_child = child_meta.is_some();

        if let Some(&slot) = by_id.get(&row.projection.id) {
            // Duplicate id: newest content at the first slot, as dedupe does.
            let retain = anchor_slot.is_some_and(|anchor| slot >= anchor)
                && provisional_boundary.is_none_or(|boundary| slot <= boundary);
            if retain {
                let retained = retained_line(
                    db,
                    session_id,
                    &layout,
                    index,
                    is_child,
                    &reader.line,
                    overlay_irrelevant,
                )?;
                if let Some(old) = &rows[slot].line {
                    retained_bytes -= old.len();
                }
                if let Some(line) = &retained {
                    retained_bytes += line.len();
                }
                if retained_bytes > MAX_RETAINED_BYTES {
                    return None;
                }
                row.line = retained;
            }
            rows[slot] = row;
            reader.shrink_if_huge();
            continue;
        }

        let slot = rows.len();
        if anchor_slot.is_none() && row.projection.id == message_id {
            anchor_slot = Some(slot);
            anchor_owner = Some(match targeted_owner(db, session_id, message_id) {
                OwnerLookup::Absent => None,
                OwnerLookup::One(turn_id) => Some(turn_id),
                OwnerLookup::Ambiguous => return None,
            });
        }
        let retain = anchor_slot.is_some_and(|anchor| slot >= anchor)
            && provisional_boundary.is_none_or(|boundary| slot <= boundary);
        if retain {
            let retained = retained_line(
                db,
                session_id,
                &layout,
                index,
                is_child,
                &reader.line,
                overlay_irrelevant,
            )?;
            if let Some(line) = &retained {
                retained_bytes += line.len();
            }
            if retained_bytes > MAX_RETAINED_BYTES {
                return None;
            }
            row.line = retained;
        }
        by_id.insert(row.projection.id.clone(), slot);
        rows.push(row);
        reader.shrink_if_huge();

        // Until a provisional boundary is proven, the retained window is
        // everything from the anchor onward; past the cap, fall back.
        // After it, stop retaining lines and stop querying owners: the
        // final recompute over the deduped sequence decides, with owners
        // already in the cache served without another database query.
        if provisional_boundary.is_none() {
            if let Some(anchor) = anchor_slot {
                if rows.len() - anchor > MAX_RETAINED_ROWS {
                    return None;
                }
                if slot > anchor {
                    let candidate = &rows[slot].projection;
                    if candidate.role == "user" && !is_hidden(candidate) {
                        let owner = anchor_owner.as_ref().expect("queried at the anchor");
                        let boundary = match owner.as_deref() {
                            Some(_) => {
                                let row_owner =
                                    owner_for(db, session_id, &candidate.id, &mut owner_cache)?;
                                is_boundary(candidate, owner.as_deref(), row_owner.as_deref())
                            }
                            None => is_boundary(candidate, None, None),
                        };
                        if boundary {
                            provisional_boundary = Some(slot);
                        }
                    }
                }
            }
        }
    }

    let anchor = anchor_slot?;
    let owner = anchor_owner.expect("queried at the anchor");
    let boundary = compute_boundary(db, session_id, &rows, anchor, &owner, &mut owner_cache)?;
    finalize(db, session_id, message_id, &rows, anchor, boundary, &owner)
}

#[cfg(test)]
#[path = "delete_options_snapshot_prefilter_tests.rs"]
mod snapshot_prefilter_tests;
