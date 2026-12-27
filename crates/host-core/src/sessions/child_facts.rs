//! Per-call child-run facts for an opted-in bounded MAIN display read.
//!
//! `apply_child_run_facts_projection` runs on the `UiMessage` page a scoped
//! MAIN read already materialized, just before wire serialization. Every
//! structural delegation-start `Task` row stays — at every depth, with its
//! identity, parents and payload untouched — while each eligible NON-`Task`
//! cold child row whose parent resolves unambiguously to a retained
//! structural `Task` row is removed after its facts are folded onto that
//! `Task` row as `childRunFacts`. Rows that do not resolve unambiguously
//! (unknown parent, duplicated call id, `nestedParentToolCallId` lineage,
//! already-reduced rows, unsupported shapes) stay exactly as they are: the
//! projection never claims a bound it did not prove for the page.
//!
//! Fact rules mirror the renderer definitions they replace:
//! `delegateRowHasRunFacts` / `delegateRunItems` (`assistant-turns.ts`) for
//! `hasRunFacts` and the run-answer presence behind `hasAnswer`, and
//! `isValidChildAssistant` + `contextOccupancyTokens`
//! (`subagent-metrics-values.ts` / `context-usage.ts`) for `latestUsage`.
//! Facts are derived only from rows already inside this page's span — a
//! call's children outside the page are not aggregated here.
//!
//! The same policy also plans packed omissions before any pack read
//! ([`plan_packed_child_facts`]): new `child_ref` lines carry a compact
//! hint ([`crate::transcripts::child_pack::PackedChildHint`]) derived
//! once from the full record at pack time, the layout carries it (with
//! the owner id, parentage and nested flag) into the read, and the
//! planner omits a packed row only when the layout proves its page-local
//! parentage and the hint proves the row's single-block shape. The read
//! still verifies every omitted frame (SHA-256 + id + hint bind,
//! folding the hint in page order through the one apply core; rows with
//! no hint (older refs) simply materialize and fold the legacy way.

use std::collections::{HashMap, HashSet};

use crate::transcripts::child_pack::PackedChildHint;
use crate::transcripts::MessageRecord;

use super::{ChildRunFacts, MessageUsage, UiMessage};

/// Apply the display projection in place. Returns `true` when at least one
/// cold child row was actually omitted (the caller then marks the response
/// with the `childRunFacts` discriminant); a page with nothing to omit is
/// left byte-identical and reports `false`.
#[cfg(test)]
pub(crate) fn apply_child_run_facts_projection(messages: &mut Vec<UiMessage>) -> bool {
    apply_child_run_facts_inner(messages, None, &[], &HashSet::new())
}

/// Legacy projection that leaves `exclude_calls` entirely to another
/// facts source (verified run records): their child rows are neither
/// folded nor removed here and their Task rows never receive legacy
/// facts, so a later record attach cannot be overridden. Every other
/// call folds exactly as the unrestricted projection does.
pub(crate) fn apply_child_run_facts_projection_excluding(
    messages: &mut Vec<UiMessage>,
    served_positions: Option<&[usize]>,
    omissions: &[PackedChildOmission],
    exclude_calls: &HashSet<String>,
) -> bool {
    apply_child_run_facts_inner(messages, served_positions, omissions, exclude_calls)
}

/// One packed child row a bounded MAIN facts read plans to omit:
/// its position in the sorted return set, its qualified parent call, and
/// the stored hint with its presence verdicts already capped for the
/// read's `contentLimit`. The frame itself is verified by the projected
/// read before the omission folds.
pub(crate) struct PackedChildOmission {
    pub(crate) position: usize,
    pub(crate) parent_call_id: String,
    pub(crate) facts: PackedChildHint,
}

/// The omissions one facts read plans from the layout alone (hints,
/// parentage, nested flags — all already indexed), before any pack IO.
pub(crate) struct PackedChildFactsPlan {
    pub(crate) omissions: Vec<PackedChildOmission>,
}

/// Attach display facts from verified delegation run records to the
/// retained `Task` rows on this page, and drop any served (inline)
/// child rows of the calls those records served. Packed children of
/// served calls never reached `messages` (the read omitted them), so
/// only the record-qualified, page-local Task rows are folded here:
/// exactly one non-nested structural `Task` row per call whose id is
/// the record's bound `taskMessageId`. Facts come from the record's
/// whole-run aggregates through its `display_facts` (the page's
/// `contentLimit` cap applied exactly as the legacy fold caps it).
/// Returns the call ids actually served by records on this page.
/// The calls run records would actually serve on this page: exactly one
/// qualified, non-nested structural `Task` row per call whose id is the
/// record's bound `taskMessageId`. Read-only counterpart of
/// `apply_child_run_facts_from_records`; the legacy fold excludes these
/// calls so mixed pages compose per call.
pub(crate) fn record_served_calls(
    messages: &[UiMessage],
    records_by_call: &std::collections::HashMap<
        String,
        crate::transcripts::delegation_runs::DelegationRunRecord,
    >,
) -> HashSet<String> {
    let (qualified_calls, nested_task_calls) = task_qualification(messages);
    let mut served = HashSet::new();
    for message in messages {
        if message.role != "tool" || message.child_payload_summary.is_some() {
            continue;
        }
        let Some(call_id) = message
            .tool_call_id
            .as_deref()
            .filter(|call_id| !call_id.trim().is_empty())
        else {
            continue;
        };
        if !qualified_calls.contains(call_id) || nested_task_calls.contains(call_id) {
            continue;
        }
        if let Some(record) = records_by_call.get(call_id) {
            if record.eligible && record.task_message_id == message.id {
                served.insert(call_id.to_string());
            }
        }
    }
    served
}

pub(crate) fn apply_child_run_facts_from_records(
    messages: &mut Vec<UiMessage>,
    records_by_call: &std::collections::HashMap<
        String,
        crate::transcripts::delegation_runs::DelegationRunRecord,
    >,
    content_limit: Option<usize>,
    packed_attach_calls: &HashSet<String>,
) -> HashSet<String> {
    let (qualified_calls, nested_task_calls) = task_qualification(messages);
    let mut facts_by_call: HashMap<String, ChildRunFacts> = HashMap::new();
    let mut task_positions: HashMap<String, usize> = HashMap::new();
    for (position, message) in messages.iter().enumerate() {
        if message.role != "tool" || message.child_payload_summary.is_some() {
            continue;
        }
        let Some(call_id) = message
            .tool_call_id
            .as_deref()
            .filter(|call_id| !call_id.trim().is_empty())
        else {
            continue;
        };
        if !qualified_calls.contains(call_id) || nested_task_calls.contains(call_id) {
            continue;
        }
        let Some(record) = records_by_call.get(call_id) else {
            continue;
        };
        if !record.eligible || record.task_message_id != message.id {
            continue;
        }
        facts_by_call.insert(call_id.to_string(), record.display_facts(content_limit));
        task_positions.insert(call_id.to_string(), position);
    }
    if facts_by_call.is_empty() {
        return HashSet::new();
    }
    // Legacy attaches `childRunFacts` only to a Task owning at least one
    // folded (omitted) child row. Records aggregate the whole run, so
    // attachment must be gated separately from service: a call attaches
    // only when the legacy fold would have folded a child for it — an
    // omissible inline child present here, or a packed child inside the
    // counted page's physical span (`packed_attach_calls`, computed from
    // the layout in `sessions.rs`). A call whose children all lie outside
    // the span serves records (echo + omission) with no facts field,
    // exactly as legacy serves it.
    let mut inline_attach_calls: HashSet<String> = HashSet::new();
    for message in messages.iter() {
        if message.child_payload_summary.is_some() || message.nested_parent_tool_call_id.is_some() {
            continue;
        }
        let Some(parent_call_id) = message.parent_tool_call_id.as_deref() else {
            continue;
        };
        if !qualified_calls.contains(parent_call_id)
            || nested_task_calls.contains(parent_call_id)
            || is_structural_delegation_row(message)
            || !is_omissible_child_shape(message)
        {
            continue;
        }
        inline_attach_calls.insert(parent_call_id.to_string());
    }
    let served_calls: HashSet<String> = facts_by_call.keys().cloned().collect();
    let task_position_set: HashSet<usize> = task_positions.values().copied().collect();
    for (position, message) in messages.iter_mut().enumerate() {
        if task_position_set.contains(&position) {
            let call_id = message.tool_call_id.clone().expect("task row call id");
            let facts = facts_by_call.remove(&call_id);
            message.child_run_facts = if packed_attach_calls.contains(&call_id)
                || inline_attach_calls.contains(&call_id)
            {
                facts
            } else {
                None
            };
        }
    }
    let mut index = 0usize;
    messages.retain(|message| {
        let drop = !task_position_set.contains(&index)
            && message.nested_parent_tool_call_id.is_none()
            && message.child_payload_summary.is_none()
            && message
                .parent_tool_call_id
                .as_deref()
                .is_some_and(|parent| served_calls.contains(parent))
            && !is_structural_delegation_row(message);
        index += 1;
        !drop
    });
    served_calls
}

fn is_structural_delegation_row(message: &UiMessage) -> bool {
    message.role == "tool"
        && message.tool_name.as_deref().is_some_and(|tool_name| {
            super::is_delegation_start_tool_name(tool_name)
                || super::structured_delegation_id(message).is_some()
        })
}

/// Retained structural Task rows: bare-name delegation starts
/// (`functions.Task`, `subagent`, …) at any depth, keyed by an
/// unambiguous non-empty call id, plus the calls whose Task row is
/// reached through a nested-parent lineage.
fn task_qualification(messages: &[UiMessage]) -> (HashSet<String>, HashSet<String>) {
    let mut task_rows_by_call: HashMap<String, usize> = HashMap::new();
    let mut task_positions: Vec<usize> = Vec::new();
    for (position, message) in messages.iter().enumerate() {
        if message.role != "tool" || message.child_payload_summary.is_some() {
            continue;
        }
        let Some(tool_name) = message.tool_name.as_deref() else {
            continue;
        };
        if !super::is_delegation_start_tool_name(tool_name) {
            continue;
        }
        let Some(call_id) = message
            .tool_call_id
            .as_deref()
            .filter(|call_id| !call_id.trim().is_empty())
        else {
            continue;
        };
        *task_rows_by_call.entry(call_id.to_string()).or_insert(0) += 1;
        task_positions.push(position);
    }
    let qualified_calls: HashSet<String> = task_rows_by_call
        .into_iter()
        .filter_map(|(call_id, rows)| (rows == 1).then_some(call_id))
        .collect();
    let nested_task_calls: HashSet<String> = task_positions
        .iter()
        .filter(|&&position| messages[position].nested_parent_tool_call_id.is_some())
        .filter_map(|&position| messages[position].tool_call_id.clone())
        .collect();
    (qualified_calls, nested_task_calls)
}

fn apply_child_run_facts_inner(
    messages: &mut Vec<UiMessage>,
    served_positions: Option<&[usize]>,
    omissions: &[PackedChildOmission],
    exclude_calls: &HashSet<String>,
) -> bool {
    if let Some(positions) = served_positions {
        if positions.len() != messages.len() {
            return false;
        }
    }
    // Retained structural Task rows (see `task_qualification`). Unlike
    // the payload redaction, a structured delegation id is NOT required:
    // a handle-less legacy Task whose children name its call id resolves
    // the same way. A structural Task reached through a nested-parent
    // lineage is not a retained parent for omission: its own row stays,
    // but rows naming it through that lineage are never folded/removed.
    let (qualified_calls, nested_task_calls) = task_qualification(messages);
    if qualified_calls.is_empty() {
        return false;
    }

    let mut facts_by_call: HashMap<String, ChildRunFacts> = HashMap::new();
    let mut removed: HashSet<usize> = HashSet::new();
    let mut folded_omissions = 0usize;
    // Merge served rows and planned omissions in page order. Served
    // positions ascend with message order (the page is in return order);
    // omissions are built in return order by the planner.
    let served_position =
        |index: usize| served_positions.map_or(index, |positions| positions[index]);
    let mut omission_iter = omissions.iter().peekable();
    for (position, message) in messages.iter().enumerate() {
        while let Some(omission) = omission_iter.peek() {
            if omission.position > served_position(position) {
                break;
            }
            let omission = omission_iter.next().expect("peeked above");
            if !qualified_calls.contains(&omission.parent_call_id)
                || nested_task_calls.contains(&omission.parent_call_id)
                || exclude_calls.contains(&omission.parent_call_id)
            {
                continue;
            }
            fold_packed_facts(&mut facts_by_call, omission);
            folded_omissions += 1;
        }
        if message.child_payload_summary.is_some() || message.nested_parent_tool_call_id.is_some() {
            continue;
        }
        let Some(parent_call_id) = message.parent_tool_call_id.as_deref() else {
            continue;
        };
        if !qualified_calls.contains(parent_call_id)
            || nested_task_calls.contains(parent_call_id)
            || exclude_calls.contains(parent_call_id)
        {
            continue;
        }
        // Structural delegation-start rows stay at every depth: a nested
        // Task (bare name or structured delegation identity) is never
        // omitted or folded into its parent's facts.
        if message.role == "tool" {
            if let Some(tool_name) = message.tool_name.as_deref() {
                if super::is_delegation_start_tool_name(tool_name)
                    || super::structured_delegation_id(message).is_some()
                {
                    continue;
                }
            }
        }
        if !is_omissible_child_shape(message) {
            continue;
        }
        let facts = facts_by_call
            .entry(parent_call_id.to_string())
            .or_insert_with(|| ChildRunFacts {
                first_agent_name: None,
                has_run_facts: false,
                has_answer: false,
                latest_usage: None,
            });
        if facts.first_agent_name.is_none() {
            if let Some(agent_name) = message
                .agent_name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
            {
                facts.first_agent_name = Some(agent_name.to_string());
            }
        }
        if delegate_row_has_run_facts(message) {
            facts.has_run_facts = true;
        }
        if delegate_row_has_answer(message) {
            facts.has_answer = true;
        }
        if is_valid_child_assistant(message) {
            if let Some(usage) = &message.usage {
                facts.latest_usage = Some(usage.clone());
            }
        }
        removed.insert(position);
    }
    for omission in omission_iter {
        if qualified_calls.contains(&omission.parent_call_id)
            && !nested_task_calls.contains(&omission.parent_call_id)
            && !exclude_calls.contains(&omission.parent_call_id)
        {
            fold_packed_facts(&mut facts_by_call, omission);
            folded_omissions += 1;
        }
    }
    if removed.is_empty() && folded_omissions == 0 {
        return false;
    }

    // Attach the folded facts to each retained Task row before dropping the
    // child rows they were derived from. A Task that owned no omitted row
    // carries no facts field at all.
    let mut retained_facts: HashMap<String, ChildRunFacts> = facts_by_call;
    for message in messages.iter_mut() {
        if let Some(call_id) = message.tool_call_id.as_deref() {
            if exclude_calls.contains(call_id) {
                continue;
            }
            if let Some(facts) = retained_facts.remove(call_id) {
                message.child_run_facts = Some(facts);
            }
        }
    }
    let mut index = 0usize;
    messages.retain(|_| {
        let keep = !removed.contains(&index);
        index += 1;
        keep
    });
    true
}

/// Fold one planned omission's hint primitives into its parent's facts,
/// through the same pure rules the served-row fold uses.
fn fold_packed_facts(
    facts_by_call: &mut HashMap<String, ChildRunFacts>,
    omission: &PackedChildOmission,
) {
    let facts = facts_by_call
        .entry(omission.parent_call_id.clone())
        .or_insert_with(|| ChildRunFacts {
            first_agent_name: None,
            has_run_facts: false,
            has_answer: false,
            latest_usage: None,
        });
    if facts.first_agent_name.is_none() {
        if let Some(agent_name) = omission
            .facts
            .first_agent_name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
        {
            facts.first_agent_name = Some(agent_name.to_string());
        }
    }
    if delegate_run_facts_for(
        &omission.facts.role,
        omission.facts.has_content,
        omission.facts.has_thinking,
        omission.facts.error_present,
    ) {
        facts.has_run_facts = true;
    }
    if delegate_answer_for(
        &omission.facts.role,
        omission.facts.has_content,
        omission.facts.error_present,
    ) {
        facts.has_answer = true;
    }
    if let Some(usage) = &omission.facts.valid_usage {
        facts.latest_usage = Some(usage.clone());
    }
}

/// Derive the compact child-run-facts hint stamped on a new `child_ref`
/// by `build_ref`, or `None` when the row must stay on the legacy
/// materialize-first path forever (older refs simply carry no hint).
/// The derivation runs the record through the exact `record_to_ui`
/// conversion the legacy projection folds over, so its shape verdict and
/// primitives cannot drift from the served-row rules; runs once at pack
/// time, never on a read path.
pub(crate) fn derive_packed_child_hint(record: &MessageRecord) -> Option<PackedChildHint> {
    // Cheap necessary conditions first: an eligible row is an
    // assistant/tool/user row at single-block categories, so most
    // ineligible rows (delegation starts, multi-block, tool_call-carrying
    // non-tool rows) are refused here without cloning the record or
    // running the full `record_to_ui` conversion on every packed write.
    if !matches!(record.role.as_str(), "assistant" | "tool" | "user")
        || !single_block_categories(record)
    {
        return None;
    }
    let message = super::record_to_ui(record.clone());
    let mut eligible = is_omissible_child_shape(&message) && single_block_categories(record);
    if message.role == "tool" {
        if let Some(tool_name) = message.tool_name.as_deref() {
            if super::is_delegation_start_tool_name(tool_name)
                || super::structured_delegation_id(&message).is_some()
            {
                eligible = false;
            }
        }
    }
    // Bound retained hint values: the hint rides on the owner line, so an
    // oversized agent name or usage accounting would bloat every layout
    // scan. Such rows carry no hint and are served full, folded by the
    // legacy path with their full values.
    fn oversized(message: &UiMessage) -> bool {
        if message
            .agent_name
            .as_deref()
            .is_some_and(|name| name.chars().count() > 128)
        {
            return true;
        }
        if let Some(usage) = &message.usage {
            if usage.accounting.len() > 16 {
                return true;
            }
            if usage.accounting.iter().any(|(key, value)| {
                key.chars().count() > 64
                    || serde_json::to_string(value).map_or(true, |s| s.len() > 256)
            }) {
                return true;
            }
        }
        false
    }
    if oversized(&message) {
        return None;
    }
    if !eligible {
        return None;
    }
    let valid_usage = is_valid_child_assistant(&message)
        .then(|| message.usage.clone())
        .flatten();
    Some(PackedChildHint {
        role: record.role.clone(),
        first_agent_name: message.agent_name.clone(),
        has_content: has_content(&message),
        has_thinking: has_thinking(&message),
        content_len_chars: message.content.chars().count() as u64,
        thinking_len_chars: message
            .thinking
            .as_deref()
            .map_or(0, |thinking| thinking.chars().count()) as u64,
        error_present: message.error.is_some(),
        valid_usage,
    })
}

/// Whether the display cap's per-category budgets can be modeled exactly
/// from the stored lengths: at most one thinking block, and at most one
/// text block ahead of the block that defines the row's content (for a
/// `tool` row, the first tool-call block; text blocks after it never
/// reach the served content). Multi-block rows stay ineligible here and
/// are served — and folded — full, exactly as before.
fn single_block_categories(record: &MessageRecord) -> bool {
    fn block_type(block: &serde_json::Value) -> Option<&str> {
        block.get("type").and_then(|value| value.as_str())
    }
    let Some(blocks) = record.blocks.as_array() else {
        return true;
    };
    if blocks
        .iter()
        .filter(|b| block_type(b) == Some("thinking"))
        .count()
        > 1
    {
        return false;
    }
    let text_blocks = blocks
        .iter()
        .filter(|b| block_type(b) == Some("text"))
        .count();
    if record.role == "tool" {
        match blocks
            .iter()
            .position(|b| block_type(b) == Some("tool_call"))
        {
            Some(first_tool) => {
                blocks[..first_tool]
                    .iter()
                    .filter(|b| block_type(b) == Some("text"))
                    .count()
                    == 0
            }
            None => true,
        }
    } else {
        // Conservative (audit F2): a non-tool row carrying any tool_call
        // block can spend the shared display-cap budget on that block's
        // text ahead of its text blocks, which the per-category model
        // cannot reproduce. Serve such rows full under a contentLimit.
        text_blocks <= 1 && !blocks.iter().any(|b| block_type(b) == Some("tool_call"))
    }
}

/// The capped trimmed-non-empty verdict for one single-block category:
/// inside the cap the uncapped verdict stands; past it the served text
/// is the truncation marker (or its prefix), trimmed-non-empty exactly
/// when the cap keeps at least the marker's first visible character.
fn capped_presence(len_chars: usize, has: bool, content_limit: Option<usize>) -> bool {
    match content_limit {
        None => has,
        Some(limit) => {
            if len_chars <= limit {
                has
            } else {
                limit >= 3
            }
        }
    }
}

/// Plan the packed omissions of one bounded MAIN return set from the
/// layout alone — planning itself does no pack IO; the projected read
/// then reads and verifies each omitted frame without deserializing
/// it. Parentage and exact
/// -`Task` identity come from the layout index (the same facts page
/// selection used); each candidate's shape and fact primitives come from
/// the hint its ref carried; the nested-parent guard comes from the
/// layout's indexed nested flag. Aliased (`functions.Task`, `subagent`)
/// parents are layout-invisible and never planned — their packed
/// children are served full and folded by the legacy row fold,
/// byte-identically. A row with no hint (an older ref) is simply served
/// full. `None` means nothing is provable here: the read serves every
/// row full. The projected reader still verifies every omitted frame
/// (SHA-256 + id + hint bind, fail-closed) before these omissions fold.
pub(crate) fn plan_packed_child_facts(
    layout: &crate::transcripts::TranscriptLayout,
    return_indices: &[usize],
    content_limit: Option<usize>,
) -> Option<PackedChildFactsPlan> {
    let in_page: HashSet<usize> = return_indices.iter().copied().collect();
    // Page-local Task qualification, mirrored from the layout's Task
    // index: exactly one exact-`Task` row per call inside the return set,
    // and that row carries no nested-parent lineage.
    let mut task_rows_by_call: HashMap<&str, usize> = HashMap::new();
    let mut task_row_by_call: HashMap<&str, usize> = HashMap::new();
    let mut nested_task_calls: HashSet<&str> = HashSet::new();
    for task in layout.task_calls() {
        if !in_page.contains(&task.message_index) || task.call_id.trim().is_empty() {
            continue;
        }
        *task_rows_by_call.entry(task.call_id.as_str()).or_insert(0) += 1;
        task_row_by_call.insert(task.call_id.as_str(), task.message_index);
        if task.nested_parent {
            nested_task_calls.insert(task.call_id.as_str());
        }
    }
    let qualified_calls: HashSet<String> = task_rows_by_call
        .into_iter()
        .filter(|(call_id, rows)| *rows == 1 && !nested_task_calls.contains(call_id))
        .map(|(call_id, _)| call_id.to_string())
        .collect();
    if qualified_calls.is_empty() {
        return None;
    }
    let _ = task_row_by_call;

    // Duplicate-id pages keep the legacy keep-last dedupe semantics
    // exactly: when a packed id occurs more than once in the return set,
    // no copy of it is omitted (all copies materialize and the ordinary
    // dedupe folds the kept copy once). A collision between an omitted
    // id and a served inline row of the same id is repaired by the
    // caller with a targeted read of just that row.
    let mut packed_id_counts: HashMap<&str, usize> = HashMap::new();
    for &index in return_indices {
        if let Some(meta) = layout.child_ref(index) {
            if !meta.id.is_empty() {
                *packed_id_counts.entry(meta.id.as_str()).or_insert(0) += 1;
            }
        }
    }

    let mut omissions: Vec<PackedChildOmission> = Vec::new();
    for (position, &index) in return_indices.iter().enumerate() {
        let Some(meta) = layout.child_ref(index) else {
            continue;
        };
        let Some(hint) = &meta.hint else {
            continue;
        };
        if packed_id_counts.get(meta.id.as_str()).copied().unwrap_or(0) > 1 {
            continue;
        }
        if meta.nested_parent.is_some() {
            continue;
        }
        let Some(parent_call_id) = layout.parent_call_id(index) else {
            continue;
        };
        if !qualified_calls.contains(parent_call_id) {
            continue;
        }
        // The hint is bound to this ref's frame: the frame carries a
        // bind over the hint plus this ref's id/parent/nested lineage,
        // covered by `pay`; the read verifies that bind against this
        // same ref before folding, so a hint-only owner edit, a
        // mismatched owner id, or a transplant onto an unstamped frame
        // errors instead of folding foreign facts.
        let mut facts = hint.clone();
        facts.has_content = capped_presence(
            usize::try_from(facts.content_len_chars).unwrap_or(usize::MAX),
            facts.has_content,
            content_limit,
        );
        facts.has_thinking = capped_presence(
            usize::try_from(facts.thinking_len_chars).unwrap_or(usize::MAX),
            facts.has_thinking,
            content_limit,
        );
        omissions.push(PackedChildOmission {
            position,
            parent_call_id: parent_call_id.to_string(),
            facts,
        });
    }
    if omissions.is_empty() {
        return None;
    }
    Some(PackedChildFactsPlan { omissions })
}

/// The ordinary child shapes the redaction projection also narrows: an
/// `assistant` text/thinking row with no tool payload of its own, an ordinary
/// named `tool` row, or a `user` steering row — minus every form carrying
/// payloads beyond text/thinking and still-streaming rows. Anything else is
/// unsupported for omission and stays full.
fn is_omissible_child_shape(message: &UiMessage) -> bool {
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
        return false;
    }
    match message.role.as_str() {
        "assistant" => {
            message.tool_call_id.is_none()
                && message.tool_args.is_none()
                && message.tool_result.is_none()
        }
        "tool" => message
            .tool_name
            .as_deref()
            .is_some_and(|name| !name.trim().is_empty()),
        "user" => true,
        _ => false,
    }
}

/// Trimmed non-empty content — the renderer's `messageContentFacts` rule.
fn has_content(message: &UiMessage) -> bool {
    !message.content.trim().is_empty()
}

/// Trimmed non-empty thinking — the renderer's `messageThinking` rule.
fn has_thinking(message: &UiMessage) -> bool {
    message
        .thinking
        .as_deref()
        .is_some_and(|thinking| !thinking.trim().is_empty())
}

/// The run items one attributed row contributes (`delegateRunItems`
/// non-empty), evaluated on full rows: tool rows always contribute; user
/// rows contribute steering-user items on content/error; every other role
/// contributes thinking and/or answer items.
fn delegate_row_has_run_facts(message: &UiMessage) -> bool {
    delegate_run_facts_for(
        &message.role,
        has_content(message),
        has_thinking(message),
        message.error.is_some(),
    )
}

fn delegate_run_facts_for(
    role: &str,
    has_content: bool,
    has_thinking: bool,
    error_present: bool,
) -> bool {
    if role == "tool" {
        return true;
    }
    if role == "user" {
        return has_content || error_present;
    }
    has_thinking || has_content || error_present
}

/// Whether the row contributes an `answer` run item: a non-tool, non-user
/// row with content or an error (the answer branch of `delegateRunItems`).
fn delegate_row_has_answer(message: &UiMessage) -> bool {
    delegate_answer_for(&message.role, has_content(message), message.error.is_some())
}

fn delegate_answer_for(role: &str, has_content: bool, error_present: bool) -> bool {
    if role == "tool" || role == "user" {
        return false;
    }
    has_content || error_present
}

/// Whether a row is a usable child occupancy/spend report
/// (`isValidChildAssistant`): an assistant row carrying provider usage with
/// non-zero occupancy.
fn is_valid_child_assistant(message: &UiMessage) -> bool {
    if message.role != "assistant" {
        return false;
    }
    match &message.usage {
        Some(usage) => context_occupancy_tokens(usage) > 0,
        None => false,
    }
}

/// Occupancy of one model request (`contextOccupancyTokens`): input +
/// output + cache read + cache write, falling back to the reported total
/// (then input + output) when that sum is zero. Non-finite or non-positive
/// counts contribute nothing.
fn context_occupancy_tokens(usage: &MessageUsage) -> i64 {
    fn positive(value: Option<i64>) -> i64 {
        match value {
            Some(value) if value > 0 => value,
            _ => 0,
        }
    }
    fn positive_required(value: i64) -> i64 {
        if value > 0 {
            value
        } else {
            0
        }
    }
    let occupancy = positive_required(usage.input_tokens)
        + positive_required(usage.output_tokens)
        + positive(usage.cache_read_tokens)
        + positive(usage.cache_write_tokens);
    if occupancy > 0 {
        return occupancy;
    }
    let reported_total = positive_required(usage.total_tokens);
    if reported_total > 0 {
        return reported_total;
    }
    positive_required(usage.input_tokens) + positive_required(usage.output_tokens)
}
