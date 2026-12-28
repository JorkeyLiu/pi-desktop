//! Bounded-latest cross-page `Task` chain title facts (`chainDescription`).
//!
//! A bounded latest MAIN page can retain a resume whose root `Task` lies
//! outside the page, so the page alone cannot name the chain. This module
//! derives that name from layout metadata plus targeted reads of only the
//! candidate `Task` rows that could be reachable from a retained call:
//! never a whole-transcript scan, never unrelated child bodies, and never
//! the full child span. The derivation mirrors the renderer's full-read
//! oracle (`delegateTaskTitle`, `isAcceptedSubagentCall`,
//! `subagentResumeLinks`, and the directed-reachability title fold in
//! `subagent-index.ts`):
//!
//! - acceptance: distinct effective delegation id, `running`/`preparing`,
//!   any parent-call child evidence (layout parent pool), valid
//!   `childRunFacts.hasRunFacts`, or a status that is neither `error` nor
//!   `denied`;
//! - edges: forward accepted-resume edges, backward kept resume links
//!   (last accepted per prior, then first accepted bare link per target),
//!   walked directedly per retained call seed — not an undirected
//!   component;
//! - title: the earliest non-empty normalized `description` over the
//!   reachable nodes in physical order.
//!
//! Ambiguity is omitted, never guessed: duplicate `Task` call ids in the
//! layout, a retained call id shared with another retained row, or a
//! resume link whose acceptance the candidate set cannot decide all leave
//! the fact absent for the affected calls. `Task` rows the layout does
//! not index (tool-name aliases the scan does not probe) likewise stay
//! absent; the renderer keeps its own full-read derivation as fallback.

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use serde_json::Value;

use super::{is_delegation_start_tool_name, record_to_ui, UiMessage};
use crate::transcripts::{layout::TaskCallIndex, MessageRecord};

/// Budget for candidate `Task` rows beyond those already materialized
/// in the retained page: at most this many extra targeted reads, and
/// at most this many combined bytes — layout owner-frame spans charged
/// first, then the exact live snapshot-line spans for any snapshot
/// that would be cloned, checked from cache metadata before any clone
/// (never a post-clone serialization). A chain whose candidate set
/// busts either cap omits its facts for this page rather than
/// unbounded IO under the read. The snapshot charge is checked
/// against the budget *remaining* after the owner frames, counting
/// full live line bytes (conservative).
const MAX_EXTRA_CANDIDATE_ROWS: usize = 64;
const MAX_EXTRA_CANDIDATE_BYTES: u64 = 256 * 1024;

/// Derive chain titles for one already-materialized bounded-latest
/// page, using the caller's captured layout (never a fresh layout
/// recovery: deriving titles is optional, so a layout problem must
/// never trigger recovery work on the page read's path). Eligibility
/// of the read shape is the caller's gate; this helper only qualifies
/// rows and derives titles. A derivation failure yields no titles
/// (the fact is optional) rather than failing a read that otherwise
/// served.
pub(crate) fn derive_page_chain_titles(
    data_dir: &std::path::Path,
    id: &str,
    layout: &crate::transcripts::TranscriptLayout,
    page_records: &[MessageRecord],
) -> HashMap<String, String> {
    match derive_chain_titles(data_dir, id, layout, page_records) {
        Ok(titles) => titles,
        Err(error) => {
            tracing::warn!(%error, "chain title derivation unavailable; serving page without chainDescription");
            HashMap::new()
        }
    }
}

/// Stamp derived titles onto the retained page messages by call id.
pub(crate) fn apply_chain_titles(messages: &mut [UiMessage], titles: &HashMap<String, String>) {
    if titles.is_empty() {
        return;
    }
    for message in messages.iter_mut() {
        let Some(title) = message
            .tool_call_id
            .as_deref()
            .and_then(|call_id| titles.get(call_id))
        else {
            continue;
        };
        message.chain_description = Some(title.clone());
    }
}

/// The call id a tool record carries (first `tool_call` block), matching
/// `record_to_ui`'s extraction without materializing the message.
fn record_call_id(record: &MessageRecord) -> Option<&str> {
    if record.role != "tool" {
        return None;
    }
    record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block.get("type").and_then(Value::as_str) == Some("tool_call"))?
        .get("callId")
        .and_then(Value::as_str)
}

/// Retained calls eligible to seed a derivation: delegation-start rows
/// with a non-empty call id that no other retained row shares (a Task
/// row and a non-Task row carrying the same call id would make the
/// renderer's first-described-per-call title unattributable).
fn qualified_seed_calls(page_records: &[MessageRecord]) -> Vec<String> {
    let mut all_counts: HashMap<&str, usize> = HashMap::new();
    let mut task_counts: HashMap<&str, usize> = HashMap::new();
    for record in page_records {
        let Some(call_id) = record_call_id(record).filter(|call_id| !call_id.is_empty()) else {
            continue;
        };
        *all_counts.entry(call_id).or_insert(0) += 1;
        if record
            .tool_name
            .as_deref()
            .is_some_and(is_delegation_start_tool_name)
        {
            *task_counts.entry(call_id).or_insert(0) += 1;
        }
    }
    let mut seeds: Vec<String> = task_counts
        .into_iter()
        .filter(|(call_id, task_rows)| *task_rows == 1 && all_counts.get(call_id) == Some(&1))
        .map(|(call_id, _)| call_id.to_string())
        .collect();
    seeds.sort();
    seeds
}

struct TaskInfo {
    accepted: bool,
    /// Effective alias for this call's own title query
    /// (`delegationIdForMessage` without the call-id fallback): the
    /// payload id, which may be an envelope handle when no text block
    /// displaces it. Resume *target* resolution is a different,
    /// details-only map (the layout's), never this field.
    delegation_id: Option<String>,
    title: Option<(usize, String)>,
}

/// Derive chain titles for the seed calls from layout metadata plus
/// targeted reads of the candidate `Task` rows only.
fn derive_chain_titles(
    data_dir: &std::path::Path,
    id: &str,
    layout: &crate::transcripts::TranscriptLayout,
    page_records: &[MessageRecord],
) -> Result<HashMap<String, String>> {
    let seeds = qualified_seed_calls(page_records);
    if seeds.is_empty() {
        return Ok(HashMap::new());
    }
    let tasks: Vec<&TaskCallIndex> = layout.task_calls().iter().collect();
    if tasks.is_empty() {
        return Ok(HashMap::new());
    }
    let indexed_call_ids: HashSet<&str> = tasks.iter().map(|task| task.call_id.as_str()).collect();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for task in &tasks {
        *counts.entry(task.call_id.as_str()).or_insert(0) += 1;
    }
    let duplicate_calls: HashSet<&str> = counts
        .into_iter()
        .filter_map(|(call_id, n)| (n > 1).then_some(call_id))
        .collect();
    let child_parents: HashSet<&str> = layout.parent_call_ids.iter().map(String::as_str).collect();

    // Alias map over the whole layout (last duplicate delegation id
    // wins), and the partial map the renderer's `childOf` pass builds.
    let mut alias_full: HashMap<String, String> = HashMap::new();
    for task in &tasks {
        if let Some(delegation_id) = task.delegation_id.as_deref().filter(|d| !d.is_empty()) {
            alias_full.insert(delegation_id.to_string(), task.call_id.clone());
        }
    }
    let mut childof_potential: Vec<(String, String)> = Vec::new();
    {
        let mut partial: HashMap<String, String> = HashMap::new();
        for task in &tasks {
            if let Some(delegation_id) = task.delegation_id.as_deref().filter(|d| !d.is_empty()) {
                partial.insert(delegation_id.to_string(), task.call_id.clone());
            }
            if let Some(resume) = task.resume.as_deref() {
                let trimmed = js_trim(resume);
                if !trimmed.is_empty() {
                    if let Some(prior) = partial.get(trimmed) {
                        childof_potential.push((prior.clone(), task.call_id.clone()));
                    }
                }
            }
        }
    }
    let target_of = |task: &TaskCallIndex| -> Option<String> {
        let trimmed = js_trim(task.resume.as_deref()?);
        if trimmed.is_empty() {
            return None;
        }
        Some(
            alias_full
                .get(trimmed)
                .cloned()
                .unwrap_or_else(|| trimmed.to_string()),
        )
    };

    // Potential successors (acceptance ignored): every forward resume
    // target, every partial-map prior, and every bare resume target.
    // The closure from the seeds over this superset is the candidate set
    // whose rows may need a targeted read; nothing outside it is read.
    let mut potential: HashMap<String, HashSet<String>> = HashMap::new();
    for task in &tasks {
        if let Some(target) = target_of(task) {
            potential
                .entry(target.clone())
                .or_default()
                .insert(task.call_id.clone());
            potential
                .entry(task.call_id.clone())
                .or_default()
                .insert(target);
        }
    }
    for (prior, next) in &childof_potential {
        potential
            .entry(next.clone())
            .or_default()
            .insert(prior.clone());
    }
    // Alias siblings: the renderer's title query for one call combines
    // the reachable sets of every accepted call answering to the same
    // alias (its delegation id or its call id), so a root that no resume
    // edge reaches is still a candidate seed for its chain's resumes.
    let mut calls_by_delegation: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut delegations_by_call: HashMap<&str, Vec<&str>> = HashMap::new();
    for task in &tasks {
        if let Some(delegation) = task.delegation_id.as_deref().filter(|d| !d.is_empty()) {
            calls_by_delegation
                .entry(delegation)
                .or_default()
                .push(task.call_id.as_str());
            delegations_by_call
                .entry(task.call_id.as_str())
                .or_default()
                .push(delegation);
        }
    }
    let mut candidates: HashSet<String> = HashSet::new();
    let mut stack: Vec<String> = seeds.to_vec();
    while let Some(node) = stack.pop() {
        if !candidates.insert(node.clone()) {
            continue;
        }
        if let Some(succs) = potential.get(&node) {
            stack.extend(succs.iter().cloned());
        }
        let mut aliases: Vec<&str> = vec![node.as_str()];
        if let Some(delegations) = delegations_by_call.get(node.as_str()) {
            aliases.extend(delegations.iter().copied());
        }
        for alias in aliases {
            if let Some(calls) = calls_by_delegation.get(alias) {
                stack.extend(calls.iter().map(|call| (*call).to_string()));
            }
            if indexed_call_ids.contains(alias) {
                stack.push(alias.to_string());
            }
        }
    }

    // Candidate Task rows in physical order. Duplicate call ids are
    // never read: their rows stay ambiguous by construction. Rows
    // already materialized in the retained page (the seeds) are reused
    // from the page records — snapshot-overlaid by the page read
    // itself — so only extra candidates cost targeted IO, charged
    // against the row/byte budget before any frame is read.
    let read_tasks: Vec<&TaskCallIndex> = tasks
        .iter()
        .copied()
        .filter(|task| {
            candidates.contains(&task.call_id) && !duplicate_calls.contains(task.call_id.as_str())
        })
        .collect();
    let seed_set: HashSet<&str> = seeds.iter().map(String::as_str).collect();
    let seed_records: HashMap<String, UiMessage> = page_records
        .iter()
        .filter_map(|record| {
            let call_id = record_call_id(record)?;
            seed_set
                .contains(call_id)
                .then(|| (call_id.to_string(), record_to_ui(record.clone())))
        })
        .collect();
    let mut info_by_call: HashMap<String, TaskInfo> = HashMap::new();
    let mut to_read: Vec<&TaskCallIndex> = Vec::new();
    for task in &read_tasks {
        match seed_records.get(task.call_id.as_str()) {
            Some(message) => {
                let accepted = is_accepted_task(message, &task.call_id, &child_parents);
                let delegation_id = payload_delegation_id(message);
                let title = task_title(message).map(|title| (task.message_index, title));
                info_by_call.insert(
                    task.call_id.clone(),
                    TaskInfo {
                        accepted,
                        delegation_id,
                        title,
                    },
                );
            }
            None => to_read.push(task),
        }
    }
    // Pre-IO budget gate on layout frame spans (packed length when the
    // layout pins one, else the owner-line span): an over-budget
    // candidate set omits every fact for this page, gracefully.
    if to_read.len() > MAX_EXTRA_CANDIDATE_ROWS {
        return Ok(HashMap::new());
    }
    let mut owner_bytes: u64 = 0;
    for task in &to_read {
        owner_bytes = owner_bytes.saturating_add(frame_len(layout, task.message_index));
        if owner_bytes > MAX_EXTRA_CANDIDATE_BYTES {
            return Ok(HashMap::new());
        }
    }
    if !to_read.is_empty() {
        let indices: Vec<usize> = to_read.iter().map(|task| task.message_index).collect();
        let mut records = crate::transcripts::read_transcript_indices_with_layout(
            data_dir,
            id,
            layout,
            &indices,
            &[],
        )?
        .messages;
        // Snapshot overlay can grow a record well beyond its owner
        // frame (a settled small launch can carry a multi-MiB accepted
        // snapshot), so the growth must be charged *before* any body
        // is cloned — a post-clone serialized-length check would
        // already have materialized the unbounded body it rejects.
        // The bounded resident overlay sums the exact live snapshot
        // line spans from cache metadata and refuses (cloning
        // nothing) once they exceed what remains of the byte budget
        // after the owner frames charged above; it also never reloads
        // or rescans the sidecar — the page read's own overlay already
        // loaded the resident cache in this same closure, and a
        // present-but-unprovable sidecar simply omits the optional
        // fact. No sidecar at all needs no cache entry and applies
        // nothing.
        let remaining = MAX_EXTRA_CANDIDATE_BYTES.saturating_sub(owner_bytes);
        match crate::transcripts::snapshots::overlay_bounded_resident(
            data_dir,
            id,
            &mut records,
            remaining,
        )? {
            crate::transcripts::snapshots::BoundedOverlayOutcome::Applied => {}
            crate::transcripts::snapshots::BoundedOverlayOutcome::OverBudget
            | crate::transcripts::snapshots::BoundedOverlayOutcome::ResidentUnavailable => {
                return Ok(HashMap::new());
            }
        }
        if records.len() == to_read.len() {
            for (task, record) in to_read.iter().zip(records) {
                let message = record_to_ui(record);
                let accepted = is_accepted_task(&message, &task.call_id, &child_parents);
                let delegation_id = payload_delegation_id(&message);
                let title = task_title(&message).map(|title| (task.message_index, title));
                info_by_call.insert(
                    task.call_id.clone(),
                    TaskInfo {
                        accepted,
                        delegation_id,
                        title,
                    },
                );
            }
        }
    }
    let accepted_of =
        |call_id: &str| -> Option<bool> { info_by_call.get(call_id).map(|info| info.accepted) };

    // Precise kept resume links. Entries the candidate set cannot decide
    // (a non-candidate or duplicate next call) taint their prior/target:
    // a seed whose reachable set touches a tainted node stays unstamped.
    let mut tainted: HashSet<String> = HashSet::new();
    // An accepted candidate whose non-blank resume target resolves to
    // no indexed call — the resume alias map is details-only and the
    // layout indexes only exact-`Task` rows, so an unindexed
    // intermediate (`functions.Task`/`subagent`) or an envelope-only
    // handle leaves the target bare and unwalkable — is tainted: its
    // chain may continue through a row this read cannot see, so
    // asserting its own title could contradict the full-read oracle.
    for task in &read_tasks {
        if accepted_of(&task.call_id) != Some(true) {
            continue;
        }
        if let Some(target) = target_of(task) {
            if !indexed_call_ids.contains(target.as_str()) {
                tainted.insert(task.call_id.clone());
            }
        }
    }
    let mut child_of: HashMap<String, String> = HashMap::new();
    for (prior, next) in &childof_potential {
        match accepted_of(next) {
            Some(true) => {
                child_of.insert(prior.clone(), next.clone());
            }
            Some(false) => {}
            None => {
                // Removing the kept link changes the displaced next
                // call's reachability too, so all three endpoints of
                // the undecidable entry stay unstamped.
                if let Some(displaced) = child_of.remove(prior) {
                    tainted.insert(displaced);
                }
                tainted.insert(prior.clone());
                tainted.insert(next.clone());
            }
        }
    }
    let mut resume_link: HashMap<String, String> = child_of;
    for task in &tasks {
        let Some(target) = target_of(task) else {
            continue;
        };
        if resume_link.contains_key(&target) {
            continue;
        }
        match accepted_of(&task.call_id) {
            Some(true) => {
                resume_link.insert(target, task.call_id.clone());
            }
            Some(false) => {}
            None => {
                tainted.insert(target.clone());
            }
        }
    }

    // Precise directed successors: forward edges from accepted resumes,
    // plus kept-link backward edges (next -> prior).
    let mut successors: HashMap<String, HashSet<String>> = HashMap::new();
    for task in &read_tasks {
        if accepted_of(&task.call_id) != Some(true) {
            continue;
        }
        if let Some(target) = target_of(task) {
            successors
                .entry(target)
                .or_default()
                .insert(task.call_id.clone());
        }
    }
    for (prior, next) in &resume_link {
        successors
            .entry(next.clone())
            .or_default()
            .insert(prior.clone());
    }

    // Title query per retained call, mirroring `factsForAlias`: the
    // alias is the call's effective delegation id (or its call id), the
    // seeds are every accepted candidate answering to that alias, and
    // the title is the earliest description over the union of the
    // seeds' directed reachable sets.
    let alias_of = |call_id: &str, info: &TaskInfo| -> String {
        info.delegation_id
            .clone()
            .unwrap_or_else(|| call_id.to_string())
    };
    let mut titles: HashMap<String, String> = HashMap::new();
    for seed in &seeds {
        if duplicate_calls.contains(seed.as_str()) || accepted_of(seed) != Some(true) {
            continue;
        }
        let Some(seed_info) = info_by_call.get(seed) else {
            continue;
        };
        let alias = alias_of(seed, seed_info);
        let alias_seeds: Vec<String> = info_by_call
            .iter()
            .filter(|(call_id, info)| info.accepted && alias_of(call_id, info) == alias)
            .map(|(call_id, _)| call_id.clone())
            .collect();
        let mut reachable: HashSet<String> = HashSet::new();
        let mut stack: Vec<String> = alias_seeds;
        while let Some(node) = stack.pop() {
            if !reachable.insert(node.clone()) {
                continue;
            }
            if let Some(succs) = successors.get(&node) {
                stack.extend(succs.iter().cloned());
            }
        }
        if reachable
            .iter()
            .any(|node| duplicate_calls.contains(node.as_str()) || tainted.contains(node))
        {
            continue;
        }
        let earliest = reachable
            .iter()
            .filter_map(|node| info_by_call.get(node))
            .filter_map(|info| info.title.as_ref())
            .min_by_key(|(index, _)| *index)
            .map(|(_, title)| title.clone());
        if let Some(title) = earliest {
            titles.insert(seed.clone(), title);
        }
    }
    Ok(titles)
}

/// The renderer's `isAcceptedSubagentCall` over one targeted Task row.
fn is_accepted_task(message: &UiMessage, call_id: &str, child_parents: &HashSet<&str>) -> bool {
    if message.role != "tool"
        || !message
            .tool_name
            .as_deref()
            .is_some_and(is_delegation_start_tool_name)
        || call_id.is_empty()
    {
        return false;
    }
    if payload_delegation_id(message).is_some_and(|del| del != call_id) {
        return true;
    }
    let status = message.tool_status.as_deref();
    if matches!(status, Some("running") | Some("preparing")) {
        return true;
    }
    if child_parents.contains(call_id) {
        return true;
    }
    if message
        .child_run_facts
        .as_ref()
        .is_some_and(|facts| facts.has_run_facts)
    {
        return true;
    }
    !matches!(status, Some("error") | Some("denied"))
}

/// The renderer's effective delegation id for acceptance and for a
/// call's own title-query alias: `delegationIdForMessage` over
/// `toolResultPayload`. The payload is `details` when a non-null
/// details value is present; otherwise the envelope's joined text
/// blocks when any text block exists (an empty-string block counts,
/// yielding an empty-string payload); otherwise the envelope itself.
/// Only a plain-object payload's non-empty string `delegationId`
/// counts; every other payload shape falls back to the call id, i.e.
/// `None` here.
fn payload_delegation_id(message: &UiMessage) -> Option<String> {
    let raw = message.tool_result.as_ref()?;
    let envelope = match raw {
        Value::Null | Value::String(_) | Value::Array(_) | Value::Bool(_) | Value::Number(_) => {
            // Payload is the message content, the raw string, or the raw
            // non-object itself — never a plain object carrying a handle.
            return None;
        }
        Value::Object(object) => object,
    };
    if let Some(details) = envelope.get("details").filter(|details| !details.is_null()) {
        return details
            .as_object()
            .and_then(|details| details.get("delegationId"))
            .and_then(Value::as_str)
            .filter(|del| !del.is_empty())
            .map(str::to_string);
    }
    if envelope_text_present(envelope) {
        return None;
    }
    envelope
        .get("delegationId")
        .and_then(Value::as_str)
        .filter(|del| !del.is_empty())
        .map(str::to_string)
}

/// Whether the envelope carries any text block with string text — the
/// renderer's `envelopeText` non-null test (parts exist, even empty).
fn envelope_text_present(envelope: &serde_json::Map<String, Value>) -> bool {
    let Some(content) = envelope.get("content").and_then(Value::as_array) else {
        return false;
    };
    content.iter().any(|block| {
        block.as_object().is_some_and(|record| {
            record.get("type").and_then(Value::as_str) == Some("text")
                && record.get("text").and_then(Value::as_str).is_some()
        })
    })
}

/// Pinned frame length for one physical row (the delegation-runs
/// precedent): pack frame length for packed children, owner-line span
/// for inline rows. Metadata only, no body read.
fn frame_len(layout: &crate::transcripts::TranscriptLayout, index: usize) -> u64 {
    if let Some(meta) = layout.child_ref(index) {
        return meta.len;
    }
    let start = layout.message_offsets.get(index).copied().unwrap_or(0);
    let end = layout
        .message_offsets
        .get(index + 1)
        .copied()
        .unwrap_or(layout.file_len);
    end.saturating_sub(start)
}

/// The renderer's `delegateTaskTitle`: object-only string `description`,
/// JavaScript `\s+` collapsed to one space, then JS-trimmed.
fn task_title(message: &UiMessage) -> Option<String> {
    let args = message.tool_args.as_ref()?.as_object()?;
    let description = args.get("description")?.as_str()?;
    let normalized = normalize_js_whitespace(description);
    (!normalized.is_empty()).then_some(normalized)
}

fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

fn normalize_js_whitespace(value: &str) -> String {
    let mut collapsed = String::with_capacity(value.len());
    let mut in_run = false;
    for character in value.chars() {
        if is_js_whitespace(character) {
            in_run = true;
        } else {
            if in_run {
                collapsed.push(' ');
                in_run = false;
            }
            collapsed.push(character);
        }
    }
    if in_run {
        collapsed.push(' ');
    }
    js_trim(&collapsed).to_string()
}
