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

use std::collections::{HashMap, HashSet};

use super::{ChildRunFacts, MessageUsage, UiMessage};

/// Apply the display projection in place. Returns `true` when at least one
/// cold child row was actually omitted (the caller then marks the response
/// with the `childRunFacts` discriminant); a page with nothing to omit is
/// left byte-identical and reports `false`.
pub(crate) fn apply_child_run_facts_projection(messages: &mut Vec<UiMessage>) -> bool {
    // Retained structural Task rows: bare-name delegation starts
    // (`functions.Task`, `subagent`, …) at any depth, keyed by an
    // unambiguous non-empty call id. Unlike the payload redaction, a
    // structured delegation id is NOT required: a handle-less legacy Task
    // whose children name its call id resolves the same way.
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
    if task_positions.is_empty() {
        return false;
    }
    let qualified_calls: HashSet<String> = task_rows_by_call
        .into_iter()
        .filter_map(|(call_id, rows)| (rows == 1).then_some(call_id))
        .collect();
    if qualified_calls.is_empty() {
        return false;
    }

    // A structural Task row reached through a nested-parent lineage is not a
    // retained parent for omission: its own row stays, but rows naming it
    // through that lineage are never folded or removed.
    let nested_task_calls: HashSet<String> = task_positions
        .iter()
        .filter(|&&position| messages[position].nested_parent_tool_call_id.is_some())
        .filter_map(|&position| messages[position].tool_call_id.clone())
        .collect();

    let mut facts_by_call: HashMap<String, ChildRunFacts> = HashMap::new();
    let mut removed: HashSet<usize> = HashSet::new();
    for (position, message) in messages.iter().enumerate() {
        if message.child_payload_summary.is_some() || message.nested_parent_tool_call_id.is_some() {
            continue;
        }
        let Some(parent_call_id) = message.parent_tool_call_id.as_deref() else {
            continue;
        };
        if !qualified_calls.contains(parent_call_id) || nested_task_calls.contains(parent_call_id) {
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
    if removed.is_empty() {
        return false;
    }

    // Attach the folded facts to each retained Task row before dropping the
    // child rows they were derived from. A Task that owned no omitted row
    // carries no facts field at all.
    let mut retained_facts: HashMap<String, ChildRunFacts> = facts_by_call;
    for message in messages.iter_mut() {
        if let Some(call_id) = message.tool_call_id.as_deref() {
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
    if message.role == "tool" {
        return true;
    }
    if message.role == "user" {
        return has_content(message) || message.error.is_some();
    }
    has_thinking(message) || has_content(message) || message.error.is_some()
}

/// Whether the row contributes an `answer` run item: a non-tool, non-user
/// row with content or an error (the answer branch of `delegateRunItems`).
fn delegate_row_has_answer(message: &UiMessage) -> bool {
    if message.role == "tool" || message.role == "user" {
        return false;
    }
    has_content(message) || message.error.is_some()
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
