use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, ts_to_ms, Database};
use crate::notifications::{self, Notification};
use std::collections::HashMap;

use crate::transcripts::{
    self, CanonicalPosition, CompactionRecord, MessageRecord, RevisionRecord,
};

mod bounded_checkpoint;
mod bounded_compaction_memo;
pub(crate) mod chain_titles;
pub(crate) mod checkpoint_proof;
pub(crate) mod child_facts;
mod delete_options;
mod fork_files;
mod model_system;
pub(crate) mod runtime_projection;
mod scoped_delete_fast_path;
mod usage;
pub use usage::record_usage;

/// The builtin instance of the Agent type, owned by the primary Agent catalog.
/// Re-exported here so session code carries no second copy of the identity.
pub use crate::agents::BUILTIN_DEFAULT_AGENT_ID;

/// Maximum number of Unicode scalar values accepted for a user-defined title.
pub const MAX_SESSION_TITLE_CHARS: usize = 80;
const TITLE_SOURCE_DEFAULT: &str = "default";
const TITLE_SOURCE_MANUAL: &str = "manual";
const TITLE_SOURCE_GENERATED: &str = "generated";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoTitleContext {
    pub session_id: String,
    pub expected_title: String,
    pub user_prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_reply: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_key: Option<String>,
}

/// Normalize a stored or supplied primary Agent reference. Legacy `plan`,
/// `goal`, and `chat` values resolve to the builtin primary Agent; any other
/// value passes through trimmed and lowercased, defaulting to the builtin when
/// blank. Agent ids are an open set owned by the primary Agent catalog, so
/// unknown values are preserved, not rejected.
pub fn normalize_mode(mode: Option<&str>) -> String {
    normalize_agent_id(mode)
}

/// Canonical primary Agent id normalization; `normalize_mode` is the same
/// function kept under its historical name for existing callers.
pub fn normalize_agent_id(value: Option<&str>) -> String {
    match value.map(str::trim).map(str::to_lowercase) {
        Some(id) if matches!(id.as_str(), "plan" | "goal" | "chat") => {
            BUILTIN_DEFAULT_AGENT_ID.into()
        }
        Some(id) if !id.is_empty() => id,
        _ => BUILTIN_DEFAULT_AGENT_ID.into(),
    }
}

/// Values accepted by the persisted per-session thinking selector.  Keep this
/// list in the host boundary so old clients cannot write arbitrary provider
/// options into the session row. `omit` is a client choice to send no thinking
/// override; it is not a catalog/binding capability (ADR 0295).
pub const THINKING_LEVELS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "omit",
];

pub fn is_valid_thinking_level(level: &str) -> bool {
    THINKING_LEVELS.contains(&level)
}

fn default_thinking_level() -> String {
    "off".to_string()
}

fn default_agent_id() -> String {
    BUILTIN_DEFAULT_AGENT_ID.to_string()
}

/// Per-session permission mode (D115). `inherit` defers to the global
/// default in settings; the rest override it for this session only.
pub const PERMISSION_MODES: [&str; 4] = ["inherit", "ask", "accept-edits", "auto"];

pub fn is_valid_permission_mode(mode: &str) -> bool {
    PERMISSION_MODES.contains(&mode)
}

fn default_permission_mode() -> String {
    "inherit".to_string()
}

fn validate_permission_mode(mode: &str) -> Result<()> {
    if is_valid_permission_mode(mode) {
        Ok(())
    } else {
        Err(anyhow!(
            "permissionMode must be one of {}",
            PERMISSION_MODES.join(", ")
        ))
    }
}

pub(crate) const MODEL_SELECTION_SOURCES: [&str; 3] = ["user", "agent", "default"];

fn validate_model_selection_source(source: &str) -> Result<()> {
    if MODEL_SELECTION_SOURCES.contains(&source) {
        Ok(())
    } else {
        Err(anyhow!(
            "modelSelectionSource must be one of {}",
            MODEL_SELECTION_SOURCES.join(", ")
        ))
    }
}

fn validate_thinking_level(level: &str) -> Result<()> {
    if is_valid_thinking_level(level) {
        Ok(())
    } else {
        Err(anyhow!(
            "thinkingLevel must be one of {}",
            THINKING_LEVELS.join(", ")
        ))
    }
}

/// Wire format is unchanged from v1: RFC3339 timestamps, `projectPath`
/// resolved from the projects table, flat tool fields on messages. Storage is
/// schema v7 (D119): transcript content lives in per-session JSONL files and
/// SQLite keeps session metadata plus per-message index rows (`seq`, `text`
/// for FTS, promoted filter columns).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    /// Number of messages in the current canonical transcript. This is the
    /// current value of the session's last_seq allocator after rewrites.
    #[serde(default)]
    pub message_count: i64,
    pub project_path: Option<String>,
    pub model_id: Option<String>,
    pub provider_id: Option<String>,
    /// Provenance of the persisted provider/model pair: an explicit user
    /// (Composer) choice (`user`), an agent definition pin (`agent`), or
    /// the environment default (`default`). Absent/null means automatic —
    /// no explicit selection was ever recorded for this session. Only an
    /// explicit `user` value outranks agent-definition pins at launch.
    #[serde(default)]
    pub model_selection_source: Option<String>,
    /// Primary Agent identity for this session. The builtin default instance is
    /// `default`; legacy plan/goal/chat rows read as `default` after the v25
    /// migration. Every session is an ordinary Agent conversation.
    pub agent_id: String,
    /// Deprecated echo of `agent_id`. Plan/Goal/Mode were removed as product
    /// concepts; retained so older documents and renderers still parse. New
    /// code uses `agent_id`.
    #[serde(default = "default_agent_id")]
    pub mode: String,
    #[serde(default = "default_thinking_level")]
    pub thinking_level: String,
    #[serde(default = "default_permission_mode")]
    pub permission_mode: String,
    pub updated_at: String,
    pub created_at: String,
    /// True when this session is the transcript owned by a scheduled-task run.
    /// Automation transcripts are entered from the Scheduled page, so the
    /// sidebar and session search hide them (issue #1291). The value is derived
    /// from `task_runs.session_id` on read; no session column stores it, and
    /// deleting the task frees its sessions back into the ordinary lists.
    #[serde(default)]
    pub scheduled_run: bool,
    /// The session's isolated worktree (ADR 0329); absent for every other
    /// session. Filled in by the list and single-summary reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<crate::session_worktrees::lifecycle::WorktreeSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUsage {
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<i64>,
    pub total_tokens: i64,
    /// Additive accounting provenance and atomic operation ledger. Preserve these
    /// JSON fields verbatim, including fields introduced by a newer producer.
    #[serde(default, flatten)]
    pub accounting: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAttachment {
    pub kind: String,
    pub name: String,
    #[serde(rename = "ref")]
    pub reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<i64>,
    /// Bounded excerpt of a referenced conversation (`kind: "session"`), written
    /// by Electron main when the prompt carried a `pi-desktop://session/<id>`
    /// link. Travels with the user message so the model keeps reading it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// The `@path` text this attachment occupies inside the message content when
    /// the user placed it between words. The transcript renders the attachment
    /// at that position instead of appending it after the body.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline_path: Option<String>,
}

/// Settled-only generation throughput sample for one completed assistant
/// turn: the provider-reported output token count (reasoning included as
/// reported) over the complete monotonic dispatch-to-response-completion
/// request span, with the committed sample count (always 1 on a parent row).
/// Absent on legacy rows, failed/aborted turns, and turns with no usable
/// figure — never an invented zero.
///
/// The span is real milliseconds from a monotonic clock, so it is fractional:
/// every producer (runtime sampler, renderer fold, TPS math) keeps the exact
/// figure and this boundary must not truncate it. Integers written before this
/// contract still deserialize (`1000` becomes `1000.0`). Validation lives on
/// the type, so every write path that parses a message inherits the same
/// finite, non-negative rule and a bad payload never silently loses its stats.
///
/// `basis` discriminates the timing: current samples carry `Some("request")`
/// unversioned, and only a valid historical request total (no `version`,
/// integer counts, finite positive duration) joins a rate. Stored `stream`,
/// `client-estimate` (every revision), unmarked, and versioned payloads are
/// retained unchanged but never mixed into a request rate; consumers reject
/// a non-qualifying figure whole rather than normalizing it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThroughputTotals {
    #[serde(deserialize_with = "deserialize_throughput_count")]
    pub tokens: i64,
    #[serde(deserialize_with = "deserialize_throughput_duration")]
    pub duration_ms: f64,
    #[serde(deserialize_with = "deserialize_throughput_count")]
    pub samples: i64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_throughput_basis"
    )]
    pub basis: Option<String>,
    /// Legacy measurement revision on stored rows; the request figure is
    /// unversioned, so any versioned total never joins a rate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u32>,
}

/// Tokens and samples are counts: a whole, non-negative number.
fn deserialize_throughput_count<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = i64::deserialize(deserializer)?;
    if value < 0 {
        return Err(serde::de::Error::custom(
            "throughput counts must be non-negative integers",
        ));
    }
    Ok(value)
}

/// The span is a finite, non-negative fraction of milliseconds; `NaN` and
/// infinities cannot index a rate and never reach storage.
fn deserialize_throughput_duration<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = f64::deserialize(deserializer)?;
    if !value.is_finite() || value < 0.0 {
        return Err(serde::de::Error::custom(
            "throughput durationMs must be a finite non-negative number",
        ));
    }
    Ok(value)
}
/// The timing basis is a closed discriminator: `request` is the current
/// unversioned figure, and `stream`, `client-estimate`, and absent are
/// legacy samples (retained, never folded into a request rate).
fn deserialize_throughput_basis<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    match value.as_deref() {
        None | Some("request") | Some("stream") | Some("client-estimate") => Ok(value),
        Some(other) => Err(serde::de::Error::custom(format!(
            "unknown throughput timing basis: {other}"
        ))),
    }
}

/// Closed durable finality discriminator for an assistant response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseFinality {
    #[serde(rename = "non_final")]
    NonFinal,
    #[serde(rename = "final")]
    Final,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    /// Original text for a slash template or Skill invocation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Validated Skill tokens in `command`, with UTF-16 offsets for the renderer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_mentions: Option<Vec<SkillMention>>,
    /// Host-authenticated agent-to-agent origin, never a human authorization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_message: Option<Value>,
    /// Minimal provenance for an accepted Live Voice work input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_origin: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,
    /// Accepted input to an existing turn, preserved by Stop after renderer reload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steering: Option<bool>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Verbatim provider reasoning signature carried by the thinking block.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_signature: Option<String>,
    /// Whether the provider marked the reasoning block as redacted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_redacted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Durable assistant-response finality: absent on legacy rows,
    /// `non_final` when execution has not positively settled the response,
    /// and `final` only after positive settlement. Absent is never
    /// upgraded implicitly; the field round-trips through transcript
    /// metadata and is omitted from the wire when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_finality: Option<ResponseFinality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<MessageUsage>,
    /// Elapsed model streaming time for the response throughput statistic.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_duration_ms: Option<i64>,
    /// Model streaming duration measured from assistant message start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_stream_duration_ms: Option<i64>,
    /// Partial output estimate used when a user stops before final usage arrives.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_output_tokens: Option<i64>,
    /// Settled-only generation throughput sample for this assistant turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub throughput: Option<ThroughputTotals>,
    /// Structured AppError for an assistant turn that failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
    /// Stable regenerate-family key shared across rewritten user prompts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_root_id: Option<String>,
    /// For user messages that own regenerate history: total revision count.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_count: Option<i64>,
    /// 1-based active revision index for the branch rooted at this user turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Verbatim provider-issued tool call id for a tool row, when the
    /// runtime supplies one. Internal transcript metadata only: the host
    /// preserves it on write/read and never keys queries, identity, or
    /// permissions on it, and never folds it into visible content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_args: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    /// Set on rows a subagent produced: the `Task` tool call that spawned it
    /// (ADR 0062). The transcript nests these under that call, and the agent
    /// runtime excludes them from the parent's model context.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nested_parent_tool_call_id: Option<String>,
    /// Subagent definition name that produced the row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    /// Provider-hosted web search activity for this assistant turn. Persisted
    /// as an additive `hostedSearch` transcript block; no SQL migration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hosted_search: Option<Value>,
    /// Internal model-context state, preserved outside visible message text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_system: Option<Value>,
    /// First-announcement coordinate (transcript `announceOrder`): durable,
    /// write-once, per-session monotonic. Absent on legacy rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub announce_order: Option<i64>,
    /// Causal anchor (transcript `contextAnchor`): raw announce stamp of
    /// the consumed input this row's generation answered; write-once.
    /// Absent on legacy and unanchored rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_anchor: Option<i64>,
    /// Comparable per-message canonical coordinate served by the host:
    /// the shared effective-coord derivation over the physical line
    /// (first occurrence) — identity on pure stamped/legacy lines; on a
    /// mixed line an overlapping stamped run is remapped past the legacy
    /// barriers in memory. Stored stamps are never rewritten.
    /// Absent when no first-occurrence index is known in this builder;
    /// renderer then falls back to announceOrder/anchor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_coord: Option<i64>,
    /// Structured canonical position served by the host — the single
    /// tuple authority every canonical read ranks by. `canonicalCoord`
    /// above is its legacy scalar projection (the anchor component),
    /// retained for old clients. Host-served only: `ui_to_record`
    /// never persists it back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_position: Option<CanonicalPosition>,
    /// Set only on a child row whose display payloads were redacted for an
    /// opted-in bounded MAIN `session.get` read (see
    /// `redact_child_payloads`). Absent means the full, legacy shape.
    /// This is a wire projection marker, never persisted transcript
    /// truth: `ui_to_record` ignores it, and the RPC writers that accept
    /// a `UiMessage` reject marked rows instead of saving the redacted
    /// shape over the transcript.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_payload_summary: Option<ChildPayloadSummary>,
    /// Set only on a retained structural `Task` row of an opted-in bounded
    /// MAIN display read (see `child_facts`): the per-call facts derived
    /// from the cold child rows that read omitted. Display-only, never
    /// persisted — `ui_to_record` ignores it, and the RPC writers reject
    /// rows carrying it instead of saving the projection back. Absent on
    /// every ordinary read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_run_facts: Option<ChildRunFacts>,
    /// Bounded-latest cross-page chain title fact: the earliest non-empty
    /// normalized `description` over the retained `Task` call's directed
    /// resume-reachable chain (see `chain_titles`). Read-only projection,
    /// never persisted — `ui_to_record` ignores it and the RPC writers
    /// reject rows carrying it. Absent on every non-bounded-latest read
    /// and whenever no unambiguous chain title is derivable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chain_description: Option<String>,
}

/// Presence facts for a redacted child row, captured from the row's
/// `record_to_ui` text/thinking before those display fields were cleared:
/// the same trimmed non-empty eligibility the renderer uses for content
/// and thinking. A row carrying this summary had its payloads withheld;
/// a row without it is the full, legacy shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildPayloadSummary {
    pub has_content: bool,
    pub has_thinking: bool,
}

/// Per-call facts folded onto a retained `Task` row when an opted-in bounded
/// MAIN display read omits its cold child rows (see `child_facts`). The rules
/// mirror the renderer's `delegateRowHasRunFacts` (run-facts presence), its
/// run-answer item presence, and its latest valid child assistant usage
/// (occupancy > 0, operation identities preserved verbatim).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildRunFacts {
    /// First attributed child row's agent name, in session order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_agent_name: Option<String>,
    /// Whether any credited child row carries run facts.
    pub has_run_facts: bool,
    /// Whether any credited child assistant row carries an answer.
    pub has_answer: bool,
    /// Latest valid child assistant usage; absent when none reported usable
    /// usage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_usage: Option<MessageUsage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMention {
    pub start: usize,
    pub end: usize,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    pub messages: Vec<UiMessage>,
    /// Owning Task for a nested messageAround target, outside the page cursors.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub navigation_parent: Option<UiMessage>,
    /// Zero-based offset of the first returned message when the caller asked
    /// for a window. Omitted for the full-history form.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_start: Option<i64>,
    /// Exclusive physical end of a bounded read, including deduplicated lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_end: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_more_after: Option<bool>,
    /// True when older messages exist outside the returned window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_more_before: Option<bool>,
    /// The checkpoint that governs the next model request, i.e. the last of
    /// `compactions`. Kept as its own field because that is what the runtime
    /// restores on load.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionRecord>,
    /// The whole checkpoint chain, oldest first, so the transcript can show one
    /// row per compaction.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub compactions: Vec<CompactionRecord>,
    /// Canonical scope echo for a scoped read. Omitted for the legacy physical
    /// read, whose wire shape is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_scope: Option<transcripts::scope::HistoryScope>,
    /// Root Task records that identify the selected chain, outside the
    /// message page budget.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub history_context: Vec<UiMessage>,
    /// Physical placement of each context Task row's run.
    ///
    /// Additive scoped-history metadata: it lets a renderer tell context the
    /// chain needs from a run opening the retained window actually reaches.
    /// Empty for the legacy physical read and for the main scope.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub history_runs: Vec<HistoryRun>,
    /// Applied ordering echo: `"announce"` when the read paged in canonical
    /// announcement order. Omitted on the legacy physical path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<String>,
    /// Applied display-projection echo: `"childRunFacts"` when this bounded
    /// latest MAIN answer applied the `projectChildFacts` projection (see
    /// `child_facts`). Omitted on every legacy answer, including an older
    /// host's response to an opted-in read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_display_projection: Option<String>,
    /// Opt-in echo: `Some(true)` only when a verified delegation run
    /// record path actually served this read (see `SessionReadOptions::
    /// delegation_runs`). Omitted on every legacy answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_runs: Option<bool>,
    /// Per-call read metadata for calls the runtime cold-start read
    /// shortened via run records. Present only on that
    /// `runtimeProjection` + `delegationRuns` shape when it was served.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_run_history: Option<Vec<DelegationRunHistoryEntry>>,
    /// Opt-in echo: `Some(true)` only when the caller opted in with
    /// `compactionProvenance: true` on the runtime-projection read
    /// AND that read's strict validated-chain filter actually served
    /// a nonempty chain. Omitted on every legacy answer and whenever
    /// no validated chain was served.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_provenance: Option<bool>,
}

/// Per-call metadata the runtime cold-start seed needs for one call
/// whose child rows a `delegationRuns` runtime read shortened to its
/// final assistant row. `lastRowAt` is the maximum child `createdAt`
/// in epoch milliseconds (`Option<u64>`; absent when no child carried
/// a valid timestamp).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationRunHistoryEntry {
    pub call_id: String,
    pub child_count: u64,
    pub read_files: Vec<String>,
    pub read_line_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_row_at: Option<u64>,
}

/// Where one context Task row's run begins in the physical transcript.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRun {
    /// The Task call that opens this run.
    pub call_id: String,
    /// Physical Task row carrying the call; matches a `historyContext` id.
    pub task_message_id: String,
    /// Physical index of that Task row.
    pub task_index: i64,
    /// Physical index of the run's first selected child row, when it has one.
    /// A run with no selected child yet is an empty or live opening.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_child_index: Option<i64>,
    /// Canonical rank of the Task row; set only on announcement-ordered
    /// reads. Ranks are global canonical positions (see `SessionDetail.order`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_rank: Option<i64>,
    /// Canonical rank of the first selected child row, when the run has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_child_rank: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct SessionReadOptions {
    /// Center a bounded UI read on this stable message ID.
    pub message_around: Option<String>,
    /// Exclusive message sequence before which the window ends. When omitted,
    /// the window is taken from the end of the canonical transcript.
    pub message_before: Option<i64>,
    pub message_limit: Option<i64>,
    /// Maximum characters per UI text/value field. This is a presentation cap;
    /// the full transcript remains available to the sidecar's uncapped read.
    pub content_limit: Option<usize>,
    /// Page bounded reads in canonical announcement order. Cursors
    /// (`message_before`, `message_around` centering, and the
    /// `messageStart`/`messageEnd` echo) are then global canonical ranks.
    /// Uncapped reads stay physical.
    pub announce_order: bool,
    /// Opt-in bounded MAIN latest-page child-run-facts projection. The
    /// scoped read then plans packed omissions from the layout, verifies
    /// each omitted frame without deserializing its body, and applies
    /// the shared `child_facts` policy itself; unset is the legacy read.
    pub project_child_facts: bool,
    /// Opt-in verified delegation run records (`delegationRuns: true`).
    /// Honoured only on the bounded latest MAIN display shape (with
    /// `project_child_facts`) and on the runtime-projection shape (see
    /// `runtime_projection`); every other shape ignores it and answers
    /// exactly as the legacy read does. The response echoes
    /// `delegation_runs: Some(true)` only when records actually served.
    pub delegation_runs: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub session_id: String,
    pub session_title: String,
    pub message_id: String,
    pub role: String,
    pub snippet: String,
    pub created_at: String,
}

/// Titles the app writes for a session the user has not named yet.
///
/// The renderer creates a session with its localized `chat.untitledTask` label
/// and also recognizes `nav.newChat`, so host-core has to recognize the same
/// values: it owns title eligibility and cannot read the renderer catalog when
/// it decides whether a title may still be replaced. The list holds every
/// shipped `chat.untitledTask` label plus the historical `nav.newChat` labels,
/// compared case-sensitively so an arbitrary differently-cased title stays a
/// user title. Keep this in sync with
/// `LEGACY_DEFAULT_TITLES` in the renderer; the list in
/// `db/session_title_source_migration.rs` is the frozen v22 → v23 backfill and
/// deliberately reflects only the labels that existed at that schema version.
const PLACEHOLDER_TITLES: [&str; 16] = [
    "",
    "New task",
    "New chat",
    "新建任务",
    "新对话",
    "新建任務",
    "新對話",
    "새 작업",
    "새 채팅",
    "Tarefa sem título",
    "Nova conversa",
    "Neue Aufgabe",
    "Nouvelle tâche",
    "Nueva tarea",
    "Yeni görev",
    "Yeni sohbet",
];

fn is_default_title(title: &str) -> bool {
    PLACEHOLDER_TITLES.contains(&title.trim())
}

// ---- UiMessage ⇄ transcript record mapping -----------------------------------

/// UiMessage → persisted transcript record, plus the extracted plain text for
/// the search index row (None for tool rows, matching the FTS triggers).
pub(crate) fn ui_to_record(message: &UiMessage) -> (MessageRecord, Option<String>) {
    let mut meta_obj = serde_json::Map::new();
    if let Some(system) = &message.model_system {
        meta_obj.insert("modelSystem".into(), system.clone());
    }
    if let Some(command) = &message.command {
        meta_obj.insert("command".into(), json!(command));
    }
    if let Some(mentions) = &message.skill_mentions {
        meta_obj.insert("skillMentions".into(), json!(mentions));
    }
    if let Some(origin) = &message.session_message {
        meta_obj.insert("sessionMessage".into(), origin.clone());
    }
    if let Some(origin) = &message.voice_origin {
        meta_obj.insert("voiceOrigin".into(), origin.clone());
    }
    if let Some(steering) = message.steering {
        meta_obj.insert("steering".into(), json!(steering));
    }
    if let Some(status) = &message.status {
        meta_obj.insert("status".into(), json!(status));
    }
    if let Some(response_finality) = &message.response_finality {
        meta_obj.insert("responseFinality".into(), json!(response_finality));
    }
    if let Some(model_id) = &message.model_id {
        meta_obj.insert("modelId".into(), json!(model_id));
    }
    if let Some(provider_id) = &message.provider_id {
        meta_obj.insert("providerId".into(), json!(provider_id));
    }
    if let Some(usage) = &message.usage {
        meta_obj.insert("usage".into(), json!(usage));
    }
    if let Some(duration) = message.model_stream_duration_ms {
        meta_obj.insert("modelStreamDurationMs".into(), json!(duration));
    }
    if let Some(duration) = message.response_duration_ms {
        meta_obj.insert("responseDurationMs".into(), json!(duration));
    }
    if let Some(tokens) = message.response_output_tokens {
        meta_obj.insert("responseOutputTokens".into(), json!(tokens));
    }
    if let Some(throughput) = &message.throughput {
        meta_obj.insert("throughput".into(), json!(throughput));
    }
    if let Some(error) = &message.error {
        meta_obj.insert("error".into(), error.clone());
    }
    if let Some(root_id) = &message.revision_root_id {
        meta_obj.insert("revisionRootId".into(), json!(root_id));
    }
    if let Some(count) = message.revision_count {
        meta_obj.insert("revisionCount".into(), json!(count));
    }
    if let Some(active) = message.active_revision {
        meta_obj.insert("activeRevision".into(), json!(active));
    }
    if let Some(parent) = &message.parent_tool_call_id {
        meta_obj.insert("parentToolCallId".into(), json!(parent));
    }
    if let Some(parent) = &message.nested_parent_tool_call_id {
        meta_obj.insert("nestedParentToolCallId".into(), json!(parent));
    }
    if let Some(provider_call_id) = &message.provider_tool_call_id {
        meta_obj.insert("providerToolCallId".into(), json!(provider_call_id));
    }
    if let Some(agent) = &message.agent_name {
        meta_obj.insert("agentName".into(), json!(agent));
    }
    let meta = if meta_obj.is_empty() {
        None
    } else {
        Some(Value::Object(meta_obj))
    };

    let mut blocks = Vec::with_capacity(2 + message.attachments.as_ref().map_or(0, Vec::len));
    if message.thinking.is_some()
        || message.thinking_signature.is_some()
        || message.thinking_redacted.is_some()
    {
        let mut block = serde_json::Map::new();
        block.insert("type".into(), json!("thinking"));
        if let Some(thinking) = &message.thinking {
            block.insert("text".into(), json!(thinking));
        }
        if let Some(signature) = &message.thinking_signature {
            block.insert("thinkingSignature".into(), json!(signature));
        }
        if let Some(redacted) = message.thinking_redacted {
            block.insert("redacted".into(), json!(redacted));
        }
        blocks.push(Value::Object(block));
    }
    if let Some(hosted_search) = &message.hosted_search {
        let mut block = serde_json::Map::new();
        block.insert("type".into(), json!("hostedSearch"));
        if let Value::Object(fields) = hosted_search {
            for (key, value) in fields {
                if key != "type" {
                    block.insert(key.clone(), value.clone());
                }
            }
        }
        blocks.push(Value::Object(block));
    }
    let text = if message.role == "tool" {
        let mut block = serde_json::Map::new();
        block.insert("type".into(), json!("tool_call"));
        if let Some(v) = &message.tool_call_id {
            block.insert("callId".into(), json!(v));
        }
        if let Some(v) = &message.tool_name {
            block.insert("name".into(), json!(v));
        }
        if let Some(v) = &message.tool_args {
            block.insert("args".into(), v.clone());
        }
        if let Some(v) = &message.tool_result {
            block.insert("result".into(), v.clone());
        }
        if let Some(v) = &message.tool_completed_at {
            block.insert("completedAt".into(), json!(v));
        }
        if let Some(v) = message.tool_duration_ms {
            block.insert("durationMs".into(), json!(v));
        }
        if let Some(v) = &message.tool_status {
            block.insert("status".into(), json!(v));
        }
        if message.is_error.unwrap_or(false) {
            block.insert("isError".into(), json!(true));
        }
        if !message.content.is_empty() {
            block.insert("text".into(), json!(message.content));
        }
        blocks.push(Value::Object(block));
        None
    } else {
        blocks.push(json!({ "type": "text", "text": message.content }));
        if let Some(attachments) = &message.attachments {
            for attachment in attachments {
                let mut block = serde_json::Map::new();
                block.insert("type".into(), json!("attachment"));
                block.insert("kind".into(), json!(attachment.kind));
                block.insert("name".into(), json!(attachment.name));
                block.insert("ref".into(), json!(attachment.reference));
                if let Some(mime_type) = &attachment.mime_type {
                    block.insert("mimeType".into(), json!(mime_type));
                }
                if let Some(size) = attachment.size {
                    block.insert("size".into(), json!(size));
                }
                if let Some(text) = &attachment.text {
                    block.insert("text".into(), json!(text));
                }
                if let Some(inline_path) = &attachment.inline_path {
                    block.insert("inlinePath".into(), json!(inline_path));
                }
                blocks.push(Value::Object(block));
            }
        }
        Some(message.content.clone())
    };

    (
        MessageRecord {
            id: message.id.clone(),
            role: message.role.clone(),
            tool_name: message.tool_name.clone(),
            is_error: message.is_error.unwrap_or(false),
            blocks: Value::Array(blocks),
            meta,
            created_at: message.created_at.clone(),
            announce_order: message.announce_order,
            context_anchor: message.context_anchor,
        },
        text,
    )
}

pub(crate) fn record_to_ui(record: MessageRecord) -> UiMessage {
    let blocks = match record.blocks {
        Value::Array(items) => items,
        _ => Vec::new(),
    };
    let meta = record.meta.unwrap_or(Value::Null);
    let model_system = meta.get("modelSystem").cloned();
    let command = meta
        .get("command")
        .and_then(Value::as_str)
        .map(str::to_string);
    let skill_mentions = meta
        .get("skillMentions")
        .and_then(|value| serde_json::from_value(value.clone()).ok());
    let session_message = meta.get("sessionMessage").cloned();
    let voice_origin = meta.get("voiceOrigin").cloned();
    let steering = meta.get("steering").and_then(Value::as_bool);
    let status = meta
        .get("status")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let response_finality = meta
        .get("responseFinality")
        .and_then(|value| serde_json::from_value::<ResponseFinality>(value.clone()).ok());
    let model_id = meta
        .get("modelId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let provider_id = meta
        .get("providerId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let usage = meta.get("usage").and_then(|value| {
        let input_tokens = value.get("inputTokens").and_then(|v| v.as_i64())?;
        let output_tokens = value.get("outputTokens").and_then(|v| v.as_i64())?;
        let total_tokens = value
            .get("totalTokens")
            .and_then(|v| v.as_i64())
            .unwrap_or(input_tokens + output_tokens);
        Some(MessageUsage {
            input_tokens,
            output_tokens,
            cache_read_tokens: value.get("cacheReadTokens").and_then(|v| v.as_i64()),
            cache_write_tokens: value.get("cacheWriteTokens").and_then(|v| v.as_i64()),
            reasoning_tokens: value.get("reasoningTokens").and_then(|v| v.as_i64()),
            total_tokens,
            accounting: value
                .as_object()?
                .iter()
                .filter(|(key, _)| {
                    !matches!(
                        key.as_str(),
                        "inputTokens"
                            | "outputTokens"
                            | "cacheReadTokens"
                            | "cacheWriteTokens"
                            | "reasoningTokens"
                            | "totalTokens"
                    )
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        })
    });
    let error = meta.get("error").cloned();
    let response_duration_ms = meta.get("responseDurationMs").and_then(|v| v.as_i64());
    let model_stream_duration_ms = meta.get("modelStreamDurationMs").and_then(|v| v.as_i64());
    let response_output_tokens = meta.get("responseOutputTokens").and_then(|v| v.as_i64());
    let throughput = meta
        .get("throughput")
        .and_then(|value| serde_json::from_value::<ThroughputTotals>(value.clone()).ok());
    let revision_root_id = meta
        .get("revisionRootId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let revision_count = meta.get("revisionCount").and_then(|v| v.as_i64());
    let active_revision = meta.get("activeRevision").and_then(|v| v.as_i64());
    let parent_tool_call_id = meta
        .get("parentToolCallId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let nested_parent_tool_call_id = meta
        .get("nestedParentToolCallId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let provider_tool_call_id = meta
        .get("providerToolCallId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let agent_name = meta
        .get("agentName")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let thinking = blocks
        .iter()
        .filter_map(|b| {
            (b.get("type").and_then(|t| t.as_str()) == Some("thinking"))
                .then(|| b.get("text").and_then(|v| v.as_str()))
                .flatten()
        })
        .collect::<Vec<_>>();
    let thinking = (!thinking.is_empty()).then(|| thinking.concat());
    let mut thinking_signature: Option<String> = None;
    let mut thinking_redacted: Option<bool> = None;
    for block in blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("thinking"))
    {
        if thinking_signature.is_none() {
            thinking_signature = block
                .get("thinkingSignature")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        if thinking_redacted.is_none() {
            thinking_redacted = block.get("redacted").and_then(Value::as_bool);
        }
    }
    let hosted_search = blocks
        .iter()
        .find(|b| b.get("type").and_then(|t| t.as_str()) == Some("hostedSearch"))
        .map(|b| {
            let mut fields = b.clone();
            if let Value::Object(map) = &mut fields {
                map.remove("type");
            }
            fields
        });
    let is_error = record.is_error.then_some(true);
    let attachments = blocks
        .iter()
        .filter_map(|block| {
            if block.get("type").and_then(|t| t.as_str()) != Some("attachment") {
                return None;
            }
            Some(MessageAttachment {
                kind: block.get("kind").and_then(|v| v.as_str())?.to_string(),
                name: block.get("name").and_then(|v| v.as_str())?.to_string(),
                reference: block.get("ref").and_then(|v| v.as_str())?.to_string(),
                mime_type: block
                    .get("mimeType")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                size: block.get("size").and_then(|v| v.as_i64()),
                text: block
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                inline_path: block
                    .get("inlinePath")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
            })
        })
        .collect::<Vec<_>>();
    let attachments = (!attachments.is_empty()).then_some(attachments);

    if record.role == "tool" {
        // The record is consumed here: move the tool_call block out instead
        // of cloning it, then move its args/result payloads out of the
        // block. Those payloads are the large values a bounded read must
        // not copy a second time on their way to the UI message.
        let mut blocks = blocks;
        let block_index = blocks
            .iter()
            .position(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_call"));
        let mut block = block_index
            .map(|index| std::mem::replace(&mut blocks[index], Value::Null))
            .unwrap_or(Value::Null);
        let text = block
            .get("text")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_default();
        let tool_call_id = block
            .get("callId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let tool_status = block
            .get("status")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let (tool_args, tool_result) = match block.as_object_mut() {
            Some(object) => (object.remove("args"), object.remove("result")),
            None => (None, None),
        };
        let tool_completed_at = block
            .get("completedAt")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let tool_duration_ms = block.get("durationMs").and_then(|v| v.as_i64());
        UiMessage {
            id: record.id,
            role: record.role,
            content: text,
            command,
            skill_mentions,
            session_message,
            voice_origin,
            attachments: None,
            steering,
            created_at: record.created_at,
            thinking,
            thinking_signature,
            thinking_redacted,
            status,
            response_finality,
            model_id,
            provider_id,
            usage,
            response_duration_ms,
            model_stream_duration_ms,
            response_output_tokens,
            throughput,
            error,
            revision_root_id,
            revision_count,
            active_revision,
            tool_name: record.tool_name,
            tool_call_id,
            provider_tool_call_id,
            tool_status,
            tool_args,
            tool_result,
            tool_completed_at,
            tool_duration_ms,
            is_error,
            parent_tool_call_id,
            nested_parent_tool_call_id,
            agent_name,
            hosted_search,
            model_system: None,
            announce_order: record.announce_order,
            canonical_coord: None,
            context_anchor: record.context_anchor,
            canonical_position: None,
            child_payload_summary: None,
            child_run_facts: None,
            chain_description: None,
        }
    } else {
        let content = blocks
            .iter()
            .filter_map(|b| match b.get("type").and_then(|t| t.as_str()) {
                Some("text") => b.get("text").and_then(|v| v.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("");
        UiMessage {
            id: record.id,
            role: record.role,
            content,
            command,
            skill_mentions,
            session_message,
            voice_origin,
            attachments,
            steering,
            created_at: record.created_at,
            thinking,
            thinking_signature,
            thinking_redacted,
            status,
            response_finality,
            model_id,
            provider_id,
            usage,
            response_duration_ms,
            model_stream_duration_ms,
            response_output_tokens,
            throughput,
            error,
            revision_root_id,
            revision_count,
            active_revision,
            tool_name: None,
            tool_call_id: None,
            provider_tool_call_id,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error,
            parent_tool_call_id,
            nested_parent_tool_call_id,
            agent_name,
            hosted_search,
            model_system,
            announce_order: record.announce_order,
            canonical_coord: None,
            context_anchor: record.context_anchor,
            canonical_position: None,
            child_payload_summary: None,
            child_run_facts: None,
            chain_description: None,
        }
    }
}

const DISPLAY_TRUNCATION_MARKER: &str =
    "\n\n[truncated for display; the full content remains in the transcript]";

fn truncate_display_text(text: String, limit: usize) -> (String, bool) {
    // Char count never exceeds byte length, so a string that fits by bytes
    // fits by chars without an O(n) count over an already-capped field.
    if text.len() <= limit || text.chars().count() <= limit {
        return (text, false);
    }
    let marker_len = DISPLAY_TRUNCATION_MARKER.chars().count();
    if limit <= marker_len {
        return (
            DISPLAY_TRUNCATION_MARKER.chars().take(limit).collect(),
            true,
        );
    }
    let head = limit - marker_len;
    (
        format!(
            "{}{}",
            text.chars().take(head).collect::<String>(),
            DISPLAY_TRUNCATION_MARKER
        ),
        true,
    )
}

fn preview_value(value: Value, limit: usize) -> Value {
    fn walk(value: Value, budget: &mut usize) -> Value {
        if *budget == 0 {
            return Value::String("[truncated for display]".into());
        }
        match value {
            Value::String(text) => {
                let (clipped, _) = truncate_display_text(text, *budget);
                *budget = (*budget).saturating_sub(clipped.chars().count());
                Value::String(clipped)
            }
            Value::Array(items) => {
                let mut output = Vec::with_capacity(items.len().min(32));
                for item in items {
                    if *budget == 0 || output.len() >= 256 {
                        output.push(Value::String("[truncated for display]".into()));
                        break;
                    }
                    output.push(walk(item, budget));
                }
                Value::Array(output)
            }
            Value::Object(object) => {
                // Identity and status leaves are short and load-bearing; a bulk
                // array or nested object (a diff body, a list of rows) must not
                // consume the budget before them. Scalars are visited first and
                // the map keeps its own key order inside each class.
                let mut entries: Vec<(String, Value)> = object.into_iter().collect();
                entries.sort_by_key(|(_, item)| {
                    matches!(item, Value::Array(_) | Value::Object(_)) as u8
                });
                let mut output = serde_json::Map::new();
                for (key, item) in entries {
                    if *budget == 0 || output.len() >= 256 {
                        output.insert("_truncated".into(), Value::Bool(true));
                        break;
                    }
                    output.insert(key, walk(item, budget));
                }
                Value::Object(output)
            }
            other => other,
        }
    }

    let mut budget = limit.max(1);
    walk(value, &mut budget)
}

fn cap_record_block_value(value: &mut Value, budget: &mut usize) {
    let original = std::mem::take(value);
    *value = match original {
        Value::String(text) if *budget > 0 => {
            let (clipped, _) = truncate_display_text(text, *budget);
            *budget = budget.saturating_sub(clipped.chars().count());
            Value::String(clipped)
        }
        Value::String(_) => Value::String(String::new()),
        other => other,
    };
}

fn cap_record_blocks_for_display(record: &mut MessageRecord, limit: usize) {
    let Some(blocks) = record.blocks.as_array_mut() else {
        return;
    };
    let mut text_budget = limit.max(1);
    let mut thinking_budget = limit.max(1);
    for block in blocks {
        let Some(object) = block.as_object_mut() else {
            continue;
        };
        match object.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = object.get_mut("text") {
                    cap_record_block_value(text, &mut text_budget);
                }
            }
            Some("thinking") => {
                if let Some(text) = object.get_mut("text") {
                    cap_record_block_value(text, &mut thinking_budget);
                }
            }
            Some("tool_call") => {
                for key in ["args", "result"] {
                    if let Some(value) = object.get_mut(key) {
                        *value = preview_value(std::mem::take(value), limit);
                    }
                }
                if let Some(text) = object.get_mut("text") {
                    cap_record_block_value(text, &mut text_budget);
                }
            }
            _ => {}
        }
    }
}

fn record_to_ui_for_display(mut record: MessageRecord, limit: usize) -> UiMessage {
    // Bound the canonical block values before record_to_ui concatenates text
    // blocks or clones tool payloads. This keeps a 50 MB selected line from
    // producing another 50 MB temporary UI string on the host.
    cap_record_blocks_for_display(&mut record, limit);
    let mut message = record_to_ui(record);
    let (content, _) = truncate_display_text(message.content, limit);
    message.content = content;
    if let Some(thinking) = message.thinking.take() {
        let (thinking, _) = truncate_display_text(thinking, limit);
        message.thinking = Some(thinking);
    }
    // tool_args/tool_result need no second preview: cap_record_blocks_for_display
    // already previewed each block's args/result under this same limit before
    // record_to_ui moved them into the message, and previewing a capped value
    // again rebuilds the identical tree. The meta error was never block-capped,
    // so it still takes its one preview below.
    if let Some(error) = message.error.take() {
        message.error = Some(preview_value(error, limit));
    }
    message
}

/// Withhold the display payloads of the direct children of returned
/// top-level Task delegations, in place, for an opted-in bounded MAIN
/// `session.get` latest page.
///
/// This runs on messages `record_to_ui`/`record_to_ui_for_display` already
/// produced, just before wire serialization, so the summary booleans use
/// exactly the text/thinking those conversions expose. Only the payload
/// fields (`content`, `thinking` and its signature/redacted companions,
/// `tool_args`, `tool_result`) are cleared, and only on rows that carried
/// a payload to clear; each such row gains a `child_payload_summary`
/// recording the trimmed presence facts. Everything else — ids, order,
/// count, roles, parents, timestamps, agent name, usage (including the
/// operation identities it carries), errors, and tool flags — is left
/// byte-identical, and rows outside the narrow eligibility below keep
/// the full legacy shape with no marker:
///
/// * the parent must be a returned top-level `Task` row (no parent of
///   its own) carrying an unambiguous tool-call identity — a non-empty
///   `toolCallId` borne by exactly one such row — and a real delegation
///   identity (`toolResult.details.delegationId`, the same pair the
///   snapshot overlay keys Task rows by);
/// * the child must be a direct child (`parentToolCallId` equal to that
///   call, no `nestedParentToolCallId`) in an ordinary shape: an
///   `assistant` text/thinking row with no tool payload of its own, or an
///   ordinary named `tool` row. Unknown roles, nested or
///   lifecycle-structural rows, rows carrying attachment/command/origin/
///   system payloads beyond text/thinking, and still-streaming rows are
///   never redacted. A child tool that is itself a delegation start —
///   under the renderer's bare-name rule (`functions.Task`, `subagent`)
///   or by carrying a structured `delegationId` in its result — is
///   structural even when none of its descendants are on the page, so
///   its identity details are preserved; the top-level parent above
///   stays exact-name `Task` only, for generic-inline safety;
/// * a child tool row that itself owns returned rows (some row names its
///   call as parent) or whose call id is duplicated in the page is left
///   intact: it is independently relevant, not just payload.
///
/// Whether a tool name is a delegation start under the renderer's
/// bare-name rule: last dot segment, lowercased, non-alphanumerics
/// stripped, equal to `task` or `subagent` (so `functions.Task` and a
/// bare `subagent` both count). Used only to *preserve* aliased child
/// rows; parent qualification stays strict exact-name `Task`.
fn is_delegation_start_tool_name(tool_name: &str) -> bool {
    let bare = tool_name.rsplit('.').next().unwrap_or("");
    let normalized: String = bare
        .chars()
        .filter(|char| char.is_ascii_alphanumeric())
        .map(|char| char.to_ascii_lowercase())
        .collect();
    matches!(normalized.as_str(), "task" | "subagent")
}

/// The structured delegation identity a tool result carries, when it
/// carries a non-empty one (`toolResult.details.delegationId` — the
/// same field the snapshot overlay keys Task rows by).
fn structured_delegation_id(message: &UiMessage) -> Option<&str> {
    message
        .tool_result
        .as_ref()?
        .get("details")?
        .get("delegationId")?
        .as_str()
        .filter(|id| !id.trim().is_empty())
}

pub(crate) fn redact_child_payloads(messages: &mut [UiMessage]) {
    // Unambiguous delegation-start calls: one returned top-level Task row
    // per call id, with a delegation id in its result details.
    let mut task_rows_by_call: HashMap<String, usize> = HashMap::new();
    for message in messages.iter() {
        if message.parent_tool_call_id.is_some()
            || message.nested_parent_tool_call_id.is_some()
            || message.role != "tool"
            || message.tool_name.as_deref() != Some("Task")
        {
            continue;
        }
        let Some(call_id) = message
            .tool_call_id
            .as_deref()
            .filter(|call_id| !call_id.trim().is_empty())
        else {
            continue;
        };
        if structured_delegation_id(message).is_some() {
            *task_rows_by_call.entry(call_id.to_string()).or_insert(0) += 1;
        }
    }
    let qualified_calls: std::collections::HashSet<String> = task_rows_by_call
        .into_iter()
        .filter_map(|(call_id, rows)| (rows == 1).then_some(call_id))
        .collect();
    if qualified_calls.is_empty() {
        return;
    }
    // A child that owns returned rows, or shares its call id with another
    // returned row, is structural/dubious rather than plain payload.
    let referenced_parents: std::collections::HashSet<String> = messages
        .iter()
        .filter_map(|message| message.parent_tool_call_id.clone())
        .collect();
    let mut tool_call_rows: HashMap<String, usize> = HashMap::new();
    for message in messages.iter() {
        if let Some(call_id) = message
            .tool_call_id
            .as_deref()
            .filter(|call_id| !call_id.trim().is_empty())
        {
            *tool_call_rows.entry(call_id.to_string()).or_insert(0) += 1;
        }
    }
    let duplicated_calls: std::collections::HashSet<String> = tool_call_rows
        .into_iter()
        .filter_map(|(call_id, rows)| (rows > 1).then_some(call_id))
        .collect();

    for message in messages.iter_mut() {
        if message.child_payload_summary.is_some() || message.nested_parent_tool_call_id.is_some() {
            continue;
        }
        let Some(parent_call_id) = message.parent_tool_call_id.as_deref() else {
            continue;
        };
        if !qualified_calls.contains(parent_call_id) {
            continue;
        }
        // Shapes beyond plain text/thinking or an ordinary tool payload
        // keep their full form: redacting only the text fields would
        // silently change what those rows mean.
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
        match message.role.as_str() {
            "assistant" => {
                if message.tool_call_id.is_some()
                    || message.tool_args.is_some()
                    || message.tool_result.is_some()
                {
                    continue;
                }
            }
            "tool" => {
                let Some(tool_name) = message
                    .tool_name
                    .as_deref()
                    .filter(|name| !name.trim().is_empty())
                else {
                    continue;
                };
                // An aliased delegation-start child (`functions.Task`,
                // bare `subagent`) or any tool result carrying a
                // structured delegation identity is structural: keep
                // its details even when no descendant is on this page.
                if is_delegation_start_tool_name(tool_name)
                    || structured_delegation_id(message).is_some()
                {
                    continue;
                }
                if let Some(call_id) = message.tool_call_id.as_deref() {
                    if referenced_parents.contains(call_id) || duplicated_calls.contains(call_id) {
                        continue;
                    }
                }
            }
            _ => continue,
        }
        let carries_payload = !message.content.is_empty()
            || message.thinking.is_some()
            || message.thinking_signature.is_some()
            || message.thinking_redacted.is_some()
            || message.tool_args.is_some()
            || message.tool_result.is_some();
        if !carries_payload {
            continue;
        }
        let summary = ChildPayloadSummary {
            has_content: !message.content.trim().is_empty(),
            has_thinking: message
                .thinking
                .as_deref()
                .is_some_and(|thinking| !thinking.trim().is_empty()),
        };
        message.content.clear();
        message.thinking = None;
        message.thinking_signature = None;
        message.thinking_redacted = None;
        message.tool_args = None;
        message.tool_result = None;
        message.provider_tool_call_id = None;
        message.child_payload_summary = Some(summary);
    }
}

pub(crate) fn dedupe_records(records: Vec<MessageRecord>) -> Vec<MessageRecord> {
    let mut ordered: Vec<MessageRecord> = Vec::with_capacity(records.len());
    let mut by_id: std::collections::HashMap<String, usize> =
        std::collections::HashMap::with_capacity(records.len());
    for record in records {
        match by_id.get(&record.id) {
            Some(&pos) => ordered[pos] = record,
            None => {
                by_id.insert(record.id.clone(), ordered.len());
                ordered.push(record);
            }
        }
    }
    ordered
}

/// Dedupe a physically-read page first (keep-last content at the first
/// physical slot — the existing rule), then order the survivors by global
/// canonical rank. `records` arrive in physical order paired with
/// `physical_asc`, the ascending physical indexes they were read from; the
/// reader returns one record per requested index in offset order, so the two
/// zip-aligned sequences stay in lockstep.
fn dedupe_and_order_canonical(
    ranks: &[usize],
    records: Vec<MessageRecord>,
    physical_asc: &[usize],
) -> Vec<MessageRecord> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut kept: Vec<usize> = Vec::with_capacity(records.len());
    for (record, &physical) in records.iter().zip(physical_asc.iter()) {
        if seen.insert(record.id.clone()) {
            kept.push(physical);
        }
    }
    let mut paired: Vec<(usize, MessageRecord)> =
        kept.into_iter().zip(dedupe_records(records)).collect();
    paired.sort_by_key(|(physical, _)| (ranks[*physical], *physical));
    paired.into_iter().map(|(_, record)| record).collect()
}

/// Compaction offsets for a canonical page: the divider in force at the
/// page's earliest physical row plus every divider inside its physical span
/// (closed at the page's last physical row). Source-carrying checkpoints are
/// re-resolved against the whole chain by `bounded_window_compactions`, so a
/// divider filed after the span still surfaces on the page its boundary row
/// belongs to.
fn canonical_compaction_offsets(
    layout: &transcripts::TranscriptLayout,
    page_physical_asc: &[usize],
) -> Vec<u64> {
    let Some(&first) = page_physical_asc.first() else {
        return Vec::new();
    };
    let Some(window_start) = layout.message_offsets.get(first).copied() else {
        return Vec::new();
    };
    let window_last_row = page_physical_asc
        .last()
        .and_then(|&last| layout.message_offsets.get(last).copied());
    transcripts::window_compaction_offsets(layout, window_start, window_last_row)
}

pub(crate) fn record_index_text(record: &MessageRecord) -> Option<String> {
    transcripts::child_pack::index_text(&record.role, &record.blocks)
}

/// Projected `messages` index columns of one fully parsed record.
pub(crate) fn index_columns_of(record: &MessageRecord) -> transcripts::child_pack::IndexColumns {
    transcripts::child_pack::IndexColumns {
        role: record.role.clone(),
        tool_name: record.tool_name.clone(),
        is_error: record.is_error,
        text: record_index_text(record),
        created_at_ms: crate::db::ts_to_ms(&record.created_at),
        streaming: i64::from(record_is_streaming(record)),
    }
}

fn collect_tool_call_ids(records: &[MessageRecord]) -> std::collections::HashMap<String, String> {
    let mut ids = std::collections::HashMap::new();
    for record in records {
        let Some(blocks) = record.blocks.as_array() else {
            continue;
        };
        for block in blocks {
            let Some(object) = block.as_object() else {
                continue;
            };
            for key in ["callId", "toolCallId"] {
                if let Some(id) = object.get(key).and_then(Value::as_str) {
                    ids.entry(id.to_string())
                        .or_insert_with(|| Uuid::new_v4().to_string());
                }
            }
        }
    }
    ids
}

/// Remap a live record set onto new message and tool-call ids.
///
/// The caller hands over the snapshot it already read, deduplicated and
/// overlaid; repeating that work here would parse the same rows a second time.
/// Delegation ids carried by `Task` tool-call blocks in a record set.
///
/// A fork renumbers call ids but not delegation ids, and a Task `resume`
/// argument may name either one. Production chain resolution tries the
/// delegation id first, so a resume string that is also a known delegation
/// id is ambiguous as a call-id link: it keeps its original spelling and
/// resolves through the (unchanged) delegation id in the fork.
fn collect_fork_delegation_ids(records: &[MessageRecord]) -> std::collections::HashSet<String> {
    let mut ids = std::collections::HashSet::new();
    for record in records {
        let Some(blocks) = record.blocks.as_array() else {
            continue;
        };
        for block in blocks {
            if block.get("type").and_then(Value::as_str) != Some("tool_call")
                || block.get("name").and_then(Value::as_str) != Some("Task")
            {
                continue;
            }
            if let Some(id) = block
                .get("result")
                .and_then(|result| result.get("details"))
                .and_then(|details| details.get("delegationId"))
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
            {
                ids.insert(id.to_string());
            }
        }
    }
    ids
}

fn clone_records_for_fork(
    records: Vec<MessageRecord>,
) -> (
    Vec<MessageRecord>,
    std::collections::HashMap<String, String>,
    std::collections::HashMap<String, String>,
) {
    let tool_call_ids = collect_tool_call_ids(&records);
    let delegation_ids = collect_fork_delegation_ids(&records);
    let message_ids = records
        .iter()
        .map(|record| (record.id.clone(), Uuid::new_v4().to_string()))
        .collect::<std::collections::HashMap<_, _>>();
    let cloned = records
        .into_iter()
        .map(|mut record| {
            record.id = message_ids
                .get(&record.id)
                .cloned()
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            if let Some(meta) = record.meta.as_mut().and_then(Value::as_object_mut) {
                if let Some(system) = meta.get_mut("modelSystem").and_then(Value::as_object_mut) {
                    for key in ["beforeMessageId", "afterMessageId"] {
                        if let Some(new_id) = system
                            .get(key)
                            .and_then(Value::as_str)
                            .and_then(|id| message_ids.get(id))
                        {
                            system.insert(key.into(), json!(new_id));
                        } else {
                            system.remove(key);
                        }
                    }
                }
                // Parent links name a producer call id in this same record
                // set. Remap only known local ids onto the fork's renumbered
                // producers; an unknown (external or truncated-away) parent
                // keeps its original spelling rather than being rewired.
                for key in ["parentToolCallId", "nestedParentToolCallId"] {
                    let old_id = meta.get(key).and_then(Value::as_str).map(str::to_string);
                    if let Some(new_id) = old_id.as_deref().and_then(|id| tool_call_ids.get(id)) {
                        meta.insert(key.into(), json!(new_id));
                    }
                }
                meta.remove("revisionRootId");
                meta.remove("revisionCount");
                meta.remove("activeRevision");
                if meta.is_empty() {
                    record.meta = None;
                }
            }
            if let Some(blocks) = record.blocks.as_array_mut() {
                for block in blocks {
                    let Some(object) = block.as_object_mut() else {
                        continue;
                    };
                    for key in ["callId", "toolCallId"] {
                        let Some(old_id) = object.get(key).and_then(Value::as_str) else {
                            continue;
                        };
                        if let Some(new_id) = tool_call_ids.get(old_id) {
                            object.insert(key.to_string(), json!(new_id));
                        }
                    }
                    // Review snapshots are owned by the source session's
                    // workspace. Keep the copied diff evidence visible, but
                    // prevent a fork from offering a rollback against a
                    // snapshot it does not own.
                    // A Task `resume` argument may name a delegation id
                    // (unchanged by the fork, so it still resolves) or a
                    // bare producer call id (renumbered above). Chain
                    // resolution tries delegation ids first, so only a
                    // resume that is not a known delegation id and does
                    // name a known local call id is remapped; ambiguous
                    // and unknown resumes keep their original spelling.
                    if object.get("type").and_then(Value::as_str) == Some("tool_call")
                        && object.get("name").and_then(Value::as_str) == Some("Task")
                    {
                        if let Some(args) = object.get_mut("args").and_then(Value::as_object_mut) {
                            let old_resume = args
                                .get("resume")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            if let Some(old_resume) = old_resume {
                                let target = old_resume.trim();
                                if !target.is_empty() && !delegation_ids.contains(target) {
                                    if let Some(new_id) = tool_call_ids.get(target) {
                                        args.insert("resume".into(), json!(new_id));
                                    }
                                }
                            }
                        }
                    }
                    if object.get("type").and_then(Value::as_str) == Some("tool_call") {
                        if let Some(review) = object
                            .get_mut("result")
                            .and_then(Value::as_object_mut)
                            .and_then(|result| result.get_mut("details"))
                            .and_then(Value::as_object_mut)
                            .and_then(|details| details.get_mut("review"))
                            .and_then(Value::as_object_mut)
                        {
                            review.insert("reversible".into(), Value::Bool(false));
                        }
                    }
                }
            }
            record
        })
        .collect();
    (cloned, message_ids, tool_call_ids)
}

fn remap_value_strings(
    value: &mut Value,
    replacements: &std::collections::HashMap<String, String>,
) {
    match value {
        Value::String(text) => {
            if let Some(replacement) = replacements.get(text) {
                *text = replacement.clone();
            }
        }
        Value::Array(items) => {
            for item in items {
                remap_value_strings(item, replacements);
            }
        }
        Value::Object(object) => {
            for item in object.values_mut() {
                remap_value_strings(item, replacements);
            }
        }
        _ => {}
    }
}

fn clone_compaction_for_fork(
    mut compaction: CompactionRecord,
    message_ids: &std::collections::HashMap<String, String>,
    tool_call_ids: &std::collections::HashMap<String, String>,
) -> Option<CompactionRecord> {
    // A fork renumbers every row, so a proven checkpoint's digest names a
    // prefix that exists only in the source session. Copying it, or minting a
    // proof for the copied rows, would file a summary against history the
    // summary never saw; dropping it (and every proven record based on it) is
    // the only honest outcome. Legacy records keep the anchor-only copy they
    // were written under.
    if compaction.source.is_some() {
        return None;
    }
    compaction.first_kept_message_id = compaction
        .first_kept_message_id
        .as_ref()
        .and_then(|id| message_ids.get(id).cloned());
    compaction.through_message_id = message_ids.get(&compaction.through_message_id)?.clone();
    // Fork renumbers rows and may truncate the prefix; a copied coordinate
    // names the source enumeration, not the fork's. Drop it (anchor remap
    // is the fallback) rather than carry a stale value verbatim.
    compaction.through_coord = None;
    compaction.through_position = None;
    // Same for the logical anchor: remap the id onto the fork's rows (an
    // unmapped logical row keeps the record by its physical anchor, with
    // no logical anchor) and drop its stale coordinates.
    compaction.logical_through_message_id = compaction
        .logical_through_message_id
        .as_ref()
        .and_then(|id| message_ids.get(id).cloned());
    compaction.logical_through_coord = None;
    compaction.logical_through_position = None;
    compaction.id = Uuid::new_v4().to_string();
    if let Some(tail) = compaction.retained_tail.as_mut() {
        remap_value_strings(tail, tool_call_ids);
    }
    Some(compaction)
}

/// Insert one search/index row for a message whose content lives in the
/// transcript file.
pub(crate) fn insert_index_row(
    conn: &rusqlite::Connection,
    session_id: &str,
    seq: i64,
    turn_id: Option<&str>,
    record: &MessageRecord,
    text: Option<&str>,
) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO messages (
            id, session_id, turn_id, seq, role, tool_name, is_error, text, created_at,
            streaming
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?;
    stmt.execute(params![
        record.id,
        session_id,
        turn_id,
        seq,
        record.role,
        record.tool_name,
        record.is_error,
        text,
        ts_to_ms(&record.created_at),
        i64::from(record_is_streaming(record)),
    ])?;
    Ok(())
}

/// Whether a record's own metadata marks it as a provisional, streaming
/// assistant row.
///
/// The index stores this answer so the write path can ask "is this message still
/// streaming?" with one indexed lookup. The transcript remains the source of
/// truth: a rebuild recomputes the column from the file.
fn record_is_streaming(record: &MessageRecord) -> bool {
    record.role == "assistant"
        && record
            .meta
            .as_ref()
            .and_then(|meta| meta.get("status"))
            .and_then(Value::as_str)
            == Some("streaming")
}

fn recovered_session_title(records: &[MessageRecord]) -> String {
    let title = records
        .iter()
        .find(|record| record.role == "user")
        .and_then(record_index_text)
        .map(|text| {
            text.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(48)
                .collect::<String>()
        })
        .unwrap_or_default();
    if title.is_empty() {
        "Recovered session".into()
    } else {
        title
    }
}

fn insert_recovered_session_row(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    title: &str,
    last_seq: i64,
    created_at: i64,
    updated_at: i64,
) -> Result<()> {
    tx.prepare_cached(
        "INSERT INTO sessions (
            id, title, last_seq, thinking_level, permission_mode, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?
    .execute(params![
        session_id,
        title,
        last_seq,
        default_thinking_level(),
        default_permission_mode(),
        created_at,
        updated_at
    ])?;
    Ok(())
}

/// Restore a missing sessions row (and its search index) from an orphaned
/// JSONL transcript. Returns true when a row was inserted (D318).
pub fn restore_orphaned_session(db: &Database, session_id: &str) -> Result<bool> {
    if session_created_at(db, session_id).is_ok() {
        return Ok(false);
    }
    let path = transcripts::transcript_path(db.data_dir(), session_id)?;
    if !path.exists() {
        return Ok(false);
    }
    let read = transcripts::read_transcript_with_compactions(db.data_dir(), session_id)?;
    let mut records = dedupe_records(read.messages);
    transcripts::snapshots::overlay(db.data_dir(), session_id, &mut records)?;
    let mut remapped = false;
    for record in &mut records {
        if let Some(owner) = message_owner(db, &record.id)? {
            if owner != session_id {
                record.id = namespaced_message_id(session_id, &record.id);
                remapped = true;
            }
        }
    }
    if remapped {
        let header = records
            .first()
            .map(|record| record.created_at.clone())
            .unwrap_or_else(|| ms_to_ts(now_ms()));
        // Choice: restamp against the deduped/remapped records actually
        // written (a verbatim coord names the pre-dedupe enumeration and may
        // be stale); an anchor that no longer resolves (e.g. remapped id)
        // drops to None and falls back to anchor placement. The chain is
        // resolved against those same records first: this rewrite is an
        // explicit mutation, so quarantined source-less records (and
        // dependents whose base they were) are not carried into the new
        // file as if valid, and remapped ids void any sourced proof.
        let resolved = resolve_compactions(&records, None, &read.compactions)?;
        let compactions = restamp_for_rewrite(&records, &resolved);
        transcripts::write_transcript_with_compactions(
            db.data_dir(),
            session_id,
            &header,
            &records,
            &compactions,
        )?;
    }
    let created_at = records
        .first()
        .map(|record| ts_to_ms(&record.created_at))
        .unwrap_or_else(now_ms);
    let updated_at = records
        .last()
        .map(|record| ts_to_ms(&record.created_at))
        .unwrap_or(created_at);
    let title = recovered_session_title(&records);
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    insert_recovered_session_row(
        &tx,
        session_id,
        &title,
        records.len() as i64,
        created_at,
        updated_at,
    )?;
    for (seq, record) in records.iter().enumerate() {
        insert_index_row(
            &tx,
            session_id,
            seq as i64,
            None,
            record,
            record_index_text(record).as_deref(),
        )?;
    }
    tx.commit()?;
    tracing::info!(
        %session_id,
        messages = records.len(),
        "restored orphaned session row from transcript"
    );
    Ok(true)
}

/// Boot sweep: every live transcript whose sessions row is gone is reinserted
/// so the sidebar and the persistence outbox can see it again (D318).
pub fn recover_orphaned_sessions(db: &Database) -> Result<usize> {
    let mut restored = 0;
    for session_id in transcripts::list_transcript_sessions(db.data_dir())? {
        match restore_orphaned_session(db, &session_id) {
            Ok(true) => restored += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%session_id, %error, "orphaned session restore failed");
            }
        }
    }
    Ok(restored)
}

fn ensure_session_for_append(db: &Database, session_id: &str) -> Result<String> {
    match session_created_at(db, session_id) {
        Ok(created) => Ok(created),
        Err(error) if error.to_string().starts_with("session not found") => {
            if restore_orphaned_session(db, session_id)? {
                return session_created_at(db, session_id);
            }
            let now = now_ms();
            let conn = db.conn();
            let tx = conn.unchecked_transaction()?;
            insert_recovered_session_row(&tx, session_id, "Recovered session", 0, now, now)?;
            tx.commit()?;
            tracing::warn!(
                %session_id,
                "recreated missing session row so a persistence outbox can drain"
            );
            session_created_at(db, session_id)
        }
        Err(error) => Err(error),
    }
}

/// The session's created_at (RFC3339, used as the transcript header stamp) —
/// doubles as the existence check before any transcript file is touched.
fn session_created_at(db: &Database, session_id: &str) -> Result<String> {
    let ms: Option<i64> = db
        .conn()
        .prepare_cached("SELECT created_at FROM sessions WHERE id = ?1")?
        .query_row(params![session_id], |r| r.get(0))
        .optional()?;
    ms.map(ms_to_ts)
        .ok_or_else(|| anyhow!("session not found: {session_id}"))
}

const SUMMARY_SELECT: &str =
    "SELECT s.id, s.title, s.last_seq, p.path, s.model_id, s.provider_id, s.agent_id,
            s.thinking_level, s.permission_mode, s.updated_at, s.created_at,
            s.model_selection_source AS model_selection_source,
            EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run
     FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.deleted_at IS NULL";

pub(crate) fn summary_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    Ok(SessionSummary {
        id: row.get(0)?,
        title: row.get(1)?,
        message_count: row.get(2)?,
        project_path: row.get(3)?,
        model_id: row.get(4)?,
        provider_id: row.get(5)?,
        model_selection_source: row.get("model_selection_source")?,
        agent_id: row.get(6)?,
        mode: row.get(6)?,
        thinking_level: row.get(7)?,
        permission_mode: row.get(8)?,
        updated_at: ms_to_ts(row.get(9)?),
        created_at: ms_to_ts(row.get(10)?),
        // Read by name: search and listing build their own column lists, so the
        // alias keeps this mapper independent of any one query's column order.
        scheduled_run: row.get("scheduled_run")?,
        worktree: None,
    })
}

/// Attach isolated-worktree badges. Sessions without a worktree are untouched.
fn attach_worktrees(db: &Database, summaries: &mut [SessionSummary]) -> Result<()> {
    let mut worktrees = crate::session_worktrees::lifecycle::summaries(db)?;
    if worktrees.is_empty() {
        return Ok(());
    }
    for summary in summaries {
        summary.worktree = worktrees.remove(&summary.id);
    }
    Ok(())
}

// ---- sessions ---------------------------------------------------------------

pub fn list_sessions(db: &Database) -> Result<Vec<SessionSummary>> {
    // Recover tracked scoped deletes first; a session whose replay
    // still fails stays listed (localized) rather than failing the
    // whole catalog or vanishing — its row fields (id, title, model,
    // timestamps) come from the `sessions` row, not the transcript,
    // so they remain safe to show, and whole-session deletion stays
    // reachable — its `last_seq`-derived count stays the actual
    // last committed DB value (never fabricated: consumers treat a
    // zero count as an empty/reusable session). The summary carries
    // no message content, so a possibly-stale count while fenced
    // serves no stale transcript data. Targeted reads/search of that
    // session fail closed until recovery completes. An
    // intent file appearing after startup for a session this
    // connection never tracked is caught by targeted entrypoints'
    // exact-path check (and by search hit candidates); listing is
    // the one reader that does not stat every listed session.
    let _unresolved_sessions = recover_tracked_scoped_intents(db);
    let sql = format!("{SUMMARY_SELECT} ORDER BY s.updated_at DESC");
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt.query_map([], summary_from_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    attach_worktrees(db, &mut out)?;
    Ok(out)
}

/// Backwards-compatible session constructor.  New callers that need an
/// explicit thinking level should use [`create_session_with_thinking`].
pub fn create_session(
    db: &Database,
    title: Option<String>,
    agent_id: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    project_path: Option<String>,
) -> Result<SessionSummary> {
    create_session_with_thinking(
        db,
        title,
        agent_id,
        provider_id,
        model_id,
        project_path,
        None,
    )
}

/// Inputs for creating a durable session. Keeping the optional permission mode
/// in this value lets the host validate and persist the full configuration in
/// one database operation without widening the legacy constructor signature.
#[derive(Debug, Default)]
pub struct SessionCreateOptions {
    pub title: Option<String>,
    pub agent_id: Option<String>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub project_path: Option<String>,
    pub thinking_level: Option<String>,
    pub permission_mode: Option<String>,
    pub model_selection_source: Option<String>,
}

pub fn create_session_with_thinking(
    db: &Database,
    title: Option<String>,
    agent_id: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    project_path: Option<String>,
    thinking_level: Option<String>,
) -> Result<SessionSummary> {
    create_session_with_options(
        db,
        SessionCreateOptions {
            title,
            agent_id,
            provider_id,
            model_id,
            project_path,
            thinking_level,
            permission_mode: None,
            model_selection_source: None,
        },
    )
}

/// Create a session with all optional configuration applied atomically.
///
/// Omitting `permission_mode` preserves the historical `inherit` default. The
/// extra input is used by trusted desktop orchestration so a new worker can be
/// created with its parent's permission ceiling in the same host transaction.
pub fn create_session_with_options(
    db: &Database,
    options: SessionCreateOptions,
) -> Result<SessionSummary> {
    let SessionCreateOptions {
        title,
        agent_id,
        provider_id,
        model_id,
        project_path,
        thinking_level,
        permission_mode,
        model_selection_source,
    } = options;
    let now = now_ms();
    let id = Uuid::new_v4().to_string();
    let title = title.unwrap_or_else(|| "New task".into());
    let title_source = if is_default_title(&title) {
        TITLE_SOURCE_DEFAULT
    } else {
        TITLE_SOURCE_MANUAL
    };
    let agent_id = normalize_mode(agent_id.as_deref());
    let thinking_level = thinking_level.unwrap_or_else(default_thinking_level);
    validate_thinking_level(&thinking_level)?;
    let permission_mode = permission_mode.unwrap_or_else(default_permission_mode);
    validate_permission_mode(&permission_mode)?;
    if let Some(source) = model_selection_source.as_deref() {
        validate_model_selection_source(source)?;
    }
    let project_id = match project_path
        .as_deref()
        .filter(|path| !path.trim().is_empty())
    {
        Some(path) => Some(db.ensure_project(path, false)?),
        None => None,
    };
    let project_path = match project_id {
        Some(id) => db.project_path(id)?,
        None => None,
    };
    db.conn()
        .prepare_cached(
            "INSERT INTO sessions (
                id, title, project_id, provider_id, model_id, model_selection_source,
                agent_id, thinking_level, permission_mode, title_source, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        )?
        .execute(params![
            id,
            title,
            project_id,
            provider_id,
            model_id,
            model_selection_source,
            agent_id,
            thinking_level,
            permission_mode,
            title_source,
            now
        ])?;
    Ok(SessionSummary {
        id,
        title,
        message_count: 0,
        project_path,
        model_id,
        provider_id,
        model_selection_source,
        agent_id: agent_id.clone(),
        mode: agent_id,
        thinking_level,
        permission_mode,
        updated_at: ms_to_ts(now),
        created_at: ms_to_ts(now),
        // The run row that owns this transcript is written after creation.
        scheduled_run: false,
        // A new or forked session starts without a worktree (ADR 0329).
        worktree: None,
    })
}

/// The persisted per-session permission mode, or None for unknown sessions.
/// Soft-deleted rows count as unknown, matching the existence definition
/// every other session read uses (`SUMMARY_SELECT` filters `deleted_at`).
pub fn session_permission_mode(db: &Database, id: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached(
            "SELECT permission_mode FROM sessions WHERE id = ?1 AND deleted_at IS NULL",
        )?
        .query_row(params![id], |row| row.get(0))
        .optional()?)
}

/// Resolve the durable primary Agent identity for authorization. Unknown
/// sessions return None so callers can fail closed instead of trusting
/// sidecar input. The name is historical; the value is the agent id.
pub fn session_mode(db: &Database, id: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT agent_id FROM sessions WHERE id = ?1")?
        .query_row(params![id], |row| row.get::<_, String>(0))
        .optional()?
        .map(|mode| normalize_mode(Some(&mode))))
}

/// Return an up-to-date layout for one session, reusing cached offsets and
/// scanning only what was appended since.
pub(crate) fn session_layout(
    db: &Database,
    session_id: &str,
) -> Result<std::sync::Arc<transcripts::TranscriptLayout>> {
    transcripts::layout::session_layout(db.data_dir(), session_id)
}

pub fn get_session(db: &Database, id: &str) -> Result<Option<SessionDetail>> {
    get_session_with_options(db, id, SessionReadOptions::default())
}

/// The session's index row, without touching the transcript.
///
/// `get_session` materializes every message to answer the same question, which
/// made a plain index lookup cost O(transcript bytes). The workspace resolvers
/// ran a full JSONL parse per tool call and per permission evaluation — twice
/// per plan submission — only to read `project_path`, and two of them ran it
/// just to check that the session exists. Everything they need is in
/// `SUMMARY_SELECT`, so this is one indexed row.
pub fn session_summary(db: &Database, id: &str) -> Result<Option<SessionSummary>> {
    let sql = format!("{SUMMARY_SELECT} AND s.id = ?1");
    let mut summary = db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![id], summary_from_row)
        .optional()?;
    if let Some(summary) = summary.as_mut() {
        attach_worktrees(db, std::slice::from_mut(summary))?;
    }
    Ok(summary)
}

/// The narrow checkpoint identity `session.getContextState` exposes: enough
/// for a caller to recognize a landed rebuild/undo (`id` + `strategy`, plus
/// the `rebuildMode` projection for a rebuild) without the summary text,
/// retained tail, source boundary, or any other field of the full record.
/// `strategy`/`rebuildMode` are copied verbatim from `details` when they are
/// strings there and omitted otherwise, so the caller's existing
/// normalization (a missing or unknown mode reads as the default) keeps its
/// exact meaning; the host imposes no second interpretation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextCheckpoint {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rebuild_mode: Option<String>,
}

/// The `session.getContextState` answer's durable half: the session header
/// (`session_summary`, decorated by the RPC layer exactly like
/// `session.getSummary`) plus the active checkpoint identity.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionContextState {
    pub session: SessionSummary,
    pub checkpoint: Option<ContextCheckpoint>,
}

/// Whether the validated layout proves the durable line holds no checkpoint
/// at all, making the context-state answer's checkpoint `None` without a
/// full parse.
///
/// Equivalence with the sequential reader rests on the shared line sniff:
/// the layout scan pushes an offset for every newline-terminated line the
/// reader would classify `compaction`, and its `file_len` stops before a
/// torn final line. Requiring the file's exact length to equal that
/// `file_len` therefore excludes both a torn compaction tail (which the
/// sequential reader would still parse) and any bytes appended since the
/// scan. Every doubt — layout or metadata failure included — returns
/// `false` and the caller takes the full read.
fn layout_proves_no_compactions(db: &Database, id: &str) -> bool {
    let Ok(layout) = transcripts::layout::session_layout(db.data_dir(), id) else {
        return false;
    };
    if !layout.compaction_offsets.is_empty() {
        return false;
    }
    let Ok(path) = transcripts::transcript_path(db.data_dir(), id) else {
        return false;
    };
    std::fs::metadata(&path).is_ok_and(|metadata| metadata.len() == layout.file_len)
}

/// The header and the active checkpoint identity for rebuild/undo preflight
/// and deadline reconciliation, without materializing the transcript.
///
/// The checkpoint is the last of the same `project_compactions` projection
/// the uncapped `session.get` serves as `SessionDetail.compaction` — legacy
/// records kept, source-bearing records only while their captured prefix and
/// base still validate — so an invalid newest record exposes the valid one
/// it superseded here exactly as it does there. When the validated layout
/// proves the line holds no checkpoint at all, the answer is `None` without
/// scanning the history; otherwise the read still scans it to validate the
/// projection, avoiding only the UI conversion and RPC serialization.
/// `Ok(None)` for an unknown session, matching `session_summary`/`session.get`.
pub fn session_context_state(db: &Database, id: &str) -> Result<Option<SessionContextState>> {
    ensure_scoped_delete_recovered(db, id)?;
    let Some(summary) = session_summary(db, id)? else {
        return Ok(None);
    };
    let compactions = active_compactions(db, id)?;
    let checkpoint = compactions.last().cloned().map(|record| {
        let detail = |key: &str| {
            record
                .details
                .as_ref()
                .and_then(|details| details.get(key))
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        ContextCheckpoint {
            id: record.id,
            strategy: detail("strategy"),
            rebuild_mode: detail("rebuildMode"),
        }
    });
    Ok(Some(SessionContextState {
        session: summary,
        checkpoint,
    }))
}

/// The session's active effective checkpoint chain: the exact projection
/// `session_context_state` (and the uncapped `session.get`) serves, with a
/// validated layout proving no checkpoint at all short-circuiting the scan.
/// Shared so a second read can never re-derive a different chain.
fn active_compactions(db: &Database, id: &str) -> Result<Vec<CompactionRecord>> {
    if layout_proves_no_compactions(db, id) {
        return Ok(Vec::new());
    }
    // Main-fast validation decides the chain from the parent projection
    // alone; only a chain carrying legacy proofs (or anchors the main
    // slice cannot vouch for) takes the full mixed read, so a legacy
    // checkpoint is never dropped for want of its child rows.
    let (raw_main, main_records, filed) = checkpoint_proof::read_main(db, id)?;
    if checkpoint_proof::needs_full_read(&main_records, &filed, None) {
        let preimage = TranscriptPreimage::read(db, id)?;
        let records = preimage.live_records(db, id)?;
        project_compactions(&records, &preimage.records, &preimage.compactions)
    } else {
        let raw_main_deduped = dedupe_records(raw_main.clone());
        let mut resolved = checkpoint_proof::resolve_chain_with_overlay(
            &main_records,
            Some(&raw_main_deduped),
            &filed,
        )?;
        reproject_compactions(&raw_main, &mut resolved);
        Ok(resolved)
    }
}

/// The authored body of one installed main-session handoff checkpoint, as
/// the narrow answer to `session.getHandoffSummary`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffSummary {
    pub checkpoint_id: String,
    pub generation: i64,
    pub through_message_id: String,
    pub text: String,
}

/// The validated `details.mainHandoff` generation of a record, mirroring
/// the runtime/TS identity rule (`mainHandoffCheckpointDetails`): an object
/// with `version: 1` and a positive safe-integer `generation`. A legacy
/// `text`, when present, is never read here — a non-string or blank one
/// makes the record malformed exactly as it does on the TS side.
fn main_handoff_generation(record: &CompactionRecord) -> Option<i64> {
    let value = record.details.as_ref()?.get("mainHandoff")?;
    let candidate = value.as_object()?;
    if candidate.get("version")?.as_i64() != Some(1) {
        return None;
    }
    let generation = candidate.get("generation")?.as_i64()?;
    if generation < 1 {
        return None;
    }
    if let Some(text) = candidate.get("text") {
        if text.as_str().is_none_or(|text| text.trim().is_empty()) {
            return None;
        }
    }
    Some(generation)
}

/// The authored payload of a main-handoff record's retained tail: the last
/// tail message must be the user-role injection whose content opens with
/// the exact `[main-session handoff <generation>]` framing line, followed
/// by a blank line and a non-blank payload. The framing line itself is
/// provider instruction, not authored body, so only the payload crosses.
fn handoff_payload(record: &CompactionRecord, generation: i64) -> Option<String> {
    let tail = record.retained_tail.as_ref()?.as_array()?;
    let last = tail.last()?;
    if last.get("role").and_then(Value::as_str) != Some("user") {
        return None;
    }
    let content = last.get("content")?.as_str()?;
    let framing = format!("[main-session handoff {generation}]");
    // The framing is one paragraph (`renderMainHandoffSummary` joins it to
    // the payload with a blank line); the authored body is everything
    // after that first blank line.
    let payload = content.strip_prefix(&framing)?.split_once("\n\n")?.1;
    if payload.trim().is_empty() {
        return None;
    }
    Some(payload.to_owned())
}
/// The narrow answer for one record, or `None` unless its filed anchor,
/// validated `details.mainHandoff` generation, and framed authored payload
/// all match the request exactly.
fn handoff_summary_for(
    record: &CompactionRecord,
    generation: i64,
    through_message_id: &str,
) -> Option<HandoffSummary> {
    if record.through_message_id != through_message_id {
        return None;
    }
    if main_handoff_generation(record)? != generation {
        return None;
    }
    Some(HandoffSummary {
        checkpoint_id: record.id.clone(),
        generation,
        through_message_id: record.through_message_id.clone(),
        text: handoff_payload(record, generation)?,
    })
}

/// The full-live validated projection `session.get` serves its marks from:
/// the same `TranscriptPreimage`/`project_compactions` pair the uncapped
/// read uses, so a source-bearing record dropped there as stale is absent
/// here too.
fn full_live_compactions(db: &Database, id: &str) -> Result<Vec<CompactionRecord>> {
    let preimage = TranscriptPreimage::read(db, id)?;
    let records = preimage.live_records(db, id)?;
    project_compactions(&records, &preimage.records, &preimage.compactions)
}

/// The real authored summary body of one main-handoff checkpoint, read
/// lazily for the renderer's expanded handoff node.
///
/// The record must still be in the session's active effective chain (the
/// same validated projection `session_context_state` serves, so a stale
/// source-bearing record already dropped there — and an undo/restore
/// record filed after it — can never resurrect its body). Only when that
/// primary chain does not carry the requested checkpoint does the read
/// fall back to the full-live projection `session.get` itself serves the
/// rendered mark from (`full_live_compactions`): the main-fast slice
/// behind the primary chain can miss a checkpoint the full line still
/// validates (a handoff installed while a delegate was running), while
/// that fallback membership is still the validated visible chain — never
/// an arbitrary persisted record. In either chain the requested id,
/// the validated `details.mainHandoff` generation, and the filed
/// `throughMessageId` anchor must match exactly. Only the authored
/// payload after the framing line is returned: never the retained tail,
/// never the legacy `details.mainHandoff.text`, and never the full
/// compaction source. Any mismatch — including an unknown session — is
/// `Ok(None)`, so a stale light marker simply has nothing to expand.
pub fn session_handoff_summary(
    db: &Database,
    id: &str,
    checkpoint_id: &str,
    generation: i64,
    through_message_id: &str,
) -> Result<Option<HandoffSummary>> {
    ensure_scoped_delete_recovered(db, id)?;
    if session_summary(db, id)?.is_none() {
        return Ok(None);
    }
    let primary = active_compactions(db, id)?
        .into_iter()
        .find(|record| record.id == checkpoint_id);
    let record = match primary {
        Some(record) => Some(record),
        None => full_live_compactions(db, id)?
            .into_iter()
            .find(|record| record.id == checkpoint_id),
    };
    Ok(record.and_then(|record| handoff_summary_for(&record, generation, through_message_id)))
}

/// Load a session detail with an optional renderer-facing message window.
/// The uncapped default is intentionally retained for the sidecar and for
/// mutation paths that need the canonical transcript. Renderer callers should
/// request a bounded tail and a display content limit.
pub fn get_session_with_options(
    db: &Database,
    id: &str,
    options: SessionReadOptions,
) -> Result<Option<SessionDetail>> {
    ensure_scoped_delete_recovered(db, id)?;
    let Some(summary) = session_summary(db, id)? else {
        return Ok(None);
    };

    let bounded = if let Some(raw_limit) = options.message_limit.filter(|limit| *limit > 0) {
        let limit = raw_limit.min(1_000) as usize;
        Some(transcripts::layout::with_layout_recovery(
            db.data_dir(),
            id,
            |layout| {
                let total = layout.message_count();
                let before = if let Some(message_id) = options.message_around.as_deref() {
                    let Some(position) =
                        transcripts::find_message_position(db.data_dir(), id, layout, message_id)?
                    else {
                        return Ok(None);
                    };
                    (position + limit / 2 + 1).min(total)
                } else {
                    match options.message_before {
                        Some(value) => (value.max(0) as usize).min(total),
                        None => total,
                    }
                };
                let start = before.saturating_sub(limit);
                let read = transcripts::read_transcript_window_with_layout(
                    db.data_dir(),
                    id,
                    layout,
                    start,
                    Some(before.saturating_sub(start)),
                )?;
                // Coords are first-occurrence-in-served-set: for a duplicated id
                // whose first occurrence lies outside this window the served
                // coord may differ from the global stamp (accepted residual).
                let mut coords: HashMap<String, (CanonicalPosition, i64)> = HashMap::new();
                for (offset, record) in read.messages.iter().enumerate() {
                    // layout announce is authoritative for the physical row; record carries same stamp
                    let physical = start + offset;
                    coords.entry(record.id.clone()).or_insert_with(|| {
                        (
                            layout.canonical_position(physical),
                            layout.effective_coord(physical),
                        )
                    });
                }
                let mut records = dedupe_records(read.messages);
                transcripts::snapshots::overlay(db.data_dir(), id, &mut records)?;
                let compactions = bounded_window_compactions(
                    db.data_dir(),
                    id,
                    layout,
                    page_span(&records),
                    &read.compactions,
                )?;
                // Bounded-latest cross-page chain titles are derived
                // here, on this closure's layout and the page's own
                // overlaid records (see `chain_titles`); every other
                // shape stays unstamped. Derivation never fails the
                // read and never triggers layout recovery of its own.
                let chain_titles = if options.message_before.is_none()
                    && options.message_around.is_none()
                    && !options.announce_order
                {
                    chain_titles::derive_page_chain_titles(db.data_dir(), id, layout, &records)
                } else {
                    HashMap::new()
                };
                Ok(Some((
                    coords,
                    records,
                    compactions,
                    Some(start as i64),
                    Some(start > 0),
                    Some(before as i64),
                    Some(before < total),
                    chain_titles,
                )))
            },
        )?)
    } else {
        None
    };
    let (
        coords,
        records,
        compactions,
        message_start,
        has_more_before,
        message_end,
        has_more_after,
        chain_titles,
    ) = match bounded {
        Some(Some(window)) => window,
        Some(None) => return Ok(None),
        None => {
            // The uncapped read is the same preimage the rewrite paths take;
            // both project it identically, so neither can drift from the
            // other's definition of a live record.
            let preimage = TranscriptPreimage::read(db, id)?;
            let coords = first_position_map(&preimage.records);
            let records = preimage.live_records(db, id)?;
            let compactions =
                project_compactions(&records, &preimage.records, &preimage.compactions)?;
            (
                coords,
                records,
                compactions,
                None,
                None,
                None,
                None,
                HashMap::new(),
            )
        }
    };
    // Content comes from the transcript file; SQLite only indexes it. A
    // renderer window may additionally request a display cap so a single
    // pasted or tool-produced multi-megabyte message never crosses the UI IPC
    // boundary. The uncapped path remains lossless for model reconstruction.
    let mut messages: Vec<UiMessage> = match options.content_limit {
        Some(limit) => records
            .into_iter()
            .map(|record| {
                // An explicit search jump must retain the focused message's
                // original text, including hits beyond the normal display cap.
                // Neighbors and tool payloads keep their presentation limits.
                let focused = options.message_around.as_deref() == Some(record.id.as_str())
                    && matches!(record.role.as_str(), "user" | "assistant");
                let content = focused.then(|| record_index_text(&record)).flatten();
                let mut message = record_to_ui_for_display(record, limit);
                if let Some(content) = content {
                    message.content = content;
                }
                message
            })
            .collect(),
        None => records.into_iter().map(record_to_ui).collect(),
    };
    fill_canonical_positions(&mut messages, &coords);
    // Titles were derived inside the bounded closure on its layout
    // (empty for every non-latest shape); stamping is a pure map apply.
    chain_titles::apply_chain_titles(&mut messages, &chain_titles);
    let parent_call_id = options.message_around.as_deref().and_then(|target| {
        messages
            .iter()
            .find(|message| message.id == target)
            .and_then(|message| message.parent_tool_call_id.as_deref())
    });
    let navigation_parent = match parent_call_id {
        Some(call_id) => {
            let record = transcripts::layout::with_layout_recovery(db.data_dir(), id, |layout| {
                transcripts::read_tool_call(db.data_dir(), id, layout, call_id)
            })?;
            match record {
                Some(mut record) => {
                    // The owning Task row is a delegation record like any other:
                    // a settled chain keeps its launch line and its accepted
                    // snapshot beside it, so navigation reads the same effective
                    // row instead of the stale launch status.
                    transcripts::snapshots::overlay(
                        db.data_dir(),
                        id,
                        std::slice::from_mut(&mut record),
                    )?;
                    Some(match options.content_limit {
                        Some(limit) => record_to_ui_for_display(record, limit),
                        None => record_to_ui(record),
                    })
                }
                None => None,
            }
        }
        None => None,
    };
    Ok(Some(SessionDetail {
        summary,
        navigation_parent,
        message_start,
        message_end,
        has_more_after,
        has_more_before,
        messages,
        compaction: compactions.last().cloned(),
        compactions,
        history_scope: None,
        history_context: Vec::new(),
        history_runs: Vec::new(),
        order: None,
        main_display_projection: None,
        delegation_runs: None,
        delegation_run_history: None,
        compaction_provenance: None,
    }))
}

/// Effective canonical coordinates for one physical-order enumeration of
/// records: the layout's shared derivation (`effective_coords_of`) over
/// each row's stored announceOrder (`0` when absent). Legacy rows are
/// physical barriers; an overlapping stamped run is remapped past the
/// running floor (ties share). Pure stamped/legacy enumerations derive
/// the identity. Callers pass the SAME first-occurrence physical
/// enumeration used at stamp time (layout physical line index), so
/// coords are comparable to throughCoord.
fn effective_coords_of_records(raw_physical: &[MessageRecord]) -> Vec<i64> {
    let announce: Vec<i64> = raw_physical
        .iter()
        .map(|r| r.announce_order.filter(|v| *v > 0).unwrap_or(0))
        .collect();
    transcripts::layout::effective_coords_of(&announce)
}
/// First-occurrence canonical positions for one physical enumeration:
/// the single tuple key `(anchor, local)` per row id. An anchored row
/// uses its raw `(contextAnchor, announceOrder)`; an unanchored row uses
/// `(effectiveCoord, 0)`. Anchors are never floored against physical order.
fn first_position_map(raw_physical: &[MessageRecord]) -> HashMap<String, (CanonicalPosition, i64)> {
    let coords = effective_coords_of_records(raw_physical);
    let mut map = HashMap::new();
    for (idx, r) in raw_physical.iter().enumerate() {
        map.entry(r.id.clone()).or_insert_with(|| {
            (
                transcripts::canonical_position_of(
                    r.announce_order.filter(|v| *v > 0),
                    r.context_anchor.filter(|v| *v > 0),
                    coords[idx],
                ),
                coords[idx],
            )
        });
    }
    map
}
/// Reproject a served compaction's filed throughCoord into effective
/// currency from its throughMessageId (first occurrence in
/// `raw_physical`), for compactions filed before the stamps overlapped
/// the legacy prefix. Only a `Some` coord with a found anchor moves;
/// a missing anchor or a `None` coord serves exactly as filed. Filed
/// bytes are never rewritten by a read.
fn reproject_through_coord(
    coords: &HashMap<String, i64>,
    compaction: &mut CompactionRecord,
    overlaps: bool,
) {
    // Physical scalar: only an overlapping line moves a filed coord (the
    // established contract); a missing anchor or None serves as filed.
    if overlaps && compaction.through_coord.is_some() {
        if let Some(coord) = coords.get(&compaction.through_message_id) {
            compaction.through_coord = Some(*coord);
        }
    }
    // Logical scalar: always derived from the logical id in the coord
    // map (known row -> its coord; unknown row or absent id -> None), so
    // no filed stale/None value ever reaches a read. There is no legacy
    // logical stamp currency to preserve.
    compaction.logical_through_coord = compaction
        .logical_through_message_id
        .as_deref()
        .and_then(|logical_id| coords.get(logical_id).copied());
}
/// One first-occurrence projection of a physical enumeration: per id,
/// the effective coord and canonical position of its first row, plus
/// whether the enumeration overlaps (any coord differs from the raw
/// stamp-or-physical rule). This is the single derivation every
/// reprojection shares; callers build it either from records
/// ([`projection_of_records`], the full-line reads) or from the layout
/// over the parent rows ([`bounded_checkpoint`]'s fast path, only after
/// its shape gate proves the layout rows are the records it read).
pub(crate) struct CoordProjection {
    coord_by_id: HashMap<String, i64>,
    position_by_id: HashMap<String, CanonicalPosition>,
    overlaps: bool,
}

impl CoordProjection {
    /// Assemble from pre-derived first-occurrence maps (the fast
    /// path's layout-derived twin). Callers must prove their maps are
    /// first-occurrence over the same enumeration the full-line reads
    /// would derive.
    pub(crate) fn from_parts(
        coord_by_id: HashMap<String, i64>,
        position_by_id: HashMap<String, CanonicalPosition>,
        overlaps: bool,
    ) -> Self {
        Self {
            coord_by_id,
            position_by_id,
            overlaps,
        }
    }

    fn insert_first(&mut self, id: String, coord: i64, position: CanonicalPosition) {
        self.coord_by_id.entry(id.clone()).or_insert(coord);
        self.position_by_id.entry(id).or_insert(position);
    }

    /// Project served dividers onto this enumeration, in place.
    pub(crate) fn apply(&self, compactions: &mut [CompactionRecord]) {
        for compaction in compactions.iter_mut() {
            // throughPosition is authoritative by id: project whenever the
            // anchor row is known, overwriting any filed value.
            if let Some(position) = self.position_by_id.get(&compaction.through_message_id) {
                compaction.through_position = Some(*position);
            }
            // The logical position projects the same way from its own id; an
            // unknown row or absent id serves no position (never stale filed).
            compaction.logical_through_position = compaction
                .logical_through_message_id
                .as_deref()
                .and_then(|logical_id| self.position_by_id.get(logical_id).copied());
            reproject_through_coord(&self.coord_by_id, compaction, self.overlaps);
        }
    }
}

/// The [`CoordProjection`] of one physical-order enumeration of
/// records - the derivation every full-line read has always used.
fn projection_of_records(raw_physical: &[MessageRecord]) -> CoordProjection {
    let coords = effective_coords_of_records(raw_physical);
    let overlaps = raw_physical.iter().enumerate().any(|(idx, r)| {
        let raw_rule = match r.announce_order {
            Some(v) if v > 0 => v,
            _ => idx as i64 + 1,
        };
        coords[idx] != raw_rule
    });
    let mut projection = CoordProjection {
        coord_by_id: HashMap::new(),
        position_by_id: HashMap::new(),
        overlaps,
    };
    for (idx, r) in raw_physical.iter().enumerate() {
        projection.insert_first(
            r.id.clone(),
            coords[idx],
            transcripts::canonical_position_of(
                r.announce_order.filter(|v| *v > 0),
                r.context_anchor.filter(|v| *v > 0),
                coords[idx],
            ),
        );
    }
    projection
}

fn reproject_compactions(raw_physical: &[MessageRecord], compactions: &mut [CompactionRecord]) {
    if compactions.is_empty() {
        return;
    }
    projection_of_records(raw_physical).apply(compactions);
}
fn fill_canonical_positions(
    messages: &mut [UiMessage],
    map: &HashMap<String, (CanonicalPosition, i64)>,
) {
    for m in messages.iter_mut() {
        if let Some((position, coord)) = map.get(&m.id) {
            m.canonical_position = Some(*position);
            // Legacy scalar compatibility: the original effective coord,
            // never the tuple anchor (seed/old-client currency is separate).
            m.canonical_coord = Some(*coord);
        }
    }
}

/// Convert persisted records for a renderer read, applying the presentation
/// cap and keeping the focused message's original text when one was named.
fn records_to_messages(
    records: Vec<MessageRecord>,
    options: &SessionReadOptions,
) -> Vec<UiMessage> {
    match options.content_limit {
        Some(limit) => records
            .into_iter()
            .map(|record| {
                let focused = options.message_around.as_deref() == Some(record.id.as_str())
                    && matches!(record.role.as_str(), "user" | "assistant");
                let content = focused.then(|| record_index_text(&record)).flatten();
                let mut message = record_to_ui_for_display(record, limit);
                if let Some(content) = content {
                    message.content = content;
                }
                message
            })
            .collect(),
        None => records.into_iter().map(record_to_ui).collect(),
    }
}

struct ScopedReadParts {
    coords: HashMap<String, (CanonicalPosition, i64)>,
    records: Vec<MessageRecord>,
    context: Vec<MessageRecord>,
    runs: Vec<HistoryRun>,
    compactions: Vec<CompactionRecord>,
    message_start: Option<i64>,
    message_end: Option<i64>,
    has_more_before: Option<bool>,
    has_more_after: Option<bool>,
    navigation_call: Option<String>,
    canonical: transcripts::scope::HistoryScope,
    order: Option<String>,
    child_facts_planned: bool,
    child_facts_served_positions: Vec<usize>,
    child_facts_omissions: Vec<child_facts::PackedChildOmission>,
    delegation_run_records:
        Option<HashMap<String, transcripts::delegation_runs::DelegationRunRecord>>,
    delegation_runs: bool,
    /// Calls owning a packed child inside the counted page's physical
    /// span — the legacy fold's attach evidence for record-served calls
    /// whose packed children were omitted by layout parentage.
    delegation_packed_attach_calls: std::collections::HashSet<String>,
    /// Cross-page chain titles derived on this read's captured layout
    /// for a bounded MAIN latest page (empty for every other shape).
    chain_titles: HashMap<String, String>,
}

/// Verified run records serving one opted-in MAIN display read: the
/// ready view's records filtered to the calls this page may serve.
/// Absent/stale (or a view with no eligible page call) falls back to
/// the legacy path with no echo; present-but-invalid already failed
/// inside `load_runs`.
pub(crate) fn delegation_runs_for_display_page(
    data_dir: &std::path::Path,
    id: &str,
    layout: &transcripts::TranscriptLayout,
    read_indices: &[usize],
    expected: Option<&transcripts::delegation_runs::SourceVersion>,
) -> Result<Option<HashMap<String, transcripts::delegation_runs::DelegationRunRecord>>> {
    let in_page: std::collections::HashSet<usize> = read_indices.iter().copied().collect();
    let page_calls: std::collections::HashSet<&str> = layout
        .task_calls()
        .iter()
        .filter(|task| in_page.contains(&task.message_index))
        .map(|task| task.call_id.as_str())
        .collect();
    // Load/backfill first: a present-but-invalid head fails closed even
    // when this page happens to carry no Task call. Absent/ready views
    // backfill only this page's preexisting calls (settled ones); stale
    // or an aborted publish falls back to the legacy path. When the
    // caller captured an exact source epoch (`expected`), the fold is
    // gated on it: a source that moved since capture serves legacy for
    // this attempt and the caller's revalidation retries the whole
    // read, never combining this page with newer live facts.
    let wanted: Vec<String> = page_calls.iter().map(|call| (*call).to_string()).collect();
    let ensured = match expected {
        Some(expected) => transcripts::delegation_runs::ensure_runs_expected(
            data_dir, id, layout, &wanted, expected,
        )?,
        None => {
            transcripts::delegation_runs::ensure_preexisting_runs(data_dir, id, layout, &wanted)?
        }
    };
    let view = match ensured {
        Some(view) => view,
        None => return Ok(None),
    };
    let records: HashMap<_, _> = view
        .by_call
        .into_iter()
        .filter(|(call_id, record)| {
            record.eligible
                && page_calls.contains(call_id.as_str())
                && !view.preexisting_calls.contains(call_id)
        })
        .collect();
    Ok((!records.is_empty()).then_some(records))
}

/// The compaction divider in force at the page plus every divider inside it.
/// Mirrors the physical window rule so a scoped page carries the same context.
///
/// The page's last selected row bounds the inside range. A page whose last row
/// is the last row of its scope is the tail: nothing follows it, so its range
/// stays open to the end of the transcript and it carries the checkpoint filed
/// after the newest visible message. An older page keeps the partition it had
/// before -- a checkpoint after its last row belongs to the next page, where it
/// becomes the divider in force.
fn compaction_window_offsets(
    layout: &transcripts::TranscriptLayout,
    selection: &[usize],
    page: &transcripts::scope::ScopedPage,
) -> Vec<u64> {
    let Some(&window_start) = selection.get(page.from) else {
        return Vec::new();
    };
    let Some(window_start) = layout.message_offsets.get(window_start).copied() else {
        return Vec::new();
    };
    let window_last_row = (page.to < selection.len()).then(|| {
        page.to
            .checked_sub(1)
            .and_then(|last| selection.get(last))
            .and_then(|last| layout.message_offsets.get(*last).copied())
            .unwrap_or(window_start)
    });
    transcripts::window_compaction_offsets(layout, window_start, window_last_row)
}

fn scoped_read_parts(
    data_dir: &std::path::Path,
    id: &str,
    layout: &transcripts::TranscriptLayout,
    options: &SessionReadOptions,
    scope: &transcripts::scope::HistoryScope,
    expected: Option<&transcripts::delegation_runs::SourceVersion>,
) -> Result<Option<ScopedReadParts>> {
    use transcripts::scope::{self, HistoryScope, ScopedPage};

    let selection = scope::select(layout, scope);

    // A delegation scope names a chain that exists. An id no Task call answers
    // to is an unavailable chain — `session: null` — which is different from a
    // valid chain whose Task rows exist but have produced no child records
    // yet: that one is an empty page with those Task rows as context.
    if matches!(scope, HistoryScope::Delegation { .. }) && selection.context.is_empty() {
        return Ok(None);
    }
    let limit = options
        .message_limit
        .filter(|limit| *limit > 0)
        .map(|limit| limit.min(1_000) as usize);
    // Canonical ordering is opt-in for bounded scoped reads only. A session
    // with no stored coordinates stays physical even when the caller asks, so
    // legacy rows keep their existing cursors and wire shape.
    let canonical = options.announce_order && limit.is_some() && layout.max_announce() > 0;
    let ranks: &[usize] = if canonical {
        layout.canonical_ranks()
    } else {
        &[]
    };

    // A run opens at its earliest announced child, which need not be the
    // earliest physically appended child once rows are stamped by separate
    // event frames. Keep the physical map intact for the legacy fields and
    // derive a rank map only for canonical reads.
    let mut first_child_ranks: HashMap<String, usize> = HashMap::new();
    if canonical {
        for &index in &selection.selected {
            if let Some(parent) = layout.parent_call_id(index) {
                let slot = first_child_ranks
                    .entry(parent.to_owned())
                    .or_insert(usize::MAX);
                if ranks[index] < *slot {
                    *slot = ranks[index];
                }
            }
        }
        first_child_ranks.retain(|_, rank| *rank != usize::MAX);
    }

    let mut navigation_call = None;
    let mut around_physical = None;
    if let Some(target_id) = options.message_around.as_deref() {
        let Some(position) = transcripts::find_message_position(data_dir, id, layout, target_id)?
        else {
            // A named search target that is not in the transcript is an
            // explicit miss; never silently fall back to the physical tail.
            return Ok(None);
        };
        navigation_call = layout.parent_call_id(position).map(str::to_owned);
        around_physical = Some(match scope {
            HistoryScope::Main => {
                let Some(root) = scope::owning_top_level(layout, position) else {
                    return Ok(None);
                };
                root
            }
            HistoryScope::Delegation { .. } => position,
        });
    }
    let around_rank = canonical
        .then(|| around_physical.map(|index| ranks[index]))
        .flatten();

    // The rank-space page is selected from sorted canonical ranks, then mapped
    // back to physical rows for the file read. Cursor echoes stay in the
    // space named by `order`, so a following page can continue without a skip.
    let (page, selected_physical): (Option<ScopedPage>, Vec<usize>) = if canonical {
        let limit = limit.expect("canonical reads are bounded");
        let mut rank_to_physical = vec![usize::MAX; layout.message_count() + 1];
        let mut selected_ranks: Vec<usize> = selection
            .selected
            .iter()
            .map(|&physical| {
                let rank = ranks[physical];
                rank_to_physical[rank] = physical;
                rank
            })
            .collect();
        selected_ranks.sort_unstable();
        let page = scope::page_ranked(&selected_ranks, options.message_before, limit, around_rank);
        let selected = selected_ranks[page.from..page.to]
            .iter()
            .map(|&rank| rank_to_physical[rank])
            .collect();
        (Some(page), selected)
    } else {
        match limit.map(|limit| {
            scope::page(
                &selection.selected,
                options.message_before,
                Some(limit),
                around_physical,
            )
        }) {
            Some(page) => {
                let selected = selection.selected[page.from..page.to].to_vec();
                (Some(page), selected)
            }
            None => (None, selection.selected.clone()),
        }
    };
    let (message_start, message_end, has_more_before, has_more_after) = match &page {
        Some(page) => (
            Some(page.start as i64),
            Some(page.end as i64),
            Some(page.has_more_before),
            Some(page.has_more_after),
        ),
        None => (None, None, None, None),
    };
    let compaction_offsets = match &page {
        // Canonical pages hold `selected_physical` in rank order, but
        // `canonical_compaction_offsets` reads first()/last() as the physical
        // window edges — hand it a physically ascending copy so the window
        // start never exceeds its end when rank order inverts physical order.
        Some(_) if canonical => {
            let mut physical_asc = selected_physical.clone();
            physical_asc.sort_unstable();
            canonical_compaction_offsets(layout, &physical_asc)
        }
        Some(page) => compaction_window_offsets(layout, &selection.selected, page),
        None => layout.compaction_offsets.clone(),
    };

    // MAIN counting and MAIN returning are separate sets: the page above
    // counts top-level rows only (limit, cursors, compaction edges all stay
    // defined by `selected_physical`), but a bounded MAIN page also returns
    // the child rows physically inside its span, so a historical Task card
    // expands on a cold open. There is NO physical cap on that span (see
    // `main_return_indices`): a pathological session's open payload can be
    // dominated by one Task's children — accepted, because capping would
    // reintroduce missing cold-open children; per-row text stays bounded by
    // `record_to_ui_for_display` under the caller's `contentLimit`.
    // Canonical pages intersect the physical span with the page's rank
    // window `[page.start, page.end)` (rank windows partition rank space, so
    // adjacent pages can never repeat a span child even when their physical
    // spans overlap) and are then ordered by rank over the returned set.
    // Unbounded MAIN reads keep the exact counting set.
    let facts_eligible = options.project_child_facts
        && matches!(scope, HistoryScope::Main)
        && page.is_some()
        && !canonical;
    // Verified run records may serve this page only on the latest
    // bounded MAIN shape: no cursor, no around target (the same
    // eligibility `projectChildFacts` already enforces, plus the
    // latest-row requirement). Absent/stale falls back to the legacy
    // plan below; invalid fails closed inside `load_runs`. Records
    // are matched against the counted page (`selected_physical`) —
    // O(page calls), never the child span.
    let runs_eligible = options.delegation_runs
        && facts_eligible
        && options.message_before.is_none()
        && options.message_around.is_none();
    let run_records = if runs_eligible {
        delegation_runs_for_display_page(data_dir, id, layout, &selected_physical, expected)?
    } else {
        None
    };
    // Legacy attach evidence for record-served calls: the legacy fold
    // attaches `childRunFacts` only to a Task owning a folded child, and
    // its return set is the counted page's physical span. A packed child
    // with a hint inside that span folds (and attaches) on the legacy
    // path; a call whose packed children all lie outside the span folds
    // nothing there. Mirror that set here so record service attaches
    // exactly when legacy would — independent of `contentLimit`, which
    // only caps the folded values, never the presence verdict.
    let delegation_packed_attach_calls: std::collections::HashSet<String> = match (
        &run_records,
        selected_physical.iter().min(),
        selected_physical.iter().max(),
    ) {
        (Some(records), Some(&lo), Some(&hi)) => (lo..=hi)
            .filter_map(|index| {
                let meta = layout.child_ref(index)?;
                // Hint presence is not attach evidence: a backfilled
                // hintless ref folds from its canonical frame and attaches
                // exactly when the legacy fold would. Nested rows never do.
                if meta.nested_parent.is_some() {
                    return None;
                }
                let parent = layout.parent_call_id(index)?;
                records.contains_key(parent).then(|| parent.to_string())
            })
            .collect(),
        _ => std::collections::HashSet::new(),
    };
    // When records cover every Task call on the counted page, the
    // read set is the counted page alone: no span widening, no
    // per-child scan — O(main rows + runs). Partial coverage keeps
    // the widened span below (non-served calls keep their children
    // exactly as the legacy fold serves them); the layout carries
    // no by-call child index to exclude served children from the
    // span without scanning it.
    let runs_cover_page = run_records.as_ref().is_some_and(|records| {
        let counted: std::collections::HashSet<usize> = selected_physical.iter().copied().collect();
        let page_calls: Vec<&str> = layout
            .task_calls()
            .iter()
            .filter(|task| counted.contains(&task.message_index))
            .map(|task| task.call_id.as_str())
            .collect();
        !page_calls.is_empty() && page_calls.iter().all(|call| records.contains_key(*call))
    });
    let return_physical = if runs_cover_page {
        selected_physical.clone()
    } else if matches!(scope, HistoryScope::Main) {
        match &page {
            Some(page) if canonical => scope::main_return_indices_ranked(
                layout,
                &selected_physical,
                ranks,
                page.start,
                page.end,
            ),
            Some(_) => scope::main_return_indices(layout, &selected_physical),
            None => selected_physical.clone(),
        }
    } else {
        selected_physical.clone()
    };

    // Rows are read in physical order (the reader's contract); canonical
    // presentation order is applied after the keep-last dedupe.
    let mut read_indices = return_physical;
    read_indices.sort_unstable();
    // One projected read owns the whole path: the planner names the
    // packed rows whose hints the layout proves, the reader verifies
    // each named frame (SHA-256 + id + hint bind, fail-closed) and
    // omits it without deserializing, and everything else resolves
    // exactly as before. A hint row whose frame fails verification
    // errors — there is no second, materializing pass behind this read.
    // When run records serve, packed children of served calls are
    // omitted directly by layout parentage — no per-child planning,
    // no frame IO — and their facts fold from the records instead.
    let plan = if facts_eligible && !runs_cover_page {
        child_facts::plan_packed_child_facts(layout, &read_indices, options.content_limit)
    } else {
        None
    };
    let mut omit: std::collections::HashSet<usize> = plan
        .as_ref()
        .map(|plan| {
            plan.omissions
                .iter()
                .map(|o| read_indices[o.position])
                .collect()
        })
        .unwrap_or_default();
    if !runs_cover_page {
        if let Some(records) = &run_records {
            for &index in &read_indices {
                if layout.child_ref(index).is_some()
                    && layout
                        .parent_call_id(index)
                        .is_some_and(|parent| records.contains_key(parent))
                {
                    omit.insert(index);
                }
            }
        }
    }
    let projected = transcripts::read_transcript_indices_projected(
        data_dir,
        id,
        layout,
        &read_indices,
        &compaction_offsets,
        &omit,
    )?;
    let mut read = transcripts::TranscriptRead {
        messages: projected.messages,
        compactions: projected.compactions,
    };
    transcripts::snapshots::overlay(data_dir, id, &mut read.messages)?;
    // Duplicate-id repair: an omitted packed id that also occurs as a
    // served row would break keep-last dedupe (the served copy would
    // suppress or be suppressed by a row that was never served), so
    // materialize just those packed rows with a targeted read and drop
    // their omissions. Normal pages (unique ids) never enter this branch.
    let collision_positions: Vec<usize> = {
        let served_ids: std::collections::HashSet<&str> = read
            .messages
            .iter()
            .map(|record| record.id.as_str())
            .collect();
        projected
            .omitted
            .iter()
            .copied()
            .filter(|index| {
                layout.child_ref(*index).is_some_and(|meta| {
                    !meta.id.is_empty() && served_ids.contains(meta.id.as_str())
                })
            })
            .map(|index| {
                read_indices
                    .iter()
                    .position(|candidate| *candidate == index)
                    .expect("omitted index came from the return set")
            })
            .collect()
    };
    if !collision_positions.is_empty() {
        let repair_indices: Vec<usize> = collision_positions
            .iter()
            .map(|&position| read_indices[position])
            .collect();
        let mut repaired = transcripts::read_transcript_indices_with_layout(
            data_dir,
            id,
            layout,
            &repair_indices,
            &[],
        )?;
        transcripts::snapshots::overlay(data_dir, id, &mut repaired.messages)?;
        let omitted_set: std::collections::HashSet<usize> =
            projected.omitted.iter().copied().collect();
        let mut by_position: std::collections::HashMap<usize, MessageRecord> =
            std::collections::HashMap::new();
        let mut served_iter = read.messages.into_iter();
        for (position, &index) in read_indices.iter().enumerate() {
            if !omitted_set.contains(&index) {
                by_position.insert(position, served_iter.next().expect("served row"));
            }
        }
        for (&position, record) in collision_positions.iter().zip(repaired.messages) {
            by_position.insert(position, record);
        }
        let mut merged: Vec<MessageRecord> = Vec::with_capacity(by_position.len());
        for position in 0..read_indices.len() {
            if let Some(record) = by_position.remove(&position) {
                merged.push(record);
            }
        }
        read.messages = merged;
    }
    let omitted_indices: std::collections::HashSet<usize> = projected
        .omitted
        .iter()
        .copied()
        .filter(|index| {
            !collision_positions
                .iter()
                .any(|&position| read_indices[position] == *index)
        })
        .collect();
    let omitted_positions: std::collections::HashSet<usize> = read_indices
        .iter()
        .enumerate()
        .filter(|(_, index)| omitted_indices.contains(index))
        .map(|(position, _)| position)
        .collect();
    let committed_omissions: Vec<child_facts::PackedChildOmission> = plan
        .map(|plan| {
            plan.omissions
                .into_iter()
                .filter(|o| {
                    omitted_positions.contains(&o.position)
                        && run_records
                            .as_ref()
                            .is_none_or(|records| !records.contains_key(&o.parent_call_id))
                })
                .collect()
        })
        .unwrap_or_default();
    let child_facts_planned = !committed_omissions.is_empty();
    // Positions (in the sorted return set) of the rows the reader served,
    // in read order. Dedupe below keeps the first slot per id, so a
    // duplicated id's later copies never claim their own position.
    let served_positions_all: Vec<usize> = (0..read_indices.len())
        .filter(|position| !omitted_positions.contains(position))
        .collect();
    let compactions = match &page {
        Some(_) => {
            let span: Option<(String, String)> = if child_facts_planned || run_records.is_some() {
                let span_id = |position: usize| -> Option<String> {
                    let index = read_indices[position];
                    if let Some(meta) = layout.child_ref(index) {
                        if !meta.id.is_empty() {
                            return Some(meta.id.clone());
                        }
                    }
                    let slot = served_positions_all.iter().position(|&p| p == position)?;
                    read.messages.get(slot).map(|record| record.id.clone())
                };
                let last_pos = read_indices.len().saturating_sub(1);
                match (span_id(0), span_id(last_pos)) {
                    (Some(first), Some(last)) => Some((first, last)),
                    _ => None,
                }
            } else {
                page_span(&read.messages).map(|(first, last)| (first.to_string(), last.to_string()))
            };
            bounded_window_compactions(
                data_dir,
                id,
                layout,
                span.as_ref().map(|(a, b)| (a.as_str(), b.as_str())),
                &read.compactions,
            )?
        }
        // Without a page the scope carries the whole chain, which is the same
        // projection an unbounded read takes.
        None => projected_window_compactions(data_dir, id, &read.compactions)?,
    };
    let mut coords: HashMap<String, (CanonicalPosition, i64)> = HashMap::new();
    for (record, &position) in read.messages.iter().zip(served_positions_all.iter()) {
        let physical = read_indices[position];
        coords.entry(record.id.clone()).or_insert_with(|| {
            (
                layout.canonical_position(physical),
                layout.effective_coord(physical),
            )
        });
    }
    let mut committed_survivor_positions: Vec<usize> = Vec::new();
    let records = if canonical {
        dedupe_and_order_canonical(ranks, read.messages, &read_indices)
    } else {
        // Keep-last dedupe at the first slot, tracking each survivor's
        // return-set position so planned omissions still fold in page
        // order against the rows that remain.
        let mut ordered: Vec<MessageRecord> = Vec::with_capacity(read.messages.len());
        let mut by_id: HashMap<String, usize> = HashMap::new();
        for (record, &position) in read.messages.into_iter().zip(served_positions_all.iter()) {
            match by_id.get(&record.id) {
                Some(&slot) => ordered[slot] = record,
                None => {
                    by_id.insert(record.id.clone(), ordered.len());
                    committed_survivor_positions.push(position);
                    ordered.push(record);
                }
            }
        }
        ordered
    };

    let mut context_indices = selection.context.clone();
    let mut context_calls = selection.context_calls.clone();
    if canonical {
        let mut paired: Vec<(usize, usize, String)> = context_indices
            .into_iter()
            .zip(context_calls)
            .map(|(index, call)| (ranks[index], index, call))
            .collect();
        paired.sort_unstable_by_key(|(rank, physical, _)| (*rank, *physical));
        (context_indices, context_calls) = paired
            .into_iter()
            .map(|(_, physical, call)| (physical, call))
            .unzip();
    }
    let mut context = if context_indices.is_empty() {
        Vec::new()
    } else {
        transcripts::read_transcript_indices_with_layout(
            data_dir,
            id,
            layout,
            &context_indices,
            &[],
        )?
        .messages
    };
    transcripts::snapshots::overlay(data_dir, id, &mut context)?;
    for (record, &physical) in context.iter().zip(context_indices.iter()) {
        coords.entry(record.id.clone()).or_insert_with(|| {
            (
                layout.canonical_position(physical),
                layout.effective_coord(physical),
            )
        });
    }
    let runs = context
        .iter()
        .zip(context_indices.iter())
        .zip(context_calls.iter())
        .map(|((record, index), call_id)| HistoryRun {
            call_id: call_id.clone(),
            task_message_id: record.id.clone(),
            task_index: *index as i64,
            first_child_index: selection
                .first_child
                .get(call_id)
                .map(|first| *first as i64),
            task_rank: canonical.then(|| ranks[*index] as i64),
            first_child_rank: first_child_ranks.get(call_id).map(|rank| *rank as i64),
        })
        .collect();
    // The run path actually served this page only when a served
    // record's Task row survived dedupe among the page rows.
    let delegation_runs_served = run_records.as_ref().is_some_and(|run_records| {
        run_records
            .values()
            .any(|record| records.iter().any(|row| row.id == record.task_message_id))
    });
    // Bounded MAIN latest only: derive cross-page chain titles on
    // this same captured layout and the page's surviving records, so
    // the titles share the page's epoch (and its snapshot overlay)
    // instead of opening a second one after capture. Derivation
    // never fails the read and never triggers layout recovery.
    let chain_titles = if matches!(scope, HistoryScope::Main)
        && limit.is_some()
        && options.message_before.is_none()
        && options.message_around.is_none()
        && !options.announce_order
    {
        chain_titles::derive_page_chain_titles(data_dir, id, layout, &records)
    } else {
        HashMap::new()
    };
    Ok(Some(ScopedReadParts {
        coords,
        records,
        context,
        runs,
        compactions,
        message_start,
        message_end,
        has_more_before,
        has_more_after,
        navigation_call,
        canonical: selection.canonical.clone().unwrap_or_else(|| scope.clone()),
        order: canonical.then(|| "announce".to_owned()),
        child_facts_planned,
        child_facts_served_positions: committed_survivor_positions,
        child_facts_omissions: committed_omissions,
        delegation_run_records: delegation_runs_served.then_some(run_records).flatten(),
        delegation_runs: delegation_runs_served,
        delegation_packed_attach_calls,
        chain_titles,
    }))
}

/// Next announcement coordinate for a session, used by a fresh renderer or
/// agent process to seed its allocator after a restart. The host's append
/// fallback is the authority for writers that never stamp a coordinate.
pub fn announce_seed(db: &Database, session_id: &str) -> Result<i64> {
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Err(anyhow!("session not found"));
    }
    let layout = transcripts::layout::session_layout(db.data_dir(), session_id)?;
    Ok(layout.max_effective_coord().max(0) + 1)
}

/// Load a session through a renderer history scope. The legacy
/// `get_session_with_options` wire shape is untouched; this is only called
/// when the request actually names `historyScope`.
pub fn get_session_scoped(
    db: &Database,
    id: &str,
    options: SessionReadOptions,
    scope: transcripts::scope::HistoryScope,
) -> Result<Option<SessionDetail>> {
    ensure_scoped_delete_recovered(db, id)?;
    let Some(summary) = session_summary(db, id)? else {
        return Ok(None);
    };
    get_session_scoped_captured(db.data_dir(), id, summary, options, scope, None)
}

/// The scoped read over an already-captured summary and data directory,
/// for finishes that run outside the state lock: the summary lookup is
/// the only database work and it already happened under the lock, so
/// this half touches the filesystem only. `expected` gates the
/// delegation-runs fold on the caller's captured source epoch (see
/// `delegation_runs_for_display_page`); `None` is the existing wrapper
/// behaviour.
pub fn get_session_scoped_captured(
    data_dir: &std::path::Path,
    id: &str,
    summary: SessionSummary,
    options: SessionReadOptions,
    scope: transcripts::scope::HistoryScope,
    expected: Option<&transcripts::delegation_runs::SourceVersion>,
) -> Result<Option<SessionDetail>> {
    let Some(parts) = transcripts::layout::with_layout_recovery(data_dir, id, |layout| {
        scoped_read_parts(data_dir, id, layout, &options, &scope, expected)
    })?
    else {
        return Ok(None);
    };
    let mut messages = records_to_messages(parts.records, &options);
    fill_canonical_positions(&mut messages, &parts.coords);
    let mut main_display_projection: Option<String> = None;
    let mut delegation_runs_echo: Option<bool> = None;
    // Per-call composition: the legacy fold runs first, excluding the
    // calls run records will serve, so a mixed page (one settled call
    // served from records, one still-running call folded legacy) folds
    // every unserved call exactly as the non-opted-in read does and no
    // served call is overridden. Records attach afterwards.
    let record_served: std::collections::HashSet<String> = match &parts.delegation_run_records {
        Some(records) if parts.delegation_runs => {
            child_facts::record_served_calls(&messages, records)
        }
        _ => std::collections::HashSet::new(),
    };
    if options.project_child_facts {
        let applied = if parts.child_facts_planned {
            child_facts::apply_child_run_facts_projection_excluding(
                &mut messages,
                Some(&parts.child_facts_served_positions),
                &parts.child_facts_omissions,
                &record_served,
            )
        } else {
            child_facts::apply_child_run_facts_projection_excluding(
                &mut messages,
                None,
                &[],
                &record_served,
            )
        };
        if applied {
            main_display_projection = Some("childRunFacts".to_string());
        }
    }
    if parts.delegation_runs {
        if let Some(records) = &parts.delegation_run_records {
            let served = child_facts::apply_child_run_facts_from_records(
                &mut messages,
                records,
                options.content_limit,
                &parts.delegation_packed_attach_calls,
            );
            if !served.is_empty() {
                delegation_runs_echo = Some(true);
                main_display_projection = Some("childRunFacts".to_string());
            }
        }
    }
    // Bounded MAIN latest page: cross-page chain titles were derived
    // inside `scoped_read_parts` on the captured layout (see
    // `chain_titles`), independent of any child-facts opt-in; here
    // they are a pure map apply. Canonical, around, before-cursored,
    // and announce-order shapes carry an empty map.
    chain_titles::apply_chain_titles(&mut messages, &parts.chain_titles);
    let mut history_context = records_to_messages(parts.context, &options);
    fill_canonical_positions(&mut history_context, &parts.coords);
    let navigation_parent = match parts.navigation_call {
        Some(call_id) => {
            let record = transcripts::layout::with_layout_recovery(data_dir, id, |layout| {
                let Some(task) = layout.last_task_for_call(&call_id) else {
                    return Ok(None);
                };
                Ok(transcripts::read_transcript_indices_with_layout(
                    data_dir,
                    id,
                    layout,
                    &[task.message_index],
                    &[],
                )?
                .messages
                .into_iter()
                .next())
            })?;
            match record {
                Some(mut record) => {
                    transcripts::snapshots::overlay(
                        data_dir,
                        id,
                        std::slice::from_mut(&mut record),
                    )?;
                    Some(
                        records_to_messages(vec![record], &options)
                            .into_iter()
                            .next()
                            .expect("one record yields one message"),
                    )
                }
                None => None,
            }
        }
        None => None,
    };
    Ok(Some(SessionDetail {
        summary,
        messages,
        navigation_parent,
        message_start: parts.message_start,
        message_end: parts.message_end,
        has_more_after: parts.has_more_after,
        has_more_before: parts.has_more_before,
        compaction: parts.compactions.last().cloned(),
        compactions: parts.compactions,
        history_scope: Some(parts.canonical),
        history_context,
        history_runs: parts.runs,
        order: parts.order,
        main_display_projection,
        delegation_runs: delegation_runs_echo,
        delegation_run_history: None,
        compaction_provenance: None,
    }))
}

/// Create an independent session from the source session's current canonical
/// transcript and referenced pasted inputs. Regenerate revisions, turns,
/// artifacts, notifications, other scratch data, and live runtime state are
/// intentionally not copied.
pub enum ForkSessionResult {
    Created(Box<SessionDetail>),
    NotFound,
    Busy,
}

/// Optional bound on the messages a fork hands back with the child it just
/// committed.
///
/// The bound is presentation-only: the child transcript is always published in
/// full, exactly as before. An absent `message_limit` keeps the legacy
/// whole-transcript response, so existing callers of `session.fork` keep their
/// wire shape.
#[derive(Debug, Clone, Default)]
pub struct ForkResponseWindow {
    /// Size of the returned tail page, in child transcript message lines.
    pub message_limit: Option<usize>,
    /// Maximum characters per UI text/value field in the returned page.
    pub content_limit: Option<usize>,
}

/// Whether the session currently owns a running turn.
///
/// A running turn owns its project's instructions, tools, and working
/// directory, so moving or deleting that project is refused while it runs.
/// A fork may copy a completed prefix without touching that live ownership.
pub fn session_has_running_turn(db: &Database, id: &str) -> Result<bool> {
    ensure_scoped_delete_recovered(db, id)?;
    let running: bool = db.conn().query_row(
        "SELECT EXISTS(
            SELECT 1 FROM turns WHERE session_id = ?1 AND status = 'running'
         )",
        params![id],
        |row| row.get(0),
    )?;
    Ok(running)
}

/// Create an independent session from the source transcript, optionally
/// stopping after one message. Message-scoped forks use this to keep later
/// turns out of the child while preserving the same cache/runtime isolation as
/// a full session fork.
///
/// The legacy call shape used by the fork tests: the child is committed and
/// the whole transcript comes back with it. Production always states the
/// answer window it wants, so this wrapper exists only for tests.
#[cfg(test)]
pub fn fork_session_through(
    db: &Database,
    source_id: &str,
    title: Option<&str>,
    through_message_id: Option<&str>,
) -> Result<ForkSessionResult> {
    fork_session_through_with_window(
        db,
        source_id,
        title,
        through_message_id,
        ForkResponseWindow::default(),
    )
}

/// The same fork with an optional bound on the returned messages.
///
/// The child is published identically either way: same prefix, same
/// checkpoint remapping, same copied pasted inputs, same index rows. Only the
/// answer is bounded, so a long source opens its branch on the newest page
/// instead of shipping the whole history through IPC, and older pages stay
/// reachable through the ordinary `session.get` window.
pub fn fork_session_through_with_window(
    db: &Database,
    source_id: &str,
    title: Option<&str>,
    through_message_id: Option<&str>,
    window: ForkResponseWindow,
) -> Result<ForkSessionResult> {
    ensure_scoped_delete_recovered(db, source_id)?;
    // The fork copies the source's configuration from its index row. Reading
    // the whole detail here parsed the transcript a second time only to throw
    // the records away.
    let Some(source) = session_summary(db, source_id)? else {
        return Ok(ForkSessionResult::NotFound);
    };
    let running = session_has_running_turn(db, source_id)?;
    let anchor = through_message_id
        .map(str::trim)
        .filter(|id| !id.is_empty());
    if running && anchor.is_none() {
        return Ok(ForkSessionResult::Busy);
    }
    // One whole-file read serves both halves of the snapshot: the records the
    // fork copies and the checkpoint chain it remaps. A second read of the
    // same file answered the same question twice.
    let preimage = transcripts::read_transcript_with_compactions(db.data_dir(), source_id)?;
    let mut source_records = dedupe_records(preimage.messages);
    transcripts::snapshots::overlay(db.data_dir(), source_id, &mut source_records)?;
    let source_compactions = preimage.compactions;
    if let Some(message_id) = anchor {
        let Some(position) = source_records
            .iter()
            .position(|record| record.id == message_id)
        else {
            return Ok(ForkSessionResult::NotFound);
        };
        if running {
            let record = &source_records[position];
            // An assistant message can be complete while its tool loop is still
            // running. Reject any prefix containing rows owned by a live turn,
            // not merely a streaming anchor. The RPC holds the host state lock
            // across this check and publication, including transcript appends.
            let settled_prefix: bool = db.conn().query_row(
                "SELECT EXISTS (
                    SELECT 1 FROM messages anchor
                    WHERE anchor.session_id = ?1 AND anchor.id = ?2
                    AND NOT EXISTS (
                        SELECT 1 FROM messages m JOIN turns t ON t.id = m.turn_id
                        WHERE m.session_id = ?1 AND t.status = 'running'
                          AND m.seq <= anchor.seq
                    )
                 )",
                params![source_id, message_id],
                |row| row.get(0),
            )?;
            if record.role != "assistant"
                || record.is_error
                || !matches!(
                    record
                        .meta
                        .as_ref()
                        .and_then(|meta| meta.get("status"))
                        .and_then(Value::as_str),
                    None | Some("complete")
                )
                || record
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get("error"))
                    .is_some_and(|error| !error.is_null())
                || !settled_prefix
            {
                return Ok(ForkSessionResult::Busy);
            }
        }
        source_records.truncate(position + 1);
    }
    let (mut records, message_ids, tool_call_ids) = clone_records_for_fork(source_records);
    // Each checkpoint is remapped on its own: a message-scoped fork can cut the
    // anchor of a later checkpoint while the earlier ones stay intact.
    let mut compactions: Vec<CompactionRecord> = source_compactions
        .into_iter()
        .filter_map(|record| clone_compaction_for_fork(record, &message_ids, &tool_call_ids))
        .collect();
    let id = Uuid::new_v4().to_string();
    let files = fork_files::preserve(
        db.data_dir(),
        source_id,
        &id,
        &mut records,
        &mut compactions,
    )?;
    let texts = records.iter().map(record_index_text).collect::<Vec<_>>();
    let now = now_ms();
    let created_at = ms_to_ts(now);
    let requested_title = title.map(str::trim).filter(|value| !value.is_empty());
    let title = requested_title
        .map(|value| value.chars().take(100).collect::<String>())
        .unwrap_or_else(|| format!("{} (branch)", source.title));
    if let Err(error) = transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &id,
        &created_at,
        &records,
        &compactions,
    ) {
        transcripts::remove_session_files(db.data_dir(), &id);
        return Err(error);
    }
    let indexed = (|| -> Result<()> {
        let tx = db.conn().unchecked_transaction()?;
        let inserted = tx
            .prepare_cached(
                "INSERT INTO sessions (
                    id, title, project_id, provider_id, model_id, model_selection_source,
                    agent_id, thinking_level, permission_mode, source, pinned, last_seq,
                    created_at, updated_at
                 )
                 SELECT ?1, ?2, project_id, provider_id, model_id, model_selection_source,
                        agent_id, thinking_level, permission_mode, NULL, 0, ?3, ?4, ?4
                 FROM sessions WHERE id = ?5",
            )?
            .execute(params![id, title, records.len() as i64, now, source_id])?;
        if inserted == 0 {
            return Err(anyhow!("session not found: {source_id}"));
        }
        for (seq, record) in records.iter().enumerate() {
            insert_index_row(&tx, &id, seq as i64, None, record, texts[seq].as_deref())?;
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(error) = indexed {
        transcripts::remove_session_files(db.data_dir(), &id);
        return Err(error);
    }
    files.commit();

    let summary = SessionSummary {
        id,
        title,
        message_count: records.len() as i64,
        project_path: source.project_path,
        model_id: source.model_id,
        provider_id: source.provider_id,
        model_selection_source: source.model_selection_source,
        agent_id: source.agent_id.clone(),
        mode: source.agent_id.clone(),
        thinking_level: source.thinking_level,
        permission_mode: source.permission_mode,
        updated_at: created_at.clone(),
        created_at,
        // A fork is the user's own conversation, not the automation's transcript.
        scheduled_run: false,
        // A new or forked session starts without a worktree (ADR 0329).
        worktree: None,
    };
    // The response is a projection of the rows the child just stored. A caller
    // that asked for a bound gets the newest page of that same set, with the
    // cursors an ordinary `session.get` window reports, so the renderer pages
    // toward the older rows through the transcript it already has.
    let total = records.len();
    let page_start = window
        .message_limit
        .filter(|limit| *limit > 0 && *limit < total)
        .map(|limit| total - limit);
    let bounded = window.message_limit.is_some_and(|limit| limit > 0);
    let fork_coords = first_position_map(&records);
    let mut messages: Vec<UiMessage> = records
        .iter()
        .skip(page_start.unwrap_or(0))
        .cloned()
        .map(|record| match window.content_limit {
            Some(limit) => record_to_ui_for_display(record, limit),
            None => record_to_ui(record),
        })
        .collect();
    fill_canonical_positions(&mut messages, &fork_coords);
    let page_start = page_start.map(|start| start as i64);
    // The fork file keeps whatever legacy copies were remapped onto it, but
    // the response is an effective read: source-less copies never resolve,
    // and sourced originals were already dropped at clone time, so the
    // served chain here is empty by construction (see the fork tests).
    let served_compactions =
        resolve_compactions(&records, Some(&deduped_raw(&records)), &compactions)?;
    Ok(ForkSessionResult::Created(Box::new(SessionDetail {
        summary,
        navigation_parent: None,
        message_start: bounded.then_some(page_start.unwrap_or(0)),
        message_end: bounded.then_some(total as i64),
        has_more_after: bounded.then_some(false),
        has_more_before: bounded.then_some(page_start.is_some_and(|start| start > 0)),
        messages,
        compaction: served_compactions.last().cloned(),
        compactions: served_compactions,
        history_scope: None,
        history_context: Vec::new(),
        history_runs: Vec::new(),
        delegation_runs: None,
        delegation_run_history: None,
        compaction_provenance: None,
        order: None,
        main_display_projection: None,
    })))
}
/// Backwards-compatible configurator.  Omitting the thinking level preserves
/// the current persisted value.
#[allow(dead_code)]
pub fn configure_session(
    db: &Database,
    id: &str,
    agent_id: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
) -> Result<Option<SessionSummary>> {
    configure_session_with_thinking(db, id, agent_id, provider_id, model_id, None, None)
}

#[allow(clippy::too_many_arguments)]
pub fn configure_session_with_thinking(
    db: &Database,
    id: &str,
    agent_id: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    thinking_level: Option<&str>,
    permission_mode: Option<&str>,
) -> Result<Option<SessionSummary>> {
    configure_session_with_selection(
        db,
        id,
        agent_id,
        provider_id,
        model_id,
        thinking_level,
        permission_mode,
        None,
    )
}

/// Configure a session, optionally stamping model-selection provenance.
///
/// `model_selection_source` is tri-state: outer `None` preserves the stored
/// provenance (the historical behavior — configuring a provider/model
/// without naming a source never stamps `user`), `Some(None)` clears it
/// back to automatic, and `Some(Some(source))` records the validated
/// source alongside the new provider/model pair.
#[allow(clippy::too_many_arguments)]
pub fn configure_session_with_selection(
    db: &Database,
    id: &str,
    agent_id: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    thinking_level: Option<&str>,
    permission_mode: Option<&str>,
    model_selection_source: Option<Option<&str>>,
) -> Result<Option<SessionSummary>> {
    ensure_scoped_delete_recovered(db, id)?;
    let agent_id = normalize_mode(Some(agent_id));
    if let Some(level) = thinking_level {
        validate_thinking_level(level)?;
    }
    if let Some(mode) = permission_mode {
        validate_permission_mode(mode)?;
    }
    let (source_mode, source_value): (i64, Option<String>) = match model_selection_source {
        None => (0, None),
        Some(None) => (1, None),
        Some(Some(source)) => {
            validate_model_selection_source(source)?;
            (2, Some(source.to_string()))
        }
    };
    let changed = db
        .conn()
        .prepare_cached(
            "UPDATE sessions
             SET agent_id = ?2, provider_id = COALESCE(?3, provider_id),
                 model_id = COALESCE(?4, model_id),
                 model_selection_source = CASE ?8
                     WHEN 1 THEN NULL
                     WHEN 2 THEN ?9
                     ELSE model_selection_source
                 END,
                 thinking_level = COALESCE(?5, thinking_level),
                 permission_mode = COALESCE(?6, permission_mode), updated_at = ?7
             WHERE id = ?1",
        )?
        .execute(params![
            id,
            agent_id,
            provider_id,
            model_id,
            thinking_level,
            permission_mode,
            now_ms(),
            source_mode,
            source_value,
        ])?;
    if changed == 0 {
        return Ok(None);
    }
    // The caller only consumes the summary the renderer shows; answering with
    // the session detail here would parse the whole transcript to throw it away.
    session_summary(db, id)
}

pub fn delete_session(db: &Database, id: &str) -> Result<bool> {
    let n = db
        .conn()
        .prepare_cached("DELETE FROM sessions WHERE id = ?1")?
        .execute(params![id])?;
    if n > 0 {
        // Here rather than in the RPC handler so every deletion path (UI,
        // failed scheduled-run cleanup) also drops the transcript files.
        // Removal clears the intent first under the session lock with
        // a checked unlink sync, and drops stage blobs only after
        // that barrier lands; retained evidence (sync failure) keeps
        // its journal + stage for recovery instead of being silently
        // forgotten here.
        let evidence_retained = transcripts::remove_session_files(db.data_dir(), id);
        bounded_compaction_memo::invalidate_session(db.data_dir(), id);
        transcripts::delegation_runs::invalidate(db.data_dir(), id);
        // Existence alone is not the barrier: an unlink whose dir
        // sync failed may already be gone from the live namespace yet
        // resurrect after power loss, so the returned retention flag
        // (checked-sync failure) fences exactly like a surviving file.
        let intent_remains = evidence_retained
            || transcripts::scoped_intent::intent_path(db.data_dir(), id)
                .is_some_and(|path| path.exists());
        if intent_remains {
            db.fence_session(id);
            tracing::warn!(
                %id,
                "session deleted with intent evidence retained; recovery will finish the clear"
            );
        } else {
            db.clear_pending_intent(id);
            db.clear_session_fence(id);
        }
    }
    Ok(n > 0)
}

pub fn normalize_session_title(title: &str) -> Result<String> {
    let title = title.trim();
    if title.is_empty() {
        return Err(anyhow!("session title must not be empty"));
    }
    if title.chars().count() > MAX_SESSION_TITLE_CHARS {
        return Err(anyhow!(
            "session title must be at most {MAX_SESSION_TITLE_CHARS} characters"
        ));
    }
    Ok(title.to_string())
}

pub fn rename_session(db: &Database, id: &str, title: &str) -> Result<bool> {
    ensure_scoped_delete_recovered(db, id)?;
    let title = normalize_session_title(title)?;
    let n = db
        .conn()
        .prepare_cached("UPDATE sessions SET title = ?1, title_source = ?2 WHERE id = ?3")?
        .execute(params![title, TITLE_SOURCE_MANUAL, id])?;
    Ok(n > 0)
}

/// Replace a still-untitled session's placeholder with text derived from its
/// first prompt.
///
/// This is the deterministic local fallback that keeps a new session readable
/// without any plugin. It deliberately keeps the `default` title source: the
/// derived text was not chosen by the user, so an installed title plugin may
/// still upgrade it through `set_automatic_session_title`. The write only
/// applies while host-core still sees a recognized placeholder, so a manual
/// rename, a plugin-generated title, or an earlier derivation all win.
pub fn derive_session_title(db: &Database, id: &str, title: &str) -> Result<bool> {
    ensure_scoped_delete_recovered(db, id)?;
    let title = normalize_session_title(title)?;
    let current: Option<(String, String)> = db
        .conn()
        .query_row(
            "SELECT title, title_source FROM sessions
             WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((current_title, title_source)) = current else {
        return Ok(false);
    };
    if title_source != TITLE_SOURCE_DEFAULT || !is_default_title(&current_title) {
        return Ok(false);
    }
    let n = db
        .conn()
        .prepare_cached(
            "UPDATE sessions SET title = ?1
             WHERE id = ?2 AND title = ?3 AND title_source = ?4 AND deleted_at IS NULL",
        )?
        .execute(params![title, id, current_title, TITLE_SOURCE_DEFAULT])?;
    Ok(n > 0)
}

/// Return only the first-turn text needed to name an untouched session.
/// The dedicated plugin API must not become a transcript-reading shortcut.
pub fn auto_title_context(db: &Database, id: &str) -> Result<Option<AutoTitleContext>> {
    ensure_scoped_delete_recovered(db, id)?;
    let row: Option<(String, String, Option<String>, Option<String>)> = db
        .conn()
        .query_row(
            "SELECT title, title_source, provider_id, model_id
             FROM sessions WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((title, title_source, provider_id, model_id)) = row else {
        return Ok(None);
    };
    if title_source != TITLE_SOURCE_DEFAULT {
        return Ok(None);
    }

    let first_user: Option<(i64, Option<String>, String)> = db
        .conn()
        .query_row(
            "SELECT seq, turn_id, text FROM messages
             WHERE session_id = ?1 AND role = 'user' AND text IS NOT NULL
             ORDER BY seq ASC LIMIT 1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((user_seq, turn_id, user_prompt)) = first_user else {
        return Ok(None);
    };
    if user_prompt.trim().is_empty() {
        return Ok(None);
    }
    let assistant_reply: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages
             WHERE session_id = ?1 AND role = 'assistant' AND text IS NOT NULL AND seq > ?2
               AND (?3 IS NULL OR turn_id = ?3)
             ORDER BY seq ASC LIMIT 1",
            params![id, user_seq, turn_id],
            |row| row.get(0),
        )
        .optional()?;
    let user_prompt = truncate_title_context(&user_prompt, 1_000);
    let assistant_reply = assistant_reply
        .map(|reply| truncate_title_context(&reply, 500))
        .filter(|reply| !reply.trim().is_empty());
    Ok(Some(AutoTitleContext {
        session_id: id.to_string(),
        expected_title: title,
        user_prompt,
        assistant_reply,
        model_key: provider_id
            .zip(model_id)
            .map(|(provider, model)| format!("{provider}/{model}")),
    }))
}

fn truncate_title_context(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

/// Apply a plugin-generated title only if the exact default title read by the
/// plugin is still current and no manual or generated title has won the race.
pub fn set_automatic_session_title(
    db: &Database,
    id: &str,
    expected_title: &str,
    title: &str,
) -> Result<bool> {
    ensure_scoped_delete_recovered(db, id)?;
    let title = normalize_session_title(title)?;
    let n = db
        .conn()
        .prepare_cached(
            "UPDATE sessions SET title = ?1, title_source = ?2
             WHERE id = ?3 AND title = ?4 AND title_source = ?5 AND deleted_at IS NULL",
        )?
        .execute(params![
            title,
            TITLE_SOURCE_GENERATED,
            id,
            expected_title,
            TITLE_SOURCE_DEFAULT
        ])?;
    Ok(n > 0)
}

/// Outcome of moving a session to a different project.
pub enum MoveSessionProjectResult {
    Moved(Box<SessionSummary>),
    NotFound,
    Busy,
}

/// Move an idle session to another project.
///
/// Only the session's project association and `updated_at` change: transcript,
/// revisions, artifacts, notifications, scratch data, and runtime state belong
/// to the session rather than the project and stay untouched. A session with a
/// running turn is rejected so a live agent never switches instruction roots
/// mid-turn.
pub fn move_session_project(
    db: &Database,
    id: &str,
    project_path: &str,
) -> Result<MoveSessionProjectResult> {
    ensure_scoped_delete_recovered(db, id)?;
    // Existence and the answer's payload are both one indexed row; a full
    // session read here would parse the transcript twice for a metadata move.
    if session_summary(db, id)?.is_none() {
        return Ok(MoveSessionProjectResult::NotFound);
    }
    if session_has_running_turn(db, id)? {
        return Ok(MoveSessionProjectResult::Busy);
    }
    let project_id = db.ensure_project(project_path, false)?;
    db.conn()
        .prepare_cached("UPDATE sessions SET project_id = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![project_id, now_ms(), id])?;
    let Some(moved) = session_summary(db, id)? else {
        return Ok(MoveSessionProjectResult::NotFound);
    };
    Ok(MoveSessionProjectResult::Moved(Box::new(moved)))
}

/// Per-message records plus their extracted index text, in input order.
fn records_and_texts(messages: &[UiMessage]) -> (Vec<MessageRecord>, Vec<Option<String>>) {
    let mut records = Vec::with_capacity(messages.len());
    let mut texts = Vec::with_capacity(messages.len());
    for message in messages {
        let (record, text) = ui_to_record(message);
        records.push(record);
        texts.push(text);
    }
    (records, texts)
}

pub fn append_message(
    db: &Database,
    session_id: &str,
    message: &UiMessage,
    turn_id: Option<&str>,
) -> Result<()> {
    ensure_scoped_delete_recovered(db, session_id)?;
    model_system::validate(message)?;
    let message = crate::session_collaboration::prepare_append(db, session_id, message, turn_id)?;
    let session_created = ensure_session_for_append(db, session_id)?;
    let (mut record, text) = ui_to_record(&message);
    let had_turn_reference = turn_id.is_some();
    let turn_id = valid_turn_reference(db, session_id, turn_id)?;
    let stale_turn_reference = had_turn_reference && turn_id.is_none();
    // Electron may replay an outbox entry after a host restart. Message ids
    // are globally unique, so an existing row in this session is already the
    // durable result. Provider toolCallIds are not globally unique: a collision
    // with another session is remapped before any transcript write (D444).
    // A steering input reserves its preceding streaming assistant's position;
    // only a terminal assistant snapshot may replace that provisional row.
    if message_indexed(db, session_id, &record.id)? {
        if message.role == "assistant"
            && message.status.as_deref() != Some("streaming")
            && streaming_assistant_indexed(db, session_id, &record.id)?
        {
            let stamped = "UPDATE messages SET text = ?3, is_error = ?4, streaming = 0
                 WHERE session_id = ?1 AND id = ?2";
            if transcripts::update_message(db.data_dir(), session_id, &record)? {
                db.conn().execute(
                    stamped,
                    params![session_id, record.id, text, record.is_error],
                )?;
            } else {
                // The index knows this id but the transcript does not. A device
                // that lost a provisional row's bytes leaves exactly this shape,
                // and the caller is delivering the settled row for it: appending
                // keeps the file the source of truth instead of failing a reply
                // whose only other copy is the checkpoint.
                transcripts::append_message(db.data_dir(), session_id, &session_created, &record)?;
                db.conn().execute(
                    stamped,
                    params![session_id, record.id, text, record.is_error],
                )?;
            }
        } else if let Some(promoted) = response_finality_promotion(db, session_id, &record)? {
            // The one sanctioned duplicate rewrite: the stored row is
            // explicit `non_final`, the replay is the identical terminal row
            // with only `final` promoted (see the helper). File first; a
            // missing transcript row leaves the duplicate a no-op rather
            // than resurrecting the row from the index.
            let stamped = "UPDATE messages SET text = ?3, is_error = ?4, streaming = 0
                 WHERE session_id = ?1 AND id = ?2";
            if transcripts::update_message(db.data_dir(), session_id, &promoted)? {
                db.conn().execute(
                    stamped,
                    params![session_id, promoted.id, text, promoted.is_error],
                )?;
            } else {
                update_delegation_snapshot(db, session_id, &record)?;
                return Ok(());
            }
        } else {
            update_delegation_snapshot(db, session_id, &record)?;
            return Ok(());
        }
    } else {
        if let Some(owner) = message_owner(db, &record.id)? {
            if owner != session_id {
                let original_id = record.id.clone();
                record.id = namespaced_message_id(session_id, &record.id);
                if message_indexed(db, session_id, &record.id)? {
                    update_delegation_snapshot(db, session_id, &record)?;
                    return Ok(());
                }
                // Old hosts wrote JSONL then failed UNIQUE. Replaying that
                // leftover must not append a second remapped line (D444).
                if transcript_contains_id(db, session_id, &original_id)? {
                    return Ok(());
                }
            } else {
                return Ok(());
            }
        }
        let transcript_repaired =
            stale_turn_reference && repair_unindexed_transcript_message(db, session_id, &record)?;
        if !transcript_repaired {
            append_record(
                db,
                session_id,
                &session_created,
                &record,
                text.as_deref(),
                turn_id.as_deref(),
            )?;
        }
    }
    if message.role == "assistant" && message.status.as_deref() == Some("streaming") {
        // Even an empty reservation needs a checkpoint so a crash can settle
        // it as aborted. Later stream checkpoints replace this snapshot.
        let existing = transcripts::read_inflight(db.data_dir(), session_id)?;
        if existing.as_ref().is_none_or(|checkpoint| {
            ts_to_ms(&checkpoint.message.created_at) < ts_to_ms(&record.created_at)
        }) {
            transcripts::write_inflight(
                db.data_dir(),
                session_id,
                &transcripts::InflightRecord {
                    schema: transcripts::INFLIGHT_SCHEMA,
                    session_id: session_id.to_string(),
                    saved_at: ms_to_ts(now_ms()),
                    turn_id: turn_id.clone(),
                    message: record,
                },
            )?;
        }
        return Ok(());
    }
    // The final assistant row supersedes any checkpoint of the same message
    // (D299). A checkpoint for a different id belongs to a newer fragment and
    // stays until its own final row or the turn end settles it.
    if record.role == "assistant" {
        if let Some(inflight) = transcripts::read_inflight(db.data_dir(), session_id)? {
            if inflight.message.id == record.id {
                transcripts::remove_inflight(db.data_dir(), session_id)?;
            }
        }
    }
    Ok(())
}

/// Whether the session's index already carries `message_id`.
fn message_indexed(db: &Database, session_id: &str, message_id: &str) -> Result<bool> {
    let existing: Option<i64> = db
        .conn()
        .prepare_cached("SELECT mid FROM messages WHERE id = ?1 AND session_id = ?2")?
        .query_row(params![message_id, session_id], |row| row.get(0))
        .optional()?;
    Ok(existing.is_some())
}

/// Session that currently owns this globally unique message id, if any.
fn message_owner(db: &Database, message_id: &str) -> Result<Option<String>> {
    let owner: Option<String> = db
        .conn()
        .prepare_cached("SELECT session_id FROM messages WHERE id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?;
    Ok(owner)
}

fn namespaced_message_id(session_id: &str, message_id: &str) -> String {
    format!("{session_id}:{message_id}")
}

/// Whether this session's transcript already holds `message_id`.
///
/// This used to read the whole transcript, which parses every record's block
/// tree to answer a presence question; the transcript store answers it from the
/// id field alone.
fn transcript_contains_id(db: &Database, session_id: &str, message_id: &str) -> Result<bool> {
    transcripts::transcript_contains_id(db.data_dir(), session_id, message_id)
}

fn valid_turn_reference(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
) -> Result<Option<String>> {
    let Some(turn_id) = turn_id else {
        return Ok(None);
    };
    let owner: Option<String> = db
        .conn()
        .prepare_cached("SELECT session_id FROM turns WHERE id = ?1")?
        .query_row(params![turn_id], |row| row.get(0))
        .optional()?;
    if owner.as_deref() == Some(session_id) {
        return Ok(Some(turn_id.to_string()));
    }
    tracing::warn!(
        %session_id,
        %turn_id,
        turn_session_id = owner.as_deref().unwrap_or("(missing)"),
        "omitting invalid turn reference from transcript message"
    );
    Ok(None)
}

/// Reconcile an old outbox replay whose transcript line landed before its
/// SQLite index insert failed. Keep the file as source of truth and restore
/// index sequence from its keep-last, unique-message projection.
fn repair_unindexed_transcript_message(
    db: &Database,
    session_id: &str,
    record: &MessageRecord,
) -> Result<bool> {
    let mut records = dedupe_records(transcripts::read_transcript(db.data_dir(), session_id)?);
    let Some(position) = records.iter().position(|existing| existing.id == record.id) else {
        return Ok(false);
    };
    // The replay record is stale evidence beside a Task row whose
    // settlement may live only in its sidecar entry (pure-discard
    // ownership): rewriting the raw launch through `update_message`
    // writes the caller row and then forgets that entry, losing the
    // settlement. When the stored row already carries an accepted
    // overlay, the transcript line is already correct as it stands —
    // the repair only owes the index reseat below, so skip the
    // `update_message` write (and its forget) entirely and let the
    // rebuild index the effective row. Rows without an overlay keep
    // the replay repair.
    if transcripts::snapshots::snapshot_overlay_changed(
        db.data_dir(),
        session_id,
        &records[position],
    )? {
        // The stored line is already correct as it stands; the index
        // reseat below projects the effective row from the sidecar.
    } else {
        if !transcripts::update_message(db.data_dir(), session_id, record)? {
            return Ok(false);
        }
        records[position] = record.clone();
    }
    rebuild_session_message_index(db, session_id, &records)?;
    tracing::warn!(
        %session_id,
        message_id = %record.id,
        "reconciled transcript message after an unindexed outbox replay"
    );
    Ok(true)
}

fn rebuild_session_message_index(
    db: &Database,
    session_id: &str,
    records: &[MessageRecord],
) -> Result<()> {
    let mut overlaid = records.to_vec();
    transcripts::snapshots::overlay(db.data_dir(), session_id, &mut overlaid)?;
    let records = overlaid.as_slice();
    let existing_turns: std::collections::HashMap<String, String> = {
        let mut stmt = db.conn().prepare_cached(
            "SELECT m.id, m.turn_id, t.session_id
             FROM messages m JOIN turns t ON t.id = m.turn_id
             WHERE m.session_id = ?1 AND m.turn_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let mut turns = std::collections::HashMap::new();
        for row in rows {
            let (message_id, turn_id, turn_session_id) = row?;
            if turn_session_id == session_id {
                turns.insert(message_id, turn_id);
            }
        }
        turns
    };
    let last_seq = i64::try_from(records.len())
        .map_err(|_| anyhow!("transcript has too many messages to index"))?;
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
        .execute(params![session_id])?;
    for (seq, record) in records.iter().enumerate() {
        let seq =
            i64::try_from(seq).map_err(|_| anyhow!("transcript has too many messages to index"))?;
        let text = record_index_text(record);
        insert_index_row(
            &tx,
            session_id,
            seq,
            existing_turns.get(&record.id).map(String::as_str),
            record,
            text.as_deref(),
        )?;
    }
    let changed = tx
        .prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![last_seq, now_ms(), session_id])?;
    if changed == 0 {
        return Err(anyhow!("session not found while rebuilding message index"));
    }
    tx.commit()?;
    Ok(())
}

/// Whether the last copy of `message_id` is a provisional, streaming assistant
/// row.
///
/// The index row mirrors that copy: it is inserted with the row, the append that
/// lands the terminal snapshot re-stamps it, and an index rebuild recomputes it
/// from the transcript. So this is one indexed lookup instead of a backwards walk
/// over the transcript's message lines, 64 lines per window — the shape that cost
/// 46 ms on a 104 MB transcript once the target sat 512 lines from the tail, and
/// a read of every byte of the file when it sat further, twice per turn.
///
/// A NULL row is a message written before the column existed; those still answer
/// from the transcript, which is why an unrebuilt database behaves exactly as it
/// did before the cache. No row at all means the id has no index entry, which
/// agrees with the transcript's own "the id is not in the file" answer.
fn streaming_assistant_indexed(db: &Database, session_id: &str, message_id: &str) -> Result<bool> {
    let indexed: Option<(String, Option<i64>)> = db
        .conn()
        .prepare_cached("SELECT role, streaming FROM messages WHERE id = ?1 AND session_id = ?2")?
        .query_row(params![message_id, session_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    match indexed {
        Some((role, Some(streaming))) => Ok(role == "assistant" && streaming != 0),
        Some((_, None)) => streaming_assistant_in_transcript(db, session_id, message_id),
        None => Ok(false),
    }
}

fn streaming_assistant_in_transcript(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<bool> {
    Ok(indexed_message_record(db, session_id, message_id)?
        .is_some_and(|record| record_is_streaming(&record)))
}

fn indexed_message_record(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<Option<MessageRecord>> {
    indexed_message_record_inner(db, session_id, message_id, false)
}

/// The delegation-snapshot lookup: same backwards scan as
/// [`indexed_message_record`], plus the layout's proven-line shortcut for
/// repeat progress and settlement reads of a long-running Task row.
///
/// A scan that finds the id remembers its physical index on the layout
/// (positions only, bounded, never persisted); extending the layout by
/// even one line drops every proof, and the next lookup re-proves by
/// scan. A later call handed the same unchanged layout snapshot reads
/// that one line directly, then re-verifies it the same way the scan
/// path would: the line must carry the requested id,
/// the live snapshot overlay is applied, and the caller's original
/// `snapshots::accept` decides as before. A wrong or missing line drops
/// the proof and falls back to the scan inside the same call; a boundary
/// failure propagates so `with_layout_recovery` rebuilds once and
/// retries, exactly as for a window read. Non-Task callers use the plain
/// lookup and neither consult nor populate the proof.
fn indexed_message_record_proven(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<Option<MessageRecord>> {
    indexed_message_record_inner(db, session_id, message_id, true)
}

fn indexed_message_record_inner(
    db: &Database,
    session_id: &str,
    message_id: &str,
    proven: bool,
) -> Result<Option<MessageRecord>> {
    transcripts::layout::with_layout_recovery(db.data_dir(), session_id, |layout| {
        if proven {
            if let Some(index) = layout.proven_last_index(message_id) {
                let read = transcripts::read_transcript_indices_with_layout(
                    db.data_dir(),
                    session_id,
                    layout,
                    &[index],
                    &[],
                )?;
                match read.messages.into_iter().next() {
                    Some(mut record) if record.id == message_id => {
                        transcripts::snapshots::overlay(
                            db.data_dir(),
                            session_id,
                            std::slice::from_mut(&mut record),
                        )?;
                        return Ok(Some(record));
                    }
                    _ => layout.forget_proven_last(message_id),
                }
            }
        }
        let mut end = layout.message_count();
        while end > 0 {
            let start = end.saturating_sub(64);
            let window = transcripts::read_transcript_window_with_layout(
                db.data_dir(),
                session_id,
                layout,
                start,
                Some(end - start),
            )?;
            if let Some((position, mut record)) = window
                .messages
                .into_iter()
                .enumerate()
                .rev()
                .find(|(_, record)| record.id == message_id)
            {
                transcripts::snapshots::overlay(
                    db.data_dir(),
                    session_id,
                    std::slice::from_mut(&mut record),
                )?;
                if proven {
                    layout.remember_last_index(message_id, start + position);
                }
                return Ok(Some(record));
            }
            end = start;
        }
        Ok(None)
    })
}

/// The `non_final` → `final` promotion a duplicate assistant replay may
/// perform, and the only duplicate rewrite `append_message` sanctions.
///
/// Returns the promoted record — the STORED record with only
/// `meta.responseFinality` changed to `"final"` — when every gate holds,
/// and `None` (the ordinary duplicate no-op) otherwise:
/// - incoming is an assistant row, terminal (status not `"streaming"`),
///   carrying explicit `final`;
/// - the stored row is an assistant row carrying explicit `non_final`
///   (legacy absent never upgrades, and a second `final` is idempotence,
///   not promotion);
/// - incoming and stored are byte-identical full records once
///   `responseFinality` is stripped from both metas and the stored
///   write-once stamp halves (`announce_order`, `context_anchor`, each
///   positive half independently) are restored onto the incoming copy —
///   the same merge `transcripts::update_message` applies on write.
///   Content, status, and every other metadata key must already match.
///
/// Building the result from the stored record (never the incoming one)
/// makes "only finality changed" true by construction, and the changed
/// meta byte changes the row's prefix digest, so a source checkpoint
/// filed against the `non_final` row goes stale through the ordinary
/// digest comparison. The read-compare-write sequence is serialized by
/// the host state lock the `session.appendMessage` RPC route holds across
/// the call.
fn response_finality_promotion(
    db: &Database,
    session_id: &str,
    incoming: &MessageRecord,
) -> Result<Option<MessageRecord>> {
    fn meta_finality(record: &MessageRecord) -> Option<ResponseFinality> {
        record
            .meta
            .as_ref()
            .and_then(|meta| meta.get("responseFinality"))
            .and_then(|value| serde_json::from_value::<ResponseFinality>(value.clone()).ok())
    }
    fn strip_finality(record: &mut MessageRecord) {
        if let Some(meta) = record.meta.as_mut().and_then(Value::as_object_mut) {
            meta.remove("responseFinality");
            if meta.is_empty() {
                record.meta = None;
            }
        }
    }
    if incoming.role != "assistant" || meta_finality(incoming) != Some(ResponseFinality::Final) {
        return Ok(None);
    }
    if incoming
        .meta
        .as_ref()
        .and_then(|meta| meta.get("status"))
        .and_then(Value::as_str)
        == Some("streaming")
    {
        return Ok(None);
    }
    let Some(stored) = indexed_message_record(db, session_id, &incoming.id)? else {
        return Ok(None);
    };
    if stored.role != "assistant" || meta_finality(&stored) != Some(ResponseFinality::NonFinal) {
        return Ok(None);
    }
    let mut normalized = incoming.clone();
    if let Some(order) = stored.announce_order.filter(|value| *value > 0) {
        normalized.announce_order = Some(order);
    }
    if let Some(anchor) = stored.context_anchor.filter(|value| *value > 0) {
        normalized.context_anchor = Some(anchor);
    }
    let mut stored_stripped = stored.clone();
    strip_finality(&mut normalized);
    strip_finality(&mut stored_stripped);
    if serde_json::to_vec(&normalized)? != serde_json::to_vec(&stored_stripped)? {
        return Ok(None);
    }
    let mut promoted = stored;
    if let Some(meta) = promoted.meta.as_mut().and_then(Value::as_object_mut) {
        meta.insert("responseFinality".into(), json!(ResponseFinality::Final));
    }
    Ok(Some(promoted))
}

/// Task is already a completed tool call while its delegated work is running.
/// Its durable row carries the latest delegation summary: the runtime
/// re-snapshots it once per child turn, and settlement sends the terminal one.
///
/// The accepted snapshot is appended to the session's snapshot sidecar. The
/// transcript line itself is immutable: replacing it in place rewrote the
/// whole JSONL file and invalidated every physical window coordinate derived
/// from it. Readers overlay the newest accepted snapshot, so the visible and
/// model-facing answer is unchanged. Ordering, call/delegation matching, the
/// still-running guard, and the monotonic handoff checkpoint are enforced by
/// [`transcripts::snapshots::accept`].
fn update_delegation_snapshot(
    db: &Database,
    session_id: &str,
    incoming: &MessageRecord,
) -> Result<()> {
    if incoming.role != "tool" || incoming.tool_name.as_deref() != Some("Task") {
        return Ok(());
    }
    let Some(existing) = indexed_message_record_proven(db, session_id, &incoming.id)? else {
        return Ok(());
    };
    transcripts::snapshots::accept(
        db.data_dir(),
        session_id,
        &existing,
        incoming,
        &ms_to_ts(now_ms()),
    )
}
/// Append one canonical record: transcript line first, then the index row.
fn append_record(
    db: &Database,
    session_id: &str,
    session_created: &str,
    record: &MessageRecord,
    text: Option<&str>,
    turn_id: Option<&str>,
) -> Result<()> {
    ensure_scoped_delete_recovered(db, session_id)?;
    // Host fallback for the announcement coordinate: a writer that did not
    // stamp one (a legacy renderer) receives the next coordinate after the
    // stored maximum, so file-append order alone can never move a row behind
    // a row announced earlier. The transcript write below stays the source
    // of truth.
    // This fallback is load-bearing, not merely legacy tolerance. The
    // Electron domain stamps via announceAndEmit and the host-runtime domain
    // stamps at its TurnPersistence exit (seeded from `announce_seed`), so
    // the writers still depending on this issuance are: sidecar system rows
    // (agent-runtime journal, unstamped by design for now), inflight
    // recovery promotions, and legacy repairs. Do not remove it until
    // coordinate issuance moves into Rust and covers those writers.
    // Electron- and host-runtime-domain writers must stamp and never rely
    // on this fallback. Note there is no cross-process mutex when two
    // host-core processes share a data directory: the fallback reads the
    // stored maximum per append, so concurrent unwriters in an unsupported
    // dual-instance deployment can still collide.
    let fallback_storage;
    let record = if record.announce_order.is_none() {
        let layout = transcripts::layout::session_layout(db.data_dir(), session_id)?;
        let mut owned = record.clone();
        // Store in the writers' currency (see `announce_seed`): the next
        // effective coordinate itself. A stamp past every derived coord
        // is identity under the shared derivation, so this row serves
        // exactly one past the old maximum after any reload.
        owned.announce_order = Some(layout.max_effective_coord().max(0) + 1);
        fallback_storage = owned;
        &fallback_storage
    } else {
        record
    };
    // File first: the transcript is the source of truth. A crash before the
    // index commit costs one derived row (self-healed by the next rewrite),
    // never message content.
    transcripts::append_message(db.data_dir(), session_id, session_created, record)?;
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let now = now_ms();
    let seq: Option<i64> = tx
        .prepare_cached(
            "UPDATE sessions SET last_seq = last_seq + 1, updated_at = ?2
             WHERE id = ?1 RETURNING last_seq",
        )?
        .query_row(params![session_id, now], |r| r.get(0))
        .optional()?;
    let Some(seq) = seq else {
        return Err(anyhow!("session not found: {session_id}"));
    };
    insert_index_row(&tx, session_id, seq - 1, turn_id, record, text)?;
    tx.commit()?;
    Ok(())
}

/// Checkpoint the assistant message currently streaming for `session_id`
/// (D299). The checkpoint is a single atomically replaced file beside the
/// transcript, never a transcript line, so a long reply does not bloat the
/// file with one copy per checkpoint. An empty message is not worth keeping;
/// a message whose final row already landed must not be resurrected by a
/// checkpoint that was still in flight when the row was appended.
pub fn save_inflight_message(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    message: &UiMessage,
) -> Result<bool> {
    ensure_scoped_delete_recovered(db, session_id)?;
    session_created_at(db, session_id)?;
    if message.role != "assistant" {
        return Err(anyhow!("in-flight checkpoint must be an assistant message"));
    }
    let has_text = !message.content.trim().is_empty()
        || message
            .thinking
            .as_deref()
            .is_some_and(|thinking| !thinking.trim().is_empty());
    if !has_text {
        return Ok(false);
    }
    if message_indexed(db, session_id, &message.id)?
        && !streaming_assistant_indexed(db, session_id, &message.id)?
    {
        transcripts::remove_inflight(db.data_dir(), session_id)?;
        return Ok(false);
    }
    let (record, _) = ui_to_record(message);
    transcripts::write_inflight(
        db.data_dir(),
        session_id,
        &transcripts::InflightRecord {
            schema: transcripts::INFLIGHT_SCHEMA,
            session_id: session_id.to_string(),
            turn_id: turn_id.map(str::to_string),
            saved_at: ms_to_ts(now_ms()),
            message: record,
        },
    )?;
    Ok(true)
}

/// Settle the session's in-flight checkpoint once its turn can no longer
/// finish on its own (D299, D327). The checkpoint is removed when the final
/// row already landed; otherwise it is promoted into the transcript. A
/// completed turn whose outbox append never arrived is promoted as
/// `complete`; every other leftover is `aborted`. Returns the promoted
/// message so the caller can echo it to the renderer.
pub fn recover_inflight_message(
    db: &Database,
    session_id: &str,
    include_completed: bool,
) -> Result<Option<UiMessage>> {
    ensure_scoped_delete_recovered(db, session_id)?;
    let Some(inflight) = transcripts::read_inflight(db.data_dir(), session_id)? else {
        return Ok(None);
    };
    let session_created = match session_created_at(db, session_id) {
        Ok(created) => created,
        // The session is gone; its checkpoint was an orphan.
        Err(_) => {
            transcripts::remove_inflight(db.data_dir(), session_id)?;
            return Ok(None);
        }
    };
    // The file decides here, not the index. A device that lost a settled row's
    // bytes can leave the index claiming the reply is finished while the
    // transcript still holds the provisional row -- and that provisional row is
    // what makes the checkpoint the durable copy of the reply. An index row whose
    // transcript row is gone counts as provisional too, because the checkpoint is
    // then the only copy left.
    let indexed = message_indexed(db, session_id, &inflight.message.id)?;
    let provisional = streaming_assistant_in_transcript(db, session_id, &inflight.message.id)?
        || (indexed && streaming_assistant_indexed(db, session_id, &inflight.message.id)?);
    if indexed && !provisional {
        transcripts::remove_inflight(db.data_dir(), session_id)?;
        return Ok(None);
    }
    if indexed && provisional {
        // Line the cache up with the file before the promotion below, which asks
        // the index whether this id is still the provisional row.
        db.conn().execute(
            "UPDATE messages SET streaming = 1 WHERE session_id = ?1 AND id = ?2",
            params![session_id, inflight.message.id],
        )?;
    }
    // A leftover checkpoint whose final row never landed is the durable
    // reply. Boot skips `completed` turns so the outbox can still append the
    // finished row first (D327). A later pass with `include_completed`
    // promotes whatever the outbox did not land as `complete`. Mid-stream
    // loss and sidecar-loss recovery stay aborted.
    let turn_status: Option<String> = match inflight.turn_id.as_deref() {
        Some(turn_id) => db
            .conn()
            .prepare_cached("SELECT status FROM turns WHERE id = ?1")?
            .query_row(params![turn_id], |r| r.get(0))
            .optional()?,
        None => None,
    };
    let completed = turn_status.as_deref() == Some("completed");
    if completed && !include_completed {
        return Ok(None);
    }
    transcripts::remove_inflight(db.data_dir(), session_id)?;
    let promoted_status = if completed { "complete" } else { "aborted" };
    let mut record = inflight.message;
    let mut meta = match record.meta.take() {
        Some(Value::Object(map)) => map,
        _ => serde_json::Map::new(),
    };
    meta.insert("status".into(), json!(promoted_status));
    record.meta = Some(Value::Object(meta));
    let text = record_index_text(&record);
    if indexed {
        append_message(
            db,
            session_id,
            &record_to_ui(record.clone()),
            inflight.turn_id.as_deref(),
        )?;
    } else {
        append_record(
            db,
            session_id,
            &session_created,
            &record,
            text.as_deref(),
            inflight.turn_id.as_deref(),
        )?;
    }
    Ok(Some(record_to_ui(record)))
}

/// Boot sweep companion to `Database::boot_maintenance` (D299, D327): every
/// checkpoint left behind by a quit or crash is promoted or discarded before
/// the first client request can read its session. A leftover whose turn
/// already completed is promoted as `complete`.
pub fn recover_inflight_messages(
    db: &Database,
    include_completed: bool,
) -> Result<Vec<(String, UiMessage)>> {
    let mut recovered = Vec::new();
    for session_id in transcripts::list_inflight_sessions(db.data_dir())? {
        match recover_inflight_message(db, &session_id, include_completed) {
            Ok(Some(message)) => recovered.push((session_id, message)),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%session_id, %error, "in-flight reply recovery failed");
            }
        }
    }
    Ok(recovered)
}

/// Test-only filing fixture shared by the sibling test modules: attach the
/// anchored source at the record's own through row (the same snapshot
/// capture a manual anchored plan files against), so fixtures exercise the
/// verified append path instead of the legacy source-less one that new
/// appends now refuse. The capture phrases against the chain validated at
/// capture time, matching sequential filings. Tests that mean to seed a
/// legacy raw record file it through `transcripts::append_compaction`
/// directly instead.
#[cfg(test)]
pub(crate) fn sourced_checkpoint_for_test(
    db: &Database,
    session_id: &str,
    mut record: CompactionRecord,
) -> CompactionRecord {
    let capture = compaction_source_capture(db, session_id).unwrap().unwrap();
    let snapshot =
        compaction_source_finish_at(capture, Some(record.through_message_id.as_str())).unwrap();
    record.source = Some(
        snapshot
            .anchor_source
            .expect("anchor was requested")
            .expect("through row is a usable capture boundary"),
    );
    record
}

pub fn append_compaction(
    db: &Database,
    session_id: &str,
    compaction: &CompactionRecord,
) -> Result<CompactionRecord> {
    // Recovery-gate FIRST, before validation reads, pack migration,
    // and the non-reentrant session lock: a pending publication must
    // forward-recover (or fence) before any checkpoint write, and
    // recovery itself takes that lock, so gating after it would
    // deadlock instead of recovering.
    ensure_scoped_delete_recovered(db, session_id)?;
    if compaction.id.trim().is_empty()
        || compaction.summary.trim().is_empty()
        || compaction.through_message_id.trim().is_empty()
        || compaction.tokens_before < 0
    {
        return Err(anyhow!("invalid compaction record"));
    }
    let session_created = session_created_at(db, session_id)?;
    // A record that carries a source is only valid for the durable line it was
    // captured from. Proof verification and the append below run under the
    // session write lock as one atomic unit: the host state lock alone does
    // not exclude the off-lock scoped-delete publish, which takes the
    // session lock only at file-publish time, so a delete could otherwise
    // land between the proof read and the append and the checkpoint would
    // be filed against a line that no longer stands. The lock guard must
    // be held across the whole function (it is not reentrant, so the
    // append goes through the locked helper). First-use pack migration
    // takes the same (non-reentrant) lock, so it runs before the guard:
    // afterwards the reads below see the current schema and migration
    // inside them is a lock-free no-op.
    // A new checkpoint must carry a source: a source-less candidate is
    // refused with CONFLICT and zero persisted write, whoever produced
    // it — including an identical replay of a raw-filed legacy record.
    // The host never invents a source for it (no time/anchor inference).
    // Revalidated here, inside the session write lock and before any
    // acceptance, so the refusal cannot race a concurrent publish.
    transcripts::child_pack::migrate_if_needed(db.data_dir(), session_id, "")?;
    let _guard = transcripts::child_pack::session_write_lock(db.data_dir(), session_id);
    if compaction.source.is_none() {
        return Err(anyhow!("CONFLICT: checkpoint carries no source"));
    }
    // Stamp authority: host computes through row effective coord from layout
    // (first physical occurrence, matching live dedupe slot) at append.
    let stamp = |anchor_id: &str| -> Option<(i64, CanonicalPosition)> {
        let layout = transcripts::layout::session_layout(db.data_dir(), session_id).ok()?;
        let pos =
            transcripts::find_first_message_position(db.data_dir(), session_id, &layout, anchor_id)
                .ok()
                .flatten()?;
        Some((layout.effective_coord(pos), layout.canonical_position(pos)))
    };
    // Read-only verification over the parent projection when the whole
    // chain and this candidate prove main-only; a legacy candidate or
    // chain takes the full mixed preimage, exactly as before. There is
    // no replay shortcut ahead of verification: `verify_candidate`
    // grants an idempotent replay only when the filed record still
    // resolves (base and proven prefix intact today), so a replay over
    // a quarantined base conflicts instead of returning the old record.
    let (raw_main, main_records, filed_main) = checkpoint_proof::read_main(db, session_id)?;
    let (replay, filed) =
        if checkpoint_proof::needs_full_read(&main_records, &filed_main, Some(compaction)) {
            let TranscriptPreimage {
                records: raw_records,
                compactions: filed,
            } = TranscriptPreimage::read(db, session_id)?;
            // The deduped pre-overlay line, mirroring the read-side raw
            // derivation (`project_compactions`): a proof filed against
            // a still-running Task launch row only matches this slice.
            let deduped = deduped_raw(&raw_records);
            let mut records = dedupe_records(raw_records);
            transcripts::snapshots::overlay(db.data_dir(), session_id, &mut records)?;
            let replay = verify_compaction_source(&records, Some(&deduped), &filed, compaction)?;
            (replay, filed)
        } else {
            let deduped = deduped_raw(&raw_main);
            let replay =
                verify_compaction_source(&main_records, Some(&deduped), &filed_main, compaction)?;
            (replay, filed_main)
        };
    if replay {
        // Idempotent re-append of a still-valid filed record: return it
        // verbatim (coord as filed, incl. None) so the return equals
        // what a later read serves. No write on this path.
        if let Some(existing) = filed.iter().find(|r| r.id == compaction.id) {
            return Ok(existing.clone());
        }
        return Ok(compaction.clone());
    }
    let mut stamped = compaction.clone();
    // Never trust a caller-supplied coord; recompute (single i64, ties possible).
    let (coord, position) = stamp(&compaction.through_message_id).unzip();
    stamped.through_coord = coord;
    stamped.through_position = position;
    // The logical anchor stamps the same way from its own id; absent id
    // (or an unknown row) serves no logical coordinate.
    let (logical_coord, logical_position) = compaction
        .logical_through_message_id
        .as_deref()
        .and_then(stamp)
        .unzip();
    stamped.logical_through_coord = logical_coord;
    stamped.logical_through_position = logical_position;
    // (every record reaching here was proof-verified above, under this
    // same lock; source-less candidates were refused before the stamp).
    // Deterministic test pause after proof verification, still under
    // the session write lock: an off-lock delete publish contends on
    // this same lock, so it cannot land in the proof/append window.
    transcripts::append_compaction_test_hook(session_id);
    transcripts::append_compaction_locked(db.data_dir(), session_id, &session_created, &stamped)
}

/// Check a source-bearing checkpoint against the durable line it names.
///
/// Returns `true` when the same checkpoint id is already filed byte-for-byte
/// identically, which makes the append a no-op rather than a change.
fn verify_compaction_source(
    records: &[MessageRecord],
    raw_records: Option<&[MessageRecord]>,
    compactions: &[CompactionRecord],
    compaction: &CompactionRecord,
) -> Result<bool> {
    checkpoint_proof::verify_candidate(records, raw_records, compactions, compaction)
}

/// One consistent read of the durable session line.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionSourceSnapshot {
    pub messages: Vec<UiMessage>,
    pub compactions: Vec<CompactionRecord>,
    /// The boundary those two were read at. `null` when the session holds no
    /// durable row to anchor a checkpoint to; a caller must refuse rather than
    /// invent one.
    pub source: Option<transcripts::CompactionSource>,
    /// The source at an explicitly requested anchor boundary, present
    /// only when the caller supplied one: the outer `Some` marks
    /// "requested" (the old no-parameter shape serializes without the
    /// key at all), the inner value is the snapshot's capture at that
    /// boundary (`null` when the snapshot holds no usable capture
    /// there). Its `baseCheckpointId` is the tail source's base — the
    /// same snapshot, never an anchor-local re-resolution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_source: Option<Option<transcripts::CompactionSource>>,
}

/// Serve one read of the rows, the checkpoint chain, and the boundary between
/// them, so a runtime can phrase a checkpoint against the line it actually
/// captured instead of re-reading a line that may have moved since.
///
/// The read is split at the coherence boundary. [`compaction_source_capture`]
/// performs only the in-lock work: the existence check and the coherent reads
/// (main projection or the legacy full mixed line, snapshot overlay included)
/// whose rows, chain, and boundary must describe one durable state. It hands
/// back an owned [`CompactionSourceCapture`]; everything after that point —
/// proof/digest resolution, checkpoint reprojection, the UI projection, and
/// (at the RPC boundary) response serialization — is pure work over that
/// owned input in [`compaction_source_finish`], so it can run outside the
/// state lock on a blocking thread without any possibility of racing a
/// concurrent write or delete, and without changing what the same response
/// anchors to: the capture already froze the coherent line.
// Kept as the blocking composition of capture+finish for callers without an
// async runtime (and the test suite's differential baseline); the RPC path
// drives the two halves directly so it can drop the state lock between them.
#[allow(dead_code)]
pub fn compaction_source_snapshot(
    db: &Database,
    session_id: &str,
) -> Result<Option<CompactionSourceSnapshot>> {
    match compaction_source_capture(db, session_id)? {
        Some(capture) => Ok(Some(compaction_source_finish(capture)?)),
        None => Ok(None),
    }
}

/// The owned, coherent input to the pure finish half of a compaction-source
/// read. Carries no reference to the database or the state lock.
///
/// The variant records which resolution slice the capture decided on:
/// `Main` resolves against the live parent rows; `Full` (taken only when
/// [`checkpoint_proof::needs_full_read`] fires for a legacy/unknown proof or
/// an anchor the main slice cannot vouch for) resolves against the full
/// mixed line, on its own records, exactly as the pre-split read did.
// `session_id` is read only by the test gate in `compaction_source_finish`;
// in production builds it is carried for diagnostics and future tracing.
#[allow(dead_code)]
pub(crate) enum CompactionSourceCapture {
    Main {
        session_id: String,
        raw_main: Vec<MessageRecord>,
        main_records: Vec<MessageRecord>,
        filed: Vec<CompactionRecord>,
    },
    Full {
        session_id: String,
        proof_records: Vec<MessageRecord>,
        raw_full: Vec<MessageRecord>,
        main_records: Vec<MessageRecord>,
        filed: Vec<CompactionRecord>,
    },
}

impl CompactionSourceCapture {
    #[cfg(test)]
    fn session_id(&self) -> &str {
        match self {
            Self::Main { session_id, .. } | Self::Full { session_id, .. } => session_id,
        }
    }
}

/// Capture half of a compaction-source read: existence plus the coherent
/// reads, and nothing else. Callers hold the state lock for this call only;
/// the expensive proof, projection, and serialization work happens later in
/// [`compaction_source_finish`] over the owned capture.
pub(crate) fn compaction_source_capture(
    db: &Database,
    session_id: &str,
) -> Result<Option<CompactionSourceCapture>> {
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Ok(None);
    }
    // The snapshot reads the main projection: its messages are the parent
    // rows and its source is a main-only (v1) proof at the last parent row.
    // A chain carrying legacy proofs (or anchors the main slice cannot
    // vouch for) is resolved against the full mixed line instead, and
    // keeps full-line coordinates; either way no legacy checkpoint is
    // dropped for want of child rows nor re-interpreted as main-only.
    let (raw_main, main_records, filed) = checkpoint_proof::read_main(db, session_id)?;
    let needs_full = checkpoint_proof::needs_full_read(&main_records, &filed, None);
    if needs_full {
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let proof_records = preimage.live_records(db, session_id)?;
        // No deduped-raw copy here: the capture runs under the state
        // lock for coherence only. The finish half derives the raw
        // proof slice from the held `raw_full` outside the lock, so
        // the lock is never held across a deep copy of the line.
        Ok(Some(CompactionSourceCapture::Full {
            session_id: session_id.to_owned(),
            proof_records,
            raw_full: preimage.records,
            main_records,
            filed: preimage.compactions,
        }))
    } else {
        Ok(Some(CompactionSourceCapture::Main {
            session_id: session_id.to_owned(),
            raw_main,
            main_records,
            filed,
        }))
    }
}

/// Test-only gate armed at the entry of [`compaction_source_finish`], keyed
/// to one session id so parallel tests using other sessions never consume
/// it. The barrier test arms it, runs a compaction-source read to the gate,
/// proves lock-bound work on the same and other sessions completes while
/// the finish is parked inside the gate (i.e. the state lock is not held),
/// then releases it.
///
/// Every wait is bounded: the gate is a pair of capacity-1 channels
/// (sends never block) whose receives use `recv_timeout`, so if the test
/// future is dropped or panics before releasing, the parked finish
/// proceeds after the timeout at worst instead of hanging a
/// blocking-pool thread forever; the test's own waits are likewise
/// timeouts with assertions, never indefinite.
#[cfg(test)]
pub(crate) struct CompactionFinishGate {
    pub(crate) session_id: String,
    pub(crate) entered_tx: std::sync::Arc<std::sync::mpsc::SyncSender<()>>,
    pub(crate) release_rx: std::sync::Arc<std::sync::Mutex<std::sync::mpsc::Receiver<()>>>,
}

#[cfg(test)]
pub(crate) static COMPACTION_FINISH_GATE: std::sync::Mutex<Option<CompactionFinishGate>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) fn arm_compaction_finish_gate(gate: CompactionFinishGate) {
    *COMPACTION_FINISH_GATE.lock().unwrap() = Some(gate);
}

#[cfg(test)]
const COMPACTION_FINISH_GATE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Finish half of a compaction-source read: pure work over the owned
/// capture — chain proof resolution (digests), checkpoint reprojection,
/// source capture, and the UI projection of the parent rows. No database,
/// no filesystem, no lock: safe to run on a blocking thread after the state
/// lock has been released, with the response still anchored to exactly the
/// coherent line the capture froze.
pub(crate) fn compaction_source_finish(
    capture: CompactionSourceCapture,
) -> Result<CompactionSourceSnapshot> {
    compaction_source_finish_at(capture, None)
}

/// [`compaction_source_finish`] with an optional anchored capture: when
/// `anchor` is supplied, the snapshot additionally carries that
/// boundary's source (or `null`) computed from the same frozen capture
/// — same messages, same validated chain, same tail base — with no
/// second read and no lock taken. Callers that hold no anchor (the old
/// no-parameter shape) pass `None` and the reply carries no anchor key.
pub(crate) fn compaction_source_finish_at(
    capture: CompactionSourceCapture,
    anchor: Option<&str>,
) -> Result<CompactionSourceSnapshot> {
    #[cfg(test)]
    {
        let gate = {
            let mut slot = COMPACTION_FINISH_GATE.lock().unwrap();
            match slot.as_ref() {
                Some(gate) if gate.session_id == capture.session_id() => slot.take(),
                _ => None,
            }
        };
        if let Some(gate) = gate {
            // Bounded waits: sends go to capacity-1 channels (never
            // block); the release receive times out so a dropped/panicked
            // test future can never park this thread forever.
            let _ = gate.entered_tx.send(());
            let _ = gate
                .release_rx
                .lock()
                .unwrap()
                .recv_timeout(COMPACTION_FINISH_GATE_TIMEOUT);
        }
    }
    // Main arm: resolution and capture judge the same parent slice, so
    // they merge into one main-scheme pass (anchors + tail) instead of
    // hashing that slice twice. Full arm: the proof slice (full mixed
    // line) and the capture slice (parent rows) differ, so resolution
    // and capture stay two steps over their own slices, exactly as
    // before.
    let (compactions, coords, main_records, source) = match capture {
        CompactionSourceCapture::Main {
            raw_main,
            main_records,
            filed,
            ..
        } => {
            // Raw derivation (deduped durable rows before overlay)
            // for proofs filed over a still-running Task row. Derived
            // here, outside the state lock the capture ran under,
            // and only when a running row is present: with none, the
            // overlay cannot have changed the live slice, so the
            // merged pass stays single-pass with no second digest
            // walk and no deep copy of the line.
            let raw_main_deduped = bounded_compaction_memo::overlay_may_change_records(&raw_main)
                .then(|| dedupe_records(raw_main.clone()));
            let (mut compactions, source) =
                checkpoint_proof::merged_resolve_and_capture_with_overlay(
                    &main_records,
                    raw_main_deduped.as_deref(),
                    &filed,
                )?;
            reproject_compactions(&raw_main, &mut compactions);
            let coords = first_position_map(&raw_main);
            (compactions, coords, main_records, source)
        }
        CompactionSourceCapture::Full {
            proof_records,
            raw_full,
            main_records,
            filed,
            ..
        } => {
            // Same conditional raw derivation over the held full
            // raw line: derived in this finish half (outside the
            // lock), skipped entirely when no running row means the
            // overlay changed nothing.
            let raw_proof_records = bounded_compaction_memo::overlay_may_change_records(&raw_full)
                .then(|| deduped_raw(&raw_full));
            let mut compactions = checkpoint_proof::resolve_chain_with_overlay(
                &proof_records,
                raw_proof_records.as_deref(),
                &filed,
            )?;
            reproject_compactions(&raw_full, &mut compactions);
            let coords = first_position_map(&raw_full);
            let source = checkpoint_proof::capture_source(&main_records, &compactions)?;
            (compactions, coords, main_records, source)
        }
    };
    // Anchored capture over the same frozen parent slice the snapshot
    // serves, phased with the tail base (`source`'s base is the last
    // validated record's id): an absent or child-row anchor yields
    // `null`, a requested-but-empty line likewise.
    let anchor_source = match anchor {
        None => None,
        Some(anchor_id) => Some(checkpoint_proof::capture_source_at(
            &main_records,
            source
                .as_ref()
                .and_then(|tail| tail.base_checkpoint_id.as_deref()),
            anchor_id,
        )?),
    };
    let mut snap_messages: Vec<UiMessage> = main_records.into_iter().map(record_to_ui).collect();
    fill_canonical_positions(&mut snap_messages, &coords);
    Ok(CompactionSourceSnapshot {
        messages: snap_messages,
        compactions,
        source,
        anchor_source,
    })
}

/// The checkpoint chain a read may project.
///
/// Legacy records keep the anchor-only rule they were written under. A record
/// that carries a source survives only while the durable rows through its
/// anchor still hash to the captured prefix and its base is the checkpoint
/// already in force there. A stale record is dropped instead of shown:
/// projecting it would summarize rows the summary never saw or hide rows it
/// did.
/// Recompute throughCoord against a rewrite's NEW records list (which becomes
/// the new physical order), in the shared effective currency. Used only at
/// rewrite persistence sites; reads reproject instead (see
/// `reproject_compactions`). Missing anchor -> None (anchor fallback).
fn restamp_for_rewrite(
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Vec<CompactionRecord> {
    let coords = effective_coords_of_records(records);
    compactions
        .iter()
        .map(|c| {
            let mut c = c.clone();
            // One anchor stamp for both boundaries: first occurrence in
            // the new physical order, missing anchor -> None.
            let stamp_anchor = |anchor_id: &str| {
                records.iter().position(|r| r.id == anchor_id).map(|idx| {
                    (
                        coords[idx],
                        transcripts::canonical_position_of(
                            records[idx].announce_order.filter(|v| *v > 0),
                            records[idx].context_anchor.filter(|v| *v > 0),
                            coords[idx],
                        ),
                    )
                })
            };
            let (through_coord, through_position) = stamp_anchor(&c.through_message_id).unzip();
            c.through_coord = through_coord;
            c.through_position = through_position;
            let (logical_coord, logical_position) = c
                .logical_through_message_id
                .as_deref()
                .and_then(stamp_anchor)
                .unzip();
            c.logical_through_coord = logical_coord;
            c.logical_through_position = logical_position;
            c
        })
        .collect()
}

/// The checkpoint chain `records` validates, scheme-aware per record:
/// legacy (`sha256:`) sources hash `records` as given (the full mixed
/// line), main-only (`sha256-main-v1:`) sources hash its parent
/// subsequence, and unknown tags never validate. Delegates to
/// [`checkpoint_proof::resolve_chain`]; callers that hold only the main
/// projection must take the full-read fallback first when
/// [`checkpoint_proof::needs_full_read`] fires, so a legacy proof is
/// never judged against parent rows alone.
fn resolve_compactions(
    records: &[MessageRecord],
    raw_records: Option<&[MessageRecord]>,
    compactions: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    checkpoint_proof::resolve_chain_with_overlay(records, raw_records, compactions)
}

/// The deduped raw derivation of a physical line: the rows `live_records`
/// overlays snapshots onto, before overlay. A proof filed against a
/// still-running Task row names these bytes; see
/// [`checkpoint_proof::resolve_chain_with_overlay`].
fn deduped_raw(records: &[MessageRecord]) -> Vec<MessageRecord> {
    dedupe_records(records.to_vec())
}
/// Resolve and coverage-filter a rewrite's checkpoint chain, in that
/// order of decision: coverage retirement runs on the ORIGINAL chain
/// first (see `compactions_surviving_rewrite`), and only the survivors
/// are resolved against the kept rows. Filtering after resolution
/// would lose the poison of a record resolution drops on its own (an
/// anchored undo whose first-kept names a dropped row): the records
/// filed after it embed its tail, so they fall with it even when
/// their own coverage ends before the drop.
fn rewrite_compactions(
    preimage_records: &[MessageRecord],
    kept_records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    let covering = compactions_surviving_rewrite(preimage_records, kept_records, compactions);
    resolve_compactions(
        kept_records,
        Some(&deduped_raw(preimage_records)),
        &covering,
    )
}

/// The checkpoint chain a rewrite that drops rows may keep.
///
/// A checkpoint's payload — its summary and its `retainedTail` — is
/// generated from the durable prefix its anchors name, and later
/// checkpoints embed the active tail, so a dropped row can ride inside
/// a record that names surviving anchors only (an anchored/source-less
/// rebuild filed at a surviving later boundary, its tail carrying the
/// dropped turn). Resolution against the kept rows cannot see that:
/// the proof anchor precedes the drop and the through anchor survives.
///
/// Coverage is therefore decided in the preimage's own order, the last
/// row the record's anchors (physical through, logical through,
/// first-kept and source through) reach. No native field proves a
/// payload *starts* after the dropped range — `firstKept` is the
/// through row for rebuild-family records, and a summary's source is
/// its capture boundary, not its summarised window — so a record whose
/// coverage reaches a dropped row is retired, and every later record
/// with it: each embeds the active tail, so none is provably clean
/// once an earlier one fell. Records whose coverage ends before the
/// first dropped row are provably unaffected and survive untouched.
/// Identity is anchor-based only; payload text is never inspected.
fn compactions_surviving_rewrite(
    preimage_records: &[MessageRecord],
    kept_records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Vec<CompactionRecord> {
    let kept_ids: std::collections::HashSet<&str> = kept_records
        .iter()
        .map(|record| record.id.as_str())
        .collect();
    let first_dropped = preimage_records
        .iter()
        .position(|record| !kept_ids.contains(record.id.as_str()));
    let Some(first_dropped) = first_dropped else {
        return compactions.to_vec();
    };
    let position_of: std::collections::HashMap<&str, usize> = preimage_records
        .iter()
        .enumerate()
        .map(|(index, record)| (record.id.as_str(), index))
        .collect();
    let mut surviving = Vec::with_capacity(compactions.len());
    let mut poisoned = false;
    for record in compactions {
        let coverage_end = [
            Some(record.through_message_id.as_str()),
            record.first_kept_message_id.as_deref(),
            record.logical_through_message_id.as_deref(),
            record
                .source
                .as_ref()
                .map(|source| source.through_message_id.as_str()),
        ]
        .iter()
        .flatten()
        .filter_map(|id| position_of.get(*id))
        .max();
        let affected = coverage_end.is_some_and(|end| *end >= first_dropped);
        if affected {
            poisoned = true;
        }
        if !poisoned {
            surviving.push(record.clone());
        }
    }
    surviving
}

/// The checkpoint chain one read may show.
///
/// Only records the resolver validates are shown: a source-less record
/// never resolves (it is quarantined, and its dependents cascade out
/// with it), and a source-bearing record is shown only while its
/// captured prefix and base still validate. Resolution over a
/// source-less-only chain costs no digest pass (no sourced anchor is
/// ever hashed), so admitting nothing stays cheap. A filed `Some`
/// throughCoord is reprojected into effective currency from its anchor
/// on overlap; missing anchors and `None` serve as filed.
fn project_compactions(
    records: &[MessageRecord],
    raw_physical: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    let mut projected =
        resolve_compactions(records, Some(&deduped_raw(raw_physical)), compactions)?;
    // A record filed before its stamps overlapped the legacy prefix
    // carries a raw-stamp coord; serve it in effective currency, anchored
    // by throughMessageId. Missing anchor / None stay as filed.
    reproject_compactions(raw_physical, &mut projected);
    Ok(projected)
}

/// The same rule for a read that carries the whole chain.
///
/// The chain a source-bearing record has to be checked against is the chain
/// itself, so a read holding all of it takes the one full preimage read the
/// digest needs. A session whose chain is still entirely legacy pays nothing.
/// A bounded page cannot answer from its carried subset and goes through
/// [`bounded_window_compactions`] instead.
fn projected_window_compactions(
    data_dir: &std::path::Path,
    session_id: &str,
    compactions: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    // A chain holding no sourced record resolves to empty by
    // construction (source-less records never resolve, and no sourced
    // dependent can chain past them), so the answer needs no read at
    // all. Every other chain takes the validating full preimage read:
    // serving a carried subset verbatim would re-admit quarantined
    // records and stale sourced ones alike.
    if compactions.iter().all(|record| record.source.is_none()) {
        return Ok(Vec::new());
    }
    let preimage = TranscriptPreimage::read_dir(data_dir, session_id)?;
    let records = preimage.live_records_dir(data_dir, session_id)?;
    project_compactions(&records, &preimage.records, compactions)
}

/// The dividers a bounded page may show.
///
/// A legacy record carries no boundary of its own, so the line it was written
/// on is its only position and the layout has already placed it. A record that
/// carries a source names the rows it covers, and that boundary is its
/// position: the line is written after the capture, so a tail append between the
/// two can leave it below rows the summary never saw, or beyond the older page
/// that ends exactly at the boundary.
///
/// Placement therefore reads the whole durable chain rather than the page. The
/// base a record continues from can be filed outside this page, and an invalid
/// newest record has to expose the valid one it superseded instead of leaving
/// the page with no divider at all: both are chain facts, not page facts. A
/// session whose chain still holds no source pays neither -- its chain is
/// scanned for that marker alone, and the page keeps the selection the layout
/// already made.
fn bounded_window_compactions(
    data_dir: &std::path::Path,
    session_id: &str,
    layout: &transcripts::TranscriptLayout,
    page: Option<(&str, &str)>,
    carried: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    let proven = carried.iter().any(|record| record.source.is_some());
    if !proven
        && !layout.coords_overlap()
        && !transcripts::chain_carries_source(data_dir, session_id, layout)?
    {
        // No sourced record anywhere in the chain: every filed record
        // is source-less and therefore quarantined — the page serves
        // no dividers. (The page's raw message window above is read
        // independently of compactions and is never clipped by this
        // verdict.) Serving the carried lines here would re-admit
        // exactly the records resolution excludes.
        return Ok(Vec::new());
    }
    let Some((first_row, last_row)) = page else {
        return Ok(Vec::new());
    };
    // Eligibility before anything expensive: when either page edge is
    // a packed-child row the parent projection is guaranteed to
    // decline, so skip its read entirely and let the memo serve the
    // oracle answer under its lightweight fingerprint domain (see
    // `bounded_compaction_memo::FingerprintMode`). Pages that pass
    // still pay the full gate inside the fast path.
    let child_edge = bounded_checkpoint::page_edge_is_packed_child(layout, first_row, last_row);
    // Only this slow branch is memoized: a warm reopen of the same page
    // replays the verified dividers instead of re-reading the whole chain.
    // The helper returns the result plus its store gate (no running Task
    // row in the raw chain, so the snapshot overlay cannot have shaped it).
    bounded_compaction_memo::bounded_window_compactions_cached(
        data_dir,
        session_id,
        layout,
        if child_edge {
            bounded_compaction_memo::FingerprintMode::OracleLight
        } else {
            bounded_compaction_memo::FingerprintMode::MainFull
        },
        (first_row, last_row),
        carried,
        || {
            // Fast path: a chain the parent projection can vouch for
            // (every proof main-scheme, anchors parent rows, no
            // duplicate or colliding ids) resolves from that projection
            // alone - no sequential full parse, no packed child bodies.
            // Any doubt declines to the full-line oracle below, which
            // stays the semantic authority for legacy, mixed, unknown,
            // child-anchored, duplicate-id, and torn shapes.
            if !child_edge {
                if let Some(answer) = bounded_checkpoint::bounded_window_compactions_from_main(
                    data_dir, session_id, layout, first_row, last_row, carried,
                ) {
                    return Ok(answer);
                }
            }
            let preimage = TranscriptPreimage::read_dir(data_dir, session_id)?;
            // The chain and the layout must describe the same file: the page was
            // selected at a layout boundary, and the offsets below place that chain back
            // onto it. A length mismatch is the same torn read as a stale offset.
            if preimage.compactions.len() != layout.compaction_offsets.len() {
                return Err(transcripts::layout::invalid_boundary());
            }
            let records = preimage.live_records_dir(data_dir, session_id)?;
            let store_gate =
                !bounded_compaction_memo::overlay_may_change_records(&preimage.records);
            let resolved = resolve_compactions(
                &records,
                Some(&deduped_raw(&preimage.records)),
                &preimage.compactions,
            )?;
            // One selection rule for both bounded paths (see
            // `select_bounded_dividers`): positions here are slots in
            // the full live line. A page row missing from the live
            // projection cannot be placed, so only what the chain still
            // accepts is shown, never a divider this read cannot vouch
            // for.
            let boundary = |id: &str| records.iter().position(|record| record.id == id);
            let (Some(first), Some(last)) = (boundary(first_row), boundary(last_row)) else {
                let mut fallback: Vec<CompactionRecord> = carried
                    .iter()
                    .filter(|record| resolved.iter().any(|valid| valid.id == record.id))
                    .cloned()
                    .collect();
                reproject_compactions(&preimage.records, &mut fallback);
                return Ok((fallback, store_gate));
            };
            let lines_idx = select_bounded_dividers(
                &preimage.compactions,
                &resolved,
                &boundary,
                first,
                last,
                carried,
            )
            .ok_or_else(transcripts::layout::invalid_boundary)?;
            let lines: Vec<u64> = lines_idx
                .iter()
                .map(|&index| layout.compaction_offsets[index])
                .collect();
            let read = transcripts::read_transcript_indices_with_layout(
                data_dir,
                session_id,
                layout,
                &[],
                &lines,
            )?;
            let mut served = read.compactions;
            reproject_compactions(&preimage.records, &mut served);
            Ok((served, store_gate))
        },
    )
}

/// Select the filing-chain indexes a bounded page serves: the
/// validated source divider in force before the page and every
/// validated source divider inside it. Carried source-less records are
/// never selected — they are quarantined, so a page that happens to
/// carry one serves no divider for it.
///
/// The one selection rule for both bounded paths, parameterized only by
/// how a row id maps to a position (`boundary`: the full live line on
/// the slow path, the parent slice on the fast path - the caller proves
/// the two agree for every id either placement can reach). Filing order
/// is line order, so the returned indexes are already in served order.
///
/// `None` exactly where the slow branch has always failed: an accepted
/// record with no filing line, or a carried legacy record the chain
/// does not hold (the layout-boundary error). Repeated `(id,
/// created_at)` filing keys keep the slow branch's first-match
/// semantics - the fast path declines such chains in its own gate, so
/// this helper never has to choose between them.
pub(crate) fn select_bounded_dividers(
    filed: &[CompactionRecord],
    resolved: &[CompactionRecord],
    boundary: &dyn Fn(&str) -> Option<usize>,
    first: usize,
    last: usize,
    carried: &[CompactionRecord],
) -> Option<Vec<usize>> {
    // `resolved` drops stale records, so a resolved position is not a
    // chain position: map each accepted record back to its filing line
    // (the same id + created-at match the legacy loop below uses)
    // before its position is used as a compaction-offset index.
    let resolved_chain: Vec<usize> = filed
        .iter()
        .enumerate()
        .filter(|(_, candidate)| {
            resolved
                .iter()
                .any(|valid| valid.id == candidate.id && valid.created_at == candidate.created_at)
        })
        .map(|(index, _)| index)
        .collect();
    // Placement boundary: a record carrying a distinct logical anchor
    // sits after that row, not after its later physical filing row; the
    // source proof itself stays keyed to the physical boundary. An
    // unknown logical row falls back to the physical boundary's known
    // position.
    let placement_boundary = |record: &CompactionRecord| {
        record
            .logical_through_message_id
            .as_deref()
            .and_then(boundary)
            .or_else(|| boundary(&record.through_message_id))
    };
    // The divider in force is the last accepted record whose boundary
    // precedes the page. A stale newest record is already gone from
    // `resolved`, which is what exposes the valid record it superseded.
    let active = resolved.iter().rposition(|record| {
        record.source.is_some() && placement_boundary(record).is_some_and(|at| at < first)
    });
    // A record whose boundary falls inside the page sits below the row
    // it names.
    let inside: Vec<usize> = resolved
        .iter()
        .enumerate()
        .filter(|(_, record)| {
            record.source.is_some()
                && placement_boundary(record).is_some_and(|at| at >= first && at <= last)
        })
        .map(|(index, _)| index)
        .collect();
    let mut indices: Vec<usize> = Vec::new();
    let _ = carried; // selection is chain-driven; carried lines never admit a divider
    if let Some(active) = active {
        indices.push(resolved_chain[active]);
    }
    indices.extend(inside.iter().map(|index| resolved_chain[*index]));
    indices.sort_unstable();
    indices.dedup();
    Some(indices)
}

/// The first and last durable row a page shows, which bound its dividers.
fn page_span(messages: &[MessageRecord]) -> Option<(&str, &str)> {
    Some((messages.first()?.id.as_str(), messages.last()?.id.as_str()))
}

fn compaction_valid_for_records(compaction: &CompactionRecord, records: &[MessageRecord]) -> bool {
    let Some(through_index) = records
        .iter()
        .position(|record| record.id == compaction.through_message_id)
    else {
        return false;
    };
    compaction.first_kept_message_id.as_ref().is_none_or(|id| {
        records
            .iter()
            .position(|record| &record.id == id)
            .is_some_and(|index| index <= through_index)
    })
}

fn chain_rows_of(records: &[MessageRecord]) -> Vec<transcripts::scoped_intent::ChainRow> {
    records
        .iter()
        .map(transcripts::scoped_intent::ChainRow::of)
        .collect()
}

fn turns_btree(turns: &HashMap<String, String>) -> std::collections::BTreeMap<String, String> {
    turns
        .iter()
        .map(|(id, turn)| (id.clone(), turn.clone()))
        .collect()
}

/// Current `message_revisions` rows of one family with their real DB ids,
/// as plan rows (the ungated internal read; replay and planning never go
/// through the gated `list_message_revisions`).
fn family_plan_rows(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
) -> Result<Vec<transcripts::scoped_intent::FamilyRowPlan>> {
    let conn = db.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT id, revision_index, is_active, message_count, created_at
         FROM message_revisions
         WHERE session_id = ?1 AND root_user_id = ?2
         ORDER BY revision_index ASC",
    )?;
    let rows = stmt.query_map(params![session_id, root_user_id], |row| {
        Ok(transcripts::scoped_intent::FamilyRowPlan {
            id: row.get(0)?,
            root_user_id: root_user_id.to_string(),
            revision_index: row.get(1)?,
            is_active: row.get::<_, i64>(2)? != 0,
            message_count: row.get(3)?,
            created_at_ms: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Apply one planned archived branch to a family's planned rows: a
/// refresh only updates the count; a mint appends the next row. Minted
/// row ids are generated **once, here at plan time**, and carried in
/// the journal, so replay reuses the identical id on every retry
/// (never a fresh random per attempt). `mint_active` mirrors the
/// baseline writers: an activation's live-branch mint became the
/// active row (`save_message_revision(..., true)`), a truncate's
/// discarded-branch mint stayed inactive (`save_message_revision(..., false)`).
fn apply_archived_to_family(
    rows: &mut Vec<transcripts::scoped_intent::FamilyRowPlan>,
    branch: &transcripts::scoped_intent::ArchivedBranch,
    mint_active: bool,
) {
    use transcripts::scoped_intent::{ArchiveMode, FamilyRowPlan};
    match branch.mode {
        ArchiveMode::Refresh => {
            if let Some(row) = rows
                .iter_mut()
                .find(|row| row.revision_index == branch.revision_index)
            {
                row.message_count = branch.messages.len() as i64;
            }
        }
        ArchiveMode::Mint => {
            if !rows
                .iter()
                .any(|row| row.revision_index == branch.revision_index)
            {
                if mint_active {
                    for row in rows.iter_mut() {
                        row.is_active = false;
                    }
                }
                rows.push(FamilyRowPlan {
                    id: Uuid::new_v4().to_string(),
                    root_user_id: branch.root_user_id.clone(),
                    revision_index: branch.revision_index,
                    is_active: mint_active,
                    message_count: branch.messages.len() as i64,
                    created_at_ms: crate::db::ts_to_ms(&branch.created_at),
                });
            }
        }
    }
}

/// One family's planned before/after rows for a publication commit.
struct PlannedFamily {
    root: String,
    pre: Vec<transcripts::scoped_intent::FamilyRowPlan>,
    post: Vec<transcripts::scoped_intent::FamilyRowPlan>,
}

fn family_tuples(rows: &[transcripts::scoped_intent::FamilyRowPlan]) -> Vec<(i64, bool, i64, i64)> {
    rows.iter()
        .map(|row| {
            (
                row.revision_index,
                row.is_active,
                row.message_count,
                row.created_at_ms,
            )
        })
        .collect()
}

/// Owning-turn snapshot of the stored index rows (id -> turn), the
/// baseline reseat merge source.
fn db_turn_snapshot(
    conn: &crate::db::Connection,
    session_id: &str,
) -> Result<HashMap<String, String>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, turn_id FROM messages
         WHERE session_id = ?1 AND turn_id IS NOT NULL",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out: HashMap<String, String> = HashMap::new();
    for row in rows {
        let (id, turn_id) = row?;
        out.insert(id, turn_id);
    }
    Ok(out)
}

/// Merge stored-index turn ownership with archived-payload turns the
/// way the baseline reseats did (a live row's own turn is never
/// overridden; payload turns only fill gaps) and freeze the result as
/// the plan's sorted turn map. Ids with no known owner stay absent —
/// unknown ownership remains unknown, exactly as baseline.
fn publication_turn_map(
    db_turns: &HashMap<String, String>,
    payload_turns: &HashMap<String, String>,
    needed: &std::collections::HashSet<String>,
) -> Vec<(String, String)> {
    let mut merged: HashMap<String, String> = payload_turns.clone();
    for (id, turn) in db_turns {
        merged.insert(id.clone(), turn.clone());
    }
    // Scope the journaled map to the post-publication record ids:
    // a whole-session map would inflate the bounded journal (and can
    // reject a tiny truncate) with ownership the replay never needs.
    // Replay still merges the current DB snapshot in-transaction for
    // suffix preservation; only the durable plan is scoped.
    merged.retain(|id, _| needed.contains(id));
    let mut entries: Vec<(String, String)> = merged.into_iter().collect();
    entries.sort();
    entries
}

/// One archived-branch plan entry from a live branch: refresh the
/// stamped (else active) existing variant, or mint the next index
/// when the family has none. Mirrors `archive_live_branch`'s target
/// choice without writing anything.
fn plan_archive_live_branch(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    live: &[UiMessage],
    start: usize,
) -> Result<Option<transcripts::scoped_intent::ArchivedBranch>> {
    let branch = &live[start..];
    if branch.is_empty() {
        return Ok(None);
    }
    let existing = family_plan_rows(db, session_id, root_user_id)?;
    let stamped = live[start].active_revision.unwrap_or(0);
    let target = if stamped > 0 {
        existing
            .iter()
            .find(|revision| revision.revision_index == stamped)
    } else {
        existing.iter().find(|revision| revision.is_active)
    };
    let (records, _) = records_and_texts(branch);
    let turns = owning_turns_for(db, session_id, branch)?;
    Ok(Some(match target {
        Some(row) => transcripts::scoped_intent::ArchivedBranch {
            root_user_id: root_user_id.to_string(),
            revision_index: row.revision_index,
            created_at: ms_to_ts(row.created_at_ms),
            mode: transcripts::scoped_intent::ArchiveMode::Refresh,
            messages: records,
            turns: turns_btree(&turns),
            stage: None,
        },
        None => {
            let next_index = existing
                .iter()
                .map(|revision| revision.revision_index)
                .max()
                .unwrap_or(0)
                + 1;
            transcripts::scoped_intent::ArchivedBranch {
                root_user_id: root_user_id.to_string(),
                revision_index: next_index,
                created_at: ms_to_ts(now_ms()),
                mode: transcripts::scoped_intent::ArchiveMode::Mint,
                messages: records,
                turns: turns_btree(&turns),
                stage: None,
            }
        }
    }))
}

/// Plan (never write) the archive of every family `kept` drops,
/// exactly as `archive_dropped_live_branches` would store them.
fn plan_archive_dropped_live_branches(
    db: &Database,
    session_id: &str,
    before: &[UiMessage],
    kept: &[UiMessage],
    already_stored: &[String],
) -> Result<Vec<transcripts::scoped_intent::ArchivedBranch>> {
    let mut plans = Vec::new();
    for root in dropped_revision_roots(db, session_id, kept, already_stored)? {
        if let Some(start) = live_branch_start(before, &root) {
            if let Some(plan) = plan_archive_live_branch(db, session_id, &root, before, start)? {
                plans.push(plan);
            }
        }
    }
    Ok(plans)
}

/// Append one verified staged/planned archived branch to the
/// revisions file (the post-publication effect), exactly once: a
/// retry whose latest matching line already carries this record
/// writes nothing, so the file never grows on replay. Staged
/// branches append their verified segment bytes verbatim; inline
/// branches append the record rebuilt from the plan.
fn append_staged_branch(
    db: &Database,
    session_id: &str,
    branch: &transcripts::scoped_intent::StagedBranch,
) -> Result<()> {
    transcripts::append_revision_record_once(
        db.data_dir(),
        session_id,
        &branch.record,
        branch.staged.then_some(branch.line.as_slice()),
    )
}

/// Checked-synced durability for post-publication archive appends:
/// the plain append helper only flushes file data (`sync_data`), so
/// the revisions directory is synced checked (where supported)
/// before the FULL database commit may land and the journal unlink.
/// A failure surfaces with the journal retained; replay re-appends
/// idempotently.
fn sync_revision_appends(db: &Database, session_id: &str) -> Result<()> {
    let path = transcripts::revisions_path(db.data_dir(), session_id)?;
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if transcripts::child_pack::dir_sync_checked_supported() {
        transcripts::child_pack::fsync_dir_checked(parent).map_err(|error| {
            anyhow!(
                "archive append sync failed for session {session_id}; \
                 publication intent retained: {error}"
            )
        })?;
    } else {
        transcripts::child_pack::fsync_dir(parent);
    }
    Ok(())
}

/// Post-publication family rows for an activation: every existing row
/// preserved (id, count, created stamp), `is_active` flipped to the
/// target — plus a minted row when the live branch was itself a
/// not-yet-indexed variant the plan archives (active, exactly as
/// `save_message_revision(..., true)` left it, then the flip below
/// re-points activity at the activated target).
fn planned_family_rows_activation(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    archived: &[transcripts::scoped_intent::ArchivedBranch],
) -> Result<Vec<transcripts::scoped_intent::FamilyRowPlan>> {
    let mut rows = family_plan_rows(db, session_id, root_user_id)?;
    for branch in archived {
        if branch.root_user_id != root_user_id {
            continue;
        }
        apply_archived_to_family(&mut rows, branch, true);
    }
    for row in rows.iter_mut() {
        row.is_active = row.revision_index == revision_index;
    }
    rows.sort_by_key(|row| row.revision_index);
    Ok(rows)
}

/// Post-publication family rows for a truncate archive: the existing
/// rows with a refreshed count updated or a minted (inactive) row
/// appended, exactly as the baseline archive left them.
fn planned_family_rows_truncate(
    pre_rows: &[transcripts::scoped_intent::FamilyRowPlan],
    branch: &transcripts::scoped_intent::ArchivedBranch,
) -> Vec<transcripts::scoped_intent::FamilyRowPlan> {
    let mut rows = pre_rows.to_vec();
    apply_archived_to_family(&mut rows, branch, false);
    rows.sort_by_key(|row| row.revision_index);
    rows
}

/// Build the durable publication payload: content chains (full
/// record serializations) and compaction chains for both sides,
/// plus the id digests the delete algebra also carries. `pre_records`
/// are the effective pre records (deduped, snapshot-overlaid); the
/// post records are the exact records the guarded publish writes.
#[allow(clippy::too_many_arguments)]
fn publication_payload(
    pre_stamp: Option<&transcripts::TranscriptSourceStamp>,
    pre_records: &[MessageRecord],
    pre_compactions: &[CompactionRecord],
    post_records: &[MessageRecord],
    post_compactions: &[CompactionRecord],
    mut plan: transcripts::scoped_intent::PublicationPlan,
) -> transcripts::scoped_intent::Payload {
    let pre_rows = chain_rows_of(pre_records);
    let post_rows = chain_rows_of(post_records);
    plan.pre_chain = transcripts::scoped_intent::chain_digest_hex(&pre_rows);
    plan.post_chain = transcripts::scoped_intent::chain_digest_hex(&post_rows);
    plan.pre_compactions_chain =
        transcripts::scoped_intent::compaction_chain_digest_hex(pre_compactions);
    plan.post_compactions_chain =
        transcripts::scoped_intent::compaction_chain_digest_hex(post_compactions);
    plan.pre_ids_digest = hex::encode(transcripts::scoped_intent::seq_digest(
        &pre_rows
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>(),
    ));
    plan.post_ids_digest = hex::encode(transcripts::scoped_intent::seq_digest(
        &post_rows
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>(),
    ));
    transcripts::scoped_intent::Payload::publication(
        pre_stamp.map(|stamp| stamp.encode()).unwrap_or_default(),
        &pre_rows,
        &post_rows,
        plan,
    )
}

/// The unified publication publish+commit for revision activation
/// and truncation: durable intent (inside the guarded funnel's
/// write lock) -> rename -> post-publication archive appends +
/// checked directory sync -> one FULL database transaction
/// (family replacement with the plan's stable row ids, deferred
/// abort, suffix-or-full reseat from the plan turn map) -> the
/// post-commit crash seam. The caller clears the intent only after
/// this returns Ok (`finish_scoped_intent_logging`); any failure
/// before the commit leaves the journal for forward replay, and a
/// pre-publication failure (e.g. the swap) leaves no archive or
/// abort effect at all.
#[allow(clippy::too_many_arguments)]
fn publish_and_commit_publication(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    live: &[UiMessage],
    combined: &[UiMessage],
    turn_map: &HashMap<String, String>,
    families: &[PlannedFamily],
    mut plan: transcripts::scoped_intent::PublicationPlan,
) -> Result<RewritePlantInfo> {
    let session_created = session_created_at(db, session_id)?;
    crate::session_collaboration::validate_replacement(combined, &preimage.records)?;
    let (records, texts) = records_and_texts(combined);
    let compactions = restamp_for_rewrite(
        &records,
        &rewrite_compactions(&preimage.records, &records, &preimage.compactions)?,
    );
    // Chain basis: the effective sequences reads present. Pre is the
    // deduped + snapshot-overlaid live projection; post is the exact
    // record set about to be written (the funnel folds any accepted
    // snapshot into a still-launch row of this same set, and replay
    // recomputes from the published file's own effective read, so
    // both sides meet on the published records).
    let pre_records = preimage.live_records(db, session_id)?;
    let pre_stamp = transcripts::transcript_source_stamp(db.data_dir(), session_id);
    // Hold the session write lock across staging -> journal write:
    // the stage blob is durable before the journal naming it
    // exists, and the lock makes that window exclusive against
    // stage-blob reclaim (which takes the same lock, try-only) —
    // a staged blob can never be reclaimed as an orphan before
    // its journal lands. The funnel runs pre-held under the same
    // guard and the guard drops right after publication.
    let stage_guard = transcripts::child_pack::session_write_lock(db.data_dir(), session_id);
    // Oversize branch payloads ride in the durable content-addressed
    // stage blob, staged and synced BEFORE any pending ownership or
    // journal write: a staging failure (including a checked-sync
    // failure) refuses here with the session fully usable in its old
    // state, and the journal keeps its byte bound without any new
    // size refusal for histories that worked before journaling.
    transcripts::scoped_intent::stage_publication_plan(
        db.data_dir(),
        session_id,
        &mut plan,
        false,
    )?;
    let staged_file = plan.stage_file.clone();
    let payload = publication_payload(
        pre_stamp.as_ref(),
        &pre_records,
        &preimage.compactions,
        &records,
        &compactions,
        plan,
    );
    // The exact journal bounds are validated BEFORE pending
    // ownership is taken: a refusal here (or at staging above) must
    // leave no mark behind for a journal that was never written, or
    // the session would stay gated on evidence no file backs.
    if let Err(error) = transcripts::scoped_intent::check_intent_bounds(session_id, &payload) {
        if let Some(stage_file) = &staged_file {
            transcripts::scoped_intent::remove_stage_file(db.data_dir(), session_id, stage_file);
        }
        return Err(error);
    }
    // Verify this operation owns the pending-evidence slot BEFORE
    // anything publishes: a foreign/poisoned slot (`NotOwned`) refuses
    // here, pre-publish, so no foreign evidence is ever archived or
    // aborted against, and no post-publish `expect` can panic.
    let ownership = db.mark_pending_intent_evidence(session_id, &payload);
    let evidence = match &ownership {
        crate::db::PendingMarkOwnership::NewEntry(loaded)
        | crate::db::PendingMarkOwnership::EmptySlot(loaded) => loaded.clone(),
        crate::db::PendingMarkOwnership::NotOwned => {
            return Err(anyhow!(
                "pending intent evidence for session {session_id} is already owned by another operation; publication refused before publish"
            ));
        }
    };
    let post_stamp = match transcripts::write_transcript_with_compactions_intent_preheld(
        db.data_dir(),
        session_id,
        &session_created,
        &records,
        &compactions,
        payload,
        &stage_guard,
    ) {
        Ok(stamp) => stamp,
        Err(error) => {
            // Roll the owned mark (and our stage blob) back only
            // when provably nothing published: no durable intent
            // file landed. Any other outcome keeps mark, journal,
            // and stage for forward replay; foreign marks are
            // never touched (`undo_pending_intent_mark` no-ops
            // unless the slot still holds exactly our install).
            let intent_present = transcripts::scoped_intent::load_intent(db.data_dir(), session_id)
                .map(|loaded| loaded.is_some())
                .unwrap_or(true);
            if !intent_present {
                db.undo_pending_intent_mark(session_id, &ownership);
                if let Some(stage_file) = &staged_file {
                    transcripts::scoped_intent::remove_stage_file(
                        db.data_dir(),
                        session_id,
                        stage_file,
                    );
                }
            }
            return Err(error);
        }
    };
    drop(stage_guard);
    // Post-publication archive appends + checked sync, before the
    // database commit: a failure here surfaces with the journal
    // retained, and replay re-appends byte-identically. The rename
    // has landed, so a last-record-wins refresh can no longer leak
    // into the old served state; the standing gate keeps every read
    // off the session until the commit (or replay) catches up.
    // The owned evidence verified before publish drives the archive
    // appends and the deferred abort below — never a re-read slot that
    // another operation could have replaced. If the slot no longer
    // holds exactly our evidence, refuse with the journal retained
    // for replay instead of acting on foreign evidence.
    if db.pending_intent_evidence(session_id).as_ref() != Some(&evidence) {
        return Err(anyhow!(
            "pending intent evidence for session {session_id} changed during publication; publication intent retained for replay"
        ));
    }
    if let Some(plan) = &evidence.plan {
        let staged = transcripts::scoped_intent::load_staged_plan(db.data_dir(), session_id, plan)?;
        for branch in &staged.branches {
            append_staged_branch(db, session_id, branch)?;
        }
    }
    sync_revision_appends(db, session_id)?;
    let conn = db.conn();
    let tx = ImmediateGuard::begin_full_sync(conn)?;
    for family in families {
        if family_tuples(&family.pre) == family_tuples(&family.post)
            && family
                .post
                .iter()
                .zip(family.pre.iter())
                .all(|(post, pre)| post.id == pre.id)
        {
            continue;
        }
        tx.prepare_cached(
            "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
        )?
        .execute(params![session_id, family.root])?;
        let mut insert = tx.prepare_cached(
            "INSERT INTO message_revisions (
                id, session_id, root_user_id, revision_index, is_active, message_count, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for row in &family.post {
            insert.execute(params![
                row.id,
                session_id,
                family.root,
                row.revision_index,
                if row.is_active { 1 } else { 0 },
                row.message_count,
                row.created_at_ms
            ])?;
        }
    }
    // The deferred truncate abort lands with the publication commit,
    // never before it (replicating `end_turn_settling`'s aborted half
    // for a still-running turn).
    if let Some(turn_id) = &plan_abort_turn(&evidence) {
        tx.prepare_cached(
            "UPDATE turns SET status = 'aborted', error_code = 'TURN_ABORTED',
                ended_at = ?2
             WHERE id = ?1 AND status = 'running'",
        )?
        .execute(params![turn_id, now_ms()])?;
    }
    let suffix_start =
        revision_suffix_reseat_start(&tx, session_id, live, combined, &records, &texts);
    match suffix_start {
        Some(start) => {
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND seq >= ?2")?
                .execute(params![session_id, start as i64])?;
            for (seq, record) in records.iter().enumerate().skip(start) {
                insert_index_row(
                    &tx,
                    session_id,
                    seq as i64,
                    turn_map.get(&record.id).map(String::as_str),
                    record,
                    texts[seq].as_deref(),
                )?;
            }
        }
        None => {
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
                .execute(params![session_id])?;
            for (seq, record) in records.iter().enumerate() {
                insert_index_row(
                    &tx,
                    session_id,
                    seq as i64,
                    turn_map.get(&record.id).map(String::as_str),
                    record,
                    texts[seq].as_deref(),
                )?;
            }
        }
    }
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![records.len() as i64, now_ms(), session_id])?;
    let in_tx = Database::cert_counters_on(&tx);
    let settled = tx.commit()?;
    let token = settle_cert_token(in_tx, settled);
    // The commit landed: a death here is post-commit, and replay
    // certifies the committed side (archive appends already made are
    // re-appended byte-identically, which is harmless).
    post_commit_crash_test_hook(session_id);
    Ok((post_stamp, token))
}

fn plan_abort_turn(evidence: &transcripts::scoped_intent::Loaded) -> Option<String> {
    evidence
        .plan
        .as_ref()
        .and_then(|plan| plan.abort_turn_id.clone())
}

/// Store in full every regenerate family this rewrite is about to drop.
///
/// A branch that is still live is referenced rather than copied, so its
/// reference line only resolves while its root is in the transcript. A rewrite
/// that removes the root — deleting the turn that owns the family, a regenerate
/// or edit that cuts a later family away, a revision switch that restores a
/// prefix from before it — would otherwise leave the file naming a suffix that
/// no longer exists. Every dropped family is written out first, from `before`,
/// exactly as a revision switch writes the branch it pages away from.
///
/// A rewrite that only shortens a live branch is left alone: the reference then
/// describes the transcript as the user just made it, which is the same
/// authority the durable transcript has everywhere else.
///
/// `already_stored` names families the caller has just written itself, so the
/// payload is not written twice.
fn archive_dropped_live_branches(
    db: &Database,
    session_id: &str,
    before: &[UiMessage],
    kept: &[UiMessage],
    already_stored: &[String],
) -> Result<()> {
    for root in dropped_revision_roots(db, session_id, kept, already_stored)? {
        archive_live_branch(db, session_id, &root, before)?;
    }
    Ok(())
}

/// The families indexed for this session whose root `kept` no longer holds: the
/// branches a rewrite from the current transcript would strand. Index rows only,
/// so a rewrite that drops nothing pays no transcript read.
fn dropped_revision_roots(
    db: &Database,
    session_id: &str,
    kept: &[UiMessage],
    already_stored: &[String],
) -> Result<Vec<String>> {
    let conn = db.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT root_user_id FROM message_revisions WHERE session_id = ?1",
    )?;
    let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut dropped = Vec::new();
    for row in rows {
        let root = row?;
        if already_stored.iter().any(|stored| stored == &root) {
            continue;
        }
        if live_branch_start(kept, &root).is_none() {
            dropped.push(root);
        }
    }
    Ok(dropped)
}

/// One parsed transcript, read once under the RPC lock, for the rewrite paths.
///
/// A delete or a regenerate cut decides against the file as it stands and then
/// replaces it. Both halves of that decision — the raw records the provenance
/// check must compare against, and the checkpoint chain the rewrite has to
/// filter — come from the same parse, so no step re-reads the whole file to
/// recover what an earlier step already had. The preimage is taken before the
/// first mutation and never refreshed: every writer that follows accepts the
/// caller's row set as the new authority.
struct TranscriptPreimage {
    /// Raw file order, duplicates and all, exactly as the provenance check
    /// has always read it.
    records: Vec<MessageRecord>,
    compactions: Vec<CompactionRecord>,
}

impl TranscriptPreimage {
    fn read(db: &Database, session_id: &str) -> Result<Self> {
        Self::read_dir(db.data_dir(), session_id)
    }

    /// The `data_dir`-only preimage read for finishes that run outside the
    /// state lock (see `get_session_scoped_captured`): the transcript file
    /// is the only input, so no database resource is carried off-lock.
    fn read_dir(data_dir: &std::path::Path, session_id: &str) -> Result<Self> {
        let read = transcripts::read_transcript_with_compactions(data_dir, session_id)?;
        Ok(Self {
            records: read.messages,
            compactions: read.compactions,
        })
    }

    /// The records as a live read presents them: duplicate ids collapsed onto
    /// their newest row, accepted Task snapshots overlaid.
    fn live_records(&self, db: &Database, session_id: &str) -> Result<Vec<MessageRecord>> {
        self.live_records_dir(db.data_dir(), session_id)
    }

    /// `live_records` over an explicit data directory (see `read_dir`).
    fn live_records_dir(
        &self,
        data_dir: &std::path::Path,
        session_id: &str,
    ) -> Result<Vec<MessageRecord>> {
        let mut records = dedupe_records(self.records.clone());
        transcripts::snapshots::overlay(data_dir, session_id, &mut records)?;
        Ok(records)
    }

    /// The live UI projection of this preimage, for callers that address rows
    /// by id or archive a branch from them.
    fn messages(&self, db: &Database, session_id: &str) -> Result<Vec<UiMessage>> {
        Ok(self
            .live_records(db, session_id)?
            .into_iter()
            .map(record_to_ui)
            .collect())
    }
}

/// Rewrite a session's whole transcript from `messages`, leaving every
/// regenerate family the rewrite would drop stored in full.
pub fn replace_messages(db: &Database, session_id: &str, messages: &[UiMessage]) -> Result<()> {
    ensure_scoped_delete_recovered(db, session_id)?;
    rewrite_transcript(db, session_id, messages, &[])
}

/// The rewrite path for callers that hold no transcript read of their own.
///
/// `already_stored` names families the caller stored on its own way here, so
/// [`archive_dropped_live_branches`] does not write them a second time.
fn rewrite_transcript(
    db: &Database,
    session_id: &str,
    messages: &[UiMessage],
    already_stored: &[String],
) -> Result<()> {
    let preimage = TranscriptPreimage::read(db, session_id)?;
    rewrite_transcript_from(db, session_id, &preimage, messages, already_stored)
}

/// Rewrite the transcript against the preimage the caller already read,
/// leaving every regenerate family the rewrite would drop stored in full.
fn rewrite_transcript_from(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    messages: &[UiMessage],
    already_stored: &[String],
) -> Result<()> {
    rewrite_transcript_from_retiring(
        db,
        session_id,
        preimage,
        messages,
        already_stored,
        &[],
        None,
    )
    .map(|_| ())
}

/// Re-sync the session directory namespace during recovery only:
/// a crash (or a returned dir-sync error) after the owner rename
/// can leave the post-owner/pack namespace merely OS-cached even
/// though the new file is readable. Checked directory sync on Unix
/// (best-effort legacy sync where unsupported, e.g. Windows — an
/// app crash there stays best-effort; no power-loss claim). A
/// failure propagates so the intent and fence stay in place.
fn sync_session_namespace(db: &Database, session_id: &str) -> Result<()> {
    let owner = transcripts::transcript_path(db.data_dir(), session_id)?;
    let Some(parent) = owner.parent() else {
        return Ok(());
    };
    if transcripts::child_pack::dir_sync_checked_supported() {
        transcripts::child_pack::fsync_dir_checked(parent).map_err(|error| {
            anyhow!(
                "recovery namespace sync failed for session {session_id};                  scoped-delete intent retained: {error}"
            )
        })?;
    } else {
        transcripts::child_pack::fsync_dir(parent);
    }
    Ok(())
}

/// Clear a session's scoped-delete intent only after its database
/// commit is durable, then drop fence/pending marks. Callers reach
/// here only after the intent-carrying transaction committed under
/// `synchronous = FULL` (see `ImmediateGuard::begin_full_sync` at
/// the fast-path, reseat, splice-commit, tail, and replay sites):
/// that scoped commit is the durability barrier, so no global WAL
/// checkpoint (which waits on every reader and truncates the WAL
/// for every session) runs here. A lost unlink is covered by
/// idempotent replay, so clearing stays best-effort-fast.
fn finish_scoped_intent(db: &Database, session_id: &str) -> Result<()> {
    // Capture the stage blob this intent references BEFORE clearing
    // anything: the blob is removed only after the journal unlink,
    // so a lost unlink keeps idempotent replay possible (the blob
    // simply stays for the retry), while a successful clear can
    // never strand a blob its journal no longer names. Removal is
    // best-effort cleanup of exactly that content-addressed blob.
    let stage_file = db
        .pending_intent_evidence(session_id)
        .and_then(|evidence| evidence.plan)
        .and_then(|plan| plan.stage_file)
        .or_else(|| {
            transcripts::scoped_intent::load_intent(db.data_dir(), session_id)
                .ok()
                .flatten()
                .and_then(|evidence| evidence.plan)
                .and_then(|plan| plan.stage_file)
        });
    transcripts::scoped_intent::clear_intent(db.data_dir(), session_id)?;
    db.clear_pending_intent(session_id);
    db.clear_session_fence(session_id);
    if let Some(stage_file) = &stage_file {
        transcripts::scoped_intent::remove_stage_file(db.data_dir(), session_id, stage_file);
    }
    // No directory scan here: the exact referenced blob was just
    // removed above. Any other blob for this session (a failed
    // removal just now included) is a post-clear orphan for the
    // grouped open-time pass, never per-operation enumeration.
    Ok(())
}

/// [`finish_scoped_intent`] for already-committed success paths: a
/// failure keeps the operation's (committed) result but fences the
/// session so the next entrypoint retries idempotent replay.
fn finish_scoped_intent_logging(db: &Database, session_id: &str) {
    if let Err(error) = finish_scoped_intent(db, session_id) {
        db.fence_session(session_id);
        tracing::warn!(%error, %session_id, "scoped-delete intent finish deferred; session fenced");
    }
}

/// Certificate validity plus the exact counter sample its decision
/// was made from — the splice transaction's baseline token, bound
/// before the row/status decision and never recaptured after it.
fn scoped_cert_decision(
    db: &Database,
    session_id: &str,
) -> (crate::db::CertStatus, Option<crate::db::CertCounters>) {
    match transcripts::transcript_source_stamp(db.data_dir(), session_id) {
        Some(stamp) => db.scoped_certificate_decision(session_id, &stamp.encode()),
        None => (crate::db::CertStatus::Invalid, None),
    }
}

/// Plant after a strict successful validation + committed known-local
/// transition. `expected_stamp` is the source stamp captured for the
/// exact published transition and `expected_counters` the settled
/// token captured inseparably with that transition's COMMIT; the
/// plant requires exact counter equality (never resampling/rebasing),
/// so any intervening same-connection or external write refuses.
/// Any failure plants nothing (strict fallback).
fn plant_scoped_certificate(
    db: &Database,
    session_id: &str,
    expected_stamp: Option<&str>,
    expected_counters: Option<crate::db::CertCounters>,
) {
    let Some(expected_stamp) = expected_stamp else {
        return;
    };
    db.plant_scoped_certificate(session_id, expected_stamp.to_string(), expected_counters);
}

/// Build the durable intent payload for one scoped deletion from the
/// exact pre-delete physical sequence: discarded ids carry their
/// pre-index positions (the pre sequence is reconstructible, never
/// duplicated), survivors form the post sequence.
fn scoped_intent_payload(
    pre_stamp: Option<&transcripts::TranscriptSourceStamp>,
    physical_ids: &[String],
    discarded_ids: &[String],
    retired_roots: &[String],
) -> transcripts::scoped_intent::Payload {
    let discarded_set: std::collections::HashSet<&str> =
        discarded_ids.iter().map(String::as_str).collect();
    let discarded: Vec<(String, u64)> = physical_ids
        .iter()
        .enumerate()
        .filter(|(_, id)| discarded_set.contains(id.as_str()))
        .map(|(position, id)| (id.clone(), position as u64))
        .collect();
    let post_ids: Vec<String> = physical_ids
        .iter()
        .filter(|id| !discarded_set.contains(id.as_str()))
        .cloned()
        .collect();
    transcripts::scoped_intent::Payload::new(
        pre_stamp.map(|stamp| stamp.encode()).unwrap_or_default(),
        discarded,
        post_ids,
        retired_roots.to_vec(),
    )
}

/// Deterministic certificate-race seams for tests: a one-shot write
/// landing either after validation but before the splice transaction
/// (`PreCommit`) or after that transaction commits but before the
/// certificate is planted (`PostCommit`). Kinds: `same_conn`poisons a
/// survivor's stored text on this connection, `external` does the same
/// from a second connection, `append_file` appends a file-only row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CertRaceStage {
    /// Immediately after the independent validation decision.
    AfterValidation,
    PreCommit,
    PostCommit,
    /// Inside the splice commit transaction (`BEGIN IMMEDIATE`
    /// held), before its counter revalidation reads.
    InSpliceTx,
}

#[cfg(test)]
#[derive(Debug, Clone)]
struct CertRaceArm {
    stage: CertRaceStage,
    kind: String,
    target_id: String,
}

#[cfg(test)]
static CERT_RACE_ARMS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, CertRaceArm>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn arm_cert_race_for_test(
    session_id: &str,
    stage: CertRaceStage,
    kind: &str,
    target_id: &str,
) {
    CERT_RACE_ARMS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
        .unwrap()
        .insert(
            session_id.to_string(),
            CertRaceArm {
                stage,
                kind: kind.to_string(),
                target_id: target_id.to_string(),
            },
        );
}

#[cfg(test)]
static GATE_WRITE_PROBES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, Result<(), String>>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
static INTENT_STATE_PROBES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, (bool, bool)>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn take_gate_write_probe_for_test(session_id: &str) -> Option<Result<(), String>> {
    GATE_WRITE_PROBES
        .get()
        .and_then(|probes| probes.lock().ok())
        .and_then(|mut probes| probes.remove(session_id))
}

#[cfg(test)]
pub(crate) fn take_intent_state_probe_for_test(session_id: &str) -> Option<(bool, bool)> {
    INTENT_STATE_PROBES
        .get()
        .and_then(|probes| probes.lock().ok())
        .and_then(|mut probes| probes.remove(session_id))
}

#[cfg(test)]
fn cert_race_hook(db: &Database, session_id: &str, stage: CertRaceStage) {
    let arm = CERT_RACE_ARMS.get().and_then(|arms| {
        let mut arms = arms.lock().ok()?;
        match arms.get(session_id) {
            Some(arm) if arm.stage == stage => arms.remove(session_id),
            _ => None,
        }
    });
    let Some(arm) = arm else { return };
    match arm.kind.as_str() {
        "same_conn" => {
            db.conn()
                .execute(
                    "UPDATE messages SET text = 'racepoisonterm' WHERE id = ?1",
                    params![arm.target_id],
                )
                .unwrap();
        }
        "external" => {
            let external = Database::open(&db.data_dir().join("test.sqlite")).unwrap();
            external
                .conn()
                .execute(
                    "UPDATE messages SET text = 'racepoisonterm' WHERE id = ?1",
                    params![arm.target_id],
                )
                .unwrap();
        }
        "shadow" => {
            shadow_delete_fts_entry_for_test(db, &arm.target_id);
        }
        "external_shadow" => {
            let external = Database::open(&db.data_dir().join("test.sqlite")).unwrap();
            shadow_delete_fts_entry_for_test(&external, &arm.target_id);
        }
        "append_file" => {
            let created = session_created_at(db, session_id).unwrap();
            let message: UiMessage = serde_json::from_value(json!({
                "id": "u9postcommit",
                "role": "user",
                "content": "postcommitappendterm question",
                "createdAt": "2026-01-01T00:00:20Z"
            }))
            .unwrap();
            let (record, _) = ui_to_record(&message);
            transcripts::append_message(db.data_dir(), session_id, &created, &record).unwrap();
        }
        "external_write_attempt" => {
            // Record whether a second connection can write at this
            // instant (busy_timeout=0: success means no write lock is
            // held across the seam the hook sits on). A raw
            // connection, not `Database::open`: open-time maintenance
            // itself writes, and would fail (or worse, intervene)
            // precisely when the transaction lock it probes is held.
            let external = rusqlite::Connection::open(db.data_dir().join("test.sqlite")).unwrap();
            external.execute_batch("PRAGMA busy_timeout = 0").unwrap();
            let outcome = external
                .execute(
                    "UPDATE messages SET text = 'gateprobeexternalterm' WHERE id = ?1",
                    params![arm.target_id],
                )
                .map(|_| ())
                .map_err(|error| error.to_string());
            if let Ok(mut probes) = GATE_WRITE_PROBES
                .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
                .lock()
            {
                probes.insert(session_id.to_string(), outcome);
            }
        }
        "record_intent_state" => {
            // Record (durable intent file present, pending-or-fenced
            // knowledge present) at this seam, for ordering proofs.
            let file_present = transcripts::scoped_intent::intent_path(db.data_dir(), session_id)
                .is_some_and(|path| path.exists());
            let known_present = db.pending_intent_ids().iter().any(|id| id == session_id)
                || db.fenced_session_ids().iter().any(|id| id == session_id);
            if let Ok(mut probes) = INTENT_STATE_PROBES
                .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
                .lock()
            {
                probes.insert(session_id.to_string(), (file_present, known_present));
            }
        }
        other => panic!("unknown cert race kind {other}"),
    }
}

#[cfg(test)]
fn shadow_delete_fts_entry_for_test(db: &Database, message_id: &str) {
    let (mid, text): (i64, String) = db
        .conn()
        .query_row(
            "SELECT mid, text FROM messages WHERE id = ?1",
            params![message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?1, ?2)",
            params![mid, text],
        )
        .unwrap();
}

#[cfg(not(test))]
fn cert_race_hook(_db: &Database, _session_id: &str, _stage: CertRaceStage) {}

/// Test-only one-shot crash after a history-publication database
/// commit has landed but before the operation finishes (intent
/// clear / response). Keyed by exact session id; firing panics,
/// which the calling test catches as the simulated process death.
/// Production builds compile the hook to a no-op at the same seams.
#[cfg(test)]
static POST_COMMIT_CRASH_SESSIONS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn arm_post_commit_crash_for_test(session_id: &str) {
    POST_COMMIT_CRASH_SESSIONS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
        .lock()
        .unwrap()
        .insert(session_id.to_string());
}

#[cfg(test)]
pub(crate) fn post_commit_crash_test_hook(session_id: &str) {
    let Some(registered) = POST_COMMIT_CRASH_SESSIONS.get() else {
        return;
    };
    if registered.lock().unwrap().remove(session_id) {
        panic!("injected post-commit crash for session {session_id}");
    }
}

#[cfg(not(test))]
#[inline]
pub(crate) fn post_commit_crash_test_hook(_session_id: &str) {}

/// Test-only one-shot mutation between publication-replay verification
/// and apply: rewrites the served transcript file (first occurrence of
/// `from` -> `to`) at that exact seam, simulating a file that changed
/// after certification. Regression: apply must reseat from the
/// verified snapshot, never from a re-read of the mutated file.
#[cfg(test)]
static REPLAY_APPLY_MUTATIONS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, (String, String)>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn arm_replay_apply_mutation_for_test(session_id: &str, from: &str, to: &str) {
    REPLAY_APPLY_MUTATIONS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
        .unwrap()
        .insert(session_id.to_string(), (from.to_string(), to.to_string()));
}

#[cfg(test)]
fn replay_apply_mutation_test_hook(data_dir: &std::path::Path, session_id: &str) {
    let Some(registered) = REPLAY_APPLY_MUTATIONS.get() else {
        return;
    };
    let armed = registered.lock().unwrap().remove(session_id);
    if let Some((from, to)) = armed {
        if let Ok(path) = transcripts::transcript_path(data_dir, session_id) {
            if let Ok(bytes) = std::fs::read(&path) {
                let text = String::from_utf8_lossy(&bytes).replace(&from, &to);
                let _ = std::fs::write(&path, text.as_bytes());
            }
        }
    }
}

#[cfg(not(test))]
#[inline]
fn replay_apply_mutation_test_hook(_data_dir: &std::path::Path, _session_id: &str) {}

/// Whether every live-file row's stored index columns match the
/// projection of the current file records. Stored rows for ids the
/// file no longer carries (the intent's discarded ids, pre-replay)
/// are ignored; a file row with no stored row is drift.
fn stored_survivors_match_live_file(
    conn: &crate::db::Connection,
    session_id: &str,
    messages: &[UiMessage],
    file_ids: &[String],
) -> bool {
    let (records, _texts) = records_and_texts(messages);
    let inline: std::collections::HashMap<String, transcripts::child_pack::IndexColumns> = records
        .iter()
        .map(|record| (record.id.clone(), index_columns_of(record)))
        .collect();
    let Ok(mut stmt) = conn.prepare_cached(
        "SELECT id, role, tool_name, is_error, text, created_at, streaming
         FROM messages WHERE session_id = ?1",
    ) else {
        return false;
    };
    let Ok(rows) = stmt.query_map(params![session_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, Option<i64>>(6)?,
        ))
    }) else {
        return false;
    };
    type StoredColumns = (
        String,
        Option<String>,
        i64,
        Option<String>,
        i64,
        Option<i64>,
    );
    let mut stored: std::collections::HashMap<String, StoredColumns> =
        std::collections::HashMap::new();
    for row in rows {
        let Ok((id, role, tool_name, is_error, text, created_at, streaming)) = row else {
            return false;
        };
        stored.insert(id, (role, tool_name, is_error, text, created_at, streaming));
    }
    for id in file_ids {
        let Some(columns) = inline.get(id) else {
            return false;
        };
        let Some((role, tool_name, is_error, text, created_at, streaming)) = stored.get(id) else {
            return false;
        };
        if *role != columns.role
            || *tool_name != columns.tool_name
            || *is_error != i64::from(columns.is_error)
            || *text != columns.text
            || *created_at != columns.created_at_ms
            || *streaming != Some(columns.streaming)
        {
            return false;
        }
    }
    true
}

/// Stored index columns for one message row, as read back during
/// publication replay certification.
type StoredIndexColumns = (
    String,
    Option<String>,
    i64,
    Option<String>,
    i64,
    Option<i64>,
);

/// Replay one revision-activation/truncation publication plan.
///
/// Classification binds the *full* publication identity: chained
/// digests over every record's complete serialization (not ids,
/// counts, or projected columns, which collapse distinct payloads),
/// over the effective record sequences reads present, plus the
/// compaction-chain digests. The live file is `post` only when its
/// full effective chain equals the post chain — or, with a
/// newer-append suffix, when its exact post prefix does and the DB
/// side carries the identical suffix ids; `pre` symmetrically, and
/// a still-valid pre suffix (crash-then-append before any read)
/// clears without touching the suffix. Forward completion appends
/// the archived payloads (byte-identical on every retry), checked-
/// syncs the appends, then runs one FULL transaction that
/// revalidates file chain, DB ids, projected columns, and every
/// planned family's rows inside the write lock before reseating
/// from the plan turn map (DB snapshot inside the transaction wins,
/// plan fills gaps, unknown stays unknown), replacing family rows
/// with the plan's stable ids, and applying the deferred abort.
/// The intent unlinks only after that commit. Anything else —
/// tampered, missing, or drifted evidence — fences fail-closed;
/// there is no blind delete-style reseat fallback for a plan.
fn replay_publication_plan(
    db: &Database,
    session_id: &str,
    intent: &transcripts::scoped_intent::Loaded,
) -> Result<()> {
    let plan = intent.plan.as_ref().expect("plan checked by caller");
    let fail = |db: &Database, error: anyhow::Error| -> anyhow::Error {
        db.fence_session(session_id);
        error
    };
    if session_summary(db, session_id)?.is_none() {
        let transcript_gone = transcripts::transcript_path(db.data_dir(), session_id)
            .map(|path| !path.exists())
            .unwrap_or(true);
        if transcript_gone {
            // Checked unlink barrier: on sync failure the journal
            // evidence and its stage blob stay retained and fenced.
            transcripts::scoped_intent::clear_intent(db.data_dir(), session_id)
                .map_err(|error| fail(db, error))?;
            db.clear_session_fence(session_id);
            db.clear_pending_intent(session_id);
            if let Some(stage_file) = &plan.stage_file {
                transcripts::scoped_intent::remove_stage_file(
                    db.data_dir(),
                    session_id,
                    stage_file,
                );
            }
            return Ok(());
        }
        return Err(fail(
            db,
            anyhow!("publication intent for a missing session; fenced"),
        ));
    }
    if !intent.well_formed() {
        return Err(fail(db, anyhow!("publication intent is malformed; fenced")));
    }
    // Verify ALL archive evidence before any logical write: the
    // stage blob's whole-file and per-segment digests, parsed branch
    // records bound to their headers, and the turn map. Corrupt or
    // missing stage evidence fences here, with no archive append —
    // retries can never grow the revisions file from unverified or
    // reloaded-different payloads, and apply uses these exact
    // verified records.
    let staged = transcripts::scoped_intent::load_staged_plan(db.data_dir(), session_id, plan)
        .map_err(|error| fail(db, error).context("publication stage verification failed"))?;
    // Effective sequences exactly as reads present them.
    let read_effective = |db: &Database| -> Result<(Vec<MessageRecord>, Vec<CompactionRecord>)> {
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let records = preimage.live_records(db, session_id)?;
        Ok((records, preimage.compactions))
    };
    let read_db_ids = |conn: &crate::db::Connection| -> Result<Vec<String>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row?);
        }
        Ok(ids)
    };
    let read_family_tuples =
        |conn: &crate::db::Connection, root: &str| -> Result<Vec<(i64, bool, i64, i64)>> {
            let mut stmt = conn.prepare_cached(
                "SELECT revision_index, is_active, message_count, created_at
             FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2
             ORDER BY revision_index ASC",
            )?;
            let rows = stmt.query_map(params![session_id, root], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        };
    let chain_of = |records: &[MessageRecord]| {
        transcripts::scoped_intent::chain_digest_hex(&chain_rows_of(records))
    };
    let ids_digest = |records: &[MessageRecord]| {
        hex::encode(transcripts::scoped_intent::seq_digest(
            &records
                .iter()
                .map(|record| record.id.clone())
                .collect::<Vec<_>>(),
        ))
    };
    let ids_digest_of = |ids: &[String]| hex::encode(transcripts::scoped_intent::seq_digest(ids));
    let (file_records, file_compactions) = read_effective(db).map_err(|error| fail(db, error))?;
    let file_chain = chain_of(&file_records);
    let file_compactions_chain =
        transcripts::scoped_intent::compaction_chain_digest_hex(&file_compactions);
    let file_ids: Vec<String> = file_records
        .iter()
        .map(|record| record.id.clone())
        .collect();
    let db_ids = read_db_ids(db.conn())?;
    let pre_count = intent.pre_count as usize;
    let post_count = intent.post_count as usize;
    let file_is_pre = file_chain == plan.pre_chain
        && file_compactions_chain == plan.pre_compactions_chain
        && ids_digest(&file_records) == plan.pre_ids_digest;
    let file_is_post = file_chain == plan.post_chain
        && file_compactions_chain == plan.post_compactions_chain
        && ids_digest(&file_records) == plan.post_ids_digest;
    // Suffix shapes: exact post prefix on both sides with equal
    // trailing ids (stamp guard waived only then).
    let post_suffix = !file_is_post
        && file_records.len() > post_count
        && db_ids.len() > post_count
        && chain_of(&file_records[..post_count]) == plan.post_chain
        && ids_digest(&file_records[..post_count]) == plan.post_ids_digest
        && db_ids[post_count..] == file_ids[post_count..];
    // Pre with a crash-then-append suffix: exact pre prefix, equal
    // suffix ids — clears, preserving the suffix untouched.
    let pre_suffix = !file_is_pre
        && file_records.len() > pre_count
        && db_ids.len() > pre_count
        && chain_of(&file_records[..pre_count]) == plan.pre_chain
        && ids_digest(&file_records[..pre_count]) == plan.pre_ids_digest
        && db_ids[pre_count..] == file_ids[pre_count..];
    let db_is_pre = db_ids.len() == pre_count && ids_digest_of(&db_ids) == plan.pre_ids_digest;
    if file_is_pre && (db_is_pre || pre_suffix) {
        return finish_scoped_intent(db, session_id)
            .map_err(|error| fail(db, error).context("intent clear after pre replay failed"));
    }
    if pre_suffix && db_ids.len() == intent.pre_count as usize + (file_records.len() - pre_count) {
        return finish_scoped_intent(db, session_id)
            .map_err(|error| fail(db, error).context("intent clear after pre replay failed"));
    }
    if !file_is_post && !post_suffix {
        return Err(fail(
            db,
            anyhow!("publication intent matches neither pre nor post content chain; fenced"),
        ));
    }
    let live_stamp =
        transcripts::transcript_source_stamp(db.data_dir(), session_id).map(|s| s.encode());
    if !post_suffix
        && !intent.post_stamp.is_empty()
        && live_stamp.as_deref() != Some(intent.post_stamp.as_str())
    {
        return Err(fail(
            db,
            anyhow!("publication post stamp moved and no suffix excuses it; fenced"),
        ));
    }
    // Namespace durability before any DB commit or journal unlink.
    sync_session_namespace(db, session_id).map_err(|error| fail(db, error))?;
    // No archive append happens yet: appends land inside the FULL
    // transaction below, only after the verified snapshot is
    // rechecked byte-for-byte, so a drifted/aborted replay writes
    // nothing to the revisions file and retries never grow it.
    let tx = ImmediateGuard::begin_full_sync(db.conn())
        .map_err(|error| fail(db, error).context("replay transaction begin failed"))?;
    let verified = (|| -> Result<Option<Vec<MessageRecord>>> {
        let (now_records, now_compactions) = read_effective(db)?;
        let now_chain = chain_of(&now_records);
        let now_compactions_chain =
            transcripts::scoped_intent::compaction_chain_digest_hex(&now_compactions);
        if now_compactions_chain != plan.post_compactions_chain
            || ids_digest(&now_records[..post_count.min(now_records.len())]) != plan.post_ids_digest
        {
            return Ok(None);
        }
        if post_suffix {
            if now_records.len() <= post_count
                || chain_of(&now_records[..post_count]) != plan.post_chain
            {
                return Ok(None);
            }
        } else if now_chain != plan.post_chain || now_records.len() != post_count {
            return Ok(None);
        }
        if transcripts::transcript_source_stamp(db.data_dir(), session_id)
            .map(|stamp| stamp.encode())
            != live_stamp
        {
            return Ok(None);
        }
        let now_ids: Vec<String> = now_records.iter().map(|record| record.id.clone()).collect();
        let db_now = read_db_ids(&tx)?;
        let db_is_pre_now =
            db_now.len() == pre_count && ids_digest_of(&db_now) == plan.pre_ids_digest;
        // Every planned family must stand exactly pre or post. The
        // touched family's tuples are part of the DB-side claim: with
        // identical pre/post id sequences (same ids, different
        // payload), ids alone would misread the pre DB side as post.
        let touched_now = read_family_tuples(&tx, &plan.touched_root)?;
        if touched_now != family_tuples(&plan.pre_touched_family_rows)
            && touched_now != family_tuples(&plan.family_rows)
        {
            return Ok(None);
        }
        let db_is_post_now = db_now.len() == now_ids.len()
            && ids_digest_of(&db_now[..post_count.min(db_now.len())]) == plan.post_ids_digest
            && now_ids.len() >= post_count
            && db_now[post_count..] == now_ids[post_count..]
            && touched_now == family_tuples(&plan.family_rows);
        if !db_is_pre_now && !db_is_post_now {
            return Ok(None);
        }
        let mut other_roots: Vec<String> = Vec::new();
        for row in &plan.other_family_pre {
            if !other_roots.contains(&row.root_user_id) {
                other_roots.push(row.root_user_id.clone());
            }
        }
        for root in &other_roots {
            let now = read_family_tuples(&tx, root)?;
            let pre: Vec<(i64, bool, i64, i64)> = plan
                .other_family_pre
                .iter()
                .filter(|row| &row.root_user_id == root)
                .map(|row| {
                    (
                        row.revision_index,
                        row.is_active,
                        row.message_count,
                        row.created_at_ms,
                    )
                })
                .collect();
            let post: Vec<(i64, bool, i64, i64)> = plan
                .other_family_post
                .iter()
                .filter(|row| &row.root_user_id == root)
                .map(|row| {
                    (
                        row.revision_index,
                        row.is_active,
                        row.message_count,
                        row.created_at_ms,
                    )
                })
                .collect();
            if now != pre && now != post {
                return Ok(None);
            }
        }
        // Stored projected columns must match the file for every row
        // the DB side already claims as post; a pre DB side is
        // reseated wholesale below, so its columns cannot ride.
        if db_is_post_now {
            let present: std::collections::HashSet<&str> =
                now_ids.iter().map(String::as_str).collect();
            let mut stmt = tx.prepare_cached(
                "SELECT id, role, tool_name, is_error, text, created_at, streaming
                 FROM messages WHERE session_id = ?1",
            )?;
            let rows = stmt.query_map(params![session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                ))
            })?;
            let mut stored: HashMap<String, StoredIndexColumns> = HashMap::new();
            for row in rows {
                let (id, role, tool_name, is_error, text, created_at, streaming) = row?;
                stored.insert(id, (role, tool_name, is_error, text, created_at, streaming));
            }
            for record in &now_records {
                if !present.contains(record.id.as_str()) {
                    return Ok(None);
                }
                let columns = index_columns_of(record);
                let Some((role, tool_name, is_error, text, created_at, streaming)) =
                    stored.get(&record.id)
                else {
                    return Ok(None);
                };
                if *role != columns.role
                    || *tool_name != columns.tool_name
                    || *is_error != i64::from(columns.is_error)
                    || *created_at != columns.created_at_ms
                    || *streaming != Some(columns.streaming)
                {
                    return Ok(None);
                }
                // `text` is the index projection of the record's
                // blocks; recompute it the way reseat inserts do.
                let (_, stored_text_expected) = ui_to_record(&record_to_ui(record.clone()));
                if *text != stored_text_expected {
                    return Ok(None);
                }
            }
        }
        Ok(Some(now_records))
    })()
    .map_err(|error| fail(db, error))?;
    let Some(snapshot_records) = verified else {
        let _ = tx.rollback();
        return Err(fail(
            db,
            anyhow!("publication replay revalidation drifted; fenced"),
        ));
    };
    // Test-only seam: mutate the served file between certification
    // and apply. The exact recheck below must catch it; apply below
    // uses ONLY the verified snapshot, never a re-read.
    replay_apply_mutation_test_hook(db.data_dir(), session_id);
    let recheck = (|| -> Result<bool> {
        let (fresh_records, fresh_compactions) = read_effective(db)?;
        if transcripts::scoped_intent::compaction_chain_digest_hex(&fresh_compactions)
            != plan.post_compactions_chain
        {
            return Ok(false);
        }
        // The file must still be exactly the certified snapshot —
        // full content chain equality, suffix included — and still
        // certify against the plan's post side.
        if chain_of(&fresh_records) != chain_of(&snapshot_records) {
            return Ok(false);
        }
        if post_suffix {
            if fresh_records.len() <= post_count
                || chain_of(&fresh_records[..post_count]) != plan.post_chain
            {
                return Ok(false);
            }
        } else if chain_of(&fresh_records) != plan.post_chain || fresh_records.len() != post_count {
            return Ok(false);
        }
        if !post_suffix
            && transcripts::transcript_source_stamp(db.data_dir(), session_id)
                .map(|stamp| stamp.encode())
                != live_stamp
        {
            return Ok(false);
        }
        Ok(true)
    })();
    match recheck {
        Ok(true) => {}
        Ok(false) => {
            let _ = tx.rollback();
            return Err(fail(
                db,
                anyhow!("publication replay drifted after verification; fenced"),
            ));
        }
        Err(error) => {
            let _ = tx.rollback();
            return Err(fail(db, error).context("publication replay recheck failed"));
        }
    }
    // Archive appends land only now — after certification and the
    // exact recheck, inside the transaction window, exactly once
    // per record — followed by the checked directory sync, all
    // before the FULL commit below. Any failure rolls the
    // transaction back, retains the journal, and the retry finds
    // each record already present and writes nothing.
    let appends = (|| -> Result<()> {
        for branch in &staged.branches {
            append_staged_branch(db, session_id, branch)?;
        }
        sync_revision_appends(db, session_id)
    })();
    if let Err(error) = appends {
        let _ = tx.rollback();
        return Err(fail(db, error));
    }
    // Apply inside the same transaction: reseat from the live
    // (post) effective records with DB-snapshot turns winning over
    // the plan map, replace every planned family with its stable
    // ids, apply the deferred abort, and commit FULL — the durable
    // barrier for the intent unlink that follows.
    let work = (|| -> Result<()> {
        // Apply reseats from the verified snapshot only — never a
        // re-read of the file between certification and apply.
        let records = snapshot_records;
        let (_, texts) = records_and_texts(
            &records
                .iter()
                .cloned()
                .map(record_to_ui)
                .collect::<Vec<_>>(),
        );
        let db_turns = db_turn_snapshot(&tx, session_id)?;
        let turn_of = |id: &str| -> Option<String> {
            db_turns.get(id).cloned().or_else(|| {
                staged
                    .turn_map
                    .iter()
                    .find(|(mid, _)| mid == id)
                    .map(|(_, t)| t.clone())
            })
        };
        tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
            .execute(params![session_id])?;
        for (seq, record) in records.iter().enumerate() {
            insert_index_row(
                &tx,
                session_id,
                seq as i64,
                turn_of(&record.id).as_deref(),
                record,
                texts[seq].as_deref(),
            )?;
        }
        // Touched family: replace with the plan's stable ids.
        if !plan.touched_root.is_empty() {
            tx.prepare_cached(
                "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
            )?
            .execute(params![session_id, plan.touched_root])?;
            let mut insert = tx.prepare_cached(
                "INSERT INTO message_revisions (
                    id, session_id, root_user_id, revision_index, is_active, message_count, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for row in &plan.family_rows {
                insert.execute(params![
                    row.id,
                    session_id,
                    plan.touched_root,
                    row.revision_index,
                    if row.is_active { 1 } else { 0 },
                    row.message_count,
                    row.created_at_ms
                ])?;
            }
        }
        // Other archived families: replace by root with stable ids.
        let mut other_roots: Vec<String> = Vec::new();
        for row in &plan.other_family_post {
            if !other_roots.contains(&row.root_user_id) {
                other_roots.push(row.root_user_id.clone());
            }
        }
        for root in &other_roots {
            tx.prepare_cached(
                "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
            )?
            .execute(params![session_id, root])?;
            let mut insert = tx.prepare_cached(
                "INSERT INTO message_revisions (
                    id, session_id, root_user_id, revision_index, is_active, message_count, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for row in plan
                .other_family_post
                .iter()
                .filter(|row| &row.root_user_id == root)
            {
                insert.execute(params![
                    row.id,
                    session_id,
                    root,
                    row.revision_index,
                    if row.is_active { 1 } else { 0 },
                    row.message_count,
                    row.created_at_ms
                ])?;
            }
        }
        if let Some(turn_id) = &plan.abort_turn_id {
            tx.prepare_cached(
                "UPDATE turns SET status = 'aborted', error_code = 'TURN_ABORTED',
                    ended_at = ?2
                 WHERE id = ?1 AND status = 'running'",
            )?
            .execute(params![turn_id, now_ms()])?;
        }
        tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
            .execute(params![records.len() as i64, now_ms(), session_id])?;
        Ok(())
    })();
    match work {
        Ok(()) => {
            tx.commit()
                .map_err(|error| fail(db, error).context("replay commit failed"))?;
        }
        Err(error) => {
            let _ = tx.rollback();
            return Err(fail(db, error).context("replay apply failed"));
        }
    }
    finish_scoped_intent(db, session_id)
        .map_err(|error| fail(db, error).context("intent clear after replay failed"))?;
    Ok(())
}

/// Replay one scoped-delete intent by exact pre/post digest
/// classification. Every by-id branch (Apply / AlreadyApplied)
/// re-verifies, inside its own `BEGIN IMMEDIATE` transaction and
/// against the live authoritative file, that the stored sequences
/// and every survivor's stored columns still match the classified
/// state before deleting/resequencing anything; any drift rolls
/// back and falls through to a strict reseat re-read from the live
/// file at that moment, so appended work is preserved and a stale
/// plan is never applied. Retired revision roots apply only when
/// the root is absent from the live file (a revived survivor
/// family is never stripped), on every branch.
fn replay_loaded_intent(
    db: &Database,
    session_id: &str,
    intent: &transcripts::scoped_intent::Loaded,
) -> Result<()> {
    if intent.plan.is_some() {
        return replay_publication_plan(db, session_id, intent);
    }
    let fail = |db: &Database, error: anyhow::Error| -> anyhow::Error {
        db.fence_session(session_id);
        error
    };
    if session_summary(db, session_id)?.is_none() {
        // Intent-only orphan: clear only when the transcript is gone
        // too (session removal owns that cleanup); a live file with no
        // session row stays fenced rather than guessing.
        let transcript_gone = transcripts::transcript_path(db.data_dir(), session_id)
            .map(|path| !path.exists())
            .unwrap_or(true);
        if transcript_gone {
            transcripts::scoped_intent::clear_intent(db.data_dir(), session_id)
                .map_err(|error| fail(db, error))?;
            db.clear_session_fence(session_id);
            db.clear_pending_intent(session_id);
            return Ok(());
        }
        return Err(fail(
            db,
            anyhow!("scoped-delete intent for a missing session; fenced"),
        ));
    }
    let preimage = TranscriptPreimage::read(db, session_id)
        .map_err(|error| fail(db, error).context("recovery transcript unreadable"))?;
    let messages = preimage
        .messages(db, session_id)
        .map_err(|error| fail(db, error).context("recovery transcript unreadable"))?;
    let file_ids: Vec<String> = messages.iter().map(|message| message.id.clone()).collect();
    let read_db_ids = |conn: &crate::db::Connection| -> Result<Vec<String>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row?);
        }
        Ok(ids)
    };
    let db_ids = read_db_ids(db.conn())?;
    // Classification by ordered-identity digests (the durable intent
    // stores constant pre/post digests + counts, never the survivor
    // list): recompute over the transient live sequences, full or
    // exact prefix when a newer-append suffix follows on both sides.
    let pre_count = intent.pre_count as usize;
    let post_count = intent.post_count as usize;
    let digest_of = |ids: &[String]| hex::encode(transcripts::scoped_intent::seq_digest(ids));
    let db_is_pre = db_ids.len() == pre_count && digest_of(&db_ids) == intent.pre_digest;
    let db_is_post = db_ids.len() == post_count && digest_of(&db_ids) == intent.post_digest;
    let file_is_pre = file_ids.len() == pre_count && digest_of(&file_ids) == intent.pre_digest;
    let file_is_post = file_ids.len() == post_count && digest_of(&file_ids) == intent.post_digest;
    enum Replay {
        Apply,
        AlreadyApplied,
        NotPublished,
        Reseat,
    }
    let mut replay = Replay::Reseat;
    let mut newer_suffix: Vec<String> = Vec::new();
    if db_is_pre && file_is_post {
        replay = Replay::Apply;
    } else if db_is_post && file_is_post {
        replay = Replay::AlreadyApplied;
    } else if db_is_pre && file_is_pre {
        replay = Replay::NotPublished;
    } else if db_ids.len() > pre_count
        && file_ids.len() > post_count
        && digest_of(&db_ids[..pre_count]) == intent.pre_digest
        && digest_of(&file_ids[..post_count]) == intent.post_digest
        && db_ids[pre_count..] == file_ids[post_count..]
    {
        replay = Replay::Apply;
        newer_suffix = db_ids[pre_count..].to_vec();
    } else if db_ids.len() > post_count
        && file_ids.len() > post_count
        && digest_of(&db_ids[..post_count]) == intent.post_digest
        && digest_of(&file_ids[..post_count]) == intent.post_digest
        && db_ids[post_count..] == file_ids[post_count..]
    {
        replay = Replay::AlreadyApplied;
        newer_suffix = db_ids[post_count..].to_vec();
    }
    let live_stamp =
        transcripts::transcript_source_stamp(db.data_dir(), session_id).map(|stamp| stamp.encode());
    // Stamp guard: with no newer-append suffix excusing a moved stamp,
    // a post stamp mismatch means the file moved in ways ids cannot
    // see — go through strict live-file reconciliation instead.
    if matches!(replay, Replay::Apply | Replay::AlreadyApplied)
        && newer_suffix.is_empty()
        && !intent.post_stamp.is_empty()
        && live_stamp.as_deref() != Some(intent.post_stamp.as_str())
    {
        replay = Replay::Reseat;
    }
    if matches!(replay, Replay::NotPublished)
        && !intent.pre_stamp.is_empty()
        && live_stamp.as_deref() != Some(intent.pre_stamp.as_str())
    {
        replay = Replay::Reseat;
    }
    // Structural proof on every by-id branch: well-formed positions,
    // discarded ids disjoint from the live (post) file, discarded
    // positions matching the DB pre sequence on Apply, and the
    // pre sequence reconstructed from the live post prefix plus the
    // discarded insertions digesting to the stored pre digest. Any
    // hole takes the strict reseat against the live file.
    if matches!(replay, Replay::Apply | Replay::AlreadyApplied) {
        let post_prefix = &file_ids[..post_count.min(file_ids.len())];
        let mut reconstructed: Vec<String> = post_prefix.to_vec();
        let mut by_position: Vec<&(String, u64)> = intent.discarded.iter().collect();
        by_position.sort_by_key(|(_, position)| std::cmp::Reverse(*position));
        for (id, position) in &by_position {
            let at = *position as usize;
            if at > reconstructed.len() {
                reconstructed.clear();
                break;
            }
            reconstructed.insert(at, (*id).clone());
        }
        let positions_ok = intent.well_formed()
            && reconstructed.len() == pre_count
            && digest_of(&reconstructed) == intent.pre_digest
            && intent
                .discarded
                .iter()
                .all(|(id, _)| !file_ids.contains(id));
        let apply_positions_ok = !matches!(replay, Replay::Apply)
            || intent.discarded.iter().all(|(id, position)| {
                db_ids
                    .get(*position as usize)
                    .is_some_and(|db_id| db_id == id)
            });
        if !positions_ok || !apply_positions_ok {
            replay = Replay::Reseat;
        }
    }
    // Survivor contents are verified on ALL by-id branches (not only
    // the empty-stamp/suffix shapes): id digests alone cannot prove
    // same-id survivor edits, so every live-file row's stored
    // columns must match the current file authority. Drift (or a
    // file-only suffix row) takes the strict reseat, which preserves
    // DB-only turn ownership and newer appends.
    if matches!(replay, Replay::Apply | Replay::AlreadyApplied)
        && !stored_survivors_match_live_file(db.conn(), session_id, &messages, &file_ids)
    {
        replay = Replay::Reseat;
    }
    // Only roots absent from the live file may retire, on every
    // branch and on both the durable and evidence paths: a root the
    // current file still contains may belong to a revived family.
    let absent_retired_roots = |ids: &[String]| -> Vec<String> {
        let mut roots: Vec<String> = Vec::new();
        for root in &intent.retired_roots {
            if !ids.contains(root) && !roots.contains(root) {
                roots.push(root.clone());
            }
        }
        roots
    };
    if matches!(replay, Replay::Apply | Replay::AlreadyApplied) {
        // Replay durability fence: the crash or failure being
        // recovered from may have occurred before the post-owner
        // directory sync succeeded, leaving the new owner/pack
        // namespace merely OS-cached. Make that namespace durable
        // BEFORE any DB replay commit and before unlinking the
        // intent. Recovery-only: the normal certified fast path is
        // untouched. A failure here fences and retains the intent.
        sync_session_namespace(db, session_id).map_err(|error| fail(db, error))?;
        let apply_deletions = matches!(replay, Replay::Apply);
        // Verify + write under one IMMEDIATE transaction (FULL sync:
        // this commit is the durable barrier for the intent clear
        // that follows). The DB sequence, the file stamp, and every
        // survivor's stored columns are re-read inside the write
        // lock; an external commit or file append landing after
        // classification rolls back to the fresh strict reseat
        // below instead of applying a stale plan. A failed COMMIT
        // rolls back inside the guard before reuse and fences here.
        let tx = ImmediateGuard::begin_full_sync(db.conn())
            .map_err(|error| fail(db, error).context("replay transaction begin failed"))?;
        let verified = read_db_ids(&tx).map(|now| now == db_ids).unwrap_or(false)
            && transcripts::transcript_source_stamp(db.data_dir(), session_id)
                .map(|stamp| stamp.encode())
                == live_stamp
            && stored_survivors_match_live_file(&tx, session_id, &messages, &file_ids);
        if verified {
            let work = (|| -> Result<()> {
                if apply_deletions {
                    let mut delete = tx
                        .prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND id = ?2")?;
                    for (id, _) in &intent.discarded {
                        // By id only, never a seq range: newer rows
                        // appended after the crash keep their identity.
                        delete.execute(params![session_id, id])?;
                    }
                }
                {
                    let mut resequence = tx.prepare_cached(
                        "UPDATE messages SET seq = ?1 WHERE session_id = ?2 AND id = ?3",
                    )?;
                    for (seq, id) in file_ids.iter().enumerate() {
                        resequence.execute(params![seq as i64, session_id, id])?;
                    }
                }
                let roots = absent_retired_roots(&file_ids);
                if !roots.is_empty() {
                    let mut retire = tx.prepare_cached(
                        "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
                    )?;
                    for root in &roots {
                        retire.execute(params![session_id, root])?;
                    }
                }
                tx.prepare_cached(
                    "UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3",
                )?
                .execute(params![file_ids.len() as i64, now_ms(), session_id])?;
                Ok(())
            })();
            match work {
                Ok(()) => {
                    tx.commit()
                        .map_err(|error| fail(db, error).context("replay commit failed"))?;
                }
                Err(error) => {
                    let _ = tx.rollback();
                    return Err(fail(db, error).context("replay apply failed"));
                }
            }
        } else {
            tx.rollback()
                .map_err(|error| fail(db, error).context("replay rollback failed"))?;
            replay = Replay::Reseat;
        }
    }
    match replay {
        // By-id branches already committed above (or fell through to
        // Reseat on revalidation drift); not-published clears only.
        Replay::Apply | Replay::AlreadyApplied | Replay::NotPublished => {}
        Replay::Reseat => {
            // Same namespace-durability fence as the by-id branches:
            // the post-rename namespace must be durable before the
            // reseat's DB commit and the intent clear that follows.
            sync_session_namespace(db, session_id).map_err(|error| fail(db, error))?;
            // Strict live-file reconciliation, re-read fresh at
            // reseat time so work appended after classification is
            // preserved instead of overwritten by a stale preimage:
            // the file is authority, survivor turn ownership carries
            // across the reseat, and only roots absent from the
            // fresh live file retire with it.
            let preimage = TranscriptPreimage::read(db, session_id)
                .map_err(|error| fail(db, error).context("recovery transcript unreadable"))?;
            let messages = preimage
                .messages(db, session_id)
                .map_err(|error| fail(db, error).context("recovery transcript unreadable"))?;
            let fresh_ids: Vec<String> =
                messages.iter().map(|message| message.id.clone()).collect();
            let retired_roots = absent_retired_roots(&fresh_ids);
            rewrite_transcript_from_retiring(
                db,
                session_id,
                &preimage,
                &messages,
                &[],
                &retired_roots,
                None,
            )
            .map_err(|error| fail(db, error).context("strict recovery reseat failed"))?;
        }
    }
    finish_scoped_intent(db, session_id)
        .map_err(|error| fail(db, error).context("intent clear after replay failed"))?;
    Ok(())
}

/// Replay one session's outstanding scoped-delete intent (durable
/// file, or this connection's pending evidence when the file is
/// missing) by exact pre/post digest classification. Corrupt/missing
/// payloads fence fail-closed; nothing stale is ever served.
fn recover_one_scoped_intent(db: &Database, session_id: &str) -> Result<()> {
    // Exceptional path only (a tracked or on-disk journal existed):
    // replay/finish remove the exact stage blob the journal named.
    // Unreferenced sibling blobs stay for the grouped open-time
    // pass — never a per-session directory scan here either.
    recover_one_scoped_intent_inner(db, session_id)
}

fn recover_one_scoped_intent_inner(db: &Database, session_id: &str) -> Result<()> {
    let loaded = match transcripts::scoped_intent::load_intent(db.data_dir(), session_id) {
        Ok(loaded) => loaded,
        Err(error) => {
            db.fence_session(session_id);
            return Err(error.context("scoped-delete intent is unreadable; session fenced"));
        }
    };
    let Some(intent) = loaded else {
        // No durable intent file. With no in-process knowledge this is
        // the ordinary state and nothing is owed. But pending/fenced
        // knowledge means this connection published (or tried to) a
        // scoped delete whose crash coverage is absent — an
        // unavailable-platform publish, a refused intent write, or a
        // lost file. That knowledge must never dissolve the fence
        // into stale service: reconcile strictly against the live
        // file and clear the marks only on success.
        let known = db.fenced_session_ids().iter().any(|id| id == session_id)
            || db.pending_intent_ids().iter().any(|id| id == session_id);
        if !known {
            return Ok(());
        }
        if session_summary(db, session_id)?.is_none() {
            let transcript_gone = transcripts::transcript_path(db.data_dir(), session_id)
                .map(|path| !path.exists())
                .unwrap_or(true);
            if transcript_gone {
                db.clear_session_fence(session_id);
                db.clear_pending_intent(session_id);
                return Ok(());
            }
            db.fence_session(session_id);
            return Err(anyhow!(
                "scoped-delete recovery pending without an intent for a missing session; fenced"
            ));
        }
        // Pending evidence (this connection recorded the operation's
        // payload before publishing): replay it by exact digests
        // even without the file, so discarded ids and retired roots
        // apply only where the classification proves the transition.
        // No evidence: strict live-file reconciliation below.
        if let Some(evidence) = db.pending_intent_evidence(session_id) {
            if !evidence.well_formed() {
                db.fence_session(session_id);
                return Err(anyhow!(
                    "scoped-delete pending evidence is malformed; session fenced"
                ));
            }
            return replay_loaded_intent(db, session_id, &evidence);
        }
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let messages = preimage.messages(db, session_id)?;
        rewrite_transcript_from_retiring(db, session_id, &preimage, &messages, &[], &[], None)
            .map_err(|error| {
                db.fence_session(session_id);
                error.context("strict recovery without an intent file failed")
            })?;
        db.clear_session_fence(session_id);
        db.clear_pending_intent(session_id);
        return Ok(());
    };
    if intent.session_id != session_id {
        db.fence_session(session_id);
        return Err(anyhow!("scoped-delete intent session mismatch; fenced"));
    }
    replay_loaded_intent(db, session_id, &intent)
}

/// Sessions this connection still owes scoped-delete recovery for:
/// fenced or pending-tracked ids only. Intent discovery happens
/// once at open (see `recover_scoped_intents_at_open`); operations
/// never rescan the sessions directory, so one session's intent can
/// never add work — or a failure — to another session's operation.
/// Tracked candidates without attempting recovery (catalog
/// second-round listing: sessions already attempted and failed
/// during this same call stay excluded without a duplicate retry).
pub(crate) fn tracked_unresolved_sessions(db: &Database) -> Vec<String> {
    tracked_recovery_candidates(db)
}

fn tracked_recovery_candidates(db: &Database) -> Vec<String> {
    let mut candidates: std::collections::HashSet<String> = std::collections::HashSet::new();
    candidates.extend(db.fenced_session_ids());
    candidates.extend(db.pending_intent_ids());
    let mut out: Vec<String> = candidates.into_iter().collect();
    out.sort();
    out
}

/// Reclaim orphan publication stage blobs for one session.
///
/// Exclusive by construction: runs only under the session write
/// lock, acquired non-blocking — while a writer holds the session
/// (staging through journal write runs under it) reclaim stands
/// down and a later pass retries. Inside the lock, a blob survives
/// iff a live journal or this connection's pending evidence names
/// it. Preservation is total under ambiguity: an unreadable
/// journal, a payload-less pending slot, or a standing fence with
/// no readable evidence all keep every blob, because the
/// reference cannot be proven absent. Only exact-pattern names
/// for this session are ever touched (see
/// `scoped_intent::stage_blob_digest`), so other sessions and
/// foreign files are never at risk. Best-effort throughout: a
/// lost unlink simply reclaims again at the next open-time pass.
/// Normal reads never enumerate for this: crash orphans from both
/// windows (pre-journal staging, post-clear removal) are reclaimed
/// by the grouped open-time pass, while same-process exceptional
/// returns remove only the exact stage blob they named.
#[cfg(test)]
pub(crate) fn reclaim_orphan_stage_files(db: &Database, session_id: &str) {
    let paths = transcripts::scoped_intent::stage_blob_paths(db.data_dir(), session_id);
    reclaim_orphan_stage_files_with_paths(db, session_id, paths);
}

/// Open-time orphan reclaim: ONE directory enumeration, grouped by
/// session, instead of a fresh scan per candidate session. Sessions
/// whose filename prefix does not derive a valid session path are
/// skipped untouched (foreign names stay foreign).
fn reclaim_orphan_stage_files_at_open(db: &Database) {
    for (session_id, paths) in transcripts::scoped_intent::stage_blob_groups(db.data_dir()) {
        if transcripts::transcript_path(db.data_dir(), &session_id).is_err() {
            continue;
        }
        reclaim_orphan_stage_files_with_paths(db, &session_id, paths);
    }
}

fn reclaim_orphan_stage_files_with_paths(
    db: &Database,
    session_id: &str,
    paths: Vec<std::path::PathBuf>,
) {
    let Some(_guard) = transcripts::child_pack::try_session_write_lock(db.data_dir(), session_id)
    else {
        return;
    };
    let mut referenced: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut keep_all = false;
    let intent_exists = transcripts::scoped_intent::intent_path(db.data_dir(), session_id)
        .is_some_and(|path| path.exists());
    if intent_exists {
        match transcripts::scoped_intent::load_intent(db.data_dir(), session_id) {
            Ok(Some(loaded)) => {
                if let Some(stage_file) = loaded.plan.and_then(|plan| plan.stage_file) {
                    referenced.insert(stage_file);
                }
            }
            Ok(None) => {}
            Err(_) => keep_all = true,
        }
    }
    if !keep_all {
        if let Some(evidence) = db.pending_intent_evidence(session_id) {
            if let Some(stage_file) = evidence.plan.and_then(|plan| plan.stage_file) {
                referenced.insert(stage_file);
            }
        } else if db.session_has_pending_intent(session_id) || db.session_is_fenced(session_id) {
            keep_all = true;
        }
    }
    if keep_all {
        return;
    }
    let mut removed_any = false;
    for path in paths {
        let Some(digest) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| transcripts::scoped_intent::stage_blob_digest(name, session_id))
        else {
            continue;
        };
        if referenced.contains(&digest) {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => removed_any = true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                tracing::warn!(%error, path = %path.display(), %session_id, "stage orphan reclaim failed");
            }
        }
    }
    if removed_any {
        let dir = transcripts::base_dir(db.data_dir());
        if transcripts::child_pack::dir_sync_checked_supported() {
            if let Err(error) = transcripts::child_pack::fsync_dir_checked(&dir) {
                tracing::warn!(%error, %session_id, "stage reclaim dir sync failed; will retry");
            }
        } else {
            transcripts::child_pack::fsync_dir(&dir);
        }
    }
}

/// Retry scoped-delete recovery for exactly this session before a
/// direct entrypoint serves or mutates it. Discovery is by tracked
/// pending/fence knowledge, plus one exact-path existence check for
/// this session's intent file (covers a file this connection has
/// not tracked, e.g. written before an in-process publish) — never
/// a directory scan. A still-failing replay returns `Err` for this
/// session only; stale index data for it is never served, and no
/// other session is touched.
pub(crate) fn ensure_scoped_delete_recovered(db: &Database, session_id: &str) -> Result<()> {
    let tracked = db.session_is_fenced(session_id) || db.session_has_pending_intent(session_id);
    if !tracked {
        let on_disk = transcripts::scoped_intent::intent_path(db.data_dir(), session_id)
            .is_some_and(|path| path.exists());
        if !on_disk {
            // Normal no-intent read: one exact-path probe above is
            // the whole cost. Any stage blob present is a pre-journal
            // or post-clear crash orphan, reclaimed by the grouped
            // open-time pass — never by enumerating here, so repeated
            // reads pay no directory work for unrelated sessions.
            return Ok(());
        }
    }
    recover_one_scoped_intent(db, session_id)
}

/// Recover every session this connection tracks (startup discovery
/// plus its own operations), localizing failures: each candidate is
/// attempted, failures stay fenced, and the still-unresolved
/// session ids are returned so catalog-wide readers (list, search)
/// can exclude exactly those sessions instead of failing — or
/// serving stale rows — for every session. A session whose intent
/// this connection never tracked and whose id the caller did not
/// target is not discovered here; targeted entrypoints use the
/// exact-path check in `ensure_scoped_delete_recovered`.
pub(crate) fn recover_tracked_scoped_intents(db: &Database) -> Vec<String> {
    for candidate in tracked_recovery_candidates(db) {
        if let Err(error) = recover_one_scoped_intent(db, &candidate) {
            db.fence_session(&candidate);
            tracing::warn!(%error, %candidate, "scoped-delete recovery deferred; session fenced");
        }
    }
    tracked_recovery_candidates(db)
}

/// Catalog-reader discovery bounded to the exact candidate sessions a
/// query already returned (a search page's hits, never the whole
/// catalog): for each candidate this connection does not already
/// track, one exact-path intent check; a standing intent file is
/// marked pending and replayed for that session only. Returns
/// (`attempted`, `unresolved`): sessions whose replay was attempted
/// (callers re-run stale-prone reads or drop their rows) and
/// candidates still fenced/pending afterwards. Tracked candidates
/// are reported unresolved without a second attempt (the caller's
/// `recover_tracked_scoped_intents` pass already tried them).
/// Never scans the sessions directory.
pub(crate) fn catalog_recover_candidates(
    db: &Database,
    candidates: &[String],
) -> (Vec<String>, Vec<String>) {
    let mut attempted: Vec<String> = Vec::new();
    let mut unresolved: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for session_id in candidates {
        if !seen.insert(session_id.as_str()) {
            continue;
        }
        let tracked = db.session_is_fenced(session_id) || db.session_has_pending_intent(session_id);
        if !tracked {
            let on_disk = transcripts::scoped_intent::intent_path(db.data_dir(), session_id)
                .is_some_and(|path| path.exists());
            if !on_disk {
                continue;
            }
            db.mark_pending_intent(session_id, None);
            attempted.push(session_id.clone());
            if let Err(error) = recover_one_scoped_intent(db, session_id) {
                db.fence_session(session_id);
                tracing::warn!(%error, candidate = %session_id, "scoped-delete catalog recovery deferred; session fenced");
            }
        }
        if db.session_is_fenced(session_id) || db.session_has_pending_intent(session_id) {
            unresolved.push(session_id.clone());
        }
    }
    (attempted, unresolved)
}

/// Open-time discovery and replay (end of `Database::open`, after
/// boot/collaboration maintenance): the one directory scan of
/// intent filenames happens here. Discovered sessions are marked
/// pending first, so a corrupt or failing intent stays tracked and
/// fenced for targeted retry instead of being forgotten; each is
/// then replayed by its exact path. Failures fence their session
/// instead of failing the open itself.
pub(crate) fn recover_scoped_intents_at_open(db: &Database) {
    transcripts::scoped_intent::cleanup_stale_temps(db.data_dir());
    for session_id in transcripts::scoped_intent::list_intent_sessions(db.data_dir()) {
        db.mark_pending_intent(&session_id, None);
    }
    let _ = recover_tracked_scoped_intents(db);
    // Orphan stage blobs with no journal (interrupted staging, or
    // a post-clear removal lost across a crash) reclaim beside the
    // intent scan in ONE grouped enumeration; referenced and
    // ambiguous evidence is preserved by the reclaim rules.
    reclaim_orphan_stage_files_at_open(db);
}

/// Bounded scoped rewrite: like [`rewrite_transcript_from`], plus the
/// `retired_roots` families lose their `message_revisions` index rows inside
/// the rewrite's own backfill transaction, so the transcript reseat and the
/// retirement commit — or roll back — together. Only the scoped turn/after
/// delete passes roots here; every other caller keeps the plain rewrite.
fn rewrite_transcript_from_retiring(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    messages: &[UiMessage],
    already_stored: &[String],
    retired_roots: &[String],
    fast_discarded: Option<&[String]>,
) -> Result<RewritePlantInfo> {
    // The guard writes from the OLD transcript, which is the preimage read
    // before this rewrite replaces it — and it only runs when a family is
    // actually dropped, so a rewrite that drops nothing pays no extra projection.
    // Plan-carrying publications (activate/truncate) bypass this
    // function entirely — they call `publish_and_commit_publication`
    // directly and defer archives to the plan's post-publication
    // appends — so this guard applies only to non-plan rewrites; it
    // is not what makes any plan path safe.
    if !dropped_revision_roots(db, session_id, messages, already_stored)?.is_empty() {
        let before = preimage.messages(db, session_id)?;
        archive_dropped_live_branches(db, session_id, &before, messages, already_stored)?;
    }
    rewrite_transcript_body_retiring(
        db,
        session_id,
        preimage,
        messages,
        retired_roots,
        fast_discarded,
        None,
    )
}

/// [`rewrite_transcript_from_retiring`] carrying a durable
/// scoped-delete intent: the intent is marked pending (with its
/// in-memory evidence) and rides the rewrite funnel's guarded
/// publish, so a crash between the file swap and the index commit
/// replays by exact pre/post digests. Returns the replaceable
/// (post-publish stamp, post-transaction token) plant pair.
fn rewrite_transcript_body_retiring_intent(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    messages: &[UiMessage],
    retired_roots: &[String],
    fast_discarded: Option<&[String]>,
    intent: Option<transcripts::scoped_intent::Payload>,
) -> Result<RewritePlantInfo> {
    // The guard writes from the OLD transcript, exactly as the
    // non-intent entry above.
    if !dropped_revision_roots(db, session_id, messages, &[])?.is_empty() {
        let before = preimage.messages(db, session_id)?;
        archive_dropped_live_branches(db, session_id, &before, messages, &[])?;
    }
    rewrite_transcript_body_retiring_impl(
        db,
        session_id,
        preimage,
        messages,
        retired_roots,
        fast_discarded,
        intent,
    )
}

/// The rewrite itself, with no regard for the revisions the caller drops.
fn rewrite_transcript_body_retiring(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    messages: &[UiMessage],
    retired_roots: &[String],
    fast_discarded: Option<&[String]>,
    intent: Option<transcripts::scoped_intent::Payload>,
) -> Result<RewritePlantInfo> {
    rewrite_transcript_body_retiring_impl(
        db,
        session_id,
        preimage,
        messages,
        retired_roots,
        fast_discarded,
        intent,
    )
}

fn rewrite_transcript_body_retiring_impl(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    messages: &[UiMessage],
    retired_roots: &[String],
    fast_discarded: Option<&[String]>,
    intent: Option<transcripts::scoped_intent::Payload>,
) -> Result<RewritePlantInfo> {
    let session_created = session_created_at(db, session_id)?;
    crate::session_collaboration::validate_replacement(messages, &preimage.records)?;
    let (records, texts) = records_and_texts(messages);
    let compactions = restamp_for_rewrite(
        &records,
        &rewrite_compactions(&preimage.records, &records, &preimage.compactions)?,
    );
    // Exact pre-transition source for the intent and the plant pair:
    // sampled before this publish, while the preimage still stands.
    let pre_stamp = transcripts::transcript_source_stamp(db.data_dir(), session_id);
    let post_stamp = if let Some(mut payload) = intent {
        if payload.pre_stamp.is_empty() {
            if let Some(stamp) = &pre_stamp {
                payload.pre_stamp = stamp.encode();
            }
        }
        db.mark_pending_intent(session_id, Some(&payload));
        transcripts::write_transcript_with_compactions_intent(
            db.data_dir(),
            session_id,
            &session_created,
            &records,
            &compactions,
            payload,
        )?
    } else {
        transcripts::write_transcript_with_compactions_stamped(
            db.data_dir(),
            session_id,
            &session_created,
            &records,
            &compactions,
        )?
    };
    let conn = db.conn();
    // Ordinary scoped turn/after deletes may keep every validated survivor
    // row in place (see scoped_delete_fast_path). The file above is already
    // the authoritative rewrite either way; NotEligible falls through to
    // the full reseat below against that same file content.
    if let Some(discarded) = fast_discarded {
        let outcome = scoped_delete_fast_path::apply(
            conn,
            session_id,
            &records,
            &texts,
            discarded,
            retired_roots,
            now_ms(),
        )?;
        if let scoped_delete_fast_path::FastDeleteOutcome::Applied(token) = outcome {
            return Ok((post_stamp, token));
        }
    }
    let token = reseat_live_rows(db, session_id, &records, &texts, retired_roots)?;
    Ok((post_stamp, token))
}

/// Reseat every index row from the already-rewritten transcript records,
/// carrying each survivor's owning turn across, retiring `retired_roots`
/// families in the same transaction. The file has already been published
/// by the caller; this is the index half of a rewrite.
fn reseat_live_rows(
    db: &Database,
    session_id: &str,
    records: &[MessageRecord],
    texts: &[Option<String>],
    retired_roots: &[String],
) -> Result<Option<crate::db::CertCounters>> {
    let conn = db.conn();
    // Scoped FULL commit: this reseat is the index half of an
    // intent-carrying publish, so its commit is the durable barrier
    // that lets the caller unlink the intent afterwards. No FTS
    // integrity scan runs here: survivor rows are dropped and
    // reinserted from the transcript, and their INSERT triggers
    // maintain the index exactly as the baseline path always did.
    let tx = ImmediateGuard::begin_full_sync(conn)?;
    // A rewrite reseats every index row, so the turn each surviving message was
    // produced in has to be carried across it. Dropping it here cost the whole
    // session its turn/token attribution on any regenerate. Snapshot
    // under the write lock so no survivor turn can move mid-reseat.
    let mut owning_turns: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT id, turn_id FROM messages
             WHERE session_id = ?1 AND turn_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, turn_id) = row?;
            owning_turns.insert(id, turn_id);
        }
    }
    tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
        .execute(params![session_id])?;
    for (seq, record) in records.iter().enumerate() {
        insert_index_row(
            &tx,
            session_id,
            seq as i64,
            owning_turns.get(&record.id).map(String::as_str),
            record,
            texts[seq].as_deref(),
        )?;
    }
    if !retired_roots.is_empty() {
        let mut retire = tx.prepare_cached(
            "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
        )?;
        for root in retired_roots {
            retire.execute(params![session_id, root])?;
        }
    }
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![records.len() as i64, now_ms(), session_id])?;
    // In-transaction fence sample, after this transaction's own
    // mutations; the plant token is the settled sample captured by
    // `commit` inseparably with COMMIT (which already includes the
    // commit's own FTS flush), admitted only when the external
    // fences did not move in between. See `settle_cert_token`.
    let in_tx = Database::cert_counters_on(&tx);
    let settled = tx.commit()?;
    Ok(settle_cert_token(in_tx, settled))
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteMessagesResult {
    pub ok: bool,
    pub session_id: String,
    pub deleted_ids: Vec<String>,
    pub kept_count: i64,
    pub last_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteMessageOptionsResult {
    pub ok: bool,
    pub session_id: String,
    pub message_id: String,
    pub scopes: Vec<String>,
    pub revision_count: i64,
    pub active_revision: i64,
}

/// The independent-top-level anchor rule every scoped deletion enforces.
fn validate_scoped_delete_anchor(target: &UiMessage) -> Result<()> {
    if target.role != "user" {
        return Err(anyhow!(
            "INVALID_PARAMS: messageId must reference a user message"
        ));
    }
    if target.parent_tool_call_id.is_some() || target.nested_parent_tool_call_id.is_some() {
        return Err(anyhow!(
            "INVALID_PARAMS: messageId must reference a top-level user message"
        ));
    }
    if target.steering == Some(true) {
        return Err(anyhow!(
            "INVALID_PARAMS: messageId must reference an independent user message"
        ));
    }
    if target.session_message.is_some() {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        ));
    }
    Ok(())
}

/// The stable regenerate family key of one anchor row.
fn revision_family_root(anchor: &UiMessage) -> String {
    revision_family_root_from(anchor.revision_root_id.as_deref(), anchor.id.as_str())
}

/// The family key from the stamped root alone: a trimmed non-empty stamp
/// wins, otherwise the anchor's own id. Shared with the light delete-options
/// projection so both reads key the family identically.
fn revision_family_root_from(stamped_root: Option<&str>, anchor_id: &str) -> String {
    stamped_root
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(anchor_id)
        .to_string()
}

/// Resolve the anchor's current revision exactly as revision deletion does:
/// the stamped active revision when it names a stored variant, else the sole
/// variant, else the unique active variant; anything else is a conflict.
fn resolve_current_revision(anchor: &UiMessage, family_rows: &[RevisionFamilyRow]) -> Result<i64> {
    resolve_current_revision_from_stamp(anchor.active_revision.unwrap_or(0), family_rows)
}

/// The stamp-based core of [`resolve_current_revision`], shared with the
/// light delete-options projection.
fn resolve_current_revision_from_stamp(
    stamped: i64,
    family_rows: &[RevisionFamilyRow],
) -> Result<i64> {
    let db_active: Vec<i64> = family_rows
        .iter()
        .filter(|row| row.is_active)
        .map(|row| row.revision_index)
        .collect();
    if stamped > 0 && family_rows.iter().any(|row| row.revision_index == stamped) {
        Ok(stamped)
    } else if family_rows.len() == 1 {
        Ok(family_rows[0].revision_index)
    } else if db_active.len() == 1 {
        Ok(db_active[0])
    } else {
        Err(anyhow!(
            "CONFLICT: current revision cannot be resolved for this message"
        ))
    }
}

/// Read-only scope availability for one scoped-delete anchor, selected from
/// the canonical transcript with the same anchor rule and `turn_range_end`
/// boundary the scoped deletion itself uses. This is availability only:
/// mutation-time guards (protected rows, running turns beyond the anchor,
/// stale revision) still decide whether a later delete succeeds.
///
/// The streamed light projection in [`delete_options`] answers whenever it
/// can prove the same result; every doubt falls back to the full hydration
/// in [`delete_message_options_full`], which stays the semantic oracle.
pub fn delete_message_options(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<DeleteMessageOptionsResult> {
    ensure_scoped_delete_recovered(db, session_id)?;
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err(anyhow!("INVALID_PARAMS: messageId required"));
    }
    match delete_options::try_delete_message_options(db, session_id, message_id) {
        Some(result) => result,
        _ => delete_message_options_full(db, session_id, message_id),
    }
}

/// The original full-hydration path: parse every record and compaction,
/// dedupe and overlay, project every row to `UiMessage`, then apply the
/// anchor, guard, revision, and boundary rules above. Retained verbatim as
/// the fallback for every case the light projection cannot prove.
fn delete_message_options_full(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<DeleteMessageOptionsResult> {
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err(anyhow!("INVALID_PARAMS: messageId required"));
    }
    if session_summary(db, session_id)?.is_none() {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    let preimage = TranscriptPreimage::read(db, session_id)?;
    let messages = preimage.messages(db, session_id)?;
    let index = messages
        .iter()
        .position(|message| message.id == message_id)
        .ok_or_else(|| anyhow!("NOT_FOUND: messageId is not in this session"))?;
    let target = &messages[index];
    validate_scoped_delete_anchor(target)?;
    let ownership = reliable_turn_ownership(db, session_id)?;
    // A running anchor turn fails observably; the discard guard also keeps
    // the protected-row refusal identical to the mutation path.
    guard_scoped_discard(db, session_id, &ownership, std::slice::from_ref(target))?;
    let root_user_id = revision_family_root(target);
    let family_rows = revision_family_rows(db, session_id, &root_user_id)?;
    let (revision_count, active_revision) = if family_rows.is_empty() {
        (1, 1)
    } else {
        (
            family_rows.len() as i64,
            resolve_current_revision(target, &family_rows)?,
        )
    };
    let mut scopes = Vec::new();
    if revision_count > 1 {
        scopes.push("revision".to_string());
    }
    scopes.push("turn".to_string());
    if turn_range_end(&messages, index, &ownership) < messages.len() {
        scopes.push("after".to_string());
    }
    Ok(DeleteMessageOptionsResult {
        ok: true,
        session_id: session_id.to_string(),
        message_id: message_id.to_string(),
        scopes,
        revision_count,
        active_revision,
    })
}

/// Delete one message or one whole user turn from the canonical transcript.
///
/// Legacy ids-only selection: any non-user target removes only itself; a user
/// target removes its corrected turn range (through the next independent main
/// user, excluding hidden child and same-turn steering rows).
pub fn delete_messages(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> Result<DeleteMessagesResult> {
    delete_messages_scoped(db, session_id, message_id, None, None)
}

/// A proven scoped-delete plan over the light projection: the exact
/// discarded ids (live order), the physical id sequence it was proven
/// against, revision families to retire, and — for a revision deletion
/// whose only survivor would be none — the family root to clear.
struct SpliceScopedPlan {
    discarded_ids: Vec<String>,
    physical_ids: Vec<String>,
    retired_roots: Vec<String>,
    revision_root: Option<String>,
    /// Projected index columns of the inline survivors, keyed by id
    /// (packed survivors' columns ride on the splice proof). Commit
    /// refuses on any DB column drift vs these projections, exactly as
    /// the scoped fast path does, so the full reseat still repairs it.
    index_columns: HashMap<String, transcripts::child_pack::IndexColumns>,
}

/// Whether the snapshot sidecar holds any bytes (the same existence test
/// the light delete-options projection uses). Only the survivor-empty
/// revision splice still falls back on a non-empty sidecar; turn/after
/// splices let the splice proof decide overlay safety (see
/// `prepare_splice_discard`), whose producer-shape preservation keeps
/// every field the light plan and guards read unchanged.
fn splice_sidecar_nonempty(data_dir: &std::path::Path, session_id: &str) -> bool {
    let path = match transcripts::transcript_path(data_dir, session_id) {
        Ok(path) => path.with_extension("snapshots.jsonl"),
        Err(_) => return true,
    };
    match std::fs::metadata(&path) {
        Ok(metadata) => metadata.len() > 0,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// The `guard_scoped_discard` refusals over light projections, with the
/// full path's exact wording.
fn light_discard_guard(
    db: &Database,
    session_id: &str,
    ownership: &HashMap<String, String>,
    discarded: &[delete_options::LightProjection],
) -> Result<()> {
    if discarded.iter().any(|row| row.session_message_present) {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        ));
    }
    let conn = db.conn();
    let mut stmt =
        conn.prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")?;
    let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut running = std::collections::HashSet::new();
    for row in rows {
        running.insert(row?);
    }
    if discarded.iter().any(|row| {
        ownership
            .get(&row.id)
            .is_some_and(|turn_id| running.contains(turn_id))
    }) {
        return Err(anyhow!(
            "CONFLICT: cannot delete messages owned by a running turn"
        ));
    }
    Ok(())
}

/// The stored-row projection both survivor gates stream: one SQL
/// text and one decode shared by the digest pass and the per-row
/// columns comparison, so row count, sequence/id order, column
/// decoding (including the borrowed `text`), and discarded-row
/// handling exist exactly once.
const SURVIVOR_ROW_SQL: &str = "SELECT seq, id, role, tool_name, is_error, text, created_at, streaming FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC";

/// One decoded stored `messages` row. `text` borrows the row's
/// stored value (valid until the next row step, consumed inside
/// the iteration); every other field is owned.
struct StoredSurvivorRow<'a> {
    seq: i64,
    id: String,
    role: String,
    tool_name: Option<String>,
    is_error: i64,
    text: Option<&'a str>,
    created_at: i64,
    streaming: Option<i64>,
}

/// Decode every selected column of one row, in column order. Any
/// read error, a non-text stored `text` (a BLOB/integer/real never
/// decodes as the owned String read did), or invalid UTF-8 refuses
/// (`None`) exactly as the former collecting comparisons refused.
fn decode_stored_survivor_row<'a>(row: &'a rusqlite::Row<'_>) -> Option<StoredSurvivorRow<'a>> {
    Some(StoredSurvivorRow {
        seq: row.get(0).ok()?,
        id: row.get(1).ok()?,
        role: row.get(2).ok()?,
        tool_name: row.get(3).ok()?,
        is_error: row.get(4).ok()?,
        text: match row.get_ref(5).ok()? {
            rusqlite::types::ValueRef::Null => None,
            rusqlite::types::ValueRef::Text(bytes) => Some(std::str::from_utf8(bytes).ok()?),
            _ => return None,
        },
        created_at: row.get(6).ok()?,
        streaming: row.get(7).ok()?,
    })
}

/// Stream every stored row for the session in `seq` order, once:
/// full decode per row, exact count/sequence/id-order validation
/// against the physical ids, and the discarded range skipped
/// after decode (a read error on a discarded row still refuses,
/// as the collecting read did). Each surviving row is handed to
/// `visit` with its `text` borrowed; a `false` verdict stops the
/// walk and refuses. Returns `false` on any refusal.
fn for_each_survivor_row<F>(
    db: &Database,
    session_id: &str,
    physical_ids: &[String],
    discarded: &std::collections::HashSet<String>,
    mut visit: F,
) -> bool
where
    F: FnMut(&StoredSurvivorRow<'_>) -> bool,
{
    let conn = db.conn();
    let mut stmt = match conn.prepare_cached(SURVIVOR_ROW_SQL) {
        Ok(stmt) => stmt,
        Err(_) => return false,
    };
    let mut rows = match stmt.query(params![session_id]) {
        Ok(rows) => rows,
        Err(_) => return false,
    };
    let mut position = 0usize;
    loop {
        let Some(row) = (match rows.next() {
            Ok(row) => row,
            Err(_) => return false,
        }) else {
            break;
        };
        let Some(stored) = decode_stored_survivor_row(row) else {
            return false;
        };
        if position >= physical_ids.len()
            || stored.seq != position as i64
            || stored.id != physical_ids[position]
        {
            return false;
        }
        position += 1;
        if discarded.contains(stored.id.as_str()) {
            continue;
        }
        if !visit(&stored) {
            return false;
        }
    }
    position == physical_ids.len()
}

/// One streamed stored-row pass shared by the digest-based survivor
/// checks, over [`for_each_survivor_row`]: inline survivors are
/// compared row-by-row in this same pass, and packed survivors are
/// folded into the columns hasher in physical order. Returns the
/// hasher and the packed fold count, or `None` on any mismatch,
/// drift, or read error (the caller refuses the splice exactly as
/// the collecting comparison did).
fn survivor_stream_pass(
    db: &Database,
    session_id: &str,
    physical_ids: &[String],
    discarded: &std::collections::HashSet<String>,
    inline: &HashMap<String, transcripts::child_pack::IndexColumns>,
    retained_metas: &[transcripts::child_pack::ChildRefMeta],
) -> Option<(sha2::Sha256, usize)> {
    let packed_ids: std::collections::HashSet<&str> =
        retained_metas.iter().map(|meta| meta.id.as_str()).collect();
    let mut hasher = transcripts::retained_proof::columns_digest_hasher();
    let mut packed_hashed = 0usize;
    // Every inline survivor is compared in this same pass, proof or no
    // proof: a packed proof hit can never mask inline drift.
    let complete = for_each_survivor_row(db, session_id, physical_ids, discarded, |stored| {
        if !packed_ids.contains(stored.id.as_str()) {
            let Some(columns) = inline.get(stored.id.as_str()) else {
                return false;
            };
            stored.role == columns.role
                && stored.tool_name == columns.tool_name
                && stored.is_error == i64::from(columns.is_error)
                && stored.text == columns.text.as_deref()
                && stored.created_at == columns.created_at_ms
                && stored.streaming == Some(columns.streaming)
        } else {
            let Some(streaming) = stored.streaming else {
                return false;
            };
            // The schema carries no CHECK on `is_error`: a stored
            // value outside 0/1 is drift, never a boolean. Folding
            // it as `!= 0` would let `2` digest as `true` and match
            // a frame-derived `true` (a false positive the former
            // proof-hit coercion accepted); every digest path now
            // refuses it instead. The per-row comparison below
            // already refused it by exact equality.
            if stored.is_error != 0 && stored.is_error != 1 {
                return false;
            }
            transcripts::retained_proof::update_columns_digest_borrowed(
                &mut hasher,
                &stored.id,
                &stored.role,
                stored.tool_name.as_deref(),
                stored.is_error != 0,
                stored.text,
                stored.created_at,
                streaming,
            );
            packed_hashed += 1;
            true
        }
    });
    if complete {
        Some((hasher, packed_hashed))
    } else {
        None
    }
}

/// Whether every survivor's stored `messages` columns already equal
/// their transcript projections (inline columns from the plan stream,
/// packed columns from the splice proof). The scoped fast path refuses
/// on any drift so the full reseat repairs it; the splice must refuse
/// identically, before anything is renamed.
fn survivor_inline_and_proof_match(
    db: &Database,
    session_id: &str,
    physical_ids: &[String],
    discarded: &std::collections::HashSet<String>,
    inline: &HashMap<String, transcripts::child_pack::IndexColumns>,
    proof: Option<transcripts::retained_proof::RetainedProof>,
    retained_metas: &[transcripts::child_pack::ChildRefMeta],
) -> bool {
    use sha2::Digest as _;
    let Some((hasher, packed_hashed)) = survivor_stream_pass(
        db,
        session_id,
        physical_ids,
        discarded,
        inline,
        retained_metas,
    ) else {
        return false;
    };
    if retained_metas.is_empty() {
        // No packed rows at all: the inline pass above IS the whole check
        // (every survivor had an inline entry and matched, or the pass
        // refused). Only reachable defensively — callers use this helper
        // only on a proof hit, which requires retained packed rows.
        return true;
    }
    // Packed side: the proof must still be live for the same source, and
    // the stored packed columns hashed in this pass must equal its digest.
    let Some(proof) = proof else {
        return false;
    };
    let Some(current) =
        transcripts::retained_proof::lookup(db.data_dir(), session_id, retained_metas)
    else {
        return false;
    };
    current == proof
        && packed_hashed == retained_metas.len()
        && <[u8; 32]>::from(hasher.finalize()) == proof.columns_digest
}

/// Survivor check for an eligible strict miss: preparation verified
/// every retained frame in its sole pass and folded both digests
/// from those frame-derived columns, so commit revalidates the
/// stored rows against that same-pass digest — streamed one row at
/// a time, inline survivors compared row-by-row in the same pass —
/// instead of against a retained per-row columns map. The database
/// is never the digest's source: the packed digest is recomputed
/// from the retained refs and must equal the folded one, every
/// retained packed row must fold, and the stored columns digest
/// must equal the frame-derived one; any doubt refuses the splice
/// for the full reseat, exactly as the per-row comparison refused
/// on drift. No live-proof lookup is required: the digests being
/// checked are this preparation's own, already fenced by its
/// end-of-preparation stamp recheck.
fn survivor_inline_and_digest_match(
    db: &Database,
    session_id: &str,
    physical_ids: &[String],
    discarded: &std::collections::HashSet<String>,
    inline: &HashMap<String, transcripts::child_pack::IndexColumns>,
    retained_metas: &[transcripts::child_pack::ChildRefMeta],
    digests: transcripts::retained_proof::RetainedProof,
) -> bool {
    use sha2::Digest as _;
    if retained_metas.is_empty() {
        return false;
    }
    if transcripts::retained_proof::packed_refs_digest_of(retained_metas) != digests.packed_digest {
        return false;
    }
    let Some((hasher, packed_hashed)) = survivor_stream_pass(
        db,
        session_id,
        physical_ids,
        discarded,
        inline,
        retained_metas,
    ) else {
        return false;
    };
    packed_hashed == retained_metas.len()
        && <[u8; 32]>::from(hasher.finalize()) == digests.columns_digest
}

/// The survivor-column gate both scoped splice commit points share:
/// a valid certificate skips the scan entirely, a proof hit
/// revalidates against the live proof, an eligible strict miss
/// revalidates against its same-pass folded digests, and every
/// other preparation (tail/revision-style, over-bound, empty)
/// keeps the per-row columns comparison.
fn splice_survivor_columns_match(
    db: &Database,
    session_id: &str,
    physical_ids: &[String],
    discarded: &std::collections::HashSet<String>,
    inline: &HashMap<String, transcripts::child_pack::IndexColumns>,
    proof: &transcripts::SpliceProof,
    certified_skip: bool,
) -> bool {
    if certified_skip {
        return true;
    }
    if proof.retained_proof.is_some() {
        survivor_inline_and_proof_match(
            db,
            session_id,
            physical_ids,
            discarded,
            inline,
            proof.retained_proof,
            &proof.retained_metas,
        )
    } else if let Some(digests) = proof.retained_digests {
        survivor_inline_and_digest_match(
            db,
            session_id,
            physical_ids,
            discarded,
            inline,
            &proof.retained_metas,
            digests,
        )
    } else {
        survivor_columns_match(
            db,
            session_id,
            physical_ids,
            discarded,
            inline,
            &proof.retained_columns,
        )
    }
}

fn survivor_columns_match(
    db: &Database,
    session_id: &str,
    physical_ids: &[String],
    discarded: &std::collections::HashSet<String>,
    inline: &HashMap<String, transcripts::child_pack::IndexColumns>,
    packed: &HashMap<String, transcripts::child_pack::IndexColumns>,
) -> bool {
    // Same streamed traversal and verdicts as the former
    // whole-column materialization (exact row count, sequence and
    // id order, per-survivor column equality against the packed
    // map first and then the inline map, any read error refuses
    // — including a stored `is_error` outside 0/1, which exact
    // equality with a boolean column already refused), without
    // holding every stored text resident.
    for_each_survivor_row(db, session_id, physical_ids, discarded, |stored| {
        let Some(columns) = packed
            .get(stored.id.as_str())
            .or_else(|| inline.get(stored.id.as_str()))
        else {
            return false;
        };
        stored.role == columns.role
            && stored.tool_name == columns.tool_name
            && stored.is_error == i64::from(columns.is_error)
            && stored.text == columns.text.as_deref()
            && stored.created_at == columns.created_at_ms
            && stored.streaming == Some(columns.streaming)
    })
}

/// Prove a scoped turn/after (or survivor-empty revision) discard from
/// the light projection only: per-row id/role/parentage/steering/
/// session/revision fields read from owner lines and verbatim ref meta,
/// exactly as `delete_options` proves availability, plus the transcript
/// -authoritative metadata the turn bound needs. Returns `None` on any
/// doubt (caller runs the full preimage path, mutation-free), and
/// `Some(Err)` only for refusals proven identical to the full path.
/// The database sequence is validated against the physical ids by the
/// caller's survivor comparison before any rename, so the splice
/// commit never has to guess the index state; turn ownership
/// is read from the DB but every row field it is combined with comes
/// from the transcript lines just streamed.
fn try_splice_scoped_plan(
    db: &Database,
    session_id: &str,
    message_id: &str,
    scope: &str,
    expected_revision: Option<i64>,
) -> Option<Result<SpliceScopedPlan>> {
    use std::collections::{HashMap, HashSet};
    use std::io::{BufRead, BufReader};

    session_summary(db, session_id).ok()?.as_ref()?;
    // Turn/after splices with a nonempty snapshot sidecar are decided by
    // the splice proof itself: it pure-discards producer-shaped overlays
    // over retained inline Task rows (launch lines and sidecar entries
    // stay byte-identical), and returns no proof (full rewrite) on any
    // other overlay shape. The survivor-empty revision splice keeps the
    // blanket exclusion — its materialization stays on the locked full
    // path when a sidecar exists.
    if scope == "revision" && splice_sidecar_nonempty(db.data_dir(), session_id) {
        return None;
    }
    let data_dir = db.data_dir();
    let layout = transcripts::layout::session_layout(data_dir, session_id).ok()?;
    let path = transcripts::transcript_path(data_dir, session_id).ok()?;
    let metadata = std::fs::metadata(&path).ok()?;
    if metadata.len() == 0 || metadata.len() != layout.file_len {
        return None;
    }
    let mut by_offset: HashMap<u64, usize> = HashMap::new();
    for (index, offset) in layout.message_offsets.iter().enumerate() {
        by_offset.insert(*offset, index);
    }
    let file = std::fs::File::open(&path).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut offset: u64 = 0;
    let mut rows: Vec<delete_options::LightProjection> = Vec::new();
    let mut physical_ids: Vec<String> = Vec::with_capacity(layout.message_offsets.len());
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut index_columns: HashMap<String, transcripts::child_pack::IndexColumns> = HashMap::new();
    let mut header_done = false;
    loop {
        line.clear();
        let read = reader.read_line(&mut line).ok()?;
        if read == 0 {
            break;
        }
        if !line.ends_with('\n') {
            return None;
        }
        let trimmed = line.trim_end();
        if !header_done {
            header_done = true;
            if transcripts::sniff_line_kind(trimmed) != Some("session") {
                return None;
            }
        } else if let Some(&index) = by_offset.get(&offset) {
            let projection = if let Some(meta) = layout.child_ref(index) {
                let reference = transcripts::child_pack::parse_ref_line(trimmed).ok()?;
                if reference.meta_index() != *meta {
                    return None;
                }
                delete_options::projection_from_child_ref(&reference)
            } else {
                if transcripts::sniff_line_kind(trimmed) != Some("message") {
                    return None;
                }
                let record: MessageRecord = serde_json::from_str(trimmed).ok()?;
                index_columns.insert(record.id.clone(), index_columns_of(&record));
                delete_options::projection_from_record(&record)
            };
            if !seen_ids.insert(projection.id.clone()) {
                return None;
            }
            physical_ids.push(projection.id.clone());
            rows.push(projection);
        }
        offset += read as u64;
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    if !header_done || offset != layout.file_len || rows.len() != layout.message_offsets.len() {
        return None;
    }
    // No standalone seq/id scan here: the stored sequence is proven
    // against these physical ids by the survivor all-column comparison
    // every splice caller runs before renaming (it reads seq in that
    // same pass), and revalidated independently inside the commit
    // transaction. Any drift refuses the splice and takes the full
    // reseat path, which repairs it.
    let anchor_slot = rows.iter().position(|row| row.id == message_id)?;
    let anchor = &rows[anchor_slot];
    // Anchor rule, in the full path's order and wording.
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
    let ownership = reliable_turn_ownership(db, session_id).ok()?;
    // The turn bound over light rows, mirroring `turn_range_end`.
    let anchor_owner = ownership.get(&anchor.id);
    let mut turn_end = anchor_slot + 1;
    while turn_end < rows.len() {
        let row = &rows[turn_end];
        if row.role == "user" && !(row.parent_present || row.nested_present) {
            let same_turn = match (anchor_owner, ownership.get(&row.id)) {
                (Some(a), Some(r)) => Some(a == r),
                _ => None,
            };
            let boundary = match same_turn {
                Some(same) => !same,
                None => row.steering != Some(true),
            };
            if boundary {
                break;
            }
        }
        turn_end += 1;
    }
    // Indexed roots the kept rows no longer start: the full path would
    // archive those live branches before rewriting. Archiving is a
    // payload write this splice never does, so any such root (other
    // than the revision root a survivor-empty revision deletion clears
    // itself) makes the plan fall back, mutation-free.
    let indexed_roots = fresh_indexed_roots(db, session_id).ok()?;
    let kept_has_branch_start = |kept: &[delete_options::LightProjection], root: &str| {
        kept.iter().any(|row| {
            row.id == root || (row.role == "user" && row.revision_root_id.as_deref() == Some(root))
        })
    };
    let build_plan = |discard: &[delete_options::LightProjection],
                      revision_root: Option<String>|
     -> Option<Result<SpliceScopedPlan>> {
        let kept: Vec<delete_options::LightProjection> = rows
            .iter()
            .filter(|row| !discard.iter().any(|d| d.id == row.id))
            .cloned()
            .collect();
        for root in &indexed_roots {
            if revision_root.as_deref() == Some(root.as_str()) {
                continue;
            }
            if !kept_has_branch_start(&kept, root) {
                return None;
            }
        }
        Some(Ok(SpliceScopedPlan {
            discarded_ids: discard.iter().map(|r| r.id.clone()).collect(),
            physical_ids: physical_ids.clone(),
            retired_roots: Vec::new(),
            revision_root,
            index_columns: index_columns.clone(),
        }))
    };
    match scope {
        "turn" => {
            let discard = &rows[anchor_slot..turn_end];
            if let Err(e) = light_discard_guard(db, session_id, &ownership, discard) {
                // The light guard reads raw (un-overlaid) rows. With a
                // nonempty snapshot sidecar a non-producer overlay may
                // replace a discarded row's metadata — including the
                // `sessionMessage` presence this refusal rests on — so
                // the raw refusal is uncertain: defer to the full
                // overlaid authorization below, which re-runs the same
                // guard over effective rows and refuses identically
                // when the overlay keeps the refusal ground. No check
                // is weakened; only its owner changes.
                if splice_sidecar_nonempty(db.data_dir(), session_id) {
                    return None;
                }
                return Some(Err(e));
            }
            build_plan(discard, None)
        }
        "after" => {
            let discard = &rows[turn_end..];
            if let Err(e) = light_discard_guard(db, session_id, &ownership, discard) {
                if splice_sidecar_nonempty(db.data_dir(), session_id) {
                    return None;
                }
                return Some(Err(e));
            }
            build_plan(discard, None)
        }
        "revision" => {
            let root = revision_family_root_from(anchor.revision_root_id.as_deref(), &anchor.id);
            let family_rows = match revision_family_rows(db, session_id, &root) {
                Ok(rows) => rows,
                Err(_) => return None,
            };
            if family_rows.is_empty() {
                return None;
            }
            let current = match resolve_current_revision_from_stamp(
                anchor.active_revision.unwrap_or(0),
                &family_rows,
            ) {
                Ok(c) => c,
                Err(e) => return Some(Err(e)),
            };
            let expected = expected_revision?;
            if current != expected {
                return Some(Err(anyhow!(
                    "CONFLICT: expectedRevision {expected} does not match current revision {current}"
                )));
            }
            let discard = &rows[anchor_slot..];
            if let Err(e) = light_discard_guard(db, session_id, &ownership, discard) {
                return Some(Err(e));
            }
            // Survivor-variant materialization is the full path's work:
            // a non-empty survivor set, a live/missing/empty payload, or
            // any read doubt falls back before anything is appended.
            for row in &family_rows {
                if row.revision_index == current {
                    continue;
                }
                match transcripts::read_revision(data_dir, session_id, &root, row.revision_index) {
                    Ok(Some(transcripts::RevisionPayload::Stored(rec)))
                        if !rec.messages.is_empty() =>
                    {
                        return None;
                    }
                    _ => return None,
                }
            }
            build_plan(discard, Some(root))
        }
        _ => None,
    }
}

/// A manual `BEGIN IMMEDIATE` transaction on a shared `&Connection`
/// (rusqlite offers no unchecked immediate transaction on `&self`):
/// validation and mutation commit atomically against other writers,
/// and drop without commit rolls back.
///
/// `begin_full_sync` additionally raises `PRAGMA synchronous` to
/// `FULL` for the transaction's own commit — the scoped durability
/// barrier for intent-carrying scoped deletes, replacing any global
/// WAL checkpoint — and restores the exact prior mode on every exit
/// path (commit, rollback, commit failure, drop). A failed COMMIT
/// rolls the transaction back before the guard is released, so the
/// connection is never reused with a transaction still open.
struct ImmediateGuard<'a> {
    conn: &'a crate::db::Connection,
    done: bool,
    restore_synchronous: Option<i64>,
}

fn read_synchronous_mode(conn: &crate::db::Connection) -> Result<i64> {
    conn.query_row(
        "PRAGMA synchronous",
        [],
        |row| match row.get::<_, rusqlite::types::Value>(0)? {
            rusqlite::types::Value::Integer(n) => Ok(n),
            rusqlite::types::Value::Text(text) => Ok(match text.trim() {
                "OFF" => 0,
                "NORMAL" => 1,
                "FULL" => 2,
                "EXTRA" => 3,
                other => other
                    .parse::<i64>()
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
            }),
            _ => Err(rusqlite::Error::InvalidQuery),
        },
    )
    .map_err(Into::into)
}

/// Settle an in-transaction counter sample against the post-COMMIT
/// settled sample. The settled token is adopted only when both
/// samples exist and the external-write fences
/// (`data_version`/`schema_version`) are unchanged: an external
/// commit/DDL landing between COMMIT and the settled sample (or a
/// failed counter read) yields `None`, so planting is refused and
/// the next delete revalidates strictly. `total_changes` is taken
/// from the settled sample — the commit's own flush is part of it,
/// inseparably, with no tolerated delta.
fn settle_cert_token(
    in_tx: Option<crate::db::CertCounters>,
    settled: Option<crate::db::CertCounters>,
) -> Option<crate::db::CertCounters> {
    let in_tx = in_tx?;
    let settled = settled?;
    (settled.1 == in_tx.1 && settled.2 == in_tx.2).then_some(settled)
}

impl<'a> ImmediateGuard<'a> {
    /// `begin` under a scoped `synchronous = FULL` commit barrier:
    /// the prior mode is read first and restored exactly after the
    /// COMMIT (or rollback), including on failure.
    fn begin_full_sync(conn: &'a crate::db::Connection) -> Result<Self> {
        let prior = read_synchronous_mode(conn)?;
        conn.execute_batch("PRAGMA synchronous = FULL;")?;
        match conn.execute_batch("BEGIN IMMEDIATE") {
            Ok(()) => Ok(Self {
                conn,
                done: false,
                restore_synchronous: Some(prior),
            }),
            Err(error) => {
                let _ = conn.execute_batch(&format!("PRAGMA synchronous = {prior};"));
                Err(error.into())
            }
        }
    }

    fn restore_sync_mode(&mut self) {
        if let Some(prior) = self.restore_synchronous.take() {
            let _ = self
                .conn
                .execute_batch(&format!("PRAGMA synchronous = {prior};"));
        }
    }

    /// Commit and, inseparably with the successful COMMIT, capture
    /// the settled certificate counters: sampled immediately after
    /// COMMIT returns, before the synchronous mode is restored and
    /// before any hook or other work can run on this connection.
    /// The sample therefore already includes this commit's own
    /// deferred FTS flush (no guessed tolerance is needed) and
    /// cannot absorb a later write. `None` means a counter read
    /// failed (treated as invalidation, never as trust).
    fn commit(mut self) -> Result<Option<crate::db::CertCounters>> {
        match self.conn.execute_batch("COMMIT") {
            Ok(()) => {
                let settled = Database::cert_counters_on(self.conn);
                self.done = true;
                self.restore_sync_mode();
                Ok(settled)
            }
            Err(error) => {
                // Roll back before reuse: a failed COMMIT can leave
                // the transaction open, and the connection must
                // never carry it into the next operation.
                let _ = self.conn.execute_batch("ROLLBACK");
                self.done = true;
                self.restore_sync_mode();
                Err(error.into())
            }
        }
    }

    fn rollback(mut self) -> Result<()> {
        let result = self.conn.execute_batch("ROLLBACK");
        self.done = true;
        self.restore_sync_mode();
        result.map_err(Into::into)
    }
}

impl std::ops::Deref for ImmediateGuard<'_> {
    type Target = crate::db::Connection;

    fn deref(&self) -> &Self::Target {
        self.conn
    }
}

impl Drop for ImmediateGuard<'_> {
    fn drop(&mut self) {
        if !self.done {
            let _ = self.conn.execute_batch("ROLLBACK");
            self.restore_sync_mode();
        }
    }
}

/// Outcome of [`commit_splice_scoped_db`]: the applied transaction's
/// settled post-COMMIT counter token, or a strict reseat of the live file
/// (which already rewrote the transcript, so its own plant info is
/// authoritative for any outer plant).
enum SpliceDbOutcome {
    Applied {
        token: Option<crate::db::CertCounters>,
    },
    RepairedViaReseat(Option<RewritePlantInfo>),
}

/// (post-transition stamp, post-transaction counter token) of one
/// rewritten transition — the only pair a certificate plant may use.
type RewritePlantInfo = (String, Option<crate::db::CertCounters>);

/// Commit a proven splice plan against the database: delete exactly the
/// discarded index rows (their trigger clears FTS), resequence the
/// suffix with seq-only updates, retire/clear revision families, and
/// stamp `last_seq` — one transaction, mirroring the fast path's
/// invariants. The stored sequence is revalidated inside the
/// transaction; on mismatch (unreachable while the caller holds the
/// state lock and the plan was proven against the same sequence) the
/// transaction rolls back and the file the splice just published is
/// reseated through the ordinary retiring rewrite.
fn commit_splice_scoped_db(
    db: &Database,
    session_id: &str,
    plan: &SpliceScopedPlan,
    baseline: Option<crate::db::CertCounters>,
) -> Result<SpliceDbOutcome> {
    let conn = db.conn();
    // Scoped FULL commit (see `reseat_live_rows`): this transaction
    // is the durable barrier for the splice's intent.
    let tx = ImmediateGuard::begin_full_sync(conn)?;
    // Test seam proving the write lock is held from here on: an
    // external writer with busy_timeout=0 must be refused inside
    // the transaction that revalidates the counters below.
    cert_race_hook(db, session_id, CertRaceStage::InSpliceTx);
    // Proof-token revalidation inside the write transaction: the
    // baseline token (bound before any validation/status decision)
    // must still describe this connection's counter state — checked
    // here, under the write lock, so no external commit can land
    // between the check and the commit. Any same-connection or
    // external write in that window — survivor text poisoning and
    // direct FTS shadow writes alike — moves a counter and takes
    // the strict reseat below. `None` baseline (no counter
    // readable) never certifies and always reseats.
    let counters_ok = baseline.is_some_and(|token| Database::cert_counters_on(&tx) == Some(token));
    let stored_ok = {
        let mut stmt = tx.prepare_cached(
            "SELECT seq, id FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
        )?;
        let qr = stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut ok = true;
        let mut position = 0usize;
        for row in qr {
            let (seq, id) = row?;
            if position >= plan.physical_ids.len()
                || seq != position as i64
                || id != plan.physical_ids[position]
            {
                ok = false;
                break;
            }
            position += 1;
        }
        ok && position == plan.physical_ids.len()
    };
    if !stored_ok || !counters_ok {
        tx.rollback()?;
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let kept = preimage.messages(db, session_id)?;
        let mut retired = plan.retired_roots.clone();
        if let Some(root) = &plan.revision_root {
            retired.push(root.clone());
        }
        let info = rewrite_transcript_body_retiring_intent(
            db,
            session_id,
            &preimage,
            &kept,
            &retired,
            Some(&plan.discarded_ids),
            // The splice already published its intent under the write
            // lock before this transaction; nothing new is owed here,
            // and the outer caller finishes/plants from `info`.
            None,
        )?;
        return Ok(SpliceDbOutcome::RepairedViaReseat(Some(info)));
    }
    {
        let mut delete =
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND id = ?2")?;
        for id in &plan.discarded_ids {
            delete.execute(params![session_id, id])?;
        }
    }
    let discard_set: std::collections::HashSet<&str> =
        plan.discarded_ids.iter().map(String::as_str).collect();
    {
        let mut resequence =
            tx.prepare_cached("UPDATE messages SET seq = ?1 WHERE session_id = ?2 AND id = ?3")?;
        let mut target: i64 = 0;
        for (position, id) in plan.physical_ids.iter().enumerate() {
            if discard_set.contains(id.as_str()) {
                continue;
            }
            // The in-transaction revalidation above proved the stored
            // seq equals the physical position, so a survivor already
            // at its target needs no write. Ascending targets cannot
            // collide: each new seq was freed by a deleted discard or
            // vacated by an earlier (lower) survivor already moved.
            if position as i64 != target {
                resequence.execute(params![target, session_id, id])?;
            }
            target += 1;
        }
    }
    let mut retire_roots = plan.retired_roots.clone();
    if let Some(root) = &plan.revision_root {
        retire_roots.push(root.clone());
    }
    if !retire_roots.is_empty() {
        let mut retire = tx.prepare_cached(
            "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
        )?;
        for root in &retire_roots {
            retire.execute(params![session_id, root])?;
        }
    }
    let kept_count = (plan.physical_ids.len() - plan.discarded_ids.len()) as i64;
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![kept_count, now_ms(), session_id])?;
    // In-transaction fence sample after this commit's own mutations,
    // still under the write lock; the plant token is the settled
    // sample captured inseparably with COMMIT by `tx.commit()`,
    // admitted only when the external fences did not move (see
    // `settle_cert_token` at `reseat_live_rows`).
    let in_tx = Database::cert_counters_on(&tx);
    let settled = tx.commit()?;
    Ok(SpliceDbOutcome::Applied {
        token: settle_cert_token(in_tx, settled),
    })
}

/// Outcome of committing a splice prepared off-lock: applied, retry
/// from a fresh capture (a guard input or the exact source stamp
/// moved), or fall back to the locked full path (a shape this splice
/// does not prove, or a state only the full path decides).
pub(crate) enum PreparedCommit<T> {
    Applied(T),
    Retry,
    Fallback,
}

/// Stream the light projections + physical id sequence from owner lines
/// and verbatim ref meta only — the same projection `delete_options`
/// proves availability from. `data_dir`-only, so it can run without the
/// AppState lock; any doubt is `None` (caller falls back, mutation-free).
type LightRowsStream = (
    Vec<delete_options::LightProjection>,
    Vec<String>,
    HashMap<String, transcripts::child_pack::IndexColumns>,
);

fn light_rows_stream(data_dir: &std::path::Path, session_id: &str) -> Option<LightRowsStream> {
    use std::collections::{HashMap, HashSet};
    use std::io::{BufRead, BufReader};

    let layout = transcripts::layout::session_layout(data_dir, session_id).ok()?;
    let path = transcripts::transcript_path(data_dir, session_id).ok()?;
    let metadata = std::fs::metadata(&path).ok()?;
    if metadata.len() == 0 || metadata.len() != layout.file_len {
        return None;
    }
    let mut by_offset: HashMap<u64, usize> = HashMap::new();
    for (index, offset) in layout.message_offsets.iter().enumerate() {
        by_offset.insert(*offset, index);
    }
    let file = std::fs::File::open(&path).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut offset: u64 = 0;
    let mut rows: Vec<delete_options::LightProjection> = Vec::new();
    let mut physical_ids: Vec<String> = Vec::with_capacity(layout.message_offsets.len());
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut index_columns: HashMap<String, transcripts::child_pack::IndexColumns> = HashMap::new();
    let mut header_done = false;
    loop {
        line.clear();
        let read = reader.read_line(&mut line).ok()?;
        if read == 0 {
            break;
        }
        if !line.ends_with('\n') {
            return None;
        }
        let trimmed = line.trim_end();
        if !header_done {
            header_done = true;
            if transcripts::sniff_line_kind(trimmed) != Some("session") {
                return None;
            }
        } else if let Some(&index) = by_offset.get(&offset) {
            let projection = if let Some(meta) = layout.child_ref(index) {
                let reference = transcripts::child_pack::parse_ref_line(trimmed).ok()?;
                if reference.meta_index() != *meta {
                    return None;
                }
                delete_options::projection_from_child_ref(&reference)
            } else {
                if transcripts::sniff_line_kind(trimmed) != Some("message") {
                    return None;
                }
                let record: MessageRecord = serde_json::from_str(trimmed).ok()?;
                index_columns.insert(record.id.clone(), index_columns_of(&record));
                delete_options::projection_from_record(&record)
            };
            if !seen_ids.insert(projection.id.clone()) {
                return None;
            }
            physical_ids.push(projection.id.clone());
            rows.push(projection);
        }
        offset += read as u64;
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    if !header_done || offset != layout.file_len || rows.len() != layout.message_offsets.len() {
        return None;
    }
    Some((rows, physical_ids, index_columns))
}

/// The scoped anchor rule over a light row, in the full path's order
/// and wording.
fn light_anchor_check(row: &delete_options::LightProjection) -> Result<()> {
    if row.role != "user" {
        return Err(anyhow!(
            "INVALID_PARAMS: messageId must reference a user message"
        ));
    }
    if row.parent_present || row.nested_present {
        return Err(anyhow!(
            "INVALID_PARAMS: messageId must reference a top-level user message"
        ));
    }
    if row.steering == Some(true) {
        return Err(anyhow!(
            "INVALID_PARAMS: messageId must reference an independent user message"
        ));
    }
    if row.session_message_present {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        ));
    }
    Ok(())
}

/// Whether any indexed revision root is no longer started by a kept
/// row (other than one exempt revision root): the full path would
/// archive those live branches before rewriting, which a splice never
/// does, so the caller falls back.
fn any_dropped_root(
    indexed_roots: &[String],
    kept: &[delete_options::LightProjection],
    revision_root: Option<&str>,
) -> bool {
    indexed_roots.iter().any(|root| {
        revision_root != Some(root.as_str())
            && !kept.iter().any(|row| {
                row.id == *root
                    || (row.role == "user"
                        && row.revision_root_id.as_deref() == Some(root.as_str()))
            })
    })
}

/// A tail splice prepared off-lock: the staged proof discarding exactly
/// the tail from the anchor.
pub(crate) struct PreparedTailSplice {
    proof: transcripts::SpliceProof,
}

/// `prepare_tail_splice` mirrors the locked tail path's guards over
/// `data_dir` state only (layout window, compaction chain, snapshot
/// overlay, inflight checkpoint) and stages the retained-lines splice;
/// it never takes the AppState or session write lock. `None` is any
/// doubt (inflight checkpoint present, window unreadable, splice
/// ineligible) — the locked path re-decides from live state. Proven
/// refusals keep the locked path's exact wording.
pub(crate) fn prepare_tail_splice(
    data_dir: &std::path::Path,
    session_id: &str,
    anchor_message_id: &str,
) -> Option<Result<PreparedTailSplice>> {
    use std::collections::HashSet;
    let anchor_message_id = anchor_message_id.trim();
    if anchor_message_id.is_empty() {
        return None;
    }
    // Fence: capture the exact source stamp before every guarded read.
    // A refusal proven below is only surfaced while this stamp still
    // stands; a source that moved during the reads yields `None` (the
    // locked path re-decides from live state), never a stale proof or a
    // stale proven error.
    let fence = transcripts::transcript_source_stamp(data_dir, session_id)?;
    let fence_stands = |data_dir: &std::path::Path| {
        transcripts::transcript_source_stamp(data_dir, session_id).as_ref() == Some(&fence)
    };
    let layout = transcripts::layout::session_layout(data_dir, session_id).ok()?;
    let Some((anchor_index, cut_offset)) =
        transcripts::find_message_offset(data_dir, session_id, &layout, anchor_message_id).ok()?
    else {
        let compactions =
            transcripts::read_compactions_with_layout(data_dir, session_id, &layout).ok()?;
        if compactions.iter().any(|r| r.id == anchor_message_id) {
            if !fence_stands(data_dir) {
                return None;
            }
            return Some(Err(anyhow!(
                "CONFLICT: tail deletion cannot start at a compaction record"
            )));
        }
        return None;
    };
    let read = transcripts::read_transcript_window_with_layout(
        data_dir,
        session_id,
        &layout,
        anchor_index,
        None,
    )
    .ok()?;
    let tail_records = read.messages;
    // Deterministic test pause between the guarded window read and the
    // remaining guard reads (early gate): a concurrent append here must
    // invalidate the fence, not produce a stale splice proof.
    transcripts::splice_prep_test_hook(session_id);
    let tail_ids: HashSet<&str> = tail_records.iter().map(|r| r.id.as_str()).collect();
    let compactions =
        transcripts::read_compactions_with_layout(data_dir, session_id, &layout).ok()?;
    let source_depends_on_tail = compactions.iter().any(|record| {
        record.id == anchor_message_id
            || tail_ids.contains(record.through_message_id.as_str())
            || record
                .source
                .as_ref()
                .is_some_and(|source| tail_ids.contains(source.through_message_id.as_str()))
            || record
                .first_kept_message_id
                .as_ref()
                .is_some_and(|id| tail_ids.contains(id.as_str()))
            || record
                .logical_through_message_id
                .as_ref()
                .is_some_and(|id| tail_ids.contains(id.as_str()))
    });
    // Every guard input above was read under the fence; once the source
    // has moved, none of their verdicts — refusal or clearance — stand.
    if !fence_stands(data_dir) {
        return None;
    }
    if layout
        .compaction_offsets
        .iter()
        .any(|offset| *offset >= cut_offset)
        || source_depends_on_tail
    {
        return Some(Err(anyhow!(
            "CONFLICT: tail deletion crosses a compaction record"
        )));
    }
    let mut overlaid = tail_records.clone();
    transcripts::snapshots::overlay(data_dir, session_id, &mut overlaid).ok()?;
    if overlaid.iter().zip(&tail_records).any(|(after, before)| {
        serde_json::to_value(after).ok() != serde_json::to_value(before).ok()
    }) {
        if !fence_stands(data_dir) {
            return None;
        }
        return Some(Err(anyhow!(
            "CONFLICT: tail deletion crosses an unsettled snapshot"
        )));
    }
    if transcripts::read_inflight(data_dir, session_id)
        .ok()?
        .is_some()
    {
        return None;
    }
    if tail_records.iter().any(|record| {
        record
            .meta
            .as_ref()
            .is_some_and(|meta| meta.get("sessionMessage").is_some())
    }) {
        if !fence_stands(data_dir) {
            return None;
        }
        return Some(Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        )));
    }
    let discard_set: HashSet<String> = tail_ids.iter().map(|id| id.to_string()).collect();
    // Tail keeps the pre-existing fold behavior: never preserve a
    // changed retained overlay here (see `SpliceOverlayPolicy`).
    let proof = transcripts::prepare_splice_discard(
        data_dir,
        session_id,
        &discard_set,
        false,
        transcripts::SpliceOverlayPolicy::Fold,
    )
    .ok()??;
    // The splice proof must describe the fenced source and discard
    // exactly the physical suffix from the anchor — a subset discard
    // (an append raced the fence) is doubt, not a tail cut.
    if proof.stamp != fence
        || anchor_index > proof.physical_ids.len()
        || proof.discarded_ids != proof.physical_ids[anchor_index..]
    {
        return None;
    }
    Some(Ok(PreparedTailSplice { proof }))
}

/// Commit a prepared tail splice under a fresh exclusive lock: session
/// existence and the revision-family gate are re-queried fresh, and the
/// staged rename rechecks the exact source stamp inside the session
/// write lock. A moved source is `Retry`; revision families (whose
/// dropped branches the locked path archives first) are `Fallback`.
pub(crate) fn commit_prepared_tail_splice(
    db: &Database,
    session_id: &str,
    mut prepared: PreparedTailSplice,
) -> Result<PreparedCommit<DeleteTailFromResult>> {
    // Resolve any prior pending intent before this publication can
    // mark/publish its own (the intent seam below).
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Ok(PreparedCommit::Fallback);
    }
    if !transcripts::transcript_source_stamp_matches(
        db.data_dir(),
        session_id,
        &prepared.proof.stamp,
    ) {
        return Ok(PreparedCommit::Retry);
    }
    let has_revisions: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM message_revisions WHERE session_id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?;
    if has_revisions {
        return Ok(PreparedCommit::Fallback);
    }
    // The inflight checkpoint is not covered by the source stamp: it can
    // appear after preparation. Recheck it at commit; the locked path
    // owns the exact CONFLICT refusal. Atomicity of this recheck with
    // the rename below rests on AppState serialization, verified by
    // writer audit: every production inflight writer
    // (`save_inflight_message` via its RPC handler, and the
    // append/end-turn/truncate paths that write or remove the checkpoint
    // or accept Task snapshots in `update_delegation_snapshot`) runs
    // under the AppState lock, the sole production caller here holds it,
    // and off-lock preparations write only staged temps. The stamp
    // recheck inside `commit_splice_discard` additionally covers every
    // transcript/sidecar writer not under that lock; concurrent writers
    // on one data directory remain unsupported (single-writer host).
    if transcripts::read_inflight(db.data_dir(), session_id)?.is_some() {
        return Ok(PreparedCommit::Fallback);
    }
    // Durable intent at the rename seam: marked pending (with
    // evidence) before the splice publishes, finished only after
    // the DB commit is durable (scoped FULL commit) below.
    if prepared.proof.intent.is_none() {
        prepared.proof.intent = Some(scoped_intent_payload(
            Some(&prepared.proof.stamp),
            &prepared.proof.physical_ids,
            &prepared.proof.discarded_ids,
            &[],
        ));
    }
    // Ownership of this attempt's pending install, undone only on
    // `Stale`: that outcome is decided before any intent write or
    // rename, so this attempt provably published nothing. `Err`
    // keeps the fence (a swap may already have happened).
    let marked_intent = prepared
        .proof
        .intent
        .as_ref()
        .map(|intent| db.mark_pending_intent_evidence(session_id, intent));
    let outcome =
        match transcripts::commit_splice_discard(db.data_dir(), session_id, &prepared.proof) {
            Ok(outcome) => outcome,
            Err(error) => {
                db.fence_session(session_id);
                return Err(error);
            }
        };
    match outcome {
        transcripts::SpliceOutcome::Applied { .. } => {}
        transcripts::SpliceOutcome::Stale => {
            if let Some(marked) = &marked_intent {
                db.undo_pending_intent_mark(session_id, marked);
            }
            return Ok(PreparedCommit::Retry);
        }
    };
    let deleted_ids = prepared.proof.discarded_ids.clone();
    // Scoped FULL commit: the durable barrier for this intent.
    let tx = ImmediateGuard::begin_full_sync(db.conn())?;
    {
        let mut delete =
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND id = ?2")?;
        for id in &deleted_ids {
            delete.execute(params![session_id, id])?;
        }
    }
    let kept_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM messages WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    )?;
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![kept_count, now_ms(), session_id])?;
    if let Err(error) = tx.commit() {
        db.fence_session(session_id);
        return Err(error);
    }
    // The tail path plants no certificate: it runs no survivor
    // validation of its own, so pre-existing index state must
    // survive un-certified for the next ordinary delete to judge
    // strictly. Intent handling above already carried the finish.
    finish_scoped_intent_logging(db, session_id);
    Ok(PreparedCommit::Applied(DeleteTailFromResult {
        ok: true,
        session_id: session_id.to_string(),
        deleted_ids,
        kept_count,
        last_seq: kept_count,
    }))
}

/// Small owned DB capture for off-lock scoped planning: indexed
/// revision roots only. Turn ownership is never loaded whole on the
/// async splice path: the turn bound is resolved by targeted point
/// lookups in a brief intermediate reacquisition, and commit
/// re-resolves it fresh (Retry on drift, Fallback on ambiguous
/// ownership).
pub(crate) struct ScopedSpliceCapture {
    pub(crate) indexed_roots: Vec<String>,
}

/// Fresh indexed revision roots for a session. Commit revalidation
/// reads only the roots, so it uses this directly instead of another
/// full scoped capture (whose ownership re-read would prove nothing
/// the fresh ownership read above it did not already prove).
fn fresh_indexed_roots(db: &Database, session_id: &str) -> Result<Vec<String>> {
    let conn = db.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT root_user_id FROM message_revisions WHERE session_id = ?1",
    )?;
    let qr = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut roots = Vec::new();
    for row in qr {
        roots.push(row?);
    }
    Ok(roots)
}

pub(crate) fn capture_scoped_splice(
    db: &Database,
    session_id: &str,
) -> Option<ScopedSpliceCapture> {
    Some(ScopedSpliceCapture {
        indexed_roots: fresh_indexed_roots(db, session_id).ok()?,
    })
}

/// A scoped turn/after splice prepared off-lock from the light stream,
/// a targeted turn bound, and captured indexed roots. Revision
/// scope is deliberately not prepared here: its survivor materialization
/// stays on the locked path (which still splices the survivor-empty
/// case via `try_splice_scoped_plan`).
pub(crate) struct PreparedScopedSplice {
    plan: SpliceScopedPlan,
    proof: transcripts::SpliceProof,
    projections: Vec<delete_options::LightProjection>,
    anchor_slot: usize,
    turn_end: usize,
}

/// Phase 1 of the async scoped splice, off-lock: the single light
/// stream under a source fence, plus the anchor verdict. No DB reads.
/// Carries the rows and fence into the brief boundary reacquisition
/// and the off-lock staging phase, so the transcript is streamed
/// exactly once. `None` is any doubt (ineligible shape, moved source,
/// unknown anchor); `Some(Err)` is an anchor refusal proven after the
/// fence recheck, with the locked path's exact wording.
pub(crate) struct ScopedSpliceStream {
    fence: transcripts::TranscriptSourceStamp,
    rows: Vec<delete_options::LightProjection>,
    physical_ids: Vec<String>,
    index_columns: HashMap<String, transcripts::child_pack::IndexColumns>,
    anchor_slot: usize,
}

pub(crate) fn stream_scoped_splice(
    data_dir: &std::path::Path,
    session_id: &str,
    message_id: &str,
    scope: &str,
) -> Option<Result<ScopedSpliceStream>> {
    // Trimmed up front, matching the locked path; an empty id is
    // doubt here — the locked path answers INVALID_PARAMS.
    let message_id = message_id.trim();
    let scope = scope.trim();
    if scope != "turn" && scope != "after" {
        return None;
    }
    // No blanket sidecar exclusion here: the splice proof pure-discards
    // producer-shaped overlays over retained inline Task rows (and
    // returns no proof otherwise), and the proof's stamp — which covers
    // the sidecar — is rechecked at commit. A sidecar that moves between
    // this light stream and the proof yields `None`/Retry, never a stale
    // splice.
    // Fence before the light stream, exactly as the tail path: anchor
    // verdicts proven from a moved source never surface.
    let fence = transcripts::transcript_source_stamp(data_dir, session_id)?;
    let (rows, physical_ids, index_columns) = light_rows_stream(data_dir, session_id)?;
    if transcripts::transcript_source_stamp(data_dir, session_id).as_ref() != Some(&fence) {
        return None;
    }
    let anchor_slot = rows.iter().position(|row| row.id == message_id)?;
    if let Err(e) = light_anchor_check(&rows[anchor_slot]) {
        return Some(Err(e));
    }
    Some(Ok(ScopedSpliceStream {
        fence,
        rows,
        physical_ids,
        index_columns,
        anchor_slot,
    }))
}

/// Phase 2 of the async scoped splice, under a brief AppState
/// reacquisition: the targeted turn bound for a streamed anchor.
/// Point ownership lookups only (see
/// `delete_options::targeted_turn_end`); `None` is ambiguous or
/// erroneous ownership, and the caller falls back to the full oracle.
pub(crate) fn resolve_scoped_splice_turn_end(
    db: &Database,
    session_id: &str,
    stream: &ScopedSpliceStream,
) -> Option<usize> {
    delete_options::targeted_turn_end(db, session_id, &stream.rows, stream.anchor_slot)
}

/// Phase 3 of the async scoped splice, off-lock: stage the
/// pure-discard proof for the already-resolved range over the carried
/// stream. No DB reads and no second stream. `None` is any doubt
/// (empty discard, dropped indexed root on the captured roots, proof
/// ineligible, or a proof that does not describe the fenced stream);
/// commit re-proves roots and the stamp fresh.
pub(crate) fn stage_scoped_splice(
    data_dir: &std::path::Path,
    session_id: &str,
    scope: &str,
    stream: ScopedSpliceStream,
    turn_end: usize,
    indexed_roots: &[String],
) -> Option<PreparedScopedSplice> {
    use std::collections::HashSet;
    let scope = scope.trim();
    if scope != "turn" && scope != "after" {
        return None;
    }
    let ScopedSpliceStream {
        fence,
        rows,
        physical_ids,
        index_columns,
        anchor_slot,
    } = stream;
    let discard: Vec<delete_options::LightProjection> = match scope {
        "turn" => rows[anchor_slot..turn_end].to_vec(),
        _ => rows[turn_end..].to_vec(),
    };
    if discard.is_empty() {
        return None;
    }
    let kept: Vec<delete_options::LightProjection> = rows
        .iter()
        .filter(|row| !discard.iter().any(|d| d.id == row.id))
        .cloned()
        .collect();
    if any_dropped_root(indexed_roots, &kept, None) {
        return None;
    }
    let discard_set: HashSet<String> = discard.iter().map(|r| r.id.clone()).collect();
    // Explicit scoped turn/after only: preserve the retained overlay.
    let proof = transcripts::prepare_splice_discard(
        data_dir,
        session_id,
        &discard_set,
        true,
        transcripts::SpliceOverlayPolicy::Preserve,
    )
    .ok()??;
    // The proof must describe the fenced, light-streamed source exactly.
    if proof.stamp != fence || proof.physical_ids != physical_ids {
        return None;
    }
    Some(PreparedScopedSplice {
        plan: SpliceScopedPlan {
            discarded_ids: proof.discarded_ids.clone(),
            physical_ids,
            retired_roots: Vec::new(),
            revision_root: None,
            index_columns,
        },
        proof,
        projections: rows,
        anchor_slot,
        turn_end,
    })
}

/// Synchronous composition of the three async phases (stream, brief
/// targeted boundary, staging) for tests that already hold the
/// database. The RPC path drives the phases separately so the
/// AppState lock is released between the off-lock stream/staging and
/// the brief boundary reacquisition.
#[cfg(test)]
pub(crate) fn prepare_scoped_splice(
    db: &Database,
    data_dir: &std::path::Path,
    session_id: &str,
    message_id: &str,
    scope: &str,
    capture: &ScopedSpliceCapture,
) -> Option<Result<PreparedScopedSplice>> {
    let stream = stream_scoped_splice(data_dir, session_id, message_id, scope)?;
    let stream = match stream {
        Ok(stream) => stream,
        Err(error) => return Some(Err(error)),
    };
    let turn_end = resolve_scoped_splice_turn_end(db, session_id, &stream)?;
    stage_scoped_splice(
        data_dir,
        session_id,
        scope,
        stream,
        turn_end,
        &capture.indexed_roots,
    )
    .map(Ok)
}

/// Outcome of the targeted running-turn guard at splice commit.
enum TargetedDiscardGuard {
    Clear,
    Fallback,
}

/// The `guard_scoped_discard` running-turn refusal for the async
/// splice commit, with targeted point ownership lookups only and the
/// full path's exact wording. Protected rows refuse first. The fresh
/// running-turn set is queried next: when it is empty the discard is
/// clear and no discarded id is looked up at all. Only when running
/// turns exist is every discarded id (hidden, assistant, and tool
/// rows included, short-circuiting on the first conflict) looked up
/// by point query, freshly, never from an earlier phase. Ambiguous
/// ownership or a failed running-set read is `Fallback`, never a
/// guess.
fn targeted_light_discard_guard(
    db: &Database,
    session_id: &str,
    discarded: &[delete_options::LightProjection],
) -> Result<TargetedDiscardGuard> {
    if discarded.iter().any(|row| row.session_message_present) {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        ));
    }
    let conn = db.conn();
    let mut stmt = match conn
        .prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")
    {
        Ok(stmt) => stmt,
        Err(_) => return Ok(TargetedDiscardGuard::Fallback),
    };
    let rows = match stmt.query_map(params![session_id], |row| row.get::<_, String>(0)) {
        Ok(rows) => rows,
        Err(_) => return Ok(TargetedDiscardGuard::Fallback),
    };
    let mut running = std::collections::HashSet::new();
    for row in rows {
        match row {
            Ok(id) => {
                running.insert(id);
            }
            Err(_) => return Ok(TargetedDiscardGuard::Fallback),
        }
    }
    if running.is_empty() {
        return Ok(TargetedDiscardGuard::Clear);
    }
    for row in discarded {
        match delete_options::targeted_owner(db, session_id, &row.id) {
            delete_options::OwnerLookup::Ambiguous => {
                return Ok(TargetedDiscardGuard::Fallback);
            }
            delete_options::OwnerLookup::Absent => {}
            delete_options::OwnerLookup::One(turn_id) => {
                if running.contains(&turn_id) {
                    return Err(anyhow!(
                        "CONFLICT: cannot delete messages owned by a running turn"
                    ));
                }
            }
        }
    }
    Ok(TargetedDiscardGuard::Clear)
}

/// Commit a prepared scoped splice under a fresh exclusive lock:
/// session existence, the targeted turn bound, discard guards, dropped
/// revision roots, and the stored DB sequence are all re-queried fresh;
/// the staged rename then rechecks the exact source stamp inside the
/// session write lock. A moved input is `Retry`, a shape this splice
/// does not prove is `Fallback`, and a proven refusal is `Err` with the
/// full path's wording.
/// Retired revision roots a splice plan carries (its revision root
/// included), for intent payloads.
fn plan_retired_roots(plan: &SpliceScopedPlan) -> Vec<String> {
    let mut roots = plan.retired_roots.clone();
    if let Some(root) = &plan.revision_root {
        roots.push(root.clone());
    }
    roots
}

pub(crate) fn commit_prepared_scoped_splice(
    db: &Database,
    session_id: &str,
    mut prepared: PreparedScopedSplice,
) -> Result<PreparedCommit<DeleteMessagesResult>> {
    // Resolve any prior pending intent before this publication can
    // mark/publish its own (a previous delete may have published
    // and aborted its DB commit, leaving its intent standing).
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Ok(PreparedCommit::Fallback);
    }
    if !transcripts::transcript_source_stamp_matches(
        db.data_dir(),
        session_id,
        &prepared.proof.stamp,
    ) {
        return Ok(PreparedCommit::Retry);
    }
    // Fresh targeted bound (point lookups only, never a whole-session
    // ownership load). Ambiguous ownership falls back to the full
    // oracle; a moved bound means the earlier resolution no longer
    // proves this range. For "after", turn_end is the discard start,
    // so either scope retries on the same drift.
    let fresh_turn_end = match delete_options::targeted_turn_end(
        db,
        session_id,
        &prepared.projections,
        prepared.anchor_slot,
    ) {
        Some(end) => end,
        None => return Ok(PreparedCommit::Fallback),
    };
    if fresh_turn_end != prepared.turn_end {
        return Ok(PreparedCommit::Retry);
    }
    let discard: Vec<delete_options::LightProjection> = prepared
        .projections
        .iter()
        .filter(|row| prepared.plan.discarded_ids.iter().any(|id| id == &row.id))
        .cloned()
        .collect();
    match targeted_light_discard_guard(db, session_id, &discard)? {
        TargetedDiscardGuard::Clear => {}
        TargetedDiscardGuard::Fallback => return Ok(PreparedCommit::Fallback),
    }
    // Only the roots are still needed here, read fresh.
    let indexed_roots = match fresh_indexed_roots(db, session_id) {
        Ok(roots) => roots,
        Err(_) => return Ok(PreparedCommit::Retry),
    };
    let kept: Vec<delete_options::LightProjection> = prepared
        .projections
        .iter()
        .filter(|row| !prepared.plan.discarded_ids.iter().any(|id| id == &row.id))
        .cloned()
        .collect();
    if any_dropped_root(&indexed_roots, &kept, None) {
        return Ok(PreparedCommit::Fallback);
    }
    // Stored sequence revalidation rides on the survivor comparison
    // below: it reads seq in the same pass and refuses on any drift
    // (sequence, id order, or column), yielding the same Fallback
    // this separate scan produced.
    // Survivor column drift refuses the splice for the locked full
    // reseat, which repairs the index — never a stale-commit retry,
    // because the file stamp still matches.
    // Certificate decision bound BEFORE the row/status decision:
    // one counter sample serves both the validity call and the
    // splice transaction's baseline below — never recaptured after
    // validation, so a write landing after the decision mismatches
    // inside the committing transaction and takes the strict path.
    // A Valid arm performs no survivor scan at all (the counters +
    // stamp recheck in the transaction are the whole proof); every
    // other arm runs the strict survivor comparison. No FTS scan
    // runs on either arm: the trigger invariant is the FTS premise.
    let (cert_status, baseline) = scoped_cert_decision(db, session_id);
    let discard_set: std::collections::HashSet<String> =
        prepared.plan.discarded_ids.iter().cloned().collect();
    let columns_match = splice_survivor_columns_match(
        db,
        session_id,
        &prepared.plan.physical_ids,
        &discard_set,
        &prepared.plan.index_columns,
        &prepared.proof,
        baseline.is_some() && cert_status == crate::db::CertStatus::Valid,
    );
    if !columns_match {
        return Ok(PreparedCommit::Fallback);
    }
    cert_race_hook(db, session_id, CertRaceStage::AfterValidation);
    cert_race_hook(db, session_id, CertRaceStage::PreCommit);
    // Durable intent at the rename seam, marked before publish.
    if prepared.proof.intent.is_none() {
        prepared.proof.intent = Some(scoped_intent_payload(
            Some(&prepared.proof.stamp),
            &prepared.proof.physical_ids,
            &prepared.proof.discarded_ids,
            &plan_retired_roots(&prepared.plan),
        ));
    }
    // Ownership of this attempt's pending install (see the
    // prepared-tail seam): undone only on pre-publication `Stale`.
    let marked_intent = prepared
        .proof
        .intent
        .as_ref()
        .map(|intent| db.mark_pending_intent_evidence(session_id, intent));
    let outcome =
        match transcripts::commit_splice_discard(db.data_dir(), session_id, &prepared.proof) {
            Ok(outcome) => outcome,
            Err(error) => {
                db.fence_session(session_id);
                return Err(error);
            }
        };
    let post_stamp = match outcome {
        transcripts::SpliceOutcome::Applied { post_stamp } => post_stamp,
        transcripts::SpliceOutcome::Stale => {
            if let Some(marked) = &marked_intent {
                db.undo_pending_intent_mark(session_id, marked);
            }
            return Ok(PreparedCommit::Retry);
        }
    };
    let deleted_ids = prepared.proof.discarded_ids.clone();
    let kept_count = (prepared.proof.physical_ids.len() - deleted_ids.len()) as i64;
    let db_outcome = commit_splice_scoped_db(db, session_id, &prepared.plan, baseline)?;
    cert_race_hook(db, session_id, CertRaceStage::PostCommit);
    finish_scoped_intent_logging(db, session_id);
    match db_outcome {
        SpliceDbOutcome::Applied { token } => {
            plant_scoped_certificate(db, session_id, Some(&post_stamp), token);
        }
        SpliceDbOutcome::RepairedViaReseat(info) => {
            if let Some((stamp, token)) = info {
                plant_scoped_certificate(db, session_id, Some(&stamp), token);
            }
        }
    }
    Ok(PreparedCommit::Applied(DeleteMessagesResult {
        ok: true,
        session_id: session_id.to_string(),
        deleted_ids,
        kept_count,
        last_seq: kept_count,
    }))
}

/// Small owned DB capture for off-lock scoped materialize planning:
/// turn ownership, running turn ids, indexed revision roots, and the
/// session creation stamp the rewrite funnel needs. Planning only —
/// commit re-derives every guard from fresh reads.
pub(crate) struct ScopedFullCapture {
    ownership: HashMap<String, String>,
    running_turns: std::collections::HashSet<String>,
    indexed_roots: Vec<String>,
    session_created: String,
}

pub(crate) fn capture_scoped_full(db: &Database, session_id: &str) -> Option<ScopedFullCapture> {
    let ownership = reliable_turn_ownership(db, session_id).ok()?;
    let conn = db.conn();
    let mut running_turns = std::collections::HashSet::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")
            .ok()?;
        let rows = stmt
            .query_map(params![session_id], |row| row.get::<_, String>(0))
            .ok()?;
        for row in rows {
            running_turns.insert(row.ok()?);
        }
    }
    let indexed_roots = fresh_indexed_roots(db, session_id).ok()?;
    Some(ScopedFullCapture {
        ownership,
        running_turns,
        indexed_roots,
        session_created: session_created_at(db, session_id).ok()?,
    })
}

/// A scoped turn/after deletion fully materialized off-lock: the kept
/// and discarded live rows, the rewrite records/texts and restamped
/// compaction chain, the live physical id sequence the preparation saw,
/// and the exact source stamp that sequence was read under. Publishing
/// rechecks the stamp inside the session write lock; reseating
/// revalidates the stored sequence before touching the index.
pub(crate) struct PreparedScopedFull {
    stamp: transcripts::TranscriptSourceStamp,
    session_created: String,
    kept: Vec<UiMessage>,
    discarded: Vec<UiMessage>,
    deleted_ids: Vec<String>,
    records: Vec<MessageRecord>,
    texts: Vec<Option<String>>,
    compactions: Vec<CompactionRecord>,
    physical_ids: Vec<String>,
}

impl PreparedScopedFull {
    pub(crate) fn deleted_ids(&self) -> &[String] {
        &self.deleted_ids
    }
}

/// Materialize a scoped turn/after delete from `data_dir` state plus
/// the captured guard facts — the same live read, anchor rule, discard
/// guards, provenance validation, and compaction restamp the locked
/// full path performs, with snapshot overlays applied by the live read
/// exactly as there. Nothing is written. `None` is any doubt (splice-
/// only revision scope, dropped revision families the locked path
/// archives first, or a source that moved mid-preparation) — the
/// locked path re-decides from live state. Proven refusals keep the
/// full path's exact wording.
pub(crate) fn prepare_scoped_full(
    data_dir: &std::path::Path,
    session_id: &str,
    message_id: &str,
    scope: &str,
    capture: &ScopedFullCapture,
) -> Option<Result<std::sync::Arc<PreparedScopedFull>>> {
    let message_id = message_id.trim();
    let scope = scope.trim();
    if message_id.is_empty() || (scope != "turn" && scope != "after") {
        return None;
    }
    let stamp0 = transcripts::transcript_source_stamp(data_dir, session_id)?;
    let inner = (|| -> Result<Option<PreparedScopedFull>> {
        let preimage = TranscriptPreimage::read_dir(data_dir, session_id)?;
        let live_records = preimage.live_records_dir(data_dir, session_id)?;
        transcripts::splice_prep_test_hook(session_id);
        let messages: Vec<UiMessage> = live_records.into_iter().map(record_to_ui).collect();
        let physical_ids: Vec<String> = messages.iter().map(|m| m.id.clone()).collect();
        let index = messages
            .iter()
            .position(|message| message.id == message_id)
            .ok_or_else(|| anyhow!("NOT_FOUND: messageId is not in this session"))?;
        validate_scoped_delete_anchor(&messages[index])?;
        let turn_end = turn_range_end(&messages, index, &capture.ownership);
        let (start, end) = if scope == "turn" {
            (index, turn_end)
        } else {
            (turn_end, messages.len())
        };
        let discarded: Vec<UiMessage> = messages[start..end].to_vec();
        // `guard_scoped_discard` over the captured facts, same wording.
        if discarded.iter().any(|m| m.session_message.is_some()) {
            return Err(anyhow!(
                "PERMISSION_DENIED: session messages cannot be deleted"
            ));
        }
        if discarded.iter().any(|m| {
            capture
                .ownership
                .get(&m.id)
                .is_some_and(|turn_id| capture.running_turns.contains(turn_id))
        }) {
            return Err(anyhow!(
                "CONFLICT: cannot delete messages owned by a running turn"
            ));
        }
        let kept: Vec<UiMessage> = messages[..start]
            .iter()
            .chain(messages[end..].iter())
            .cloned()
            .collect();
        // Dropped regenerate families are archived by the locked path
        // before rewriting; this preparation never archives, so any
        // dropped family falls back instead of being silently lost.
        if capture
            .indexed_roots
            .iter()
            .any(|root| live_branch_start(&kept, root).is_none())
        {
            return Ok(None);
        }
        crate::session_collaboration::validate_replacement(&kept, &preimage.records)?;
        let (records, texts) = records_and_texts(&kept);
        // Same coverage retirement as the locked rewrite path: this
        // off-lock preparation is what `publish_prepared_scoped_full`
        // writes unchanged, so a checkpoint covering a discarded row
        // must fall here, not only in `rewrite_transcript_body_retiring`.
        let compactions = restamp_for_rewrite(
            &records,
            &rewrite_compactions(&preimage.records, &records, &preimage.compactions)?,
        );
        Ok(Some(PreparedScopedFull {
            stamp: stamp0.clone(),
            session_created: capture.session_created.clone(),
            kept,
            discarded,
            deleted_ids: messages[start..end].iter().map(|m| m.id.clone()).collect(),
            records,
            texts,
            compactions,
            physical_ids,
        }))
    })();
    // A moved source invalidates the whole preparation, error or not:
    // never surface a refusal proven against a file that no longer
    // stands. The end stamp must equal the stamp the read began under.
    let stamp_now = transcripts::transcript_source_stamp(data_dir, session_id);
    if stamp_now.as_ref() != Some(&stamp0) {
        return None;
    }
    match inner {
        Err(error) => Some(Err(error)),
        Ok(None) => None,
        Ok(Some(prepared)) => Some(Ok(std::sync::Arc::new(prepared))),
    }
}

/// Whether the stored DB sequence is exactly `physical_ids` at
/// positions 0..n — the reseat precondition the locked path holds by
/// construction under the state lock.
fn stored_sequence_matches(db: &Database, session_id: &str, physical_ids: &[String]) -> bool {
    let conn = db.conn();
    let mut stmt = match conn.prepare_cached(
        "SELECT seq, id FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return false,
    };
    let rows = match stmt.query_map(params![session_id], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    }) {
        Ok(rows) => rows,
        Err(_) => return false,
    };
    let mut position = 0usize;
    for row in rows {
        match row {
            Ok((seq, id)) => {
                if position >= physical_ids.len()
                    || seq != position as i64
                    || id != physical_ids[position]
                {
                    return false;
                }
                position += 1;
            }
            Err(_) => return false,
        }
    }
    position == physical_ids.len()
}

/// Re-run every DB guard fresh against a prepared scoped-full deletion
/// (session existence, exact source stamp, discard guards, dropped
/// revision families, stored sequence). `Applied(())` means publish
/// may proceed; `Retry` means the source moved; `Fallback` means a
/// shape only the locked path decides. A proven refusal is `Err` with
/// the full path's wording.
pub(crate) fn validate_prepared_scoped_full(
    db: &Database,
    session_id: &str,
    prepared: &PreparedScopedFull,
) -> Result<PreparedCommit<()>> {
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Ok(PreparedCommit::Fallback);
    }
    if !transcripts::transcript_source_stamp_matches(db.data_dir(), session_id, &prepared.stamp) {
        return Ok(PreparedCommit::Retry);
    }
    let ownership = reliable_turn_ownership(db, session_id)?;
    guard_scoped_discard(db, session_id, &ownership, &prepared.discarded)?;
    // Fresh ownership was read above (and fed the discard guard);
    // only the roots are still needed here.
    let indexed_roots = match fresh_indexed_roots(db, session_id) {
        Ok(roots) => roots,
        Err(_) => return Ok(PreparedCommit::Fallback),
    };
    if indexed_roots
        .iter()
        .any(|root| live_branch_start(&prepared.kept, root).is_none())
    {
        return Ok(PreparedCommit::Fallback);
    }
    if !stored_sequence_matches(db, session_id, &prepared.physical_ids) {
        return Ok(PreparedCommit::Fallback);
    }
    // No FTS premise is established here: validation proves the
    // stored sequence and the guards only. The publish/reseat pair
    // re-derives its own stamp/token under its own locks before
    // anything is planted, and the reseat maintains FTS through
    // the ordinary row triggers.
    Ok(PreparedCommit::Applied(()))
}

/// Publish a prepared scoped-full deletion's transcript: the rewrite
/// funnel rechecks the exact source stamp inside the session write
/// lock and publishes nothing on a move (`Stale`). Runs without the
/// AppState lock; the caller reseats the index afterwards.
pub(crate) fn publish_prepared_scoped_full(
    data_dir: &std::path::Path,
    session_id: &str,
    prepared: &PreparedScopedFull,
) -> Result<Option<String>> {
    // The durable intent rides the stamp-guarded publish inside the
    // funnel's write lock (only when the stamp still matches — a
    // stale source publishes and writes nothing). The returned
    // protected post-publish stamp is the ONLY stamp a later plant
    // may use; it is never resampled after the lock releases.
    let intent = scoped_intent_payload(
        Some(&prepared.stamp),
        &prepared.physical_ids,
        &prepared.deleted_ids,
        &[],
    );
    transcripts::write_transcript_with_compactions_if_stamp_intent(
        data_dir,
        session_id,
        &prepared.session_created,
        &prepared.records,
        &prepared.compactions,
        &prepared.stamp,
        intent,
    )
}

/// Reseat the index after a scoped-full publish. The stored sequence
/// is revalidated first: if a same-session append interleaved after
/// the publish, the live file (authority) is reseated wholesale —
/// including the append — instead of deleting its row. Otherwise the
/// validated fast path applies, falling back to the ordinary reseat.
pub(crate) fn reseat_prepared_scoped_full(
    db: &Database,
    session_id: &str,
    prepared: &PreparedScopedFull,
    expected_stamp: Option<String>,
) -> Result<DeleteMessagesResult> {
    if prepared.deleted_ids.is_empty() {
        // Revalidated at reseat, not merely at the earlier validate: an
        // append between validate and reseat moves both the stamp and
        // the stored sequence, and the prepared kept count is stale.
        // Reseat the live file wholesale instead of reporting it.
        if transcripts::transcript_source_stamp_matches(db.data_dir(), session_id, &prepared.stamp)
            && stored_sequence_matches(db, session_id, &prepared.physical_ids)
        {
            let kept_count = prepared.kept.len() as i64;
            return Ok(DeleteMessagesResult {
                ok: true,
                session_id: session_id.to_string(),
                deleted_ids: Vec::new(),
                kept_count,
                last_seq: kept_count,
            });
        }
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let messages = preimage.messages(db, session_id)?;
        let info =
            rewrite_transcript_from_retiring(db, session_id, &preimage, &messages, &[], &[], None)?;
        if !prepared.deleted_ids.is_empty() {
            finish_scoped_intent_logging(db, session_id);
            plant_scoped_certificate(db, session_id, Some(&info.0), info.1);
        }
        let kept_count = messages.len() as i64;
        return Ok(DeleteMessagesResult {
            ok: true,
            session_id: session_id.to_string(),
            deleted_ids: Vec::new(),
            kept_count,
            last_seq: kept_count,
        });
    }
    if !stored_sequence_matches(db, session_id, &prepared.physical_ids) {
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let messages = preimage.messages(db, session_id)?;
        let info =
            rewrite_transcript_from_retiring(db, session_id, &preimage, &messages, &[], &[], None)?;
        finish_scoped_intent_logging(db, session_id);
        plant_scoped_certificate(db, session_id, Some(&info.0), info.1);
        let kept_count = messages.len() as i64;
        return Ok(DeleteMessagesResult {
            ok: true,
            session_id: session_id.to_string(),
            deleted_ids: prepared.deleted_ids.clone(),
            kept_count,
            last_seq: kept_count,
        });
    }
    let conn = db.conn();
    let outcome = scoped_delete_fast_path::apply(
        conn,
        session_id,
        &prepared.records,
        &prepared.texts,
        &prepared.deleted_ids,
        &[],
        now_ms(),
    )?;
    let token = match outcome {
        scoped_delete_fast_path::FastDeleteOutcome::Applied(token) => token,
        scoped_delete_fast_path::FastDeleteOutcome::NotEligible => {
            reseat_live_rows(db, session_id, &prepared.records, &prepared.texts, &[])?
        }
    };
    finish_scoped_intent_logging(db, session_id);
    // Plant only against the protected publish stamp (never a
    // resample): a file append after publish refuses the plant at
    // the next decision, and any DB write after publish moved the
    // counters the in-transaction token was sampled from, refusing
    // the plant here.
    plant_scoped_certificate(db, session_id, expected_stamp.as_deref(), token);
    let kept_count = prepared.kept.len() as i64;
    Ok(DeleteMessagesResult {
        ok: true,
        session_id: session_id.to_string(),
        deleted_ids: prepared.deleted_ids.clone(),
        kept_count,
        last_seq: kept_count,
    })
}

/// Delete a bounded range selected from the canonical transcript.
///
/// `scope` is required by the scoped RPC (`turn`, `after`, `revision`);
/// `None` is the legacy ids-only selection. `expectedRevision` is required for
/// `revision` and must match the current variant. Every scoped discard refuses
/// protected collaboration rows and rows owned by a running turn before any
/// mutation, and the rewrite stays host-owned.
pub fn delete_messages_scoped(
    db: &Database,
    session_id: &str,
    message_id: &str,
    scope: Option<&str>,
    expected_revision: Option<i64>,
) -> Result<DeleteMessagesResult> {
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err(anyhow!("INVALID_PARAMS: messageId required"));
    }
    let scope = match scope {
        None => None,
        Some(raw) => match raw.trim() {
            "turn" => Some("turn"),
            "after" => Some("after"),
            "revision" => Some("revision"),
            other => {
                return Err(anyhow!("INVALID_PARAMS: unsupported delete scope: {other}"));
            }
        },
    };
    if scope == Some("revision") {
        match expected_revision {
            Some(value) if value >= 1 => {}
            Some(_) => {
                return Err(anyhow!(
                    "INVALID_PARAMS: expectedRevision must be a positive integer"
                ));
            }
            None => {
                return Err(anyhow!(
                    "INVALID_PARAMS: expectedRevision required for revision deletions"
                ));
            }
        }
    } else if expected_revision.is_some() {
        return Err(anyhow!(
            "INVALID_PARAMS: expectedRevision applies only to revision deletions"
        ));
    }
    // Pending scoped-delete recovery first: no validation, plan, or
    // rewrite below may observe (or revive) an unreconciled delete.
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    // Certificate decision (status + baseline token), bound once
    // before any row/status decision on the splice path below and
    // never recaptured after validation. The full path proves its
    // survivors inside its own IMMEDIATE transaction instead and
    // never reads this token.
    let (cert_status, baseline) = scoped_cert_decision(db, session_id);
    // Splice retention for scoped discards: a light-projection plan proven
    // against the transcript plus a staged retained-lines splice commits
    // without materializing retained rows. Any doubt falls through to the
    // full preimage path below with nothing mutated. A survivor-empty
    // revision deletion is included; branch materialization is not.
    if let Some(scope_str) = scope {
        if let Some(plan) =
            try_splice_scoped_plan(db, session_id, message_id, scope_str, expected_revision)
        {
            let plan = plan?;
            if plan.discarded_ids.is_empty() {
                // An empty discard runs no survivor comparison, so
                // prove the stored sequence here; drift falls through
                // to the full reseat below instead of returning stale.
                if stored_sequence_matches(db, session_id, &plan.physical_ids) {
                    let kept_count = plan.physical_ids.len() as i64;
                    return Ok(DeleteMessagesResult {
                        ok: true,
                        session_id: session_id.to_string(),
                        deleted_ids: Vec::new(),
                        kept_count,
                        last_seq: kept_count,
                    });
                }
            }
            let discard_set: std::collections::HashSet<String> =
                plan.discarded_ids.iter().cloned().collect();
            // Only explicit turn/after scopes may reuse or plant the
            // aggregate retained proof. Revision splices (including the
            // survivor-empty case) always strict-verify retained frames.
            // The same scopes are the only ones approved to preserve a
            // changed retained overlay; revision splices keep the
            // pre-existing fold-on-rewrite behavior (`Fold`).
            let proof_eligible = scope_str == "turn" || scope_str == "after";
            let overlay_policy = if proof_eligible {
                transcripts::SpliceOverlayPolicy::Preserve
            } else {
                transcripts::SpliceOverlayPolicy::Fold
            };
            if let Ok(Some(mut proof)) = transcripts::prepare_splice_discard(
                db.data_dir(),
                session_id,
                &discard_set,
                proof_eligible,
                overlay_policy,
            ) {
                // Drifted survivor columns refuse the splice exactly as
                // they refuse the fast path: nothing has been renamed
                // yet, so the full reseat below repairs the index. A
                // Valid certificate skips the survivor comparison
                // (rows proven by the counters + source stamp), but
                // the baseline token still bounds the commit
                // transaction.
                let columns_match = splice_survivor_columns_match(
                    db,
                    session_id,
                    &plan.physical_ids,
                    &discard_set,
                    &plan.index_columns,
                    &proof,
                    baseline.is_some() && cert_status == crate::db::CertStatus::Valid,
                );
                if columns_match {
                    cert_race_hook(db, session_id, CertRaceStage::AfterValidation);
                    if proof.intent.is_none() {
                        proof.intent = Some(scoped_intent_payload(
                            Some(&proof.stamp),
                            &proof.physical_ids,
                            &proof.discarded_ids,
                            &plan_retired_roots(&plan),
                        ));
                    }
                    // Ownership of this attempt's pending install
                    // (see the prepared-tail seam): undone only on
                    // pre-publication `Stale`, so the fallthrough
                    // rewrite's own mark is never blocked by stale
                    // evidence from this attempt.
                    let marked_intent = proof
                        .intent
                        .as_ref()
                        .map(|intent| db.mark_pending_intent_evidence(session_id, intent));
                    let applied =
                        match transcripts::commit_splice_discard(db.data_dir(), session_id, &proof)
                        {
                            Ok(transcripts::SpliceOutcome::Applied { post_stamp }) => {
                                Some(post_stamp)
                            }
                            Ok(transcripts::SpliceOutcome::Stale) => {
                                if let Some(marked) = &marked_intent {
                                    db.undo_pending_intent_mark(session_id, marked);
                                }
                                None
                            }
                            Err(error) => {
                                db.fence_session(session_id);
                                return Err(error);
                            }
                        };
                    if let Some(post_stamp) = applied {
                        let deleted_ids = proof.discarded_ids.clone();
                        let kept_count = (proof.physical_ids.len() - deleted_ids.len()) as i64;
                        let db_outcome = commit_splice_scoped_db(db, session_id, &plan, baseline)?;
                        finish_scoped_intent_logging(db, session_id);
                        match db_outcome {
                            SpliceDbOutcome::Applied { token } => {
                                plant_scoped_certificate(db, session_id, Some(&post_stamp), token);
                            }
                            SpliceDbOutcome::RepairedViaReseat(info) => {
                                if let Some((stamp, token)) = info {
                                    plant_scoped_certificate(db, session_id, Some(&stamp), token);
                                }
                            }
                        }
                        return Ok(DeleteMessagesResult {
                            ok: true,
                            session_id: session_id.to_string(),
                            deleted_ids,
                            kept_count,
                            last_seq: kept_count,
                        });
                    }
                }
            }
        }
    }
    let preimage = TranscriptPreimage::read(db, session_id)?;
    let mut messages = preimage.messages(db, session_id)?;
    let index = messages
        .iter()
        .position(|message| message.id == message_id)
        .ok_or_else(|| anyhow!("NOT_FOUND: messageId is not in this session"))?;
    let ownership = reliable_turn_ownership(db, session_id)?;
    let Some(scope) = scope else {
        // Legacy ids-only path: any other role removes only itself; a user
        // target removes its corrected turn range.
        let target = &messages[index];
        let end = if target.role == "user" {
            turn_range_end(&messages, index, &ownership)
        } else {
            index + 1
        };
        let discarded = &messages[index..end];
        if discarded
            .iter()
            .any(|message| message.session_message.is_some())
        {
            return Err(anyhow!(
                "PERMISSION_DENIED: session messages cannot be deleted"
            ));
        }
        let kept: Vec<UiMessage> = messages[..index]
            .iter()
            .chain(messages[end..].iter())
            .cloned()
            .collect();
        rewrite_transcript_from(db, session_id, &preimage, &kept, &[])?;
        return Ok(DeleteMessagesResult {
            ok: true,
            session_id: session_id.to_string(),
            deleted_ids: discarded.iter().map(|message| message.id.clone()).collect(),
            kept_count: kept.len() as i64,
            last_seq: kept.len() as i64,
        });
    };
    let target = &messages[index];
    validate_scoped_delete_anchor(target)?;
    match scope {
        "turn" => {
            let end = turn_range_end(&messages, index, &ownership);
            guard_scoped_discard(db, session_id, &ownership, &messages[index..end])?;
            let deleted_ids: Vec<String> = messages[index..end]
                .iter()
                .map(|message| message.id.clone())
                .collect();
            // `messages` is already owned, so the survivors stay in place:
            // draining the discarded range moves only those rows out instead
            // of deep-cloning every kept message into a second Vec.
            let physical_ids: Vec<String> =
                messages.iter().map(|message| message.id.clone()).collect();
            let discarded: Vec<UiMessage> = messages.drain(index..end).collect();
            let retired = retired_family_roots(db, session_id, &messages, &discarded)?;
            guard_retired_families(db, session_id, &retired)?;
            let intent = scoped_intent_payload(None, &physical_ids, &deleted_ids, &retired);
            let info = rewrite_transcript_body_retiring_intent(
                db,
                session_id,
                &preimage,
                &messages,
                &retired,
                Some(&deleted_ids),
                Some(intent),
            )?;
            finish_scoped_intent_logging(db, session_id);
            plant_scoped_certificate(db, session_id, Some(&info.0), info.1);
            let kept_count = messages.len() as i64;
            Ok(DeleteMessagesResult {
                ok: true,
                session_id: session_id.to_string(),
                deleted_ids,
                kept_count,
                last_seq: kept_count,
            })
        }
        "after" => {
            let turn_end = turn_range_end(&messages, index, &ownership);
            guard_scoped_discard(db, session_id, &ownership, &messages[turn_end..])?;
            if turn_end == messages.len() {
                let kept_count = messages.len() as i64;
                return Ok(DeleteMessagesResult {
                    ok: true,
                    session_id: session_id.to_string(),
                    deleted_ids: Vec::new(),
                    kept_count,
                    last_seq: kept_count,
                });
            }
            let deleted_ids: Vec<String> = messages[turn_end..]
                .iter()
                .map(|message| message.id.clone())
                .collect();
            let physical_ids: Vec<String> =
                messages.iter().map(|message| message.id.clone()).collect();
            let retired =
                retired_family_roots(db, session_id, &messages[..turn_end], &messages[turn_end..])?;
            guard_retired_families(db, session_id, &retired)?;
            let intent = scoped_intent_payload(None, &physical_ids, &deleted_ids, &retired);
            // Same owned-Vec reuse as the turn scope: truncate in place
            // instead of cloning the surviving prefix into a second Vec.
            messages.truncate(turn_end);
            let info = rewrite_transcript_body_retiring_intent(
                db,
                session_id,
                &preimage,
                &messages,
                &retired,
                Some(&deleted_ids),
                Some(intent),
            )?;
            finish_scoped_intent_logging(db, session_id);
            plant_scoped_certificate(db, session_id, Some(&info.0), info.1);
            let kept_count = messages.len() as i64;
            Ok(DeleteMessagesResult {
                ok: true,
                session_id: session_id.to_string(),
                deleted_ids,
                kept_count,
                last_seq: kept_count,
            })
        }
        "revision" => delete_revision_variant(
            db,
            session_id,
            &preimage,
            &messages,
            index,
            expected_revision.expect("validated above"),
            &ownership,
        ),
        other => Err(anyhow!("INVALID_PARAMS: unsupported delete scope: {other}")),
    }
}

/// Reliable message -> owning turn map for this session. Rows with no valid
/// turns join are absent so callers fall back to positional selection.
fn reliable_turn_ownership(db: &Database, session_id: &str) -> Result<HashMap<String, String>> {
    let conn = db.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT m.id, m.turn_id
         FROM messages m
         JOIN turns t ON t.id = m.turn_id AND t.session_id = m.session_id
         WHERE m.session_id = ?1 AND m.turn_id IS NOT NULL",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut ownership = HashMap::new();
    for row in rows {
        let (id, turn_id) = row?;
        ownership.insert(id, turn_id);
    }
    Ok(ownership)
}

/// Bound the turn range from its anchor through the row before the next
/// independent main user. Hidden child/nested user rows never cut the range,
/// and a steering user row stays inside only when reliable ownership proves
/// it shares the anchor turn (or ownership is absent and the steering row is
/// not an independent prompt).
fn turn_range_end(
    messages: &[UiMessage],
    anchor_index: usize,
    ownership: &HashMap<String, String>,
) -> usize {
    let anchor_owner = ownership.get(&messages[anchor_index].id);
    let mut end = anchor_index + 1;
    while end < messages.len() {
        let message = &messages[end];
        if message.role == "user" {
            let hidden_child = message.parent_tool_call_id.is_some()
                || message.nested_parent_tool_call_id.is_some();
            if !hidden_child {
                let same_turn = match (anchor_owner, ownership.get(&message.id)) {
                    (Some(anchor), Some(row)) => Some(anchor == row),
                    _ => None,
                };
                let boundary = match same_turn {
                    Some(same) => !same,
                    None => message.steering != Some(true),
                };
                if boundary {
                    break;
                }
            }
        }
        end += 1;
    }
    end
}

/// Refuse a scoped discard before any mutation when it would drop a protected
/// collaboration row or a row owned by a running turn.
fn guard_scoped_discard(
    db: &Database,
    session_id: &str,
    ownership: &HashMap<String, String>,
    discarded: &[UiMessage],
) -> Result<()> {
    if discarded
        .iter()
        .any(|message| message.session_message.is_some())
    {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        ));
    }
    let conn = db.conn();
    let mut stmt =
        conn.prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")?;
    let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut running = std::collections::HashSet::new();
    for row in rows {
        running.insert(row?);
    }
    if discarded.iter().any(|message| {
        ownership
            .get(&message.id)
            .is_some_and(|turn_id| running.contains(turn_id))
    }) {
        return Err(anyhow!(
            "CONFLICT: cannot delete messages owned by a running turn"
        ));
    }
    Ok(())
}

/// The stable regenerate family key of one live row: its stamped revision
/// root when present, otherwise its own id for a user row.
fn stable_family_root(message: &UiMessage) -> Option<String> {
    let hidden = message.parent_tool_call_id.is_some()
        || message.nested_parent_tool_call_id.is_some()
        || message.steering == Some(true);
    if hidden {
        return None;
    }
    let stamped = message
        .revision_root_id
        .as_deref()
        .map(str::trim)
        .filter(|root| !root.is_empty());
    match stamped {
        Some(root) => Some(root.to_string()),
        None if message.role == "user" && !message.id.trim().is_empty() => Some(message.id.clone()),
        None => None,
    }
}

/// Families whose live root the discard removes and whose stored variants
/// must therefore be retired with it. A root that survives anywhere in
/// `kept` keeps its family. Roots are the discarded rows' stable keys;
/// hidden rows have no family of their own and never add one.
fn retired_family_roots(
    db: &Database,
    session_id: &str,
    kept: &[UiMessage],
    discarded: &[UiMessage],
) -> Result<Vec<String>> {
    let mut candidates: Vec<String> = Vec::new();
    for message in discarded {
        if let Some(root) = stable_family_root(message) {
            if !candidates.contains(&root) {
                candidates.push(root);
            }
        }
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let conn = db.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM message_revisions
         WHERE session_id = ?1 AND root_user_id = ?2)",
    )?;
    let mut retired = Vec::new();
    for root in candidates {
        let indexed: bool = stmt.query_row(params![session_id, root], |row| row.get(0))?;
        if !indexed {
            continue;
        }
        if kept
            .iter()
            .any(|message| stable_family_root(message).as_deref() == Some(root.as_str()))
        {
            continue;
        }
        retired.push(root);
    }
    Ok(retired)
}

/// Refuse a whole-family retirement when any stored variant of a retired
/// family carries a protected row, or a variant's archived turn ownership
/// names a running turn. Live payloads are checked against the rows the
/// caller is discarding (already guarded), so only stored payloads are read.
fn guard_retired_families(db: &Database, session_id: &str, retired: &[String]) -> Result<()> {
    if retired.is_empty() {
        return Ok(());
    }
    let conn = db.conn();
    let mut running_stmt =
        conn.prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")?;
    let mut running = std::collections::HashSet::new();
    {
        let rows = running_stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
        for row in rows {
            running.insert(row?);
        }
    }
    for root in retired {
        for revision in revision_family_rows(db, session_id, root)? {
            let payload = transcripts::read_revision(
                db.data_dir(),
                session_id,
                root,
                revision.revision_index,
            )?;
            let Some(payload) = payload else {
                continue;
            };
            match payload {
                transcripts::RevisionPayload::Stored(record) => {
                    let protected = record
                        .messages
                        .iter()
                        .any(|row| record_to_ui(row.clone()).session_message.is_some());
                    if protected {
                        return Err(anyhow!(
                            "PERMISSION_DENIED: session messages cannot be deleted"
                        ));
                    }
                    if record
                        .turns
                        .values()
                        .any(|turn_id| running.contains(turn_id))
                    {
                        return Err(anyhow!(
                            "CONFLICT: cannot delete messages owned by a running turn"
                        ));
                    }
                }
                transcripts::RevisionPayload::Live(_) => {}
            }
        }
    }
    Ok(())
}

/// Host-owned result of a physical tail cut; no transcript payload crosses IPC.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTailFromResult {
    pub ok: bool,
    pub session_id: String,
    pub deleted_ids: Vec<String>,
    pub kept_count: i64,
    pub last_seq: i64,
}

/// Delete every physical record from `anchor_message_id` to end of file.
///
/// The cut is a byte offset from the transcript layout, so its cost is
/// independent of how many rows survive. Compactions, source-bearing
/// checkpoints that depend on the tail, and unsettled overlays are refused with
/// `CONFLICT:` so the caller can fall back to the full rewrite; a missing anchor
/// is `NOT_FOUND:`.
pub fn delete_tail_from(
    db: &Database,
    session_id: &str,
    anchor_message_id: &str,
) -> Result<DeleteTailFromResult> {
    use std::collections::HashSet;

    let anchor_message_id = anchor_message_id.trim();
    if anchor_message_id.is_empty() {
        return Err(anyhow!("INVALID_PARAMS: anchorMessageId required"));
    }
    ensure_scoped_delete_recovered(db, session_id)?;
    if session_summary(db, session_id)?.is_none() {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    let data_dir = db.data_dir();
    let layout = transcripts::layout::session_layout(data_dir, session_id)?;
    let Some((anchor_index, cut_offset)) =
        transcripts::find_message_offset(data_dir, session_id, &layout, anchor_message_id)?
    else {
        // A checkpoint id is not a message offset. Name the refusal explicitly
        // so the caller does not mistake it for a bad request.
        let compactions = transcripts::read_compactions_with_layout(data_dir, session_id, &layout)?;
        if compactions
            .iter()
            .any(|record| record.id == anchor_message_id)
        {
            return Err(anyhow!(
                "CONFLICT: tail deletion cannot start at a compaction record"
            ));
        }
        return Err(anyhow!("NOT_FOUND: anchorMessageId is not in this session"));
    };
    let read = transcripts::read_transcript_window_with_layout(
        data_dir,
        session_id,
        &layout,
        anchor_index,
        None,
    )?;
    let tail_records = read.messages;
    let tail_ids: HashSet<&str> = tail_records
        .iter()
        .map(|record| record.id.as_str())
        .collect();
    let compactions = transcripts::read_compactions_with_layout(data_dir, session_id, &layout)?;
    // A checkpoint filed below the cut can still name a row inside it; folding
    // or projecting it after the cut would summarize history that no longer
    // exists. `compaction_offsets` is the physical evidence of a divider in the
    // discarded suffix; the source and logical-through checks cover the
    // logical dependency. A record reaching coverage into the tail by
    // its logical anchor refuses exactly like one naming it physically:
    // the physical `through_message_id` anchor is checked as its own
    // disjunct, so a legacy/source-less or out-of-order record whose
    // only tail anchor is the physical through refuses here too, even
    // when it was filed before the cut.
    let source_depends_on_tail = compactions.iter().any(|record| {
        record.id == anchor_message_id
            || tail_ids.contains(record.through_message_id.as_str())
            || record
                .source
                .as_ref()
                .is_some_and(|source| tail_ids.contains(source.through_message_id.as_str()))
            || record
                .first_kept_message_id
                .as_ref()
                .is_some_and(|id| tail_ids.contains(id.as_str()))
            || record
                .logical_through_message_id
                .as_ref()
                .is_some_and(|id| tail_ids.contains(id.as_str()))
    });
    if layout
        .compaction_offsets
        .iter()
        .any(|offset| *offset >= cut_offset)
        || source_depends_on_tail
    {
        return Err(anyhow!(
            "CONFLICT: tail deletion crosses a compaction record"
        ));
    }
    // A running Task row whose accepted snapshot is the effective content must
    // not be cut from underneath the sidecar; an inflight checkpoint is the
    // same unsettled evidence in another file.
    let mut overlaid = tail_records.clone();
    transcripts::snapshots::overlay(data_dir, session_id, &mut overlaid)?;
    if overlaid.iter().zip(&tail_records).any(|(after, before)| {
        serde_json::to_value(after).ok() != serde_json::to_value(before).ok()
    }) {
        return Err(anyhow!(
            "CONFLICT: tail deletion crosses an unsettled snapshot"
        ));
    }
    if transcripts::read_inflight(data_dir, session_id)?.is_some() {
        return Err(anyhow!(
            "CONFLICT: tail deletion crosses an inflight checkpoint"
        ));
    }
    if tail_records.iter().any(|record| {
        record
            .meta
            .as_ref()
            .is_some_and(|meta| meta.get("sessionMessage").is_some())
    }) {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be deleted"
        ));
    }

    // A physical cut drops every regenerate family rooted in the tail exactly
    // as `replace_messages` does. A `revision_live` line carries only the
    // identity of its branch, so its payload must be written out of the OLD
    // transcript before the file shrinks; otherwise the variant is lost and a
    // later switch reports "revision payload missing". Sessions with no
    // revision families skip the full preimage read, keeping the cut's cost
    // independent of the row count in the common case.
    let has_revisions: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM message_revisions WHERE session_id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?;
    if has_revisions {
        let preimage = TranscriptPreimage::read(db, session_id)?;
        let before = preimage.messages(db, session_id)?;
        let Some(anchor_position) = before
            .iter()
            .position(|message| message.id == anchor_message_id)
        else {
            return Err(anyhow!(
                "CONFLICT: tail deletion cannot resolve the anchor in the live transcript"
            ));
        };
        archive_dropped_live_branches(db, session_id, &before, &before[..anchor_position], &[])?;
    }
    // Splice retention: when the discarded tail carries no packed child
    // and every retained frame/compaction proves out (see
    // `prepare_splice_discard`), the staged retained-lines owner replaces
    // the transcript without deserializing or repacking retained children.
    // Any doubt falls through to the existing branches below unchanged.
    // The tail path runs no survivor validation, so nothing below
    // plants a certificate over pre-existing index state.
    let mut spliced = false;
    if !has_revisions {
        let discard_set: HashSet<String> = tail_ids.iter().map(|id| id.to_string()).collect();
        // Tail keeps the pre-existing fold behavior (`Fold`): a changed
        // retained overlay falls back to the full rewrite below.
        if let Ok(Some(mut proof)) = transcripts::prepare_splice_discard(
            data_dir,
            session_id,
            &discard_set,
            false,
            transcripts::SpliceOverlayPolicy::Fold,
        ) {
            if proof.intent.is_none() {
                let stamp = transcripts::transcript_source_stamp(data_dir, session_id);
                proof.intent = Some(scoped_intent_payload(
                    stamp.as_ref(),
                    &proof.physical_ids,
                    &proof.discarded_ids,
                    &[],
                ));
            }
            // Ownership of this attempt's pending install (see the
            // prepared-tail seam): undone only on pre-publication
            // `Stale`, so the packed/plain fallthrough marks its
            // own intent evidence unblocked.
            let marked_intent = proof
                .intent
                .as_ref()
                .map(|intent| db.mark_pending_intent_evidence(session_id, intent));
            match transcripts::commit_splice_discard(data_dir, session_id, &proof) {
                Ok(transcripts::SpliceOutcome::Applied { .. }) => {
                    spliced = true;
                }
                Ok(transcripts::SpliceOutcome::Stale) => {
                    if let Some(marked) = &marked_intent {
                        db.undo_pending_intent_mark(session_id, marked);
                    }
                }
                Err(error) => {
                    db.fence_session(session_id);
                    return Err(error);
                }
            }
        }
    }
    // Mirror the rewrite path's ordering: the file becomes the authority first,
    // then the index transaction reseats itself against it.
    if spliced {
        // The splice already published the retained-lines owner.
    } else if layout.has_child_rows() {
        // Packed-child file: a raw `set_len` would strand the dropped rows'
        // pack frames as orphans forever. Cut through the full write funnel
        // instead — survivor rows (child refs resolved) plus the retained
        // checkpoint chain (the guards above already proved no compaction at
        // or after the cut depends on the tail) are republished into a fresh
        // pack generation, and the superseded generations holding the dropped
        // frames are deleted, so the reclaim is exact.
        let survivors = transcripts::read_transcript_window_with_layout(
            data_dir,
            session_id,
            &layout,
            0,
            Some(anchor_index),
        )?
        .messages;
        let session_created = session_created_at(db, session_id)?;
        // Resolve against the live survivor line before restamping, as
        // every other rewrite does: a republished file must not carry
        // quarantined source-less records (or their dependents) as if
        // valid. The guards above already refused any record depending
        // on the discarded tail; this only drops what validation drops.
        let mut live_survivors = dedupe_records(survivors.clone());
        transcripts::snapshots::overlay(data_dir, session_id, &mut live_survivors)?;
        let resolved = resolve_compactions(
            &live_survivors,
            Some(&deduped_raw(&survivors)),
            &compactions,
        )?;
        let compactions = restamp_for_rewrite(&survivors, &resolved);
        // Packed-child cut: the full survivor sequence is survivors +
        // tail; the intent rides the funnel publish.
        let mut full_ids: Vec<String> = survivors.iter().map(|record| record.id.clone()).collect();
        full_ids.extend(tail_records.iter().map(|record| record.id.clone()));
        let tail_discarded: Vec<String> = tail_records
            .iter()
            .map(|record| record.id.clone())
            .collect();
        let tail_stamp = transcripts::transcript_source_stamp(data_dir, session_id);
        let tail_intent =
            scoped_intent_payload(tail_stamp.as_ref(), &full_ids, &tail_discarded, &[]);
        db.mark_pending_intent(session_id, Some(&tail_intent));
        transcripts::write_transcript_with_compactions_intent(
            data_dir,
            session_id,
            &session_created,
            &survivors,
            &compactions,
            tail_intent,
        )?;
    } else {
        // Plain cut: journal BEFORE mutating the file, exactly like
        // the splice/packed branches. A crash or commit failure
        // between the truncation and the index transaction below
        // must replay from this intent on a cold connection (no
        // in-process marks), not strand stale index rows. Reached
        // when revisions exist, when the splice declined/stale, and
        // there are no packed child rows. The full pre sequence is
        // the index's seq-ordered ids (no survivor text is read);
        // any file/index drift makes replay classify to the strict
        // reseat against the live file, never a stale plan.
        let tail_discarded: Vec<String> = tail_records
            .iter()
            .map(|record| record.id.clone())
            .collect();
        let tail_stamp = transcripts::transcript_source_stamp(data_dir, session_id);
        let full_ids: Vec<String> = {
            let mut stmt = db.conn().prepare_cached(
                "SELECT id FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC",
            )?;
            let qr = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
            let mut ids = Vec::new();
            for row in qr {
                ids.push(row?);
            }
            ids
        };
        let tail_intent =
            scoped_intent_payload(tail_stamp.as_ref(), &full_ids, &tail_discarded, &[]);
        // Durable journal first: a write failure returns before the
        // file is touched, and nothing has been marked or fenced.
        transcripts::scoped_intent::write_intent(data_dir, session_id, &tail_intent)?;
        db.mark_pending_intent(session_id, Some(&tail_intent));
        let truncate = (|| -> Result<()> {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(transcripts::transcript_path(data_dir, session_id)?)?;
            file.set_len(cut_offset)?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(error) = truncate {
            // Journal is durable: replay (live-file classification
            // covers truncated, untouched, and drifted files alike)
            // owns recovery; fence until it runs.
            db.fence_session(session_id);
            return Err(error);
        }
    }
    transcripts::layout::invalidate(data_dir, session_id);

    // Scoped FULL commit: the durable barrier for this intent. The
    // guard rolls back on any failed COMMIT before the connection
    // is reused, and the fence below retains replay.
    let tx = ImmediateGuard::begin_full_sync(db.conn())?;
    {
        let mut delete =
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND id = ?2")?;
        for id in &tail_ids {
            delete.execute(params![session_id, id])?;
        }
    }
    // The FTS table is an external-content trigram index with an AFTER DELETE
    // trigger (db/schema.rs), so these deletes clear the index rows in the same
    // transaction without a second FTS statement.
    let kept_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM messages WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    )?;
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![kept_count, now_ms(), session_id])?;
    if let Err(error) = tx.commit() {
        db.fence_session(session_id);
        return Err(error);
    }
    // No certificate plant here (see `spliced`): the tail path runs
    // no survivor validation, so the next ordinary delete must
    // revalidate strictly.
    finish_scoped_intent_logging(db, session_id);

    Ok(DeleteTailFromResult {
        ok: true,
        session_id: session_id.to_string(),
        deleted_ids: tail_records.into_iter().map(|record| record.id).collect(),
        kept_count,
        last_seq: kept_count,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateRevisionMeta {
    pub root_user_id: String,
    pub revision_count: i64,
    pub active_revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateFromResult {
    pub ok: bool,
    pub kept_count: i64,
    pub discarded_count: i64,
    pub aborted_turn_id: Option<String>,
    pub revision: Option<TruncateRevisionMeta>,
}

/// Cut the live transcript at a named message (or a count) under the RPC lock.
///
/// Regenerating from Electron used to ship the kept prefix back through
/// `session.replaceMessages`. That JSON-RPC line is one NDJSON record, so an
/// 80 MB transcript both exceeds the 64 MiB stdin cap and races the 130 s
/// client deadline. This call reads, archives the discarded tail, and rewrites
/// the prefix inside host-core. No transcript snapshot crosses the process
/// boundary.
pub fn truncate_from(
    db: &Database,
    session_id: &str,
    from_message_id: Option<&str>,
    truncate_before: Option<i64>,
) -> Result<TruncateFromResult> {
    ensure_scoped_delete_recovered(db, session_id)?;
    // One parsed preimage: the cut is selected from its live projection and the
    // same parse answers the provenance check and the checkpoint filter below.
    if session_summary(db, session_id)?.is_none() {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    let preimage = TranscriptPreimage::read(db, session_id)?;
    let messages = preimage.messages(db, session_id)?;
    let cut = match from_message_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(message_id) => messages
            .iter()
            .position(|message| message.id == message_id)
            .ok_or_else(|| anyhow!("NOT_FOUND: truncateFromMessageId is not in this session"))?,
        None => match truncate_before {
            Some(count) if count >= 0 => (count as usize).min(messages.len()),
            Some(_) => {
                return Err(anyhow!(
                    "INVALID_PARAMS: truncateBefore must be non-negative"
                ));
            }
            None => {
                return Err(anyhow!(
                    "INVALID_PARAMS: fromMessageId or truncateBefore required"
                ));
            }
        },
    };
    let discarded = &messages[cut..];
    if discarded
        .first()
        .is_some_and(|message| message.session_message.is_some())
    {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be edited or regenerated"
        ));
    }
    let kept = &messages[..cut];

    // Read-only running-turn id: the abort itself is deferred into the
    // publication commit, never applied before the rename lands.
    let aborted_turn_id: Option<String> = db
        .conn()
        .prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")?
        .query_row(params![session_id], |row| row.get(0))
        .optional()?;
    let stable_root = discarded
        .iter()
        .find(|message| message.role == "user" && !message.id.trim().is_empty())
        .map(|root_user| {
            root_user
                .revision_root_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(root_user.id.as_str())
                .to_string()
        });
    let touched_pre = match &stable_root {
        Some(root) => family_plan_rows(db, session_id, root)?,
        None => Vec::new(),
    };
    let planned = plan_discarded_regenerate_branch(db, session_id, discarded, &touched_pre)?;
    let (revision, touched_branch) = match planned {
        Some((branch, meta)) => (Some(meta), Some(branch)),
        None => (None, None),
    };
    let already_stored: Vec<String> = revision
        .iter()
        .map(|meta| meta.root_user_id.clone())
        .collect();
    let other_branches =
        plan_archive_dropped_live_branches(db, session_id, &messages, kept, &already_stored)?;
    let mut archived: Vec<transcripts::scoped_intent::ArchivedBranch> = Vec::new();
    let mut families: Vec<PlannedFamily> = Vec::new();
    let mut other_family_pre: Vec<transcripts::scoped_intent::FamilyRowPlan> = Vec::new();
    let mut other_family_post: Vec<transcripts::scoped_intent::FamilyRowPlan> = Vec::new();
    if let Some(branch) = &touched_branch {
        let post = planned_family_rows_truncate(&touched_pre, branch);
        families.push(PlannedFamily {
            root: branch.root_user_id.clone(),
            pre: touched_pre.clone(),
            post,
        });
        archived.push(branch.clone());
    }
    for branch in &other_branches {
        if !other_family_pre
            .iter()
            .any(|row| row.root_user_id == branch.root_user_id)
        {
            let pre = family_plan_rows(db, session_id, &branch.root_user_id)?;
            let mut post = pre.clone();
            apply_archived_to_family(&mut post, branch, true);
            post.sort_by_key(|row| row.revision_index);
            families.push(PlannedFamily {
                root: branch.root_user_id.clone(),
                pre: pre.clone(),
                post: post.clone(),
            });
            other_family_pre.extend(pre);
            other_family_post.extend(post);
        }
        archived.push(branch.clone());
    }
    let kept_ids: std::collections::HashSet<String> =
        kept.iter().map(|message| message.id.clone()).collect();
    let turn_map = publication_turn_map(
        &db_turn_snapshot(db.conn(), session_id)?,
        &HashMap::new(),
        &kept_ids,
    );
    let turn_map_scoped: HashMap<String, String> = turn_map.iter().cloned().collect();
    let plan = transcripts::scoped_intent::PublicationPlan {
        kind: "truncate".to_string(),
        pre_chain: String::new(),
        post_chain: String::new(),
        pre_ids_digest: String::new(),
        post_ids_digest: String::new(),
        pre_compactions_chain: String::new(),
        post_compactions_chain: String::new(),
        turn_map,
        turn_stage: None,
        archived,
        stage_file: None,
        abort_turn_id: aborted_turn_id.clone(),
        touched_root: stable_root.unwrap_or_default(),
        family_rows: families
            .iter()
            .find(|family| Some(&family.root) == touched_branch.as_ref().map(|b| &b.root_user_id))
            .map(|family| family.post.clone())
            .unwrap_or_default(),
        pre_touched_family_rows: touched_pre.clone(),
        other_family_pre,
        other_family_post,
        pre_family_rows: touched_pre,
        retire_roots: Vec::new(),
    };
    publish_and_commit_publication(
        db,
        session_id,
        &preimage,
        &messages,
        kept,
        &turn_map_scoped,
        &families,
        plan,
    )?;
    finish_scoped_intent_logging(db, session_id);
    let _ = transcripts::remove_inflight(db.data_dir(), session_id);
    Ok(TruncateFromResult {
        ok: true,
        kept_count: kept.len() as i64,
        discarded_count: discarded.len() as i64,
        aborted_turn_id,
        revision,
    })
}

/// Plan the discarded regenerate tail's archive without writing anything.
///
/// The tail is about to be cut out of the transcript, so this always
/// carries the payload in full: a live reference would stop resolving
/// the moment `truncate_from` replaces the file. The branch rides the
/// publication plan and is appended only after the rename lands.
fn plan_discarded_regenerate_branch(
    db: &Database,
    session_id: &str,
    discarded: &[UiMessage],
    pre_rows: &[transcripts::scoped_intent::FamilyRowPlan],
) -> Result<
    Option<(
        transcripts::scoped_intent::ArchivedBranch,
        TruncateRevisionMeta,
    )>,
> {
    let Some(root_user) = discarded
        .iter()
        .find(|message| message.role == "user" && !message.id.trim().is_empty())
    else {
        return Ok(None);
    };
    if discarded.is_empty() {
        return Ok(None);
    }
    let stable_root = root_user
        .revision_root_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(root_user.id.as_str())
        .to_string();
    let stamped = root_user.active_revision.unwrap_or(0);
    let target = if stamped > 0 {
        pre_rows
            .iter()
            .find(|revision| revision.revision_index == stamped)
    } else {
        pre_rows.iter().find(|revision| revision.is_active)
    };
    let minted = target.is_none();
    let (records, _) = records_and_texts(discarded);
    let turns = owning_turns_for(db, session_id, discarded)?;
    let branch = match target {
        Some(row) => transcripts::scoped_intent::ArchivedBranch {
            root_user_id: stable_root.clone(),
            revision_index: row.revision_index,
            created_at: ms_to_ts(row.created_at_ms),
            mode: transcripts::scoped_intent::ArchiveMode::Refresh,
            messages: records,
            turns: turns_btree(&turns),
            stage: None,
        },
        None => {
            let next_index = pre_rows
                .iter()
                .map(|revision| revision.revision_index)
                .max()
                .unwrap_or(0)
                + 1;
            transcripts::scoped_intent::ArchivedBranch {
                root_user_id: stable_root.clone(),
                revision_index: next_index,
                created_at: ms_to_ts(now_ms()),
                mode: transcripts::scoped_intent::ArchiveMode::Mint,
                messages: records,
                turns: turns_btree(&turns),
                stage: None,
            }
        }
    };
    // A refresh keeps the family size; a minted variant added exactly one row.
    let count = pre_rows.len() as i64 + i64::from(minted);
    Ok(Some((
        branch,
        TruncateRevisionMeta {
            root_user_id: stable_root,
            revision_count: count + 1,
            active_revision: count + 1,
        },
    )))
}

/// Persist the rollback state on the tool message that owns a review snapshot.
/// The tool result remains the message-local source of truth after restart.
pub fn update_tool_review_state(
    db: &Database,
    session_id: &str,
    message_id: &str,
    snapshot_id: &str,
    state: &str,
) -> Result<bool> {
    ensure_scoped_delete_recovered(db, session_id)?;
    // One preimage for the row edit and the rewrite that publishes it: the
    // review state lives in the record the parse already produced.
    if session_summary(db, session_id)?.is_none() {
        return Ok(false);
    }
    let preimage = TranscriptPreimage::read(db, session_id)?;
    let mut messages = preimage.messages(db, session_id)?;
    let mut changed = false;
    for message in &mut messages {
        if message.id != message_id || message.role != "tool" {
            continue;
        }
        let Some(tool_result) = message.tool_result.as_mut().and_then(Value::as_object_mut) else {
            continue;
        };
        let Some(details) = tool_result
            .get_mut("details")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        let Some(review) = details.get_mut("review").and_then(Value::as_object_mut) else {
            continue;
        };
        if review.get("snapshotId").and_then(Value::as_str) != Some(snapshot_id) {
            continue;
        }
        review.insert("state".into(), Value::String(state.to_string()));
        changed = true;
        break;
    }
    if changed {
        rewrite_transcript_from(db, session_id, &preimage, &messages, &[])?;
    }
    Ok(changed)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevisionSummary {
    pub revision_index: i64,
    pub is_active: bool,
    pub created_at: String,
    pub message_count: i64,
}

/// Persist a discarded (or current) regenerate branch for a user root turn.
/// The branch payload goes to the append-only revisions file; SQLite keeps
/// the index row (identity, ordering, active flag, count).
pub fn save_message_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    messages: &[UiMessage],
    make_active: bool,
) -> Result<MessageRevisionSummary> {
    ensure_scoped_delete_recovered(db, session_id)?;
    if root_user_id.trim().is_empty() {
        return Err(anyhow!("rootUserId required"));
    }
    if messages.is_empty() {
        return Err(anyhow!("messages required"));
    }
    let conn = db.conn();
    let next_index: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(revision_index), 0) + 1
             FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2",
            params![session_id, root_user_id],
            |row| row.get(0),
        )
        .unwrap_or(1);
    let created = now_ms();
    let (records, _) = records_and_texts(messages);
    let turns = owning_turns_for(db, session_id, messages)?;
    transcripts::append_revision(
        db.data_dir(),
        session_id,
        &RevisionRecord {
            root_user_id: root_user_id.to_string(),
            revision_index: next_index,
            created_at: ms_to_ts(created),
            messages: records,
            turns,
        },
    )?;
    let tx = conn.unchecked_transaction()?;
    if make_active {
        tx.prepare_cached(
            "UPDATE message_revisions
             SET is_active = 0
             WHERE session_id = ?1 AND root_user_id = ?2",
        )?
        .execute(params![session_id, root_user_id])?;
    }
    let id = Uuid::new_v4().to_string();
    tx.prepare_cached(
        "INSERT INTO message_revisions (
            id, session_id, root_user_id, revision_index, is_active, message_count, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?
    .execute(params![
        id,
        session_id,
        root_user_id,
        next_index,
        if make_active { 1 } else { 0 },
        messages.len() as i64,
        created
    ])?;
    tx.commit()?;
    Ok(MessageRevisionSummary {
        revision_index: next_index,
        is_active: make_active,
        created_at: ms_to_ts(created),
        message_count: messages.len() as i64,
    })
}

/// Owning turn per message id, for the messages of one branch. The turn is
/// index-row state, so an archived branch carries it explicitly.
fn owning_turns_for(
    db: &Database,
    session_id: &str,
    messages: &[UiMessage],
) -> Result<HashMap<String, String>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, turn_id FROM messages
         WHERE session_id = ?1 AND turn_id IS NOT NULL",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut all: HashMap<String, String> = HashMap::new();
    for row in rows {
        let (id, turn_id) = row?;
        all.insert(id, turn_id);
    }
    Ok(messages
        .iter()
        .filter_map(|message| {
            all.remove(&message.id)
                .map(|turn_id| (message.id.clone(), turn_id))
        })
        .collect())
}

/// Re-archive an existing revision with the branch as it stands now.
///
/// A branch keeps growing after its first archive: every later prompt appends
/// to it, and error-ended turns never reach the agent_end archive at all. The
/// revisions file is append-only and `read_revision` takes the last record for
/// a (root, index) pair, so a refresh is one more line plus a count update, and
/// the DB stamp (identity, ordering, active flag) is untouched.
pub fn refresh_message_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    messages: &[UiMessage],
) -> Result<MessageRevisionSummary> {
    ensure_scoped_delete_recovered(db, session_id)?;
    if messages.is_empty() {
        return Err(anyhow!("messages required"));
    }
    let conn = db.conn();
    let (is_active, created): (i64, i64) = conn
        .query_row(
            "SELECT is_active, created_at FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
            params![session_id, root_user_id, revision_index],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow!("revision not found"))?;
    let (records, _) = records_and_texts(messages);
    let turns = owning_turns_for(db, session_id, messages)?;
    transcripts::append_revision(
        db.data_dir(),
        session_id,
        &RevisionRecord {
            root_user_id: root_user_id.to_string(),
            revision_index,
            created_at: ms_to_ts(created),
            messages: records,
            turns,
        },
    )?;
    conn.prepare_cached(
        "UPDATE message_revisions SET message_count = ?4
         WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
    )?
    .execute(params![
        session_id,
        root_user_id,
        revision_index,
        messages.len() as i64
    ])?;
    Ok(MessageRevisionSummary {
        revision_index,
        is_active: is_active != 0,
        created_at: ms_to_ts(created),
        message_count: messages.len() as i64,
    })
}

/// Record a branch that is still live as revision `revision_index` of its user
/// root, without copying its messages: while the branch is live the transcript
/// *is* the payload, so the file gets its identity and turn attribution, and
/// the index row gets the count the pager reads.
///
/// The line is written before the index transaction, like every other
/// transcript write, so a crash between the two costs an index row rather than
/// content.
fn save_live_branch_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    branch: &[UiMessage],
) -> Result<MessageRevisionSummary> {
    let conn = db.conn();
    let existing: Option<(i64, bool)> = conn
        .query_row(
            "SELECT created_at, is_active FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
            params![session_id, root_user_id, revision_index],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0)),
        )
        .optional()?;
    let created = existing.map_or_else(now_ms, |(created, _)| created);
    let is_active = existing.is_none_or(|(_, is_active)| is_active);
    transcripts::append_live_revision(
        db.data_dir(),
        session_id,
        &transcripts::LiveRevisionRecord {
            root_user_id: root_user_id.to_string(),
            revision_index,
            created_at: ms_to_ts(created),
        },
    )?;
    let tx = conn.unchecked_transaction()?;
    if existing.is_some() {
        tx.prepare_cached(
            "UPDATE message_revisions SET message_count = ?4
             WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
        )?
        .execute(params![
            session_id,
            root_user_id,
            revision_index,
            branch.len() as i64
        ])?;
    } else {
        tx.prepare_cached(
            "UPDATE message_revisions SET is_active = 0
             WHERE session_id = ?1 AND root_user_id = ?2",
        )?
        .execute(params![session_id, root_user_id])?;
        tx.prepare_cached(
            "INSERT INTO message_revisions (
                id, session_id, root_user_id, revision_index, is_active, message_count, created_at
             ) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)",
        )?
        .execute(params![
            Uuid::new_v4().to_string(),
            session_id,
            root_user_id,
            revision_index,
            branch.len() as i64,
            created
        ])?;
    }
    tx.commit()?;
    Ok(MessageRevisionSummary {
        revision_index,
        is_active,
        created_at: ms_to_ts(created),
        message_count: branch.len() as i64,
    })
}

/// Where a revision family starts in the live transcript: the root itself, or
/// (after a regenerate gave the live prompt a new id) the first user message
/// stamped with that family key.
fn live_branch_start(messages: &[UiMessage], root_user_id: &str) -> Option<usize> {
    messages
        .iter()
        .position(|message| message.id == root_user_id)
        .or_else(|| {
            messages.iter().position(|message| {
                message.role == "user" && message.revision_root_id.as_deref() == Some(root_user_id)
            })
        })
}

/// Write the live branch of `root_user_id` back over the revision it belongs to
/// before a switch replaces it. Anything appended since the last archive
/// (later prompts, error-ended turns that never hit agent_end) would otherwise
/// vanish the moment the user pages away and back.
///
/// This is also what turns a live reference back into a stored payload: while
/// the branch is live the revisions file holds no copy of it, and this call
/// writes one before the switch below takes the branch away.
///
/// Returns the branch start in `live` when the family is present at all.
fn archive_live_branch(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    live: &[UiMessage],
) -> Result<Option<usize>> {
    let Some(start) = live_branch_start(live, root_user_id) else {
        return Ok(None);
    };
    let branch = &live[start..];
    if branch.is_empty() {
        return Ok(Some(start));
    }
    let existing = family_plan_rows(db, session_id, root_user_id)?;
    // The stamp on the live root names the variant this branch is. It beats
    // the DB active flag, which only moves on agent_end: after a regenerate
    // whose turn failed, the DB still points at the previous variant, and
    // refreshing that would bury the previous branch under this one.
    let stamped = live[start].active_revision.unwrap_or(0);
    let target = if stamped > 0 {
        existing
            .iter()
            .find(|revision| revision.revision_index == stamped)
    } else {
        existing.iter().find(|revision| revision.is_active)
    }
    .map(|revision| revision.revision_index);
    match target {
        Some(index) => {
            refresh_message_revision(db, session_id, root_user_id, index, branch)?;
        }
        None => {
            // Stamped but never archived (or never stamped at all): the live
            // tail is a variant of its own.
            save_message_revision(db, session_id, root_user_id, branch, true)?;
        }
    }
    Ok(Some(start))
}

pub fn list_message_revisions(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
) -> Result<Vec<MessageRevisionSummary>> {
    ensure_scoped_delete_recovered(db, session_id)?;
    let mut stmt = db.conn().prepare_cached(
        "SELECT revision_index, is_active, created_at, message_count
         FROM message_revisions
         WHERE session_id = ?1 AND root_user_id = ?2
         ORDER BY revision_index ASC",
    )?;
    let rows = stmt.query_map(params![session_id, root_user_id], |row| {
        Ok(MessageRevisionSummary {
            revision_index: row.get(0)?,
            is_active: row.get::<_, i64>(1)? != 0,
            created_at: ms_to_ts(row.get(2)?),
            message_count: row.get(3)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRevisionSave {
    pub root_user_id: String,
    pub revision_count: i64,
    pub active_revision: i64,
    /// False when the branch was already archived and only the stamp was refreshed.
    pub archived: bool,
    /// The user root as it now stands on disk, for the renderer's pager.
    pub root: UiMessage,
}

/// Archive the branch that just finished as the active revision of its user
/// root, then stamp that root with the pager metadata.
///
/// This exists as one host call on purpose. Doing it from the app process meant
/// `session.get` -> `session.replaceMessages`, and that round trip raced the
/// same turn's final assistant message still draining the app's persistence
/// outbox: the stale snapshot went back to disk and deleted the answer. Here the
/// read, the archive and the stamp all happen under the RPC lock, and the stamp
/// rewrites one line instead of the whole transcript.
///
/// Returns `None` when the latest user turn owns no regenerate history, which is
/// every session that was never regenerated.
pub fn save_active_branch_revision(
    db: &Database,
    session_id: &str,
) -> Result<Option<ActiveRevisionSave>> {
    ensure_scoped_delete_recovered(db, session_id)?;
    let Some(detail) = get_session(db, session_id)? else {
        return Ok(None);
    };
    let mut messages = detail.messages;
    let Some(root_index) = messages
        .iter()
        .rposition(|message| message.role == "user" && message.revision_count.is_some())
    else {
        return Ok(None);
    };
    let root_user_id = messages[root_index]
        .revision_root_id
        .clone()
        .unwrap_or_else(|| messages[root_index].id.clone());

    let existing = family_plan_rows(db, session_id, &root_user_id)?;
    let desired_active = messages[root_index].active_revision.unwrap_or(0);
    let already_archived = existing
        .iter()
        .any(|revision| revision.revision_index == desired_active);
    let branch = &messages[root_index..];
    // The branch is still live, so the transcript already holds its payload and
    // this records a reference to it. Refreshing a stored copy here is what made
    // the file quadratic: the copy grew with the branch, so a session that ran N
    // turns wrote O(N²) bytes to restate what the transcript already said. A
    // branch leaves the transcript only through `archive_live_branch` or
    // `archive_discarded_regenerate_branch`, and both write the full copy first.
    let mut active = if already_archived {
        save_live_branch_revision(db, session_id, &root_user_id, desired_active, branch)?;
        desired_active
    } else {
        let next = existing
            .iter()
            .map(|revision| revision.revision_index)
            .max()
            .unwrap_or(0)
            + 1;
        save_live_branch_revision(db, session_id, &root_user_id, next, branch)?;
        next
    };
    let archived = !already_archived;
    // The archive above either refreshed one stored row or inserted exactly one,
    // so the family size is the rows just listed plus that insert.
    let total = existing.len() as i64 + i64::from(archived);
    if active < 1 {
        active = total;
    }

    let root = &mut messages[root_index];
    root.revision_root_id = Some(root_user_id.clone());
    root.revision_count = Some(total);
    root.active_revision = Some(active);
    let (record, _) = ui_to_record(root);
    transcripts::update_message(db.data_dir(), session_id, &record)?;
    Ok(Some(ActiveRevisionSave {
        root_user_id,
        revision_count: total,
        active_revision: active,
        archived,
        root: root.clone(),
    }))
}

/// One `message_revisions` index row, with its raw DB creation stamp.
#[derive(Debug, Clone)]
struct RevisionFamilyRow {
    revision_index: i64,
    is_active: bool,
    message_count: i64,
    created_at: i64,
}

fn revision_family_rows(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
) -> Result<Vec<RevisionFamilyRow>> {
    let conn = db.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT revision_index, is_active, message_count, created_at
         FROM message_revisions
         WHERE session_id = ?1 AND root_user_id = ?2
         ORDER BY revision_index ASC",
    )?;
    let rows = stmt.query_map(params![session_id, root_user_id], |row| {
        Ok(RevisionFamilyRow {
            revision_index: row.get(0)?,
            is_active: row.get::<_, i64>(1)? != 0,
            message_count: row.get(2)?,
            created_at: row.get(3)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Remove the current regenerate variant of a top-level user root: discard the
/// live suffix, renumber the surviving stored variants contiguously, and make
/// the adjacent previous variant (else next) active. When no variant remains
/// the family disappears with the live branch. Removed variants are never
/// re-appended or resolvable afterwards.
fn delete_revision_variant(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    messages: &[UiMessage],
    anchor_index: usize,
    expected_revision: i64,
    ownership: &HashMap<String, String>,
) -> Result<DeleteMessagesResult> {
    let anchor = &messages[anchor_index];
    let root_user_id = revision_family_root(anchor);
    let family_rows = revision_family_rows(db, session_id, &root_user_id)?;
    if family_rows.is_empty() {
        return Err(anyhow!(
            "CONFLICT: message has no regenerate revision family"
        ));
    }
    let current = resolve_current_revision(anchor, &family_rows)?;
    if current != expected_revision {
        return Err(anyhow!(
            "CONFLICT: expectedRevision {expected_revision} does not match current revision {current}"
        ));
    }
    let discarded = &messages[anchor_index..];
    guard_scoped_discard(db, session_id, ownership, discarded)?;
    let deleted_ids: Vec<String> = discarded.iter().map(|message| message.id.clone()).collect();
    // Load every surviving variant payload before any mutation. A missing or
    // still-live survivor refuses the deletion instead of silently dropping it.
    let mut survivors: Vec<(RevisionFamilyRow, RevisionRecord)> = Vec::new();
    for row in &family_rows {
        if row.revision_index == current {
            continue;
        }
        let payload = transcripts::read_revision(
            db.data_dir(),
            session_id,
            &root_user_id,
            row.revision_index,
        )?
        .ok_or_else(|| {
            anyhow!(
                "CONFLICT: revision {}/{} payload is missing",
                root_user_id,
                row.revision_index
            )
        })?;
        match payload {
            transcripts::RevisionPayload::Stored(record) => {
                if record.messages.is_empty() {
                    return Err(anyhow!(
                        "CONFLICT: revision {}/{} payload is empty",
                        root_user_id,
                        row.revision_index
                    ));
                }
                survivors.push((row.clone(), record));
            }
            transcripts::RevisionPayload::Live(record) => {
                return Err(anyhow!(
                    "CONFLICT: revision {}/{} is still live and cannot be retained",
                    record.root_user_id,
                    record.revision_index
                ));
            }
        }
    }
    survivors.sort_by_key(|(row, _)| row.revision_index);
    if survivors.is_empty() {
        let mut combined = messages[..anchor_index].to_vec();
        commit_revision_transcript(
            db,
            session_id,
            preimage,
            messages,
            &mut combined,
            &HashMap::new(),
            &root_user_id,
            None,
            Some(&[]),
            std::slice::from_ref(&root_user_id),
        )?;
        let kept_count = combined.len() as i64;
        return Ok(DeleteMessagesResult {
            ok: true,
            session_id: session_id.to_string(),
            deleted_ids,
            kept_count,
            last_seq: kept_count,
        });
    }
    // Previous adjacent variant wins; the next adjacent variant is used when
    // no earlier one exists.
    let target_old = survivors
        .iter()
        .filter(|(row, _)| row.revision_index < current)
        .map(|(row, _)| row.revision_index)
        .max()
        .or_else(|| {
            survivors
                .iter()
                .filter(|(row, _)| row.revision_index > current)
                .map(|(row, _)| row.revision_index)
                .min()
        })
        .ok_or_else(|| anyhow!("CONFLICT: no adjacent revision to activate"))?;
    let total = survivors.len() as i64;
    let mut new_rows = Vec::with_capacity(survivors.len());
    let mut target_new = 0i64;
    for (offset, (old_row, record)) in survivors.iter().enumerate() {
        let new_index = offset as i64 + 1;
        if old_row.revision_index == target_old {
            target_new = new_index;
        }
        new_rows.push(RevisionFamilyRow {
            revision_index: new_index,
            is_active: old_row.revision_index == target_old,
            message_count: record.messages.len() as i64,
            created_at: old_row.created_at,
        });
    }
    // Append the surviving variants under their contiguous new indices after
    // validation and before switching; the append-only reader takes the newest
    // line for each key, so deleted indices are never reintroduced.
    for ((_, record), new_row) in survivors.iter().zip(new_rows.iter()) {
        transcripts::append_revision(
            db.data_dir(),
            session_id,
            &RevisionRecord {
                root_user_id: root_user_id.clone(),
                revision_index: new_row.revision_index,
                created_at: record.created_at.clone(),
                messages: record.messages.clone(),
                turns: record.turns.clone(),
            },
        )?;
    }
    let target_record = survivors
        .iter()
        .find(|(row, _)| row.revision_index == target_old)
        .map(|(_, record)| record)
        .ok_or_else(|| anyhow!("CONFLICT: adjacent revision payload missing"))?;
    let archived_turns = target_record.turns.clone();
    let branch: Vec<UiMessage> = target_record
        .messages
        .iter()
        .cloned()
        .map(record_to_ui)
        .collect();
    let prefix = &messages[..anchor_index];
    let mut combined = Vec::with_capacity(prefix.len() + branch.len());
    combined.extend_from_slice(prefix);
    combined.extend(branch);
    let root_pos = combined
        .iter()
        .position(|message| message.id == root_user_id)
        .or_else(|| {
            combined
                .iter()
                .skip(prefix.len())
                .position(|message| message.role == "user")
                .map(|rel| prefix.len() + rel)
        });
    if let Some(pos) = root_pos {
        if let Some(root) = combined.get_mut(pos) {
            root.revision_root_id = Some(root_user_id.clone());
            root.revision_count = Some(total);
            root.active_revision = Some(target_new);
        }
    }
    commit_revision_transcript(
        db,
        session_id,
        preimage,
        messages,
        &mut combined,
        &archived_turns,
        &root_user_id,
        Some(target_new),
        Some(&new_rows),
        std::slice::from_ref(&root_user_id),
    )?;
    let kept_count = combined.len() as i64;
    Ok(DeleteMessagesResult {
        ok: true,
        session_id: session_id.to_string(),
        deleted_ids,
        kept_count,
        last_seq: kept_count,
    })
}

/// The unchanged-prefix length a revision commit may keep in place, or
/// `None` to reseat everything. The prefix must be identical between the
/// live messages and the combined replacement (full-record equality, so
/// snapshot-overlay or live-materialization drift breaks it), free of
/// duplicate ids on both sides, and verified against the actual stored
/// index rows: the first `prefix` rows in seq order must be exactly the
/// projected columns of the combined records there. Any doubt returns
/// `None` and the caller keeps the full reseat, which also repairs drift.
pub(crate) fn revision_suffix_reseat_start(
    conn: &rusqlite::Connection,
    session_id: &str,
    live: &[UiMessage],
    combined: &[UiMessage],
    records: &[MessageRecord],
    texts: &[Option<String>],
) -> Option<usize> {
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for message in combined {
        if !seen.insert(message.id.as_str()) {
            return None;
        }
    }
    let mut seen_live: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for message in live {
        if !seen_live.insert(message.id.as_str()) {
            return None;
        }
    }
    let mut prefix = 0usize;
    for (before, after) in live.iter().zip(combined.iter()) {
        if serde_json::to_value(before).ok()? != serde_json::to_value(after).ok()? {
            break;
        }
        prefix += 1;
    }
    if prefix == 0 || prefix > records.len() {
        return None;
    }
    let mut stmt = conn
        .prepare_cached(
            "SELECT seq, id, role, tool_name, is_error, text, created_at, streaming
             FROM messages WHERE session_id = ?1 ORDER BY seq ASC, mid ASC LIMIT ?2",
        )
        .ok()?;
    let rows = stmt
        .query_map(params![session_id, prefix as i64], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, Option<i64>>(7)?,
            ))
        })
        .ok()?;
    let mut count = 0usize;
    for row in rows {
        let (seq, id, role, tool_name, is_error, text, created_at, streaming) = row.ok()?;
        let record = &records[count];
        if seq != count as i64
            || id != record.id
            || role != record.role
            || tool_name.as_deref() != record.tool_name.as_deref()
            || is_error != i64::from(record.is_error)
            || text != texts[count]
            || created_at != crate::db::ts_to_ms(&record.created_at)
            || streaming != Some(i64::from(record_is_streaming(record)))
        {
            return None;
        }
        count += 1;
    }
    if count != prefix {
        return None;
    }
    Some(prefix)
}

/// Shared transcript + index commit for revision activation and deletion.
/// `family_rows` replaces the whole family index (used when deleting and
/// renumbering); otherwise `revision_index` flips the active flag in place.
#[allow(clippy::too_many_arguments)]
fn commit_revision_transcript(
    db: &Database,
    session_id: &str,
    preimage: &TranscriptPreimage,
    live: &[UiMessage],
    combined: &mut [UiMessage],
    archived_turns: &HashMap<String, String>,
    root_user_id: &str,
    revision_index: Option<i64>,
    family_rows: Option<&[RevisionFamilyRow]>,
    already_stored: &[String],
) -> Result<()> {
    let session_created = session_created_at(db, session_id)?;
    let (records, texts) = records_and_texts(combined);
    let compactions = restamp_for_rewrite(
        &records,
        &rewrite_compactions(&preimage.records, &records, &preimage.compactions)?,
    );
    archive_dropped_live_branches(db, session_id, live, combined, already_stored)?;
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        session_id,
        &session_created,
        &records,
        &compactions,
    )?;
    let conn = db.conn();
    let mut owning_turns: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT id, turn_id FROM messages
             WHERE session_id = ?1 AND turn_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, turn_id) = row?;
            owning_turns.insert(id, turn_id);
        }
    }
    for (id, turn_id) in archived_turns {
        owning_turns
            .entry(id.clone())
            .or_insert_with(|| turn_id.clone());
    }
    let tx = conn.unchecked_transaction()?;
    // Narrow reseat: when the unchanged prefix verifies against the
    // stored rows (checked here, inside the same transaction), only the
    // suffix is deleted/reinserted (its DELETE trigger clears the
    // obsolete FTS rows); prefix rows keep their index and FTS entries
    // untouched. Any mismatch keeps the full reseat below, which
    // repairs drift as before. The transcript file is already rewritten
    // above, exactly as the full reseat expects.
    let suffix_start =
        revision_suffix_reseat_start(&tx, session_id, live, combined, &records, &texts);
    if let Some(rows) = family_rows {
        tx.prepare_cached(
            "DELETE FROM message_revisions WHERE session_id = ?1 AND root_user_id = ?2",
        )?
        .execute(params![session_id, root_user_id])?;
        let mut insert = tx.prepare_cached(
            "INSERT INTO message_revisions (
                id, session_id, root_user_id, revision_index, is_active, message_count, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for row in rows {
            insert.execute(params![
                Uuid::new_v4().to_string(),
                session_id,
                root_user_id,
                row.revision_index,
                if row.is_active { 1 } else { 0 },
                row.message_count,
                row.created_at
            ])?;
        }
    } else if let Some(index) = revision_index {
        tx.prepare_cached(
            "UPDATE message_revisions
             SET is_active = CASE WHEN revision_index = ?3 THEN 1 ELSE 0 END
             WHERE session_id = ?1 AND root_user_id = ?2",
        )?
        .execute(params![session_id, root_user_id, index])?;
    }
    match suffix_start {
        Some(start) => {
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND seq >= ?2")?
                .execute(params![session_id, start as i64])?;
            for (seq, record) in records.iter().enumerate().skip(start) {
                insert_index_row(
                    &tx,
                    session_id,
                    seq as i64,
                    owning_turns.get(&record.id).map(String::as_str),
                    record,
                    texts[seq].as_deref(),
                )?;
            }
        }
        None => {
            tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
                .execute(params![session_id])?;
            for (seq, record) in records.iter().enumerate() {
                insert_index_row(
                    &tx,
                    session_id,
                    seq as i64,
                    owning_turns.get(&record.id).map(String::as_str),
                    record,
                    texts[seq].as_deref(),
                )?;
            }
        }
    }
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![records.len() as i64, now_ms(), session_id])?;
    tx.commit()?;
    let coords = first_position_map(&records);
    fill_canonical_positions(combined, &coords);
    Ok(())
}

/// Activate a stored revision: replace the live transcript with prefix + branch.
/// `prefix` is every message before the root user turn, as the renderer sees
/// it; the durable transcript wins over it whenever the family is found there.
pub fn activate_message_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    prefix: &[UiMessage],
) -> Result<Vec<UiMessage>> {
    ensure_scoped_delete_recovered(db, session_id)?;
    {
        let conn = db.conn();
        let known: i64 = conn.query_row(
            "SELECT COUNT(*) FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
            params![session_id, root_user_id, revision_index],
            |row| row.get(0),
        )?;
        if known == 0 {
            return Err(anyhow!("revision not found"));
        }
    }
    // The switch below throws the live branch away. Its archive is planned
    // from the durable transcript (never the renderer's copy) and appended
    // only after publication, so every message that landed since the last
    // archive survives the round trip without leaking pre-publication. One
    // preimage also supplies the checkpoint chain the rewrite filters,
    // instead of a second full parse for the same file.
    let preimage = TranscriptPreimage::read(db, session_id)?;
    let live = preimage.messages(db, session_id)?;
    let live_start = live_branch_start(&live, root_user_id);
    let prefix: &[UiMessage] = match live_start {
        Some(start) => &live[..start],
        None => prefix,
    };

    let payload =
        transcripts::read_revision(db.data_dir(), session_id, root_user_id, revision_index)?
            .ok_or_else(|| anyhow!("revision payload missing from revisions file"))?;
    let archived_turns = payload.turns().clone();
    // The variant the live branch itself belongs to (stamped, else
    // active): activating it archives the grown live branch into that
    // variant first, so the restored payload is the live slice — the
    // baseline archive-then-read order, without the pre-write.
    // Mirror `plan_archive_live_branch`'s target selection: a valid
    // stamped row, else (unstamped legacy roots) the unique DB-active
    // row. A stamp naming no row is a not-yet-indexed variant the
    // plan will mint, not an existing variant to serve live.
    let live_family_rows = match live_start {
        Some(_) => family_plan_rows(db, session_id, root_user_id)?,
        None => Vec::new(),
    };
    let live_variant = live_start.and_then(|start| {
        let stamped = live[start].active_revision.unwrap_or(0);
        if stamped > 0 {
            live_family_rows
                .iter()
                .any(|row| row.revision_index == stamped)
                .then_some(stamped)
        } else {
            live_family_rows
                .iter()
                .find(|row| row.is_active)
                .map(|row| row.revision_index)
        }
    });
    let branch: Vec<UiMessage> = match payload {
        transcripts::RevisionPayload::Stored(_record)
            if live_start.is_some() && live_variant == Some(revision_index) =>
        {
            live[live_start.expect("checked above")..].to_vec()
        }
        transcripts::RevisionPayload::Stored(record) => {
            record.messages.into_iter().map(record_to_ui).collect()
        }
        // The branch never left the transcript, so its messages are the live
        // suffix rooted at its user turn — the same slice `archive_live_branch`
        // measured one call ago, and the reason no copy of it is on disk.
        transcripts::RevisionPayload::Live(record) => {
            // The line names the family it belongs to; the slice below is only
            // that family's if the two agree.
            if record.root_user_id != root_user_id || record.revision_index != revision_index {
                return Err(anyhow!(
                    "revision payload names {}/{} not {root_user_id}/{revision_index}",
                    record.root_user_id,
                    record.revision_index
                ));
            }
            let start = live_start.ok_or_else(|| {
                anyhow!("revision payload missing from transcript for {root_user_id}")
            })?;
            live.get(start..).unwrap_or_default().to_vec()
        }
    };

    // Target payload is resolved above; only now plan (never write) the
    // live branch's archive, so a missing target leaves no archive leak.
    let touched_archived: Vec<transcripts::scoped_intent::ArchivedBranch> = match live_start {
        Some(start) => plan_archive_live_branch(db, session_id, root_user_id, &live, start)?
            .into_iter()
            .collect(),
        None => Vec::new(),
    };
    let touched_pre = family_plan_rows(db, session_id, root_user_id)?;
    let minted = touched_archived
        .iter()
        .any(|branch| branch.mode == transcripts::scoped_intent::ArchiveMode::Mint);
    let total = touched_pre.len() as i64 + i64::from(minted);
    // rebuild live messages = prefix + branch
    let mut combined = Vec::with_capacity(prefix.len() + branch.len());
    combined.extend_from_slice(prefix);
    combined.extend(branch);
    // Stamp revision meta on the branch's user root. After regenerate the live
    // prompt id may differ from the stable family key, so prefer an exact id
    // match and fall back to the first user message in the restored branch.
    let root_pos = combined
        .iter()
        .position(|m| m.id == root_user_id)
        .or_else(|| {
            combined
                .iter()
                .skip(prefix.len())
                .position(|m| m.role == "user")
                .map(|rel| prefix.len() + rel)
        });
    if let Some(pos) = root_pos {
        if let Some(root) = combined.get_mut(pos) {
            root.revision_root_id = Some(root_user_id.to_string());
            root.revision_count = Some(total);
            root.active_revision = Some(revision_index);
        }
    }

    let (records, _) = records_and_texts(&combined);
    // Other families the switch drops are archived in passing, exactly as
    // `archive_dropped_live_branches` stored them — but planned, not
    // written: their payloads append only after the rename lands.
    let other_branches = plan_archive_dropped_live_branches(
        db,
        session_id,
        &live,
        &combined,
        &[root_user_id.to_string()],
    )?;
    let touched_post = planned_family_rows_activation(
        db,
        session_id,
        root_user_id,
        revision_index,
        &touched_archived,
    )?;
    let mut families: Vec<PlannedFamily> = vec![PlannedFamily {
        root: root_user_id.to_string(),
        pre: touched_pre.clone(),
        post: touched_post.clone(),
    }];
    let mut other_family_pre: Vec<transcripts::scoped_intent::FamilyRowPlan> = Vec::new();
    let mut other_family_post: Vec<transcripts::scoped_intent::FamilyRowPlan> = Vec::new();
    let mut archived: Vec<transcripts::scoped_intent::ArchivedBranch> = touched_archived.clone();
    for branch in &other_branches {
        if !other_family_pre
            .iter()
            .any(|row| row.root_user_id == branch.root_user_id)
        {
            let pre = family_plan_rows(db, session_id, &branch.root_user_id)?;
            let mut post = pre.clone();
            apply_archived_to_family(&mut post, branch, true);
            post.sort_by_key(|row| row.revision_index);
            families.push(PlannedFamily {
                root: branch.root_user_id.clone(),
                pre: pre.clone(),
                post: post.clone(),
            });
            other_family_pre.extend(pre);
            other_family_post.extend(post);
        }
        archived.push(branch.clone());
    }
    let db_turns = db_turn_snapshot(db.conn(), session_id)?;
    let combined_ids: std::collections::HashSet<String> =
        combined.iter().map(|message| message.id.clone()).collect();
    let turn_map_vec = publication_turn_map(&db_turns, &archived_turns, &combined_ids);
    let turn_map: HashMap<String, String> = turn_map_vec.iter().cloned().collect();
    let plan = transcripts::scoped_intent::PublicationPlan {
        kind: "activate".to_string(),
        pre_chain: String::new(),
        post_chain: String::new(),
        pre_ids_digest: String::new(),
        post_ids_digest: String::new(),
        pre_compactions_chain: String::new(),
        post_compactions_chain: String::new(),
        turn_map: turn_map_vec,
        turn_stage: None,
        archived,
        stage_file: None,
        abort_turn_id: None,
        touched_root: root_user_id.to_string(),
        family_rows: touched_post,
        pre_touched_family_rows: touched_pre.clone(),
        other_family_pre,
        other_family_post,
        pre_family_rows: touched_pre,
        retire_roots: Vec::new(),
    };
    publish_and_commit_publication(
        db, session_id, &preimage, &live, &combined, &turn_map, &families, plan,
    )?;
    finish_scoped_intent_logging(db, session_id);
    // Serve canonicalCoord on the switch return exactly like main builders:
    // same first-occurrence enumeration over the records just written.
    let coords = first_position_map(&records);
    fill_canonical_positions(&mut combined, &coords);
    Ok(combined)
}

/// Insert a session with caller-provided timestamps and messages in one
/// transaction. Idempotent: if a session with the same id already exists the
/// call is a no-op and returns false.
pub fn import_session(
    db: &Database,
    summary: &SessionSummary,
    messages: &[UiMessage],
) -> Result<bool> {
    validate_thinking_level(&summary.thinking_level)?;
    let agent_id = normalize_mode(Some(&summary.agent_id));
    let conn = db.conn();
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sessions WHERE id = ?1",
        params![summary.id],
        |row| row.get(0),
    )?;
    if exists > 0 {
        return Ok(false);
    }
    let (records, texts) = records_and_texts(messages);
    transcripts::write_transcript(db.data_dir(), &summary.id, &summary.created_at, &records)?;
    let indexed = (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        let project_id = match summary
            .project_path
            .as_deref()
            .filter(|path| !path.trim().is_empty())
        {
            Some(path) => Some(db.ensure_project(path, false)?),
            None => None,
        };
        let source = summary.id.strip_prefix("import-").map(|rest| {
            for known in ["claude-code", "opencode", "codex", "pi"] {
                if rest.starts_with(&format!("{known}-")) {
                    return known.to_string();
                }
            }
            "external".to_string()
        });
        tx.prepare_cached(
            "INSERT INTO sessions (
                id, title, project_id, provider_id, model_id, model_selection_source,
                agent_id, thinking_level, source, last_seq, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        )?
        .execute(params![
            summary.id,
            summary.title,
            project_id,
            summary.provider_id,
            summary.model_id,
            summary.model_selection_source,
            agent_id,
            summary.thinking_level,
            source,
            records.len() as i64,
            ts_to_ms(&summary.created_at),
            ts_to_ms(&summary.updated_at),
        ])?;
        for (seq, record) in records.iter().enumerate() {
            insert_index_row(
                &tx,
                &summary.id,
                seq as i64,
                None,
                record,
                texts[seq].as_deref(),
            )?;
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(e) = indexed {
        // Don't leave transcript files behind for a session row that never
        // materialized.
        transcripts::remove_session_files(db.data_dir(), &summary.id);
        return Err(e);
    }
    Ok(true)
}

pub fn session_count(db: &Database) -> Result<i64> {
    Ok(db
        .conn()
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))?)
}

// ---- turns ------------------------------------------------------------------

pub fn begin_turn(
    db: &Database,
    session_id: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
) -> Result<String> {
    ensure_scoped_delete_recovered(db, session_id)?;
    let id = Uuid::new_v4().to_string();
    let inserted = db
        .conn()
        .prepare_cached(
            "INSERT INTO turns (id, session_id, provider_id, model_id, started_at)
             SELECT ?1, ?2, ?3, ?4, ?5
             WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?2)
               AND NOT EXISTS (
                 SELECT 1 FROM turns WHERE session_id = ?2 AND status = 'running'
               )",
        )?
        .execute(params![id, session_id, provider_id, model_id, now_ms()])
        .map_err(|error| {
            let message = error.to_string();
            if message.contains("turns.session_id")
                || message.contains("idx_turns_one_running_session")
            {
                anyhow!("AGENT_BUSY")
            } else {
                error.into()
            }
        })?;
    if inserted == 0 {
        let session_exists: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
            params![session_id],
            |row| row.get(0),
        )?;
        if !session_exists {
            return Err(anyhow!("session not found: {session_id}"));
        }
        return Err(anyhow!("AGENT_BUSY"));
    }
    Ok(id)
}

pub struct EndTurnResult {
    pub updated: bool,
    pub notification: Option<Notification>,
    /// In-flight reply promoted into the transcript by this turn end (D299).
    pub recovered: Option<UiMessage>,
}

/// Test-facing shorthand for `end_turn_settling` without checkpoint recovery.
#[cfg(test)]
pub fn end_turn(
    db: &Database,
    turn_id: &str,
    status: &str,
    error_code: Option<&str>,
    usage: Option<&Value>,
    create_notification: bool,
) -> Result<EndTurnResult> {
    end_turn_settling(
        db,
        turn_id,
        status,
        error_code,
        usage,
        create_notification,
        false,
    )
}

/// `end_turn` that also settles the session's in-flight reply checkpoint
/// (D299). `recover_inflight` promotes a checkpoint whose final row can no
/// longer arrive; it is what a caller passes when the sidecar is gone.
pub fn end_turn_settling(
    db: &Database,
    turn_id: &str,
    status: &str,
    error_code: Option<&str>,
    usage: Option<&Value>,
    create_notification: bool,
    recover_inflight: bool,
) -> Result<EndTurnResult> {
    // Recovery-gate the turn's own session first (the turns row is
    // the only session authority this entrypoint receives): a
    // pending publication for that session forward-recovers —
    // including its deferred abort — before this settlement reads
    // or writes turn state. A missing turn keeps the existing
    // not-found behavior below.
    let turn_session: Option<String> = db
        .conn()
        .query_row(
            "SELECT session_id FROM turns WHERE id = ?1",
            params![turn_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if let Some(session_id) = &turn_session {
        ensure_scoped_delete_recovered(db, session_id)?;
    }
    let status = match status {
        "completed" | "aborted" | "error" => status,
        _ => "completed",
    };
    let existing_usage: Option<String> = db
        .conn()
        .query_row(
            "SELECT usage_json FROM turns WHERE id = ?1",
            params![turn_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let existing_usage = existing_usage
        .as_deref()
        .map(serde_json::from_str::<Value>)
        .transpose()?;
    let merged_usage = usage.map(|next| usage::merge_usage(existing_usage.as_ref(), next));
    let usage = merged_usage.as_ref().or(existing_usage.as_ref());
    let input_tokens = usage
        .and_then(|u| u.get("inputTokens"))
        .and_then(|v| v.as_i64());
    let output_tokens = usage
        .and_then(|u| u.get("outputTokens"))
        .and_then(|v| v.as_i64());
    let session_id: Option<String> = db
        .conn()
        .prepare_cached("SELECT session_id FROM turns WHERE id = ?1")?
        .query_row(params![turn_id], |r| r.get(0))
        .optional()?;
    let tx = db.conn().unchecked_transaction()?;
    let n = tx
        .prepare_cached(
            "UPDATE turns SET status = ?1, error_code = ?2, ended_at = ?3,
                input_tokens = COALESCE(?4, input_tokens),
                output_tokens = COALESCE(?5, output_tokens),
                usage_json = COALESCE(?6, usage_json)
             WHERE id = ?7 AND status = 'running'",
        )?
        .execute(params![
            status,
            error_code,
            now_ms(),
            input_tokens,
            output_tokens,
            usage.map(|u| u.to_string()),
            turn_id,
        ])?;
    // A replay after startup recovery may complete accounting for a terminal
    // turn, but must never change its settled status or emit another notification.
    if n == 0 && usage.is_some_and(|value| value.get("operations").is_some()) {
        tx.execute(
            "UPDATE turns SET input_tokens = ?1, output_tokens = ?2, usage_json = ?3 WHERE id = ?4",
            params![
                input_tokens,
                output_tokens,
                usage.map(Value::to_string),
                turn_id
            ],
        )?;
    }
    let notification = if n > 0 && create_notification {
        notifications::insert_for_terminal_turn(&tx, turn_id, status, error_code)?
    } else {
        None
    };
    tx.commit()?;
    // Settle the in-flight checkpoint (D299, D327). A caller that knows the
    // reply can never finish (sidecar gone) asks for recovery. A completed or
    // error turn drops the checkpoint only once its final row is indexed —
    // otherwise the outbox may still be draining, and a quit would lose the
    // reply the user already saw. A user stop leaves the checkpoint alone:
    // the aborted final row is still on its way and removes it on arrival,
    // and the boot sweep settles a row that never came.
    let recovered = match session_id.as_deref() {
        Some(session_id) if recover_inflight => recover_inflight_message(db, session_id, true)?,
        Some(session_id) if status != "aborted" => {
            if let Some(inflight) = transcripts::read_inflight(db.data_dir(), session_id)? {
                if message_indexed(db, session_id, &inflight.message.id)?
                    && !streaming_assistant_indexed(db, session_id, &inflight.message.id)?
                {
                    transcripts::remove_inflight(db.data_dir(), session_id)?;
                }
            }
            None
        }
        _ => None,
    };
    Ok(EndTurnResult {
        updated: n > 0,
        notification,
        recovered,
    })
}

// ---- search -----------------------------------------------------------------

pub fn search_messages(db: &Database, query: &str, limit: i64) -> Result<Vec<SearchHit>> {
    // Localized recovery: sessions whose scoped-delete replay still
    // fails are excluded from hits below (never served stale, never
    // failing unrelated sessions' searches).
    let unresolved = recover_tracked_scoped_intents(db);
    let exclusion = if unresolved.is_empty() {
        String::new()
    } else {
        let placeholders: Vec<String> = (0..unresolved.len())
            .map(|index| format!("?{}", index + 3))
            .collect();
        format!(" AND m.session_id NOT IN ({})", placeholders.join(", "))
    };
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 100);
    // trigram FTS needs >= 3 chars; shorter queries fall back to LIKE.
    if query.chars().count() >= 3 {
        let quoted = format!("\"{}\"", query.replace('"', "\"\""));
        // `snippet()` is an FTS5 auxiliary function, and the planner evaluates
        // it while it walks the FTS matches — that is, before the ORDER BY and
        // the LIMIT have reduced the set. It re-reads and re-tokenizes the
        // whole document on every call, so on a 40k-message corpus the 800
        // matches that produced 20 rows cost 5.24 of the statement's 6.00 ms.
        // The CTE moves the limit in front of it, leaving 20 calls.
        //
        // The inner subquery must repeat `MATCH ?1`: an FTS5 auxiliary function
        // reads the phrase list of the MATCH that positioned its cursor, so a
        // lookup by `rowid` alone has none and returns the head of the document
        // instead of the window around the hit. The two forms were compared row
        // for row: with the repeated MATCH, id, order and snippet
        // text are identical; without it, 0 of 20 snippets match.
        let sql = format!(
            "WITH hits AS (
               SELECT m.id, m.mid, m.session_id, s.title, m.role, m.created_at
               FROM messages_fts
               JOIN messages m ON m.mid = messages_fts.rowid
               JOIN sessions s ON s.id = m.session_id
               WHERE messages_fts MATCH ?1{exclusion}
               ORDER BY m.created_at DESC LIMIT ?2
             )
             SELECT hits.id, hits.session_id, hits.title, hits.role,
                    hits.created_at,
                    (SELECT snippet(messages_fts, 0, '', '', '…', 16)
                     FROM messages_fts
                     WHERE messages_fts MATCH ?1
                       AND messages_fts.rowid = hits.mid)
             FROM hits"
        );
        let mut stmt = db.conn().prepare_cached(&sql)?;
        let mut args: Vec<rusqlite::types::Value> = vec![
            rusqlite::types::Value::Text(quoted),
            rusqlite::types::Value::Integer(limit),
        ];
        args.extend(
            unresolved
                .iter()
                .map(|id| rusqlite::types::Value::Text(id.clone())),
        );
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |row| {
            Ok(SearchHit {
                message_id: row.get(0)?,
                session_id: row.get(1)?,
                session_title: row.get(2)?,
                role: row.get(3)?,
                created_at: ms_to_ts(row.get(4)?),
                snippet: row.get(5)?,
            })
        })?;
        let rows: Vec<SearchHit> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        // Bounded exact-path discovery over just the returned
        // sessions: a standing intent this connection never tracked
        // is replayed for that session only, and its rows are never
        // served from the pre-replay snapshot (dropped here; the
        // next search sees the reconciled index).
        let candidates: Vec<String> = {
            let mut seen = std::collections::HashSet::new();
            rows.iter()
                .filter(|row| seen.insert(row.session_id.clone()))
                .map(|row| row.session_id.clone())
                .collect()
        };
        let (attempted, unresolved) = catalog_recover_candidates(db, &candidates);
        Ok(rows
            .into_iter()
            .filter(|row| {
                !attempted.contains(&row.session_id) && !unresolved.contains(&row.session_id)
            })
            .collect())
    } else {
        let escaped = query
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let sql = format!(
            "SELECT m.id, m.session_id, s.title, m.role, m.created_at,
                    substr(m.text, 1, 160)
             FROM messages m
             JOIN sessions s ON s.id = m.session_id
             WHERE m.text LIKE '%' || ?1 || '%' ESCAPE '\\'{exclusion}
             ORDER BY m.created_at DESC LIMIT ?2"
        );
        let mut stmt = db.conn().prepare_cached(&sql)?;
        let mut args: Vec<rusqlite::types::Value> = vec![
            rusqlite::types::Value::Text(escaped),
            rusqlite::types::Value::Integer(limit),
        ];
        args.extend(
            unresolved
                .iter()
                .map(|id| rusqlite::types::Value::Text(id.clone())),
        );
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |row| {
            Ok(SearchHit {
                message_id: row.get(0)?,
                session_id: row.get(1)?,
                session_title: row.get(2)?,
                role: row.get(3)?,
                created_at: ms_to_ts(row.get(4)?),
                snippet: row.get(5)?,
            })
        })?;
        let rows: Vec<SearchHit> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        // Bounded exact-path discovery over just the returned
        // sessions: a standing intent this connection never tracked
        // is replayed for that session only, and its rows are never
        // served from the pre-replay snapshot (dropped here; the
        // next search sees the reconciled index).
        let candidates: Vec<String> = {
            let mut seen = std::collections::HashSet::new();
            rows.iter()
                .filter(|row| seen.insert(row.session_id.clone()))
                .map(|row| row.session_id.clone())
                .collect()
        };
        let (attempted, unresolved) = catalog_recover_candidates(db, &candidates);
        Ok(rows
            .into_iter()
            .filter(|row| {
                !attempted.contains(&row.session_id) && !unresolved.contains(&row.session_id)
            })
            .collect())
    }
}

fn normalize_usage_bucket(bucket: &str) -> &'static str {
    match bucket {
        "week" => "week",
        "month" => "month",
        _ => "day",
    }
}

fn local_from_ms(ms: i64) -> Option<chrono::DateTime<chrono::Local>> {
    chrono::DateTime::from_timestamp_millis(ms).map(|dt| dt.with_timezone(&chrono::Local))
}

fn usage_bucket_key(dt: &chrono::DateTime<chrono::Local>, bucket: &str) -> String {
    match bucket {
        "month" => dt.format("%Y-%m").to_string(),
        "week" => dt.format("%G-W%V").to_string(),
        _ => dt.format("%Y-%m-%d").to_string(),
    }
}

fn default_history_start(
    end: chrono::DateTime<chrono::Local>,
    bucket: &str,
) -> chrono::DateTime<chrono::Local> {
    match bucket {
        "month" => end - chrono::Duration::days(365 * 2),
        "week" => end - chrono::Duration::weeks(52),
        _ => end - chrono::Duration::weeks(53),
    }
}

fn resolve_history_range(
    start_date: Option<i64>,
    end_date: Option<i64>,
    bucket: &str,
) -> (i64, i64) {
    let now = chrono::Local::now();
    let end = end_date
        .filter(|v| *v > 0)
        .and_then(local_from_ms)
        .unwrap_or(now);
    let start = start_date
        .filter(|v| *v > 0)
        .and_then(local_from_ms)
        .unwrap_or_else(|| default_history_start(end, bucket));
    if start <= end {
        (start.timestamp_millis(), end.timestamp_millis())
    } else {
        (end.timestamp_millis(), start.timestamp_millis())
    }
}

fn naive_local_midnight(date: chrono::NaiveDate) -> Option<chrono::DateTime<chrono::Local>> {
    use chrono::TimeZone;
    let naive = date.and_hms_opt(0, 0, 0)?;
    match chrono::Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => Some(dt),
        chrono::LocalResult::Ambiguous(dt, _) => Some(dt),
        chrono::LocalResult::None => None,
    }
}

fn filled_history_keys(start_ms: i64, end_ms: i64, bucket: &str) -> Vec<(String, i64)> {
    use chrono::{Datelike, TimeZone};
    let start = local_from_ms(start_ms).unwrap_or_else(chrono::Local::now);
    let end = local_from_ms(end_ms).unwrap_or_else(chrono::Local::now);
    let mut keys = Vec::new();
    match bucket {
        "month" => {
            let mut year = start.year();
            let mut month = start.month();
            let end_y = end.year();
            let end_m = end.month();
            loop {
                if let chrono::LocalResult::Single(dt) | chrono::LocalResult::Ambiguous(dt, _) =
                    chrono::Local.with_ymd_and_hms(year, month, 1, 0, 0, 0)
                {
                    keys.push((dt.format("%Y-%m").to_string(), dt.timestamp_millis()));
                }
                if year > end_y || (year == end_y && month >= end_m) {
                    break;
                }
                month += 1;
                if month == 13 {
                    month = 1;
                    year += 1;
                }
            }
        }
        "week" => {
            let weekday = start.weekday().num_days_from_monday() as i64;
            let mut cursor = start.date_naive() - chrono::Duration::days(weekday);
            let end_date = end.date_naive();
            while cursor <= end_date {
                if let Some(dt) = naive_local_midnight(cursor) {
                    keys.push((dt.format("%G-W%V").to_string(), dt.timestamp_millis()));
                }
                cursor += chrono::Duration::days(7);
            }
        }
        _ => {
            let mut cursor = start.date_naive();
            let end_date = end.date_naive();
            while cursor <= end_date {
                if let Some(dt) = naive_local_midnight(cursor) {
                    keys.push((dt.format("%Y-%m-%d").to_string(), dt.timestamp_millis()));
                }
                cursor += chrono::Duration::days(1);
            }
        }
    }
    keys
}

#[derive(Default, Clone, Copy)]
struct UsageBucketAcc {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    turns: i64,
    timestamp: i64,
}

impl UsageBucketAcc {
    fn add(
        &mut self,
        input: i64,
        output: i64,
        cache_read: i64,
        cache_write: i64,
        reasoning: i64,
        ts: i64,
    ) {
        if self.turns == 0 {
            self.timestamp = ts;
        }
        self.input += input;
        self.output += output;
        self.cache_read += cache_read;
        self.cache_write += cache_write;
        self.reasoning += reasoning;
        self.turns += 1;
    }

    fn total_tokens(&self) -> i64 {
        self.input + self.output + self.cache_read + self.cache_write
    }

    fn to_json(self, date: &str) -> Value {
        json!({
            "date": date,
            "timestamp": self.timestamp,
            "inputTokens": self.input,
            "outputTokens": self.output,
            "totalTokens": self.total_tokens(),
            "cacheReadTokens": self.cache_read,
            "cacheWriteTokens": self.cache_write,
            "reasoningTokens": self.reasoning,
            "turnCount": self.turns,
        })
    }
}

pub fn get_token_usage_history(
    db: &Database,
    start_date: Option<i64>,
    end_date: Option<i64>,
    bucket: &str,
) -> Result<Value> {
    // Global aggregate (no single session to gate): recover every
    // tracked pending publication first, so a deferred truncate
    // abort lands before turn-derived usage is read. Untracked
    // sessions are untouched; unresolved ones stay fenced by the
    // recovery pass itself.
    let _ = recover_tracked_scoped_intents(db);
    let bucket = normalize_usage_bucket(bucket);
    let (range_start, range_end) = resolve_history_range(start_date, end_date, bucket);
    let mut stmt = db.conn().prepare_cached(
        "SELECT ended_at, input_tokens, output_tokens, usage_json
         FROM turns
         WHERE status = 'completed' AND ended_at IS NOT NULL AND ended_at >= ?1 AND ended_at <= ?2
         ORDER BY ended_at ASC",
    )?;

    let rows = stmt.query_map(params![range_start, range_end], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;

    use std::collections::BTreeMap;
    let mut bucket_map: BTreeMap<String, UsageBucketAcc> = BTreeMap::new();
    let mut total_input = 0i64;
    let mut total_output = 0i64;
    let mut total_turns = 0i64;
    let mut total_cache_read = 0i64;
    let mut total_cache_write = 0i64;
    let mut total_reasoning = 0i64;

    for row in rows {
        let (ended_at, input_tokens, output_tokens, usage_json) = row?;
        let Some(dt) = local_from_ms(ended_at) else {
            continue;
        };
        total_turns += 1;
        total_input += input_tokens;
        total_output += output_tokens;

        let parsed_usage = usage_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let cache_read = parsed_usage
            .as_ref()
            .and_then(|u| u.get("cacheReadTokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let cache_write = parsed_usage
            .as_ref()
            .and_then(|u| u.get("cacheWriteTokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let reasoning = parsed_usage
            .as_ref()
            .and_then(|u| u.get("reasoningTokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        total_cache_read += cache_read;
        total_cache_write += cache_write;
        total_reasoning += reasoning;

        let key = usage_bucket_key(&dt, bucket);
        bucket_map.entry(key).or_default().add(
            input_tokens,
            output_tokens,
            cache_read,
            cache_write,
            reasoning,
            ended_at,
        );
    }

    let items: Vec<Value> = filled_history_keys(range_start, range_end, bucket)
        .into_iter()
        .map(|(date, timestamp)| {
            let mut acc = bucket_map.remove(&date).unwrap_or_default();
            if acc.turns == 0 {
                acc.timestamp = timestamp;
            }
            acc.to_json(&date)
        })
        .collect();

    Ok(json!({
        "bucket": bucket,
        "rangeStart": range_start,
        "rangeEnd": range_end,
        "items": items,
        "totals": {
            "inputTokens": total_input,
            "outputTokens": total_output,
            "totalTokens": total_input + total_output + total_cache_read + total_cache_write,
            "cacheReadTokens": total_cache_read,
            "cacheWriteTokens": total_cache_write,
            "reasoningTokens": total_reasoning,
            "turnCount": total_turns,
        }
    }))
}
#[cfg(test)]
mod history_scope_perf_tests;

#[cfg(test)]
mod history_scope_tests;

#[cfg(test)]
mod update_performance_tests;

#[cfg(test)]
mod announcement_order_tests;
#[cfg(test)]
mod bounded_checkpoint_fastpath_tests;
#[cfg(test)]
mod bounded_checkpoint_tests;
#[cfg(test)]
mod checkpoint_merge_tests;
#[cfg(test)]
mod child_storage_tests;
#[cfg(test)]
mod compaction_integration_tests;
#[cfg(test)]
mod delegation_runs_tests;
#[cfg(test)]
mod delete_durability_recovery_tests;
#[cfg(test)]
mod delete_fast_path_tests;
#[cfg(test)]
mod delete_locality_work_tests;
#[cfg(test)]
mod delete_options_tests;
#[cfg(test)]
mod delete_scope_tests;
#[cfg(test)]
mod deleted_context_checkpoint_tests;
#[cfg(test)]
mod fork_tests;
#[cfg(test)]
mod publication_durability_tests;
#[cfg(test)]
mod retained_proof_tests;
#[cfg(test)]
mod snapshot_bytes_perf_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::simple_canonicalize;

    pub(super) fn test_db() -> crate::db::test_support::TestDb {
        crate::db::test_support::TestDb::new()
    }

    fn user_msg(id: &str, content: &str, ts: &str) -> UiMessage {
        UiMessage {
            id: id.into(),
            role: "user".into(),
            content: content.into(),
            command: None,
            skill_mentions: None,
            attachments: None,
            voice_origin: None,
            steering: None,
            created_at: ts.into(),
            thinking: None,
            thinking_signature: None,
            thinking_redacted: None,
            status: None,
            response_finality: None,
            model_id: None,
            provider_id: None,
            usage: None,
            response_duration_ms: None,
            model_stream_duration_ms: None,
            response_output_tokens: None,
            throughput: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            provider_tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            nested_parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            model_system: None,
            session_message: None,
            announce_order: None,
            context_anchor: None,
            canonical_coord: None,
            canonical_position: None,
            child_payload_summary: None,
            child_run_facts: None,
            chain_description: None,
        }
    }

    /// The renderer-only thinking phase (`thinkingStatus`) is a transient
    /// projection: the host must ignore it on ingress and never persist it.
    /// `UiMessage` intentionally carries no such field, so serde drops the
    /// key and `ui_to_record` — which rebuilds the record field by field —
    /// cannot leak it into the transcript file, the index, or a migration.
    #[test]
    fn transient_thinking_status_is_ignored_and_never_persisted() {
        let incoming = serde_json::json!({
            "id": "m1",
            "role": "assistant",
            "content": "",
            "createdAt": "2026-11-18T00:00:00.000Z",
            "status": "streaming",
            "thinking": "plan",
            "thinkingStatus": "streaming",
        });
        let message: UiMessage = serde_json::from_value(incoming).unwrap();
        assert_eq!(message.status.as_deref(), Some("streaming"));
        assert_eq!(message.thinking.as_deref(), Some("plan"));

        let (record, _) = ui_to_record(&message);
        let stored = serde_json::to_value(&record).unwrap();
        let serialized = serde_json::to_string(&stored).unwrap();
        assert!(
            !serialized.contains("thinkingStatus"),
            "transient phase leaked into the record: {serialized}"
        );
        // The round trip also carries no phase back to the renderer: restored
        // history uses the documented status fallback.
        let restored = record_to_ui(record);
        let restored_value = serde_json::to_value(&restored).unwrap();
        assert!(!serde_json::to_string(&restored_value)
            .unwrap()
            .contains("thinkingStatus"));
    }

    fn assistant_with_finality(id: &str, finality: Option<ResponseFinality>) -> UiMessage {
        let mut message = user_msg(id, "answer", "2025-05-01T00:00:01Z");
        message.role = "assistant".into();
        message.status = Some("complete".into());
        message.response_finality = finality;
        message
    }

    #[test]
    fn response_finality_absent_stays_absent_and_keeps_the_legacy_digest() {
        let incoming = serde_json::json!({
            "id": "a1", "role": "assistant", "content": "answer",
            "createdAt": "2025-05-01T00:00:01Z", "status": "complete",
        });
        let message: UiMessage = serde_json::from_value(incoming).unwrap();
        assert_eq!(message.response_finality, None);
        let (record, _) = ui_to_record(&message);
        // No metadata is minted for a legacy row: the stored record is the
        // pre-field record, so its canonical digest is unchanged.
        assert!(record
            .meta
            .as_ref()
            .and_then(|meta| meta.get("responseFinality"))
            .is_none());
        let legacy_record: MessageRecord = serde_json::from_value(serde_json::json!({
            "id": "a1", "role": "assistant", "isError": false,
            "blocks": [{"type": "text", "text": "answer"}],
            "meta": {"status": "complete"},
            "createdAt": "2025-05-01T00:00:01Z",
        }))
        .unwrap();
        assert_eq!(
            transcripts::prefix_digest_of(std::slice::from_ref(&record)).unwrap(),
            transcripts::prefix_digest_of(&[legacy_record]).unwrap()
        );
        let restored = record_to_ui(record);
        assert_eq!(restored.response_finality, None);
        let wire = serde_json::to_value(&restored).unwrap();
        assert!(
            wire.get("responseFinality").is_none(),
            "absent must not serialize: {wire}"
        );
    }

    #[test]
    fn response_finality_explicit_values_round_trip_through_metadata() {
        for (value, expected) in [
            ("non_final", ResponseFinality::NonFinal),
            ("final", ResponseFinality::Final),
        ] {
            let incoming = serde_json::json!({
                "id": "a1", "role": "assistant", "content": "answer",
                "createdAt": "2025-05-01T00:00:01Z", "status": "complete",
                "responseFinality": value,
            });
            let message: UiMessage = serde_json::from_value(incoming).unwrap();
            assert_eq!(message.response_finality, Some(expected));
            let (record, _) = ui_to_record(&message);
            assert_eq!(
                record
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get("responseFinality")),
                Some(&serde_json::json!(value))
            );
            let restored = record_to_ui(record.clone());
            assert_eq!(restored.response_finality, Some(expected));
            assert_eq!(
                serde_json::to_value(&restored)
                    .unwrap()
                    .get("responseFinality"),
                Some(&serde_json::json!(value))
            );
            // A second mapping pass is a fixed point, not a re-minting.
            let (again, _) = ui_to_record(&restored);
            assert_eq!(
                serde_json::to_value(&again).unwrap(),
                serde_json::to_value(&record).unwrap()
            );
        }
        // The two explicit states digest differently, so a checkpoint filed
        // against one cannot silently validate against the other.
        let (non_final_record, _) = ui_to_record(&assistant_with_finality(
            "a1",
            Some(ResponseFinality::NonFinal),
        ));
        let (final_record, _) = ui_to_record(&assistant_with_finality(
            "a1",
            Some(ResponseFinality::Final),
        ));
        assert_ne!(
            transcripts::prefix_digest_of(&[non_final_record]).unwrap(),
            transcripts::prefix_digest_of(&[final_record]).unwrap()
        );
    }

    #[test]
    fn response_finality_unknown_stored_value_reads_as_absent() {
        let (mut record, _) = ui_to_record(&assistant_with_finality(
            "a1",
            Some(ResponseFinality::Final),
        ));
        record.meta = Some(serde_json::json!({ "responseFinality": "settled-somehow" }));
        assert_eq!(record_to_ui(record).response_finality, None);
    }

    #[test]
    fn response_finality_survives_append_restore_fork_and_revision() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let user = user_msg("u1", "question", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &user, None).unwrap();
        let assistant = assistant_with_finality("a1", Some(ResponseFinality::Final));
        append_message(&db, &session.id, &assistant, None).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[1].response_finality,
            Some(ResponseFinality::Final)
        );

        // Orphan restore re-reads the transcript file verbatim.
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        assert!(restore_orphaned_session(&db, &session.id).unwrap());
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            restored.messages[1].response_finality,
            Some(ResponseFinality::Final)
        );

        // A fork copies the record, metadata included.
        let ForkSessionResult::Created(fork) =
            fork_session_through(&db, &session.id, None, None).unwrap()
        else {
            panic!("expected forked session");
        };
        assert_eq!(
            fork.messages
                .iter()
                // Fork remaps message ids; the copied answer row is the one
                // carrying this content.
                .find(|message| message.content == "answer")
                .and_then(|message| message.response_finality),
            Some(ResponseFinality::Final)
        );

        // A saved revision branch carries the value through its records and
        // back out on activation.
        let other = assistant_with_finality("a2", Some(ResponseFinality::NonFinal));
        let mut other = other;
        other.content = "other answer".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[user.clone(), assistant.clone()],
            true,
        )
        .unwrap();
        save_message_revision(&db, &session.id, "u1", &[user, other], true).unwrap();
        let activated = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(activated[1].id, "a1");
        assert_eq!(
            activated[1].response_finality,
            Some(ResponseFinality::Final)
        );
    }

    #[test]
    fn response_finality_absent_reads_under_a_legacy_checkpoint() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "question", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(&db, &session.id, &assistant_with_finality("a1", None), None).unwrap();
        let snapshot = compaction_source_snapshot(&db, &session.id)
            .unwrap()
            .unwrap();
        append_compaction(
            &db,
            &session.id,
            &CompactionRecord {
                id: "cp-legacy".into(),
                summary: "legacy summary".into(),
                first_kept_message_id: None,
                through_message_id: "a1".into(),
                through_coord: None,
                through_position: None,
                logical_through_message_id: None,
                logical_through_coord: None,
                logical_through_position: None,
                tokens_before: 100,
                usage: None,
                retained_tail: None,
                details: Some(json!({ "strategy": "task_flow" })),
                provider_id: None,
                model_id: None,
                source: snapshot.source,
                created_at: "2025-05-01T00:00:02Z".into(),
            },
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.compaction.as_ref().map(|record| record.id.as_str()),
            Some("cp-legacy")
        );
        assert_eq!(detail.messages[1].response_finality, None);
    }

    fn live_prefix_digest(db: &Database, session_id: &str, anchor: &str) -> Option<String> {
        let live = TranscriptPreimage::read(db, session_id)
            .unwrap()
            .live_records(db, session_id)
            .unwrap();
        transcripts::prefix_digest(&live, anchor).unwrap()
    }

    #[test]
    fn response_finality_promotion_lands_once_and_stales_the_sourced_checkpoint() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let user = user_msg("u1", "question", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &user, None).unwrap();
        let mut stored = assistant_with_finality("a1", Some(ResponseFinality::NonFinal));
        stored.announce_order = Some(7);
        append_message(&db, &session.id, &stored, None).unwrap();
        let digest_before = live_prefix_digest(&db, &session.id, "a1").unwrap();

        // A source checkpoint filed against the `non_final` row.
        append_compaction(
            &db,
            &session.id,
            &CompactionRecord {
                id: "cp-sourced".into(),
                summary: "sourced summary".into(),
                first_kept_message_id: None,
                through_message_id: "a1".into(),
                through_coord: None,
                through_position: None,
                logical_through_message_id: None,
                logical_through_coord: None,
                logical_through_position: None,
                tokens_before: 100,
                usage: None,
                retained_tail: None,
                details: Some(json!({ "strategy": "task_flow" })),
                provider_id: None,
                model_id: None,
                source: Some(transcripts::CompactionSource {
                    through_message_id: "a1".into(),
                    prefix_digest: digest_before.clone(),
                    base_checkpoint_id: None,
                }),
                created_at: "2025-05-01T00:00:02Z".into(),
            },
        )
        .unwrap();

        // The sanctioned replay: identical terminal row, only finality
        // promoted (and no announce stamp of its own — the stored
        // write-once stamp must survive).
        let promoted_msg = assistant_with_finality("a1", Some(ResponseFinality::Final));
        append_message(&db, &session.id, &promoted_msg, None).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[1].response_finality,
            Some(ResponseFinality::Final)
        );
        assert_eq!(detail.messages[1].announce_order, Some(7));
        assert_eq!(detail.messages[1].content, "answer");
        let digest_after = live_prefix_digest(&db, &session.id, "a1").unwrap();
        assert_ne!(
            digest_after, digest_before,
            "promotion must stale the sourced digest"
        );

        // Idempotent: the same terminal replay again changes nothing.
        append_message(&db, &session.id, &promoted_msg, None).unwrap();
        assert_eq!(
            live_prefix_digest(&db, &session.id, "a1").unwrap(),
            digest_after
        );
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(
            detail.messages[1].response_finality,
            Some(ResponseFinality::Final)
        );

        // The promoted value is retained by fork and revision exactly like
        // a directly appended `final`.
        let ForkSessionResult::Created(fork) =
            fork_session_through(&db, &session.id, None, None).unwrap()
        else {
            panic!("expected forked session");
        };
        assert_eq!(
            fork.messages
                .iter()
                .find(|message| message.content == "answer")
                .and_then(|message| message.response_finality),
            Some(ResponseFinality::Final)
        );
        let other = assistant_with_finality("a2", Some(ResponseFinality::NonFinal));
        let mut other = other;
        other.content = "other answer".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[user.clone(), promoted_msg.clone()],
            true,
        )
        .unwrap();
        save_message_revision(&db, &session.id, "u1", &[user, other], true).unwrap();
        let activated = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(
            activated[1].response_finality,
            Some(ResponseFinality::Final)
        );
    }

    #[test]
    fn response_finality_promotion_rejects_every_other_difference() {
        let run = |stored: UiMessage, incoming: UiMessage| -> UiMessage {
            let db = test_db();
            let session = create_session(&db, None, None, None, None, None).unwrap();
            append_message(
                &db,
                &session.id,
                &user_msg("u1", "question", "2025-05-01T00:00:00Z"),
                None,
            )
            .unwrap();
            append_message(&db, &session.id, &stored, None).unwrap();
            append_message(&db, &session.id, &incoming, None).unwrap();
            get_session(&db, &session.id).unwrap().unwrap().messages[1].clone()
        };
        let non_final = || assistant_with_finality("a1", Some(ResponseFinality::NonFinal));
        let final_msg = || assistant_with_finality("a1", Some(ResponseFinality::Final));

        // Changed content.
        let mut incoming = final_msg();
        incoming.content = "different answer".into();
        let got = run(non_final(), incoming);
        assert_eq!(got.response_finality, Some(ResponseFinality::NonFinal));
        assert_eq!(got.content, "answer");

        // Changed status.
        let mut incoming = final_msg();
        incoming.status = Some("aborted".into());
        let got = run(non_final(), incoming);
        assert_eq!(got.response_finality, Some(ResponseFinality::NonFinal));

        // Changed metadata.
        let mut incoming = final_msg();
        incoming.model_id = Some("other-model".into());
        let got = run(non_final(), incoming);
        assert_eq!(got.response_finality, Some(ResponseFinality::NonFinal));

        // Streaming replay is not a terminal promotion.
        let mut incoming = final_msg();
        incoming.status = Some("streaming".into());
        let got = run(non_final(), incoming);
        assert_eq!(got.response_finality, Some(ResponseFinality::NonFinal));

        // Legacy absent never upgrades.
        let got = run(assistant_with_finality("a1", None), final_msg());
        assert_eq!(got.response_finality, None);

        // Already `final` with different content: ordinary duplicate no-op.
        let mut incoming = final_msg();
        incoming.content = "rewritten answer".into();
        let got = run(final_msg(), incoming);
        assert_eq!(got.response_finality, Some(ResponseFinality::Final));
        assert_eq!(got.content, "answer");
    }

    #[test]
    fn response_finality_promotion_does_not_resurrect_a_missing_transcript_row() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "question", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &assistant_with_finality("a1", Some(ResponseFinality::NonFinal)),
            None,
        )
        .unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        std::fs::remove_file(&path).unwrap();

        append_message(
            &db,
            &session.id,
            &assistant_with_finality("a1", Some(ResponseFinality::Final)),
            None,
        )
        .unwrap();
        assert!(
            !path.exists(),
            "promotion must not resurrect the transcript row"
        );
        assert!(transcripts::read_transcript(db.data_dir(), &session.id)
            .unwrap()
            .is_empty());
    }

    /// A failed transcript device flush must not leave an index row that makes
    /// replay of the same append a no-op.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_transcript_flush_can_be_retried_without_a_phantom_index() {
        use std::os::unix::fs::symlink;

        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let transcript_path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        if transcript_path.exists() {
            std::fs::remove_file(&transcript_path).unwrap();
        }
        std::fs::create_dir_all(transcript_path.parent().unwrap()).unwrap();
        symlink("/dev/null", &transcript_path).unwrap();

        let message = user_msg("retry-after-flush-failure", "body", "2025-05-01T00:00:00Z");
        let (written, committed) = transcripts::commit_writes_of(async {
            append_message(&db, &session.id, &message, None)
        })
        .await;
        assert!(
            written.is_err() || committed.is_err(),
            "the append must report the device flush failure"
        );

        std::fs::remove_file(&transcript_path).unwrap();
        let (retried, committed) = transcripts::commit_writes_of(async {
            append_message(&db, &session.id, &message, None)
        })
        .await;
        retried.expect("retry should append after the device recovers");
        committed.expect("retry should commit its durable transcript line");

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        let index_count: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND id = ?2",
                params![session.id, message.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            records
                .iter()
                .filter(|record| record.id == message.id)
                .count(),
            1,
            "the canonical transcript should hold the retried message once"
        );
        assert_eq!(
            index_count, 1,
            "the index should hold the retried message once"
        );
    }

    fn checkpoint(first: &str, through: &str) -> CompactionRecord {
        CompactionRecord {
            id: Uuid::new_v4().to_string(),
            summary: "durable summary".into(),
            first_kept_message_id: Some(first.into()),
            through_message_id: through.into(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 120_000,
            usage: None,
            retained_tail: Some(json!([{
                "role": "user",
                "content": "recent",
                "timestamp": 1
            }])),
            details: None,
            provider_id: Some("provider-1".into()),
            model_id: Some("model-1".into()),
            source: None,
            created_at: "2026-07-28T00:00:03Z".into(),
        }
    }

    /// Attach the anchored source at the record's own through row (the
    /// same snapshot capture a manual anchored plan files against), so
    /// the fixture exercises the verified append path instead of the
    /// legacy source-less one. The capture phrases against the chain
    /// validated at capture time, matching sequential filings.
    fn sourced_at(db: &Database, session_id: &str, record: CompactionRecord) -> CompactionRecord {
        sourced_checkpoint_for_test(db, session_id, record)
    }

    #[test]
    fn append_message_without_a_live_same_session_turn_keeps_the_message() {
        let db = test_db();
        let source = create_session(&db, None, None, None, None, None).unwrap();
        let target = create_session(&db, None, None, None, None, None).unwrap();
        let source_turn = begin_turn(&db, &source.id, None, None).unwrap();
        let missing = user_msg("missing-turn-message", "kept", "2026-07-28T00:00:00Z");
        let cross_session = user_msg(
            "cross-session-turn-message",
            "also kept",
            "2026-07-28T00:00:01Z",
        );

        append_message(&db, &target.id, &missing, Some("missing-turn"))
            .expect("a stale optional turn must not block transcript persistence");
        append_message(&db, &target.id, &cross_session, Some(&source_turn))
            .expect("a turn owned by another session must not block transcript persistence");

        let links: Vec<(String, Option<String>)> = db
            .conn()
            .prepare("SELECT id, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
            .unwrap()
            .query_map(params![target.id], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            links,
            vec![(missing.id.clone(), None), (cross_session.id.clone(), None),]
        );
        assert_eq!(
            get_session(&db, &target.id)
                .unwrap()
                .unwrap()
                .messages
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec![missing.id.as_str(), cross_session.id.as_str()]
        );
    }

    #[test]
    fn replay_after_a_failed_index_insert_updates_transcript_without_duplicate_or_reordering() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn_id = begin_turn(&db, &session.id, None, None).unwrap();
        let before = user_msg("before", "before", "2026-07-28T00:00:00Z");
        let replay = user_msg("replay", "latest replay snapshot", "2026-07-28T00:00:01Z");
        let old_replay = user_msg("replay", "old failed snapshot", "2026-07-28T00:00:01Z");
        let after = user_msg("after", "after", "2026-07-28T00:00:02Z");
        append_message(&db, &session.id, &before, Some(&turn_id)).unwrap();

        // Older hosts wrote the transcript line before the index transaction;
        // repeated retries could leave multiple stale copies while the index stayed absent.
        let (record, _) = ui_to_record(&old_replay);
        let created_at = session_created_at(&db, &session.id).unwrap();
        transcripts::append_message(db.data_dir(), &session.id, &created_at, &record).unwrap();
        transcripts::append_message(db.data_dir(), &session.id, &created_at, &record).unwrap();
        append_message(&db, &session.id, &after, Some(&turn_id)).unwrap();

        append_message(&db, &session.id, &replay, Some("missing-turn"))
            .expect("replaying an old outbox entry must reconcile the existing transcript line");

        let indexed: Vec<(String, i64, Option<String>)> = db
            .conn()
            .prepare("SELECT id, seq, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
            .unwrap()
            .query_map(params![session.id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            indexed,
            vec![
                (before.id.clone(), 0, Some(turn_id.clone())),
                (replay.id.clone(), 1, None),
                (after.id.clone(), 2, Some(turn_id.clone())),
            ]
        );
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 3);

        let transcript = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(
            transcript
                .iter()
                .filter(|record| record.id == replay.id)
                .count(),
            2,
            "replay updates existing lines but does not append another copy"
        );
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            restored
                .messages
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec![before.id.as_str(), replay.id.as_str(), after.id.as_str()]
        );
        assert_eq!(restored.messages[1].content, replay.content);
        assert_eq!(
            search_messages(&db, &replay.content, 10)
                .unwrap()
                .iter()
                .map(|hit| hit.message_id.as_str())
                .collect::<Vec<_>>(),
            vec![replay.id.as_str()]
        );

        let next = user_msg("next", "after repair", "2026-07-28T00:00:03Z");
        append_message(&db, &session.id, &next, Some(&turn_id)).unwrap();
        let next_seq: i64 = db
            .conn()
            .query_row(
                "SELECT seq FROM messages WHERE session_id = ?1 AND id = ?2",
                params![session.id, next.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(next_seq, 3);
    }

    #[test]
    fn compaction_survives_restart_and_late_truncation_but_not_early_truncation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
            user_msg("u3", "after", "2026-07-28T00:00:02Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        let surviving = sourced_at(&db, &session.id, checkpoint("u2", "u2"));
        append_compaction(&db, &session.id, &surviving).unwrap();

        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 3);
        assert_eq!(
            restored.compaction.as_ref().unwrap().through_message_id,
            "u2"
        );

        // Truncate with the rows as served (announce-stamped), exactly as a
        // renderer caller does: the rewrite preserves those bytes, so the
        // proof over the kept prefix still matches. The unstamped fixture
        // rows would re-stamp every kept row and invalidate the digest.
        let served = restored.messages.clone();
        replace_messages(&db, &session.id, &served[..2]).unwrap();
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .compaction
            .is_some());

        replace_messages(&db, &session.id, &served[..1]).unwrap();
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .compaction
            .is_none());
    }

    /// A checkpoint phrased against the captured tail commits while the line
    /// it names is unchanged.
    #[test]
    fn a_checkpoint_captured_at_the_tail_commits() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("c1", "2026-07-28T00:00:00Z"),
            ("c2", "2026-07-28T00:00:01Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        let snapshot = compaction_source_snapshot(&db, &session.id)
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.messages.len(), 2);
        let source = snapshot
            .source
            .clone()
            .expect("a populated line has a boundary");
        assert_eq!(source.through_message_id, "c2");
        assert_eq!(source.base_checkpoint_id, None);

        let mut compaction = checkpoint("c1", "c2");
        compaction.source = Some(source.clone());
        append_compaction(&db, &session.id, &compaction).unwrap();

        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compactions.len(), 1);
        assert_eq!(restored.compaction.unwrap().source, Some(source));
    }

    /// A checkpoint id cannot be repointed at another boundary, and an
    /// identical replay is a no-op rather than a second durable line.
    #[test]
    fn append_compaction_stamps_through_coord_and_old_lines_still_parse() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("c1", "2026-07-28T00:00:00Z"),
            ("c2", "2026-07-28T00:00:01Z"),
            ("c3", "2026-07-28T00:00:02Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        // stamped rows: announceOrder fallback stamps 1,2,3 at append.
        let stamped = append_compaction(
            &db,
            &session.id,
            &sourced_at(&db, &session.id, checkpoint("c1", "c2")),
        )
        .unwrap();
        assert_eq!(stamped.through_coord, Some(2));
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compaction.unwrap().through_coord, Some(2));
        // old JSONL line without the field still parses
        let old = r#"{"id":"old1","summary":"s","throughMessageId":"c1","tokensBefore":1,"createdAt":"2026-07-28T00:00:03Z"}"#;
        let parsed: CompactionRecord = serde_json::from_str(old).unwrap();
        assert_eq!(parsed.through_coord, None);
    }

    #[test]
    fn append_compaction_stamps_legacy_row_by_physical_index() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let created = session_created_at(&db, &session.id).unwrap();
        for id in ["l1", "l2", "l3"] {
            let record = MessageRecord {
                id: id.into(),
                role: "user".into(),
                tool_name: None,
                is_error: false,
                blocks: json!([{ "type": "text", "text": id }]),
                meta: None,
                created_at: "2026-07-28T00:00:00Z".into(),
                announce_order: None,
                context_anchor: None,
            };
            transcripts::append_message(db.data_dir(), &session.id, &created, &record).unwrap();
        }
        let stamped = append_compaction(
            &db,
            &session.id,
            &sourced_at(&db, &session.id, checkpoint("l1", "l2")),
        )
        .unwrap();
        assert_eq!(stamped.through_coord, Some(2)); // physical index 1 + 1
                                                    // UiMessage canonicalCoord matches for the stamped row universe
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        let u2 = restored.messages.iter().find(|m| m.id == "l2").unwrap();
        assert_eq!(u2.canonical_coord, Some(2));
    }

    #[test]
    fn idempotent_reappend_returns_filed_record_verbatim() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("c1", "2026-07-28T00:00:00Z"),
            ("c2", "2026-07-28T00:00:01Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        let snapshot = compaction_source_snapshot(&db, &session.id)
            .unwrap()
            .unwrap();
        let mut filed = checkpoint("c1", "c2");
        filed.source = snapshot.source.clone();
        filed.through_coord = None;
        let created = session_created_at(&db, &session.id).unwrap();
        transcripts::append_compaction(db.data_dir(), &session.id, &created, &filed).unwrap();
        // Idempotent re-append: returned coord must equal what a later read serves (None as filed).
        let returned = append_compaction(&db, &session.id, &filed).unwrap();
        assert_eq!(returned.through_coord, None);
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compaction.unwrap().through_coord, None);
        // Normal path stamping unaffected (a new sourced filing).
        let stamped = append_compaction(
            &db,
            &session.id,
            &sourced_at(&db, &session.id, checkpoint("c1", "c2")),
        )
        .unwrap();
        assert_eq!(stamped.through_coord, Some(2));
    }

    #[test]
    fn caller_supplied_through_coord_is_overwritten_by_stamp() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("c1", "2026-07-28T00:00:00Z"),
            ("c2", "2026-07-28T00:00:01Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        let mut bogus = sourced_at(&db, &session.id, checkpoint("c1", "c2"));
        bogus.through_coord = Some(999);
        let stamped = append_compaction(&db, &session.id, &bogus).unwrap();
        assert_eq!(stamped.through_coord, Some(2));
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compaction.unwrap().through_coord, Some(2));
    }

    #[test]
    fn fork_cloned_legacy_compaction_drops_through_coord() {
        let mut record = checkpoint("u1", "u2");
        record.through_coord = Some(7);
        record.logical_through_message_id = Some("u1".into());
        record.logical_through_coord = Some(5);
        record.logical_through_position = Some(transcripts::CanonicalPosition {
            anchor: 5,
            local: 0,
        });
        let message_ids: std::collections::HashMap<String, String> = [
            ("u1".to_string(), "fork-u1".to_string()),
            ("u2".to_string(), "fork-u2".to_string()),
        ]
        .into_iter()
        .collect();
        let cloned =
            clone_compaction_for_fork(record, &message_ids, &std::collections::HashMap::new())
                .unwrap();
        assert_eq!(cloned.through_message_id, "fork-u2");
        assert_eq!(cloned.through_coord, None);
        assert_eq!(
            cloned.logical_through_message_id.as_deref(),
            Some("fork-u1")
        );
        assert_eq!(cloned.logical_through_coord, None);
        assert_eq!(cloned.logical_through_position, None);
    }

    #[test]
    fn orphan_restore_rewrite_does_not_carry_stale_through_coord() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "orphan", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        let (record, _) = ui_to_record(&colliding);
        transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record)
            .unwrap();
        let mut stale = checkpoint("call_421522", "call_421522");
        stale.through_coord = Some(999);
        stale.logical_through_message_id = Some("call_421522".into());
        stale.logical_through_coord = Some(999);
        stale.logical_through_position = Some(transcripts::CanonicalPosition {
            anchor: 77,
            local: 77,
        });
        transcripts::append_compaction(db.data_dir(), &second.id, &second.created_at, &stale)
            .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![second.id])
            .unwrap();
        assert!(restore_orphaned_session(&db, &second.id).unwrap());
        let restored = get_session(&db, &second.id).unwrap().unwrap();
        // The stale record is source-less, so it never serves — and this
        // explicit orphan rewrite does not carry the quarantined line
        // into the remapped file at all, stale coordinates included.
        assert!(restored.compaction.is_none());
        assert!(restored.compactions.is_empty());
        assert_eq!(
            transcripts::read_compactions(db.data_dir(), &second.id)
                .unwrap()
                .len(),
            0,
            "explicit restore rewrite carried a quarantined line verbatim"
        );
    }

    #[test]
    fn a_checkpoint_id_cannot_be_repointed() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("c1", "2026-07-28T00:00:00Z"),
            ("c2", "2026-07-28T00:00:01Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        let snapshot = compaction_source_snapshot(&db, &session.id)
            .unwrap()
            .unwrap();
        let mut compaction = checkpoint("c1", "c2");
        compaction.source = snapshot.source;
        append_compaction(&db, &session.id, &compaction).unwrap();

        let mut updated = compaction.clone();
        updated.summary = "another summary".into();
        let error = append_compaction(&db, &session.id, &updated).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");

        append_compaction(&db, &session.id, &compaction).unwrap();
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compactions.len(), 1);
    }

    /// The digest covers row payload, not just ids and order.
    ///
    /// A reply finalizes in place: same id, same position, another body. An
    /// id-only digest cannot see that, so a checkpoint phrased against the
    /// provisional row would keep validating against text the summary never
    /// read. This drives the real streaming-to-settled update and asserts the
    /// stale write is refused and the filed checkpoint stops being restored,
    /// while a pure append after the boundary leaves the digest untouched.
    #[test]
    fn a_checkpoint_whose_row_payload_moved_is_refused_and_not_read_back() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("c1", "first", "2026-07-28T00:00:00Z"),
            None,
        )
        .unwrap();
        let mut streaming = user_msg("a1", "provisional", "2026-07-28T00:00:01Z");
        streaming.role = "assistant".into();
        streaming.status = Some("streaming".into());
        append_message(&db, &session.id, &streaming, None).unwrap();

        let snapshot = compaction_source_snapshot(&db, &session.id)
            .unwrap()
            .unwrap();
        let captured = snapshot
            .source
            .clone()
            .expect("a populated line has a boundary");
        assert_eq!(captured.through_message_id, "a1");
        let captured_ordinal = snapshot.messages.len();

        let mut filed = checkpoint("c1", "a1");
        filed.first_kept_message_id = None;
        filed.source = Some(captured.clone());
        append_compaction(&db, &session.id, &filed).unwrap();
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .compactions
                .len(),
            1
        );

        // A pure append after the boundary is not a prefix change.
        append_message(
            &db,
            &session.id,
            &user_msg("c2", "after", "2026-07-28T00:00:02Z"),
            None,
        )
        .unwrap();
        let live = TranscriptPreimage::read(&db, &session.id)
            .unwrap()
            .live_records(&db, &session.id)
            .unwrap();
        assert_eq!(
            transcripts::prefix_digest::prefix_digests_main(&live, &["a1"], false)
                .unwrap()
                .digest_for("a1")
                .unwrap()
                .to_owned(),
            captured.prefix_digest,
            "rows through the boundary are unchanged, so the digest must be"
        );
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compactions.len(), 1, "still in force");

        // The real finalize: same id, same position, another body.
        let mut settled = user_msg("a1", "settled reply", "2026-07-28T00:00:01Z");
        settled.role = "assistant".into();
        settled.status = Some("complete".into());
        append_message(&db, &session.id, &settled, None).unwrap();

        let live = TranscriptPreimage::read(&db, &session.id)
            .unwrap()
            .live_records(&db, &session.id)
            .unwrap();
        assert_eq!(
            live.iter()
                .map(|record| record.id.as_str())
                .collect::<Vec<_>>(),
            vec!["c1", "a1", "c2"],
            "the finalize must keep ids and order fixed"
        );
        assert_eq!(live.len(), captured_ordinal + 1);
        assert_eq!(
            live[1].blocks,
            ui_to_record(&settled).0.blocks,
            "the durable row must carry the settled body"
        );
        assert_ne!(
            transcripts::prefix_digest::prefix_digests_main(&live, &["a1"], false)
                .unwrap()
                .digest_for("a1")
                .unwrap()
                .to_owned(),
            captured.prefix_digest,
            "another payload through the boundary must hash differently"
        );
        // The mutator kept the filed checkpoint on disk; the read rule is what
        // must stop restoring it.
        assert_eq!(
            transcripts::read_transcript_with_compactions(db.data_dir(), &session.id)
                .unwrap()
                .compactions
                .len(),
            1
        );

        let mut stale = checkpoint("c1", "a1");
        stale.first_kept_message_id = None;
        stale.source = Some(captured.clone());
        let error = append_compaction(&db, &session.id, &stale).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");

        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert!(
            restored.compactions.is_empty(),
            "a checkpoint filed against the old payload must not be restored"
        );
        assert!(restored.compaction.is_none());
    }

    fn durable_line(db: &Database, session_id: &str) -> Vec<MessageRecord> {
        TranscriptPreimage::read(db, session_id)
            .unwrap()
            .live_records(db, session_id)
            .unwrap()
    }

    /// The boundary a runtime captures before it asks for a summary.
    fn captured_at(
        records: &[MessageRecord],
        through: &str,
        base: Option<&str>,
    ) -> transcripts::CompactionSource {
        transcripts::CompactionSource {
            through_message_id: through.into(),
            prefix_digest: transcripts::prefix_digest(records, through)
                .unwrap()
                .unwrap(),
            base_checkpoint_id: base.map(str::to_owned),
        }
    }

    fn proven(id: &str, through: &str, source: transcripts::CompactionSource) -> CompactionRecord {
        let mut record = checkpoint(through, through);
        record.id = id.into();
        record.first_kept_message_id = None;
        record.source = Some(source);
        record
    }

    fn append_row(db: &Database, session_id: &str, id: &str, minute: usize) {
        append_message(
            db,
            session_id,
            &user_msg(id, id, &format!("2026-07-28T00:{minute:02}:00Z")),
            None,
        )
        .unwrap();
    }

    fn bounded_page(db: &Database, session_id: &str, before: i64, limit: i64) -> SessionDetail {
        get_session_with_options(
            db,
            session_id,
            SessionReadOptions {
                message_before: Some(before),
                message_limit: Some(limit),
                ..SessionReadOptions::default()
            },
        )
        .unwrap()
        .unwrap()
    }

    fn divider_ids(detail: &SessionDetail) -> Vec<&str> {
        detail
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect()
    }

    fn message_ids(detail: &SessionDetail) -> Vec<&str> {
        detail
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect()
    }

    /// A checkpoint filed after rows the summary never saw still belongs to the
    /// page that ends at the boundary it names: its line is not its position.
    #[test]
    fn a_page_ending_at_the_boundary_carries_the_divider() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (minute, id) in ["m1", "m2", "m3", "m4", "m5"].iter().enumerate() {
            append_row(&db, &session.id, id, minute);
        }
        let line = durable_line(&db, &session.id);
        append_compaction(
            &db,
            &session.id,
            &proven("logical", "m3", captured_at(&line, "m3", None)),
        )
        .unwrap();

        let page = bounded_page(&db, &session.id, 3, 3);
        assert_eq!(message_ids(&page), ["m1", "m2", "m3"]);
        assert_eq!(
            divider_ids(&page),
            ["logical"],
            "the page ending at the boundary carries the divider below it"
        );
        assert_eq!(
            page.compaction.map(|record| record.id),
            Some("logical".into())
        );
    }

    /// A valid child continues a base filed outside this page, and only the
    /// whole durable chain can confirm that; the page carries the child alone.
    #[test]
    fn a_child_whose_base_is_outside_the_page_stays_valid() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_row(&db, &session.id, "m1", 0);
        append_row(&db, &session.id, "m2", 1);
        let line = durable_line(&db, &session.id);
        append_compaction(
            &db,
            &session.id,
            &proven("base", "m2", captured_at(&line, "m2", None)),
        )
        .unwrap();
        append_row(&db, &session.id, "m3", 2);
        let line = durable_line(&db, &session.id);
        append_compaction(
            &db,
            &session.id,
            &proven("child", "m3", captured_at(&line, "m3", Some("base"))),
        )
        .unwrap();
        append_row(&db, &session.id, "m4", 3);
        append_row(&db, &session.id, "m5", 4);

        let tail = bounded_page(&db, &session.id, 5, 2);
        assert_eq!(message_ids(&tail), ["m4", "m5"]);
        assert_eq!(
            divider_ids(&tail),
            ["child"],
            "a base filed outside the page does not invalidate its child"
        );
        assert_eq!(
            tail.compaction.map(|record| record.id),
            Some("child".into())
        );
    }

    /// The newest checkpoint was filed against a provisional row that later
    /// settled in place, so its digest no longer names the line. The valid
    /// record it superseded is what is in force at the page.
    #[test]
    fn a_stale_newest_divider_exposes_the_valid_one() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_row(&db, &session.id, "u1", 0);
        append_row(&db, &session.id, "u2", 1);
        let line = durable_line(&db, &session.id);
        append_compaction(
            &db,
            &session.id,
            &proven("valid", "u2", captured_at(&line, "u2", None)),
        )
        .unwrap();
        let mut streaming = user_msg("a3", "provisional", "2026-08-01T00:00:00Z");
        streaming.role = "assistant".into();
        streaming.status = Some("streaming".into());
        append_message(&db, &session.id, &streaming, None).unwrap();
        let line = durable_line(&db, &session.id);
        append_compaction(
            &db,
            &session.id,
            &proven("stale", "a3", captured_at(&line, "a3", Some("valid"))),
        )
        .unwrap();
        append_row(&db, &session.id, "u4", 4);
        append_row(&db, &session.id, "u5", 5);
        // Same id, same position, another body: the settle keeps the row order.
        let mut settled = user_msg("a3", "settled reply", "2026-08-01T00:00:00Z");
        settled.role = "assistant".into();
        settled.status = Some("complete".into());
        append_message(&db, &session.id, &settled, None).unwrap();
        assert_eq!(
            durable_line(&db, &session.id)
                .iter()
                .map(|record| record.id.as_str())
                .collect::<Vec<_>>(),
            ["u1", "u2", "a3", "u4", "u5"],
            "the settle must keep ids and order fixed"
        );
        assert_ne!(
            transcripts::prefix_digest(&durable_line(&db, &session.id), "a3")
                .unwrap()
                .unwrap(),
            transcripts::prefix_digest(&line, "a3").unwrap().unwrap(),
            "settling in place must break the digest the stale record captured"
        );

        let tail = bounded_page(&db, &session.id, 5, 2);
        assert_eq!(message_ids(&tail), ["u4", "u5"]);
        assert_eq!(
            divider_ids(&tail),
            ["valid"],
            "the stale newest record exposes the valid one it superseded"
        );
        assert_eq!(
            tail.compaction.map(|record| record.id),
            Some("valid".into())
        );
    }

    fn delete_test_message(id: &str, role: &str, ts: &str) -> UiMessage {
        let mut message = user_msg(id, id, ts);
        message.role = role.into();
        message
    }

    #[test]
    fn delete_messages_removes_a_user_turn_up_to_the_next_user() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let rows = [
            delete_test_message("u1", "user", "2026-01-01T00:00:00Z"),
            delete_test_message("a1", "assistant", "2026-01-01T00:00:01Z"),
            delete_test_message("u2", "user", "2026-01-01T00:00:02Z"),
            delete_test_message("t2", "tool", "2026-01-01T00:00:03Z"),
            delete_test_message("s2", "system", "2026-01-01T00:00:04Z"),
            delete_test_message("a2", "assistant", "2026-01-01T00:00:05Z"),
            delete_test_message("u3", "user", "2026-01-01T00:00:06Z"),
            delete_test_message("a3", "assistant", "2026-01-01T00:00:07Z"),
        ];
        for message in &rows {
            append_message(&db, &session.id, message, None).unwrap();
        }
        let result = delete_messages(&db, &session.id, "u2").unwrap();
        assert_eq!(result.deleted_ids, vec!["u2", "t2", "s2", "a2"]);
        assert_eq!(result.kept_count, 4);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1", "u3", "a3"]
        );
    }

    #[test]
    fn delete_messages_removes_only_a_non_user_row() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let rows = [
            delete_test_message("u1", "user", "2026-01-01T00:00:00Z"),
            delete_test_message("t1", "tool", "2026-01-01T00:00:01Z"),
            delete_test_message("a1", "assistant", "2026-01-01T00:00:02Z"),
        ];
        for message in &rows {
            append_message(&db, &session.id, message, None).unwrap();
        }
        let result = delete_messages(&db, &session.id, "t1").unwrap();
        assert_eq!(result.deleted_ids, vec!["t1"]);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1"]
        );
    }

    #[test]
    fn delete_messages_rejects_an_unknown_id_without_changing_the_transcript() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2026-01-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let error = delete_messages(&db, &session.id, "gone").unwrap_err();
        assert!(error.to_string().contains("NOT_FOUND"));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn delete_messages_rejects_a_protected_session_message() {
        let db = test_db();
        let source = create_session(&db, None, None, None, None, None).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let sent = crate::session_collaboration::handle(
            &db,
            "session.collaboration.send",
            &json!({
                "sourceSessionId": source.id,
                "sessionId": session.id,
                "pluginId": "pi.session-orchestrator",
                "content": "Review the change",
                "idempotencyKey": "delete-guard-1",
            }),
        )
        .unwrap();
        let delivery_id = sent["message"]["id"].as_str().unwrap().to_string();
        let delivery_content = sent["message"]["content"].as_str().unwrap().to_string();
        let turn =
            crate::session_collaboration::begin_turn(&db, &session.id, &delivery_id, None, None)
                .unwrap();
        let mut delegated = user_msg("agent-1", &delivery_content, "2026-01-01T00:00:00Z");
        delegated.session_message = Some(
            crate::session_collaboration::prepare_append(&db, &session.id, &delegated, Some(&turn))
                .unwrap()
                .session_message
                .unwrap(),
        );
        append_message(&db, &session.id, &delegated, Some(&turn)).unwrap();
        let error = delete_messages(&db, &session.id, "agent-1").unwrap_err();
        assert!(error.to_string().contains("PERMISSION_DENIED"));
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert!(detail.messages[0].session_message.is_some());
    }

    #[test]
    fn delete_messages_preserves_turn_id_checkpoints_and_seq() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        let rows = [
            delete_test_message("u1", "user", "2026-01-01T00:00:00Z"),
            delete_test_message("a1", "assistant", "2026-01-01T00:00:01Z"),
            delete_test_message("u2", "user", "2026-01-01T00:00:02Z"),
        ];
        for message in &rows {
            append_message(&db, &session.id, message, Some(&turn)).unwrap();
        }
        let first = sourced_at(&db, &session.id, checkpoint("a1", "a1"));
        append_compaction(&db, &session.id, &first).unwrap();
        let second = sourced_at(&db, &session.id, checkpoint("u2", "u2"));
        append_compaction(&db, &session.id, &second).unwrap();

        let result = delete_messages(&db, &session.id, "u2").unwrap();
        assert_eq!(result.last_seq, 2);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.compactions.len(), 1);
        assert_eq!(detail.compactions[0].through_message_id.as_str(), "a1");
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 2);
        let seqs: Vec<i64> = {
            let mut stmt = db
                .conn()
                .prepare("SELECT seq FROM messages WHERE session_id = ?1 ORDER BY seq")
                .unwrap();
            stmt.query_map(params![session.id], |row| row.get(0))
                .unwrap()
                .map(|row| row.unwrap())
                .collect()
        };
        assert_eq!(seqs, vec![0, 1]);
        let turns: Vec<Option<String>> = {
            let mut stmt = db
                .conn()
                .prepare("SELECT turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
                .unwrap();
            stmt.query_map(params![session.id], |row| row.get(0))
                .unwrap()
                .map(|row| row.unwrap())
                .collect()
        };
        assert_eq!(turns, vec![Some(turn.clone()), Some(turn)]);
    }

    #[test]
    fn delete_tail_from_keeps_only_the_prefix_file_index_and_fts_rows() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let rows = [
            ("keepalpha", "2026-01-01T00:00:00Z"),
            ("keepbeta", "2026-01-01T00:00:01Z"),
            ("tailgamma", "2026-01-01T00:00:02Z"),
            ("taildelta", "2026-01-01T00:00:03Z"),
        ];
        for (id, ts) in rows {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        let fts_mid = |id: &str| -> i64 {
            db.conn()
                .query_row(
                    "SELECT mid FROM messages WHERE session_id = ?1 AND id = ?2",
                    params![session.id, id],
                    |row| row.get(0),
                )
                .unwrap()
        };
        let fts_rows = |mid: i64| -> i64 {
            db.conn()
                .query_row(
                    "SELECT COUNT(*) FROM messages_fts WHERE rowid = ?1",
                    params![mid],
                    |row| row.get(0),
                )
                .unwrap()
        };
        let alpha_mid = fts_mid("keepalpha");
        let gamma_mid = fts_mid("tailgamma");
        let delta_mid = fts_mid("taildelta");
        assert_eq!(fts_rows(gamma_mid), 1, "trigram row exists before the cut");

        let result = delete_tail_from(&db, &session.id, "tailgamma").unwrap();
        assert_eq!(result.deleted_ids, vec!["tailgamma", "taildelta"]);
        assert_eq!(result.kept_count, 2);
        assert_eq!(result.last_seq, 2);

        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("keepalpha"));
        assert!(raw.contains("keepbeta"));
        assert!(!raw.contains("tailgamma"), "anchor row is physically gone");
        assert!(!raw.contains("taildelta"), "whole tail is physically gone");
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[0].id, "keepalpha");
        assert_eq!(detail.messages[1].id, "keepbeta");
        let indexed: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE session_id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(indexed, 2);
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 2);
        // Read messages_fts itself: session_search JOINs the messages table, so
        // it cannot reveal a leftover trigram row for a deleted message.
        assert_eq!(fts_rows(alpha_mid), 1, "kept row keeps its trigram row");
        assert_eq!(fts_rows(gamma_mid), 0, "anchor trigram row was deleted");
        assert_eq!(fts_rows(delta_mid), 0, "tail trigram row was deleted");
        let fts_match = |term: &str| -> i64 {
            db.conn()
                .query_row(
                    "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?1",
                    params![term],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert_eq!(fts_match("keepalpha"), 1);
        assert_eq!(fts_match("tailgamma"), 0);
        assert_eq!(fts_match("taildelta"), 0);
    }

    #[test]
    fn delete_tail_from_rejects_an_unknown_anchor_without_touching_the_file() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2026-01-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let before = std::fs::read_to_string(&path).unwrap();
        let error = delete_tail_from(&db, &session.id, "gone").unwrap_err();
        assert!(error.to_string().contains("NOT_FOUND"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn delete_tail_from_refuses_a_tail_carrying_a_compaction() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("u1", "2026-01-01T00:00:00Z"),
            ("u2", "2026-01-01T00:00:01Z"),
            ("u3", "2026-01-01T00:00:02Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        let divider = sourced_at(&db, &session.id, checkpoint("u2", "u2"));
        append_compaction(&db, &session.id, &divider).unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let before = std::fs::read_to_string(&path).unwrap();

        let error = delete_tail_from(&db, &session.id, "u2").unwrap_err();
        assert!(error.to_string().contains("CONFLICT"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            3
        );
    }

    #[test]
    fn delete_tail_from_refuses_a_compaction_id_as_the_anchor() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "u1", "2026-01-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let divider = sourced_at(&db, &session.id, checkpoint("u1", "u1"));
        let compaction_id = divider.id.clone();
        append_compaction(&db, &session.id, &divider).unwrap();

        let error = delete_tail_from(&db, &session.id, &compaction_id).unwrap_err();
        assert!(error.to_string().contains("CONFLICT"));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    /// A smart-stop cut can remove the user turn that owns a regenerate family.
    /// The `revision_live` line names the branch but carries no payload, so the
    /// cut has to store that payload from the pre-cut transcript; otherwise the
    /// variant is unrecoverable and switching back to it fails.
    #[test]
    fn delete_tail_from_stores_a_dropped_live_branch_before_truncating() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let prefix = user_msg("u0", "earlier question", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &prefix, Some(&turn)).unwrap();
        let mut root = user_msg("u1", "regenerate me", "2025-05-01T00:00:01Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut answer = user_msg("a1", "variant payload", "2025-05-01T00:00:02Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
        save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();
        assert!(matches!(
            transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
                .unwrap()
                .unwrap(),
            transcripts::RevisionPayload::Live(_)
        ));

        let result = delete_tail_from(&db, &session.id, "u1").unwrap();
        assert_eq!(result.deleted_ids, vec!["u1", "a1"]);
        assert_eq!(result.kept_count, 1);
        let raw = std::fs::read_to_string(
            transcripts::transcript_path(db.data_dir(), &session.id).unwrap(),
        )
        .unwrap();
        assert!(raw.contains("earlier question"));
        assert!(!raw.contains("variant payload"), "the live tail is gone");

        let stored = match transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .expect("the dropped branch was stored before the cut")
        {
            transcripts::RevisionPayload::Stored(record) => record,
            transcripts::RevisionPayload::Live(_) => {
                panic!("a branch that left the transcript must be stored")
            }
        };
        assert_eq!(
            stored
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1"]
        );
        assert_eq!(
            record_to_ui(stored.messages[1].clone()).content,
            "variant payload"
        );
        let remaining = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "u0");

        // The stored payload still restores the variant; no "revision payload
        // missing" from the switch that used to fail after a physical cut.
        let restored = activate_message_revision(&db, &session.id, "u1", 1, &remaining).unwrap();
        assert_eq!(
            restored.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u0", "u1", "a1"]
        );
        assert_eq!(restored[2].content, "variant payload");
    }

    fn file_and_index_state(db: &Database, session_id: &str) -> (String, i64) {
        let raw = std::fs::read_to_string(
            transcripts::transcript_path(db.data_dir(), session_id).unwrap(),
        )
        .unwrap();
        let count: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        (raw, count)
    }

    #[test]
    fn delete_tail_from_refuses_physical_through_into_tail_without_mutation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, ts) in [
            ("keep1", "2026-01-01T00:00:00Z"),
            ("tail1", "2026-01-01T00:00:01Z"),
            ("tail2", "2026-01-01T00:00:02Z"),
        ] {
            append_message(&db, &session.id, &user_msg(id, id, ts), None).unwrap();
        }
        // Legacy/source-less checkpoint whose only tail anchor is the
        // physical `through_message_id`: no source, no logical anchor,
        // first-kept before the cut. Its line is spliced into the file
        // BEFORE the anchored row (out-of-order filing, as a legacy
        // writer could leave it), so the physical divider offset sits
        // before the cut and cannot mask the anchor check.
        let record = CompactionRecord {
            id: "cp-physical-thru".into(),
            summary: "legacy physical through".into(),
            first_kept_message_id: Some("keep1".into()),
            through_message_id: "tail2".into(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 100,
            usage: None,
            retained_tail: None,
            details: None,
            provider_id: None,
            model_id: None,
            source: None,
            created_at: "2026-01-01T00:00:03Z".into(),
        };
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let owner = std::fs::read_to_string(&path).unwrap();
        let checkpoint_line = format!(
            "{{\"type\":\"compaction\",{}}}\n",
            serde_json::to_string(&record)
                .unwrap()
                .trim_start_matches('{')
                .trim_end_matches('}')
        );
        assert!(
            owner.contains("\"id\":\"tail1\""),
            "fixture owner must contain the anchored row:\n{owner}"
        );
        // Splice before the tail1 line specifically: rebuild by lines.
        let mut rebuilt = String::new();
        for line in owner.lines() {
            if line.contains("\"tail1\"") && line.contains("\"type\":\"message\"") {
                rebuilt.push_str(checkpoint_line.trim_end_matches('\n'));
                rebuilt.push('\n');
            }
            rebuilt.push_str(line);
            rebuilt.push('\n');
        }
        std::fs::write(&path, &rebuilt).unwrap();
        // The spliced line simulates a legacy file written this way from
        // the start; drop layout caches so the next read rescans it whole
        // instead of trusting the append-only incremental layout.
        transcripts::layout::invalidate(db.data_dir(), &session.id);
        let before = file_and_index_state(&db, &session.id);

        let error = delete_tail_from(&db, &session.id, "tail1").unwrap_err();
        assert!(
            error
                .to_string()
                .contains("CONFLICT: tail deletion crosses a compaction record"),
            "physical through into the tail must refuse, got {error}"
        );
        assert_eq!(file_and_index_state(&db, &session.id), before);
    }

    #[test]
    fn delete_tail_from_refuses_a_protected_session_message_without_mutation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "kept", "2026-01-01T00:00:00Z"),
            None,
        )
        .unwrap();
        // Write the protected line straight to the transcript: the provenance
        // guard rejects it at append time without a real delegation handshake,
        // and the tail-delete guard reads raw records, not index rows.
        let mut protected = user_msg("u2", "agent handoff", "2026-01-01T00:00:01Z");
        protected.session_message = Some(json!({ "senderId": "agent-1" }));
        let (record, _) = ui_to_record(&protected);
        transcripts::append_message(
            db.data_dir(),
            &session.id,
            &session_created_at(&db, &session.id).unwrap(),
            &record,
        )
        .unwrap();
        let before = file_and_index_state(&db, &session.id);

        let error = delete_tail_from(&db, &session.id, "u2").unwrap_err();
        assert!(error.to_string().contains("PERMISSION_DENIED"));
        assert_eq!(file_and_index_state(&db, &session.id), before);
    }

    #[test]
    fn delete_tail_from_refuses_an_inflight_checkpoint_without_mutation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for id in ["u1", "u2"] {
            append_message(
                &db,
                &session.id,
                &user_msg(id, id, "2026-01-01T00:00:00Z"),
                None,
            )
            .unwrap();
        }
        transcripts::write_inflight(
            db.data_dir(),
            &session.id,
            &transcripts::InflightRecord {
                schema: transcripts::INFLIGHT_SCHEMA,
                session_id: session.id.clone(),
                turn_id: None,
                saved_at: "2026-01-01T00:00:01Z".into(),
                message: ui_to_record(&user_msg(
                    "pending",
                    "checkpointed answer",
                    "2026-01-01T00:00:01Z",
                ))
                .0,
            },
        )
        .unwrap();
        let before = file_and_index_state(&db, &session.id);

        let error = delete_tail_from(&db, &session.id, "u2").unwrap_err();
        assert!(error.to_string().contains("CONFLICT"));
        assert_eq!(file_and_index_state(&db, &session.id), before);
    }

    #[test]
    fn delete_tail_from_refuses_a_source_bearing_compaction_dependency_without_mutation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for id in ["u1", "u2"] {
            append_message(
                &db,
                &session.id,
                &user_msg(id, id, "2026-01-01T00:00:00Z"),
                None,
            )
            .unwrap();
        }
        let records = TranscriptPreimage::read(&db, &session.id)
            .unwrap()
            .live_records(&db, &session.id)
            .unwrap();
        let mut divider = checkpoint("u1", "u2");
        divider.source = Some(transcripts::CompactionSource {
            through_message_id: "u2".into(),
            prefix_digest: transcripts::prefix_digest(&records, "u2").unwrap().unwrap(),
            base_checkpoint_id: None,
        });
        append_compaction(&db, &session.id, &divider).unwrap();
        let before = file_and_index_state(&db, &session.id);

        let error = delete_tail_from(&db, &session.id, "u2").unwrap_err();
        assert!(error.to_string().contains("CONFLICT"));
        assert_eq!(file_and_index_state(&db, &session.id), before);
    }

    #[test]
    fn delete_tail_from_refuses_an_overlaid_task_snapshot_without_mutation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let task = |status: &str, turns: i64| {
            let mut row = user_msg(
                "task-1",
                "Delegation delegate-1 started.",
                "2026-01-01T00:00:00Z",
            );
            row.role = "tool".into();
            row.tool_name = Some("Task".into());
            row.tool_call_id = Some("call-1".into());
            row.tool_args = Some(json!({ "agent": "explorer" }));
            row.tool_result = Some(json!({
                "details": {
                    "delegationId": "delegate-1",
                    "agent": "explorer",
                    "status": status,
                    "turns": turns,
                }
            }));
            row
        };
        append_message(&db, &session.id, &task("running", 0), None).unwrap();
        let before = file_and_index_state(&db, &session.id);
        transcripts::snapshots::accept(
            db.data_dir(),
            &session.id,
            &ui_to_record(&task("running", 0)).0,
            &ui_to_record(&task("completed", 2)).0,
            "2026-01-01T00:00:01Z",
        )
        .unwrap();

        let error = delete_tail_from(&db, &session.id, "task-1").unwrap_err();
        assert!(error.to_string().contains("CONFLICT"));
        assert_eq!(file_and_index_state(&db, &session.id), before);
    }

    #[test]
    fn the_whole_checkpoint_chain_survives_restart_and_partial_truncation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
            user_msg("u3", "after", "2026-07-28T00:00:02Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        let first = sourced_at(&db, &session.id, checkpoint("u1", "u1"));
        append_compaction(&db, &session.id, &first).unwrap();
        let second = sourced_at(&db, &session.id, checkpoint("u2", "u3"));
        append_compaction(&db, &session.id, &second).unwrap();

        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compactions.len(), 2);
        // `compaction` stays the newest one: it is what the runtime reinstalls.
        assert_eq!(
            restored.compaction.as_ref().unwrap().id,
            restored.compactions[1].id
        );

        // Truncating past the second anchor invalidates that record alone.
        // As above, truncate with the served (announce-stamped) rows a real
        // caller would send back, not the unstamped fixture rows.
        replace_messages(&db, &session.id, &restored.messages[..2]).unwrap();
        let after = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            after
                .compactions
                .iter()
                .map(|record| record.through_message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1"]
        );
    }

    #[test]
    fn fork_remaps_each_checkpoint_in_the_chain_on_its_own() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        // Legacy source-less records, raw-filed as an old host left them:
        // the fork remaps each on its own (raw boundary behaviour below),
        // but no copy serves as an active checkpoint in the child.
        for record in [checkpoint("u1", "u1"), checkpoint("u2", "u2")] {
            transcripts::append_compaction(
                db.data_dir(),
                &session.id,
                &session.created_at,
                &record,
            )
            .unwrap();
        }

        let ForkSessionResult::Created(full) =
            fork_session_through(&db, &session.id, None, None).unwrap()
        else {
            panic!("expected fork");
        };
        let raw_full = transcripts::read_compactions(db.data_dir(), &full.summary.id).unwrap();
        assert_eq!(
            raw_full
                .iter()
                .map(|record| record.through_message_id.as_str())
                .collect::<Vec<_>>(),
            vec![full.messages[0].id.as_str(), full.messages[1].id.as_str()],
            "each checkpoint remaps onto the fork's renumbered rows"
        );
        assert!(
            full.compactions.is_empty() && full.compaction.is_none(),
            "source-less fork copies must serve inactive"
        );

        // A fork that cuts the later anchor keeps the earlier raw copy
        // (still served inactive).
        let ForkSessionResult::Created(partial) =
            fork_session_through(&db, &session.id, None, Some("u1")).unwrap()
        else {
            panic!("expected fork");
        };
        let raw_partial =
            transcripts::read_compactions(db.data_dir(), &partial.summary.id).unwrap();
        assert_eq!(raw_partial.len(), 1);
        assert_eq!(raw_partial[0].through_message_id, partial.messages[0].id);
        assert!(partial.compactions.is_empty() && partial.compaction.is_none());
    }

    #[test]
    fn fork_copies_only_a_checkpoint_whose_boundary_is_included() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        // Raw legacy source-less record: fork boundary inclusion is a
        // raw-layer remap question; the copy serves inactive either way.
        let divider = checkpoint("u2", "u2");
        let source_id = divider.id.clone();
        transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &divider)
            .unwrap();

        let ForkSessionResult::Created(before) =
            fork_session_through(&db, &session.id, None, Some("u1")).unwrap()
        else {
            panic!("expected fork");
        };
        assert!(before.compaction.is_none());
        assert_eq!(
            transcripts::read_compactions(db.data_dir(), &before.summary.id)
                .unwrap()
                .len(),
            0,
            "a fork cutting the boundary copies no checkpoint line"
        );

        let ForkSessionResult::Created(including) =
            fork_session_through(&db, &session.id, None, Some("u2")).unwrap()
        else {
            panic!("expected fork");
        };
        let raw = transcripts::read_compactions(db.data_dir(), &including.summary.id).unwrap();
        assert_eq!(raw.len(), 1);
        let copied = &raw[0];
        assert_eq!(
            copied.first_kept_message_id.as_deref(),
            Some(including.messages[1].id.as_str())
        );
        assert_eq!(copied.through_message_id, including.messages[1].id);
        assert_ne!(copied.id, source_id, "the fork mints a fresh checkpoint id");
        assert!(
            including.compaction.is_none() && including.compactions.is_empty(),
            "the remapped source-less copy must serve inactive in the fork"
        );
    }

    #[test]
    fn configure_session_persists_pi_runtime_selection() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
        db.conn()
            .execute(
                "INSERT INTO providers (
                    id, name, vendor_key, type, protocol, enabled, base_url,
                    auth_kind, secret_ref, api_style, default_model_id,
                    created_at, updated_at
                 ) VALUES (
                    'provider-1', 'Provider', 'custom', 'openai_compatible',
                    'openai_compatible', 1, NULL, 'none', NULL,
                    'chat_completions', 'model-1', 1, 1
                 )",
                [],
            )
            .unwrap();

        let configured = configure_session_with_thinking(
            &db,
            &session.id,
            "chat",
            Some("provider-1"),
            Some("model-1"),
            Some("high"),
            None,
        )
        .unwrap()
        .unwrap();

        // The legacy `chat` id normalizes to the builtin default instance.
        assert_eq!(configured.agent_id, BUILTIN_DEFAULT_AGENT_ID);
        assert_eq!(configured.provider_id.as_deref(), Some("provider-1"));
        assert_eq!(configured.model_id.as_deref(), Some("model-1"));
        assert_eq!(configured.thinking_level, "high");
        // Omitting the new field is backwards-compatible and preserves the
        // configured value rather than resetting it to off.
        let preserved = configure_session(&db, &session.id, "chat", None, None)
            .unwrap()
            .unwrap();
        assert_eq!(preserved.thinking_level, "high");
        assert_eq!(preserved.agent_id, BUILTIN_DEFAULT_AGENT_ID);
        // Agent ids are an open set: an unknown id is stored normalized
        // rather than rejected.
        let custom = configure_session(&db, &session.id, "Coach", None, None)
            .unwrap()
            .unwrap();
        assert_eq!(custom.agent_id, "coach");
        assert!(configure_session_with_thinking(
            &db,
            &session.id,
            "chat",
            None,
            None,
            Some("turbo"),
            None,
        )
        .is_err());
        let omitted = configure_session_with_thinking(
            &db,
            &session.id,
            "chat",
            None,
            None,
            Some("omit"),
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(omitted.thinking_level, "omit");
    }

    #[test]
    fn create_session_permission_mode_is_optional_and_validated() {
        let db = test_db();
        let default_session = create_session(&db, None, None, None, None, None).unwrap();
        assert_eq!(default_session.permission_mode, "inherit");

        let worker = create_session_with_options(
            &db,
            SessionCreateOptions {
                title: Some("Worker".into()),
                agent_id: Some("agent".into()),
                thinking_level: Some("high".into()),
                permission_mode: Some("ask".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(worker.permission_mode, "ask");
        assert_eq!(worker.thinking_level, "high");

        assert!(create_session_with_options(
            &db,
            SessionCreateOptions {
                permission_mode: Some("unrestricted".into()),
                ..Default::default()
            },
        )
        .is_err());
    }

    #[test]
    fn rename_session_normalizes_title_without_touching_activity() {
        let db = test_db();
        let session = create_session(&db, Some("Original".into()), None, None, None, None).unwrap();
        let before: i64 = db
            .conn()
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();

        assert!(rename_session(&db, &session.id, "  Renamed task  ").unwrap());
        let renamed = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(renamed.summary.title, "Renamed task");
        let after: i64 = db
            .conn()
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after, before);

        assert!(rename_session(&db, &session.id, &"界".repeat(MAX_SESSION_TITLE_CHARS),).is_ok());
        assert!(rename_session(&db, &session.id, "   ").is_err());
        assert!(
            rename_session(&db, &session.id, &"x".repeat(MAX_SESSION_TITLE_CHARS + 1),).is_err()
        );
        assert!(!rename_session(&db, "missing", "Valid").unwrap());
    }

    #[test]
    fn derived_prompt_title_stays_eligible_for_the_title_plugin() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("user-1", "Fix the login button", "2026-01-01T00:00:01Z"),
            None,
        )
        .unwrap();
        let before: i64 = db
            .conn()
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();

        assert!(derive_session_title(&db, &session.id, "Fix login bug").unwrap());
        let derived = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(derived.summary.title, "Fix login bug");
        let after: i64 = db
            .conn()
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after, before);

        // The derived text is still an automatic title: the plugin reads it as
        // the expected title and may replace it.
        let context = auto_title_context(&db, &session.id).unwrap().unwrap();
        assert_eq!(context.expected_title, "Fix login bug");
        assert_eq!(context.user_prompt, "Fix the login button");
        assert!(
            set_automatic_session_title(&db, &session.id, "Fix login bug", "Login fix").unwrap()
        );
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .summary
                .title,
            "Login fix"
        );
        assert!(auto_title_context(&db, &session.id).unwrap().is_none());
    }

    #[test]
    fn derived_prompt_title_never_overrides_named_sessions() {
        let db = test_db();
        let manual = create_session(&db, None, None, None, None, None).unwrap();
        assert!(rename_session(&db, &manual.id, "Picked by user").unwrap());
        assert!(!derive_session_title(&db, &manual.id, "First prompt").unwrap());
        assert_eq!(
            get_session(&db, &manual.id).unwrap().unwrap().summary.title,
            "Picked by user"
        );

        let generated = create_session(&db, None, None, None, None, None).unwrap();
        assert!(set_automatic_session_title(&db, &generated.id, "New task", "Generated").unwrap());
        assert!(!derive_session_title(&db, &generated.id, "First prompt").unwrap());

        let named =
            create_session(&db, Some("Named up front".into()), None, None, None, None).unwrap();
        assert!(!derive_session_title(&db, &named.id, "First prompt").unwrap());

        let returned = create_session(&db, None, None, None, None, None).unwrap();
        assert!(derive_session_title(&db, &returned.id, "First prompt").unwrap());
        assert!(!derive_session_title(&db, &returned.id, "Second prompt").unwrap());
        assert_eq!(
            get_session(&db, &returned.id)
                .unwrap()
                .unwrap()
                .summary
                .title,
            "First prompt"
        );

        assert!(!derive_session_title(&db, "missing", "First prompt").unwrap());
        assert!(derive_session_title(&db, &returned.id, "  ").is_err());
    }

    #[test]
    fn localized_placeholder_titles_accept_the_first_prompt_fallback() {
        let db = test_db();
        for placeholder in [
            "새 작업",
            "新建任務",
            "Tarefa sem título",
            "Yeni görev",
            "New chat",
        ] {
            let session =
                create_session(&db, Some(placeholder.into()), None, None, None, None).unwrap();
            assert!(
                derive_session_title(&db, &session.id, "Derived label").unwrap(),
                "{placeholder} must accept the first-prompt fallback"
            );
            assert_eq!(
                get_session(&db, &session.id)
                    .unwrap()
                    .unwrap()
                    .summary
                    .title,
                "Derived label"
            );
        }
    }

    #[test]
    fn shipped_locale_placeholders_stay_eligible_through_the_automatic_title_path() {
        let db = test_db();
        let title_source = |id: &str| -> String {
            db.conn()
                .query_row(
                    "SELECT title_source FROM sessions WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .unwrap()
        };

        // Each shipped `chat.untitledTask` label must create an eligible
        // session, accept the deterministic first-prompt fallback, and still
        // accept the fast-model compare-and-set afterwards.
        for placeholder in ["Neue Aufgabe", "Nouvelle tâche", "Nueva tarea"] {
            let session =
                create_session(&db, Some(placeholder.into()), None, None, None, None).unwrap();
            assert_eq!(
                title_source(&session.id),
                TITLE_SOURCE_DEFAULT,
                "{placeholder} must be stored as a default title"
            );
            assert!(
                derive_session_title(&db, &session.id, "First prompt fallback").unwrap(),
                "{placeholder} must accept the first-prompt fallback"
            );
            assert!(
                set_automatic_session_title(
                    &db,
                    &session.id,
                    "First prompt fallback",
                    "Generated label"
                )
                .unwrap(),
                "{placeholder} must accept the generated title"
            );
            assert_eq!(
                get_session(&db, &session.id)
                    .unwrap()
                    .unwrap()
                    .summary
                    .title,
                "Generated label"
            );
            assert_eq!(title_source(&session.id), TITLE_SOURCE_GENERATED);
        }

        // Recognition stays an exact match: a differently-cased title is a
        // user title and keeps every automatic path out.
        let cased =
            create_session(&db, Some("neue aufgabe".into()), None, None, None, None).unwrap();
        assert_eq!(title_source(&cased.id), TITLE_SOURCE_MANUAL);
        assert!(!derive_session_title(&db, &cased.id, "First prompt fallback").unwrap());
        assert!(!set_automatic_session_title(&db, &cased.id, "neue aufgabe", "Generated").unwrap());
        assert_eq!(
            get_session(&db, &cased.id).unwrap().unwrap().summary.title,
            "neue aufgabe"
        );
    }

    #[test]
    fn auto_title_context_is_limited_to_the_first_turn_and_bounded() {
        let db = test_db();
        let session = create_session_with_options(
            &db,
            SessionCreateOptions {
                provider_id: Some("provider".into()),
                model_id: Some("model".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let first_prompt = "p".repeat(1_100);
        append_message(
            &db,
            &session.id,
            &user_msg("user-1", &first_prompt, "2026-01-01T00:00:01Z"),
            None,
        )
        .unwrap();
        let mut first_reply = user_msg("assistant-1", &"r".repeat(600), "2026-01-01T00:00:02Z");
        first_reply.role = "assistant".into();
        append_message(&db, &session.id, &first_reply, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("user-2", "later prompt", "2026-01-01T00:00:03Z"),
            None,
        )
        .unwrap();
        let mut later_reply = user_msg("assistant-2", "later reply", "2026-01-01T00:00:04Z");
        later_reply.role = "assistant".into();
        append_message(&db, &session.id, &later_reply, None).unwrap();

        let context = auto_title_context(&db, &session.id).unwrap().unwrap();
        assert_eq!(context.session_id, session.id);
        assert_eq!(context.expected_title, "New task");
        assert_eq!(context.user_prompt, "p".repeat(1_000));
        assert_eq!(context.assistant_reply, Some("r".repeat(500)));
        assert_eq!(context.model_key.as_deref(), Some("provider/model"));
    }

    #[test]
    fn automatic_title_compare_and_set_respects_manual_and_stale_titles() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        assert!(set_automatic_session_title(&db, &session.id, "New task", "Generated").unwrap());
        assert!(auto_title_context(&db, &session.id).unwrap().is_none());
        assert!(!set_automatic_session_title(&db, &session.id, "New task", "Stale").unwrap());

        let manual = create_session(&db, None, None, None, None, None).unwrap();
        assert!(rename_session(&db, &manual.id, "Picked by user").unwrap());
        assert!(!set_automatic_session_title(&db, &manual.id, "New task", "Generated").unwrap());
        assert_eq!(
            get_session(&db, &manual.id).unwrap().unwrap().summary.title,
            "Picked by user"
        );
    }

    #[test]
    fn create_session_returns_canonical_project_path() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let spelling_with_trailing_slash = format!("{}/", project.display());

        let session = create_session(
            &db,
            None,
            None,
            None,
            None,
            Some(spelling_with_trailing_slash),
        )
        .unwrap();

        let canonical = simple_canonicalize(&project)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        assert_eq!(session.project_path.as_deref(), Some(canonical.as_str()));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .summary
                .project_path
                .as_deref(),
            Some(canonical.as_str())
        );
    }

    #[test]
    fn import_session_is_idempotent_and_preserves_timestamps() {
        let db = test_db();
        let summary = SessionSummary {
            id: "import-claude-code-abc".into(),
            title: "Imported".into(),
            message_count: 1,
            project_path: Some("/tmp/proj".into()),
            model_id: None,
            provider_id: None,
            model_selection_source: None,
            agent_id: "agent".into(),
            mode: "agent".into(),
            thinking_level: "off".into(),
            permission_mode: "inherit".into(),
            // Ownership is derived from `task_runs`, so an import is never one.
            scheduled_run: false,
            worktree: None,
            created_at: "2025-01-01T00:00:00Z".into(),
            updated_at: "2025-01-02T00:00:00Z".into(),
        };
        let messages = vec![user_msg("m1", "hello", "2025-01-01T00:00:01Z")];

        assert!(import_session(&db, &summary, &messages).unwrap());
        // Re-import of the same id is skipped.
        assert!(!import_session(&db, &summary, &messages).unwrap());

        let detail = get_session(&db, &summary.id).unwrap().unwrap();
        // Timestamps are stored as ms and re-emitted as RFC3339: compare instants.
        assert_eq!(
            ts_to_ms(&detail.summary.created_at),
            ts_to_ms("2025-01-01T00:00:00Z")
        );
        assert_eq!(
            ts_to_ms(&detail.summary.updated_at),
            ts_to_ms("2025-01-02T00:00:00Z")
        );
        assert_eq!(detail.summary.project_path.as_deref(), Some("/tmp/proj"));
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "hello");
        let projects = db.list_projects().unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].path, "/tmp/proj");

        let source: Option<String> = db
            .conn()
            .query_row(
                "SELECT source FROM sessions WHERE id = ?1",
                params![summary.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(source.as_deref(), Some("claude-code"));
    }

    #[test]
    fn import_materializes_unique_projects_but_keeps_pathless_sessions_temporary() {
        let db = test_db();
        let base = SessionSummary {
            id: "import-codex-one".into(),
            title: "Imported".into(),
            message_count: 0,
            project_path: Some("/tmp/project/".into()),
            model_id: None,
            provider_id: None,
            model_selection_source: None,
            agent_id: "agent".into(),
            mode: "agent".into(),
            thinking_level: "off".into(),
            permission_mode: "inherit".into(),
            // Ownership is derived from `task_runs`, so an import is never one.
            scheduled_run: false,
            worktree: None,
            created_at: "2025-01-01T00:00:00Z".into(),
            updated_at: "2025-01-01T00:00:00Z".into(),
        };
        assert!(import_session(&db, &base, &[]).unwrap());

        let mut same_project = base.clone();
        same_project.id = "import-codex-two".into();
        same_project.project_path = Some("/tmp/project".into());
        assert!(import_session(&db, &same_project, &[]).unwrap());

        let mut temporary = base.clone();
        temporary.id = "import-codex-temporary".into();
        temporary.project_path = Some("   ".into());
        assert!(import_session(&db, &temporary, &[]).unwrap());

        let projects = db.list_projects().unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].path, "/tmp/project");
        assert_eq!(
            get_session(&db, &temporary.id)
                .unwrap()
                .unwrap()
                .summary
                .project_path,
            None
        );
    }

    #[test]
    fn subagent_attribution_roundtrips() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
        let mut assistant = user_msg("m1", "Found it.", "2025-05-01T00:00:00Z");
        assistant.role = "assistant".into();
        assistant.parent_tool_call_id = Some("task-1".into());
        assistant.agent_name = Some("explorer".into());
        append_message(&db, &session.id, &assistant, None).unwrap();

        let mut tool = user_msg("m2", "ok", "2025-05-01T00:00:01Z");
        tool.role = "tool".into();
        tool.tool_name = Some("Read".into());
        tool.tool_call_id = Some("child-read".into());
        tool.tool_status = Some("success".into());
        tool.parent_tool_call_id = Some("task-1".into());
        tool.agent_name = Some("explorer".into());
        append_message(&db, &session.id, &tool, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        for message in &detail.messages {
            assert_eq!(message.parent_tool_call_id.as_deref(), Some("task-1"));
            assert_eq!(message.agent_name.as_deref(), Some("explorer"));
        }
        // A row without attribution stays unattributed rather than inheriting one.
        append_message(
            &db,
            &session.id,
            &user_msg("m3", "next", "2025-05-01T00:00:02Z"),
            None,
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[2].parent_tool_call_id, None);
        assert_eq!(detail.messages[2].agent_name, None);
    }

    #[test]
    fn append_and_roundtrip_tool_message() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
        assert_eq!(session.message_count, 0);
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "写一个文件", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let tool = UiMessage {
            id: "m2".into(),
            role: "tool".into(),
            content: "ok".into(),
            command: None,
            skill_mentions: None,
            attachments: None,
            voice_origin: None,
            steering: None,
            created_at: "2025-05-01T00:00:02Z".into(),
            thinking: None,
            thinking_signature: None,
            thinking_redacted: None,
            status: Some("complete".into()),
            response_finality: None,
            model_id: None,
            provider_id: None,
            usage: None,
            response_duration_ms: None,
            model_stream_duration_ms: None,
            response_output_tokens: None,
            throughput: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: Some("Write".into()),
            tool_call_id: Some("c1".into()),
            provider_tool_call_id: Some("provider-c1".into()),
            tool_status: Some("success".into()),
            tool_args: Some(json!({ "path": "a.txt" })),
            tool_result: Some(json!({ "ok": true })),
            tool_completed_at: Some("2025-05-01T00:00:03Z".into()),
            tool_duration_ms: Some(1_000),
            is_error: None,
            parent_tool_call_id: None,
            nested_parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            model_system: None,
            session_message: None,
            announce_order: None,
            context_anchor: None,
            canonical_coord: None,
            canonical_position: None,
            child_payload_summary: None,
            child_run_facts: None,
            chain_description: None,
        };
        append_message(&db, &session.id, &tool, None).unwrap();
        // Host recovery may replay the Electron persistence outbox; a message
        // id must make that replay a no-op.
        append_message(&db, &session.id, &tool, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.summary.message_count, 2);
        let m2 = &detail.messages[1];
        assert_eq!(m2.role, "tool");
        assert_eq!(m2.tool_name.as_deref(), Some("Write"));
        assert_eq!(m2.tool_call_id.as_deref(), Some("c1"));
        assert_eq!(m2.provider_tool_call_id.as_deref(), Some("provider-c1"));
        assert_eq!(m2.tool_status.as_deref(), Some("success"));
        assert_eq!(m2.tool_args, Some(json!({ "path": "a.txt" })));
        assert_eq!(m2.tool_result, Some(json!({ "ok": true })));
        assert_eq!(
            m2.tool_completed_at.as_deref(),
            Some("2025-05-01T00:00:03Z")
        );
        assert_eq!(m2.tool_duration_ms, Some(1_000));
        assert_eq!(m2.content, "ok");
        assert_eq!(m2.status.as_deref(), Some("complete"));

        let mut review_tool = tool.clone();
        review_tool.tool_result = Some(json!({
            "ok": true,
            "details": {
                "root": "workspace",
                "review": {
                    "snapshotId": "snapshot-1",
                    "state": "active"
                }
            }
        }));
        replace_messages(
            &db,
            &session.id,
            &[
                user_msg("m1", "写一个文件", "2025-05-01T00:00:00Z"),
                review_tool,
            ],
        )
        .unwrap();
        assert!(
            update_tool_review_state(&db, &session.id, "m2", "snapshot-1", "rolledBack",).unwrap()
        );
        let updated = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(updated.summary.message_count, 2);
        assert_eq!(
            updated.messages[1].tool_result,
            Some(json!({
                "ok": true,
                "details": {
                    "root": "workspace",
                    "review": {
                        "snapshotId": "snapshot-1",
                        "state": "rolledBack"
                    }
                }
            }))
        );

        // seq allocation is monotonic per session.
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 2);
    }

    /// A runtime-supplied provider tool call id is internal transcript
    /// metadata: it round-trips through the file line's `meta` (never the
    /// visible content or the canonical blocks), survives a reopen, and
    /// stays absent on rows written without it.
    #[test]
    fn provider_tool_call_id_roundtrips_through_transcript_meta() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut tool = user_msg("provider-tool", "result text", "2025-05-01T00:00:02Z");
        tool.role = "tool".into();
        tool.tool_name = Some("Write".into());
        tool.tool_call_id = Some("local-call".into());
        tool.provider_tool_call_id = Some("provider-call-1".into());
        tool.tool_args = Some(json!({ "path": "a.txt" }));
        tool.tool_result = Some(json!({ "ok": true }));

        let (record, text) = ui_to_record(&tool);
        assert_eq!(text, None);
        assert_eq!(
            record.meta.as_ref().unwrap()["providerToolCallId"],
            json!("provider-call-1")
        );
        let blocks = serde_json::to_string(&record.blocks).unwrap();
        assert!(!blocks.contains("provider-call-1"));
        assert!(!blocks.contains("providerToolCallId"));

        append_message(&db, &session.id, &tool, None).unwrap();
        let read = |db: &Database| {
            let detail = get_session(db, &session.id).unwrap().unwrap();
            detail.messages[0].clone()
        };
        let live = read(&db);
        assert_eq!(
            live.provider_tool_call_id.as_deref(),
            Some("provider-call-1")
        );
        assert_eq!(live.tool_call_id.as_deref(), Some("local-call"));
        assert_eq!(live.content, "result text");

        // Reopening the same data dir reads the persisted JSONL line back.
        // `reopen` closes the connection in place so the owning TestDb
        // keeps the directory alive for the rest of the test.
        let mut db = db;
        let reopened = db.reopen();
        let restored = read(reopened);
        assert_eq!(
            restored.provider_tool_call_id.as_deref(),
            Some("provider-call-1")
        );
        assert_eq!(restored.content, "result text");

        // Legacy rows written without the field read back as absent, and
        // the served wire shape omits the key entirely.
        let legacy: UiMessage = serde_json::from_value(json!({
            "id": "legacy-tool",
            "role": "tool",
            "content": "old",
            "createdAt": "2025-05-01T00:00:02Z",
            "toolName": "Write",
            "toolCallId": "local-call",
        }))
        .unwrap();
        assert_eq!(legacy.provider_tool_call_id, None);
        let (legacy_record, _) = ui_to_record(&legacy);
        assert!(legacy_record
            .meta
            .as_ref()
            .is_none_or(|meta| meta.get("providerToolCallId").is_none()));
        let restored_legacy = record_to_ui(legacy_record);
        assert_eq!(restored_legacy.provider_tool_call_id, None);
        let served = serde_json::to_value(&restored_legacy).unwrap();
        assert!(served.get("providerToolCallId").is_none());
    }

    #[test]
    fn delegation_settlement_updates_only_its_running_snapshot() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let mut task = user_msg("task-shared-id", "partial", "2026-10-05T00:00:00Z");
        task.role = "tool".into();
        task.tool_name = Some("Task".into());
        task.tool_call_id = Some(task.id.clone());
        task.tool_args = Some(json!({"agent": "explorer"}));
        task.tool_result =
            Some(json!({"details": {"delegationId": "delegate-A", "status": "running"}}));
        append_message(&db, &first.id, &task, None).unwrap();
        append_message(&db, &second.id, &task, None).unwrap();
        let mut stopped = task.clone();
        stopped.tool_result =
            Some(json!({"details": {"delegationId": "delegate-A", "status": "stopped"}}));
        stopped.tool_args = Some(json!({"agent": "changed"}));
        append_message(&db, &second.id, &stopped, None).unwrap();
        // Late replay cannot reopen a settled delegation, including namespaced IDs.
        append_message(&db, &second.id, &task, None).unwrap();
        let read = |id: &str| get_session(&db, id).unwrap().unwrap().messages;
        assert_eq!(read(&second.id).len(), 1);
        assert_eq!(read(&second.id)[0].tool_result, stopped.tool_result);
        assert_eq!(read(&second.id)[0].tool_args, task.tool_args);
        assert_eq!(read(&first.id)[0].tool_result, task.tool_result);
        let mut foreign = stopped.clone();
        foreign.tool_result =
            Some(json!({"details": {"delegationId": "different", "status": "stopped"}}));
        append_message(&db, &first.id, &foreign, None).unwrap();
        assert_eq!(read(&first.id)[0].tool_result, task.tool_result);
        append_message(&db, &first.id, &stopped, None).unwrap();
        append_message(&db, &first.id, &task, None).unwrap();
        assert_eq!(read(&first.id)[0].tool_result, stopped.tool_result);
    }

    /// A running delegate's durable `Task` row carries the live metrics the
    /// runtime re-snapshots once per child turn. The renderer's live/durable
    /// merge prefers the durable row of a completed tool call, so a session
    /// switch that reads the transcript back would otherwise restore the launch
    /// zeros even when the live cache already holds newer progress.
    #[test]
    fn running_delegation_progress_updates_the_durable_task_row() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let task_row = |status: &str, turns: i64, tool_calls: i64, context_tokens: i64| {
            let mut row = user_msg(
                "task-live",
                "Delegation delegate-live started.",
                "2026-10-05T00:00:00Z",
            );
            row.role = "tool".into();
            row.tool_name = Some("Task".into());
            row.tool_call_id = Some("call-live".into());
            row.tool_status = Some("success".into());
            row.status = Some("complete".into());
            row.tool_args = Some(json!({ "agent": "explorer" }));
            row.tool_result = Some(json!({
                "content": [{ "type": "text", "text": format!("Delegation delegate-live: {status}.") }],
                "details": {
                    "delegationId": "delegate-live",
                    "agent": "explorer",
                    "modelId": "model-live",
                    "thinkingLevel": "medium",
                    "status": status,
                    "startedAt": 1_700_000_000_000i64,
                    "turns": turns,
                    "toolCalls": tool_calls,
                    "contextTokens": context_tokens,
                    "usage": { "inputTokens": 900, "outputTokens": 90, "totalTokens": 990 }
                }
            }));
            row
        };
        let read = || get_session(&db, &session.id).unwrap().unwrap().messages;
        append_message(&db, &session.id, &task_row("running", 0, 0, 0), None).unwrap();
        let launch = read();
        assert_eq!(launch.len(), 1);
        assert_eq!(
            launch[0].tool_result.as_ref().unwrap()["details"]["turns"],
            json!(0)
        );

        // One child assistant `message_end` persists the same Task id again with
        // live metrics; only the delegation summary may change.
        append_message(&db, &session.id, &task_row("running", 2, 3, 12_345), None).unwrap();
        let progress = read();
        assert_eq!(progress.len(), 1);
        let details = &progress[0].tool_result.as_ref().unwrap()["details"];
        assert_eq!(details["status"], json!("running"));
        assert_eq!(details["turns"], json!(2));
        assert_eq!(details["toolCalls"], json!(3));
        assert_eq!(details["contextTokens"], json!(12_345));
        assert_eq!(details["usage"]["totalTokens"], json!(990));
        // The call's own identity and timing still belong to the launch row.
        assert_eq!(progress[0].tool_args, launch[0].tool_args);
        assert_eq!(progress[0].tool_call_id.as_deref(), Some("call-live"));
        assert_eq!(progress[0].tool_status.as_deref(), Some("success"));
        assert_eq!(progress[0].created_at, launch[0].created_at);

        // A later child turn replaces the earlier progress instead of stacking.
        append_message(&db, &session.id, &task_row("running", 5, 7, 20_000), None).unwrap();
        let later = read();
        assert_eq!(later.len(), 1);
        assert_eq!(
            later[0].tool_result.as_ref().unwrap()["details"]["turns"],
            json!(5)
        );
        assert_eq!(
            later[0].tool_result.as_ref().unwrap()["details"]["toolCalls"],
            json!(7)
        );

        // Another call's or another delegation's progress never touches the row.
        let mut other_delegation = task_row("running", 90, 90, 90_000);
        other_delegation.tool_result.as_mut().unwrap()["details"]["delegationId"] =
            json!("delegate-other");
        append_message(&db, &session.id, &other_delegation, None).unwrap();
        let mut other_call = task_row("running", 91, 91, 91_000);
        other_call.tool_call_id = Some("call-other".into());
        append_message(&db, &session.id, &other_call, None).unwrap();
        let unchanged = read();
        assert_eq!(unchanged.len(), 1);
        assert_eq!(unchanged[0].tool_result, later[0].tool_result);

        // Settlement still replaces the running summary, and a late running
        // snapshot cannot reopen or regress it.
        append_message(&db, &session.id, &task_row("completed", 5, 7, 20_000), None).unwrap();
        let settled = read();
        assert_eq!(
            settled[0].tool_result.as_ref().unwrap()["details"]["status"],
            json!("completed")
        );
        append_message(&db, &session.id, &task_row("running", 6, 8, 21_000), None).unwrap();
        let still_settled = read();
        assert_eq!(still_settled.len(), 1);
        assert_eq!(
            still_settled[0].tool_result.as_ref().unwrap()["details"]["status"],
            json!("completed")
        );
        assert_eq!(
            still_settled[0].tool_result.as_ref().unwrap()["details"]["turns"],
            json!(5)
        );
    }

    /// An acknowledged handoff checkpoint is never erased by a snapshot that was
    /// queued before it. The runtime appends the boundary directly once the
    /// delegate's context was installed; a progress snapshot already in the
    /// renderer's outbox can arrive afterwards — including after a window close
    /// that drains the outbox on the next boot — and must not replace the whole
    /// result with a copy that never knew the boundary.
    #[test]
    fn delegation_handoff_checkpoint_survives_a_stale_snapshot() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let task_row = |status: &str, turns: i64, checkpoint: Option<Value>| {
            let mut row = user_msg(
                "task-checkpoint",
                "Delegation delegate-checkpoint started.",
                "2026-10-05T00:00:00Z",
            );
            row.role = "tool".into();
            row.tool_name = Some("Task".into());
            row.tool_call_id = Some("call-checkpoint".into());
            row.status = Some("complete".into());
            row.tool_args = Some(json!({ "agent": "explorer" }));
            let mut details = json!({
                "delegationId": "delegate-checkpoint",
                "agent": "explorer",
                "status": status,
                "turns": turns,
            });
            if let Some(checkpoint) = checkpoint {
                details["handoffCheckpoint"] = checkpoint;
            }
            row.tool_result = Some(json!({ "details": details }));
            row
        };
        let checkpoint = |generation: i64| {
            json!({
                "version": 1,
                "delegateSessionId": "chain-1",
                "delegationId": "delegate-checkpoint",
                "sourceToolCallId": "call-checkpoint",
                "agentName": "explorer",
                "generation": generation,
                "throughRowId": format!("row-{generation}"),
                "summary": format!("[Delegated-task handoff {generation}]"),
                "originalTask": "Map the parser.",
                "directives": [{ "rowId": "direction-1", "text": "Keep going." }],
                "installedAt": "2026-10-05T00:00:01Z"
            })
        };
        let read = || get_session(&db, &session.id).unwrap().unwrap().messages;
        // Launch, then a progress snapshot that was already queued.
        append_message(&db, &session.id, &task_row("running", 0, None), None).unwrap();
        append_message(&db, &session.id, &task_row("running", 2, None), None).unwrap();
        // The runtime's direct checkpoint append is acknowledged.
        append_message(
            &db,
            &session.id,
            &task_row("running", 2, Some(checkpoint(1))),
            None,
        )
        .unwrap();
        let acknowledged = read();
        assert_eq!(
            acknowledged[0].tool_result.as_ref().unwrap()["details"]["handoffCheckpoint"]
                ["generation"],
            json!(1)
        );
        // The older queued snapshot arrives later and cannot erase it.
        append_message(&db, &session.id, &task_row("running", 1, None), None).unwrap();
        let after_stale = read();
        assert_eq!(
            after_stale[0].tool_result.as_ref().unwrap()["details"]["handoffCheckpoint"]
                ["generation"],
            json!(1)
        );
        // A newer install still replaces the boundary.
        append_message(
            &db,
            &session.id,
            &task_row("running", 3, Some(checkpoint(2))),
            None,
        )
        .unwrap();
        assert_eq!(
            read()[0].tool_result.as_ref().unwrap()["details"]["handoffCheckpoint"]["generation"],
            json!(2)
        );
        // Settlement is accepted, keeps the newest boundary, and a replayed
        // running launch row cannot reopen it.
        append_message(
            &db,
            &session.id,
            &task_row("completed", 3, Some(checkpoint(2))),
            None,
        )
        .unwrap();
        append_message(&db, &session.id, &task_row("running", 0, None), None).unwrap();
        let settled = read();
        assert_eq!(
            settled[0].tool_result.as_ref().unwrap()["details"]["status"],
            json!("completed")
        );
        assert_eq!(
            settled[0].tool_result.as_ref().unwrap()["details"]["handoffCheckpoint"]["generation"],
            json!(2)
        );
    }

    /// A long-running Task row sits far from the transcript tail once the
    /// session moves on. The first progress snapshot proves its last
    /// physical line with the ordinary backwards window scan; later
    /// progress and settlement must read that one line directly instead of
    /// re-walking the distance from the tail on every child turn. The
    /// proof is the decoded-line count, not wall-clock time: the first
    /// call parses on the order of the whole transcript, a proven repeat
    /// parses exactly the proven line. Any append (or compaction append)
    /// extends the layout and drops every proof: the first progress
    /// after it re-proves by scan, the next is direct again. A duplicate physical
    /// line for the same id is the boundary that must invalidate the
    /// proof: the next call falls back to the scan (finding the new last
    /// copy), and the call after that is direct again.
    #[test]
    fn repeated_delegation_progress_reads_the_proven_task_line_directly() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let task_row = |status: &str, turns: i64| {
            let mut row = user_msg(
                "task-proven",
                "Delegation delegate-proven started.",
                "2026-10-05T00:00:00Z",
            );
            row.role = "tool".into();
            row.tool_name = Some("Task".into());
            row.tool_call_id = Some("call-proven".into());
            row.tool_status = Some("success".into());
            row.status = Some("complete".into());
            row.tool_args = Some(json!({ "agent": "explorer" }));
            row.tool_result = Some(json!({
                "content": [{ "type": "text", "text": format!("Delegation delegate-proven: {status}.") }],
                "details": {
                    "delegationId": "delegate-proven",
                    "agent": "explorer",
                    "status": status,
                    "startedAt": 1_700_000_000_000i64,
                    "turns": turns,
                }
            }));
            row
        };
        let filler = |db: &Database, count: usize, namespace: &str| {
            for index in 0..count {
                append_message(
                    db,
                    &session.id,
                    &user_msg(
                        &format!("{namespace}-{index:04}"),
                        "filler",
                        "2026-10-05T00:00:01Z",
                    ),
                    None,
                )
                .unwrap();
            }
        };
        let proven_row = || {
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .into_iter()
                .find(|message| message.id == "task-proven")
                .expect("the Task row stays readable")
        };
        let details = |row: &UiMessage| row.tool_result.as_ref().unwrap()["details"].clone();

        append_message(&db, &session.id, &task_row("running", 0), None).unwrap();
        filler(&db, 600, "filler-a");

        // First progress: the ordinary scan proves the line, so the parse
        // count is on the order of the distance from the tail.
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 1), None).unwrap();
        let first_scan = transcripts::read_stats::lines_parsed();
        assert!(
            first_scan >= 600,
            "first progress should scan from the tail, parsed {first_scan} lines"
        );
        assert_eq!(details(&proven_row())["turns"], json!(1));

        // Repeat progress: one direct line read, independent of distance.
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 2), None).unwrap();
        assert_eq!(
            transcripts::read_stats::lines_parsed(),
            1,
            "repeat progress must read only the proven Task line"
        );
        assert_eq!(details(&proven_row())["turns"], json!(2));

        // Unrelated appends and a compaction checkpoint extend the
        // layout, so the proof is dropped with the extension: the first
        // progress after them re-proves by a full scan, and only the
        // following one is direct again.
        filler(&db, 200, "filler-b");
        transcripts::append_compaction(
            db.data_dir(),
            &session.id,
            &session.created_at,
            &CompactionRecord {
                id: "compaction-proven".into(),
                summary: "summary".into(),
                first_kept_message_id: None,
                through_message_id: "filler-b-0199".into(),
                through_coord: None,
                through_position: None,
                logical_through_message_id: None,
                logical_through_coord: None,
                logical_through_position: None,
                tokens_before: 1,
                usage: None,
                retained_tail: None,
                source: None,
                details: None,
                provider_id: None,
                model_id: None,
                created_at: "2026-10-05T00:00:02Z".into(),
            },
        )
        .unwrap();
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 3), None).unwrap();
        let after_append = transcripts::read_stats::lines_parsed();
        assert!(
            after_append > 64,
            "first progress after an append must re-prove by scan, parsed {after_append} lines"
        );
        assert_eq!(details(&proven_row())["turns"], json!(3));
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 4), None).unwrap();
        assert_eq!(
            transcripts::read_stats::lines_parsed(),
            1,
            "progress after the re-proof must be a direct read"
        );
        assert_eq!(details(&proven_row())["turns"], json!(4));

        // A duplicate physical line for the same id becomes the last copy.
        // The proof must not serve the older copy: the next call scans
        // (bounded by the first reverse window, where the duplicate sits)
        // and accepts against the duplicate as its base row.
        let mut duplicate = task_row("running", 99);
        duplicate.tool_args = Some(json!({ "agent": "duplicate-agent" }));
        let (duplicate_record, _) = ui_to_record(&duplicate);
        transcripts::append_message(
            db.data_dir(),
            &session.id,
            &session.created_at,
            &duplicate_record,
        )
        .unwrap();
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 5), None).unwrap();
        let after_duplicate = transcripts::read_stats::lines_parsed();
        assert!(
            (1..=64).contains(&after_duplicate),
            "duplicate must fall back to one reverse window, parsed {after_duplicate} lines"
        );
        // The scan found the duplicate last copy; the live overlay then
        // supersedes it exactly as the unproven scan path behaves, so the
        // accepted turns are the incoming ones either way. What proves
        // the fallback happened is the parse count above, plus the
        // foreign-call duplicate below, where the overlay cannot mask
        // which physical copy served as the base row.
        assert_eq!(details(&proven_row())["turns"], json!(5));

        // The scan re-proved the new last line, so progress is direct again,
        // settlement goes through the same direct read and original accept,
        // and a late running snapshot still cannot reopen the delegation.
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 6), None).unwrap();
        assert_eq!(transcripts::read_stats::lines_parsed(), 1);
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("completed", 7), None).unwrap();
        assert_eq!(transcripts::read_stats::lines_parsed(), 1);
        assert_eq!(details(&proven_row())["status"], json!("completed"));
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 8), None).unwrap();
        assert_eq!(transcripts::read_stats::lines_parsed(), 1);
        let settled = proven_row();
        assert_eq!(details(&settled)["status"], json!("completed"));
        assert_eq!(details(&settled)["turns"], json!(7));

        // A duplicate last copy naming a different Task call: serving the
        // stale proven copy would accept the incoming snapshot against
        // the original call; serving the scan's last copy rejects it in
        // `accept` (call identity mismatch) and leaves the duplicate's
        // own content visible. The next call direct-reads the duplicate
        // and rejects the same way.
        let mut foreign = task_row("running", 99);
        foreign.tool_call_id = Some("call-other".into());
        foreign.tool_args = Some(json!({ "agent": "duplicate-agent" }));
        let (foreign_record, _) = ui_to_record(&foreign);
        transcripts::append_message(
            db.data_dir(),
            &session.id,
            &session.created_at,
            &foreign_record,
        )
        .unwrap();
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 9), None).unwrap();
        let after_foreign = transcripts::read_stats::lines_parsed();
        assert!(
            (1..=64).contains(&after_foreign),
            "foreign duplicate must fall back to one reverse window, parsed {after_foreign} lines"
        );
        assert_eq!(details(&proven_row())["turns"], json!(99));
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 10), None).unwrap();
        assert_eq!(transcripts::read_stats::lines_parsed(), 1);
        assert_eq!(details(&proven_row())["turns"], json!(99));

        // Wrong-line recovery: tamper the proven (last-copy) line's id in
        // place, same file and same length, so the cached layout still
        // resolves but the line no longer carries the requested id. The
        // direct read must drop the proof and fall back to the scan,
        // which finds the previous copy; its settled overlay then makes
        // `accept` reject the progress exactly as the plain scan would.
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let mut raw = std::fs::read_to_string(&path).unwrap();
        let needle = "\"id\":\"task-proven\"";
        let at = raw.rfind(needle).expect("a task-proven line exists");
        raw.replace_range(at..at + needle.len(), "\"id\":\"task-provfn\"");
        std::fs::write(&path, raw).unwrap();
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 11), None).unwrap();
        let after_tamper = transcripts::read_stats::lines_parsed();
        // One wasted direct read plus the 64-line first reverse window.
        assert!(
            (2..=65).contains(&after_tamper),
            "wrong proven line must fall back to the scan, parsed {after_tamper} lines"
        );
        let settled = proven_row();
        assert_eq!(details(&settled)["status"], json!("completed"));
        assert_eq!(details(&settled)["turns"], json!(7));

        // Rewrite invalidation: `update_message` splices every copy of the
        // row and invalidates the layout cache (the same funnel branch
        // rewrites take), so no proof survives it. The next progress
        // pays the full scan again, accepts against the rewritten row,
        // and the following one is direct once more.
        let mut rewritten = task_row("running", 50);
        rewritten.tool_args = Some(json!({ "agent": "rewritten-agent" }));
        let (rewritten_record, _) = ui_to_record(&rewritten);
        assert!(
            transcripts::update_message(db.data_dir(), &session.id, &rewritten_record).unwrap()
        );
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 12), None).unwrap();
        let after_rewrite = transcripts::read_stats::lines_parsed();
        // The rewritten last copy sits inside the first reverse window,
        // so a rescan parses exactly that window; a surviving stale proof
        // would have direct-read the rewritten line in one parse.
        assert_eq!(
            after_rewrite, 64,
            "rewrite must drop the proof and rescan one window"
        );
        let row = proven_row();
        assert_eq!(details(&row)["turns"], json!(12));
        assert_eq!(row.tool_args, Some(json!({ "agent": "rewritten-agent" })));
        transcripts::read_stats::reset();
        append_message(&db, &session.id, &task_row("running", 13), None).unwrap();
        assert_eq!(transcripts::read_stats::lines_parsed(), 1);
        assert_eq!(details(&proven_row())["turns"], json!(13));
    }

    #[test]
    fn append_message_remaps_ids_owned_by_another_session() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "first", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        append_message(&db, &second.id, &colliding, None).unwrap();

        let first_detail = get_session(&db, &first.id).unwrap().unwrap();
        let second_detail = get_session(&db, &second.id).unwrap().unwrap();
        assert_eq!(first_detail.messages[0].id, "call_421522");
        assert_eq!(
            second_detail.messages[0].id,
            format!("{}:call_421522", second.id)
        );
        assert_eq!(second_detail.messages[0].content, "first");

        append_message(&db, &second.id, &colliding, None).unwrap();
        assert_eq!(
            get_session(&db, &second.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &second.id)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn append_message_does_not_duplicate_a_unique_failed_jsonl_leftover() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "leftover", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        let (record, _) = ui_to_record(&colliding);
        transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record)
            .unwrap();
        append_message(&db, &second.id, &colliding, None).unwrap();
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &second.id)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            get_session(&db, &second.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn restore_orphaned_session_remaps_ids_owned_by_another_session() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "orphan", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        let (record, _) = ui_to_record(&colliding);
        transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record)
            .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![second.id])
            .unwrap();
        assert!(restore_orphaned_session(&db, &second.id).unwrap());
        let restored = get_session(&db, &second.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 1);
        assert_eq!(
            restored.messages[0].id,
            format!("{}:call_421522", second.id)
        );
        assert_eq!(
            get_session(&db, &first.id).unwrap().unwrap().messages[0].id,
            "call_421522"
        );
    }

    #[test]
    fn user_attachments_roundtrip_as_canonical_blocks() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut user = user_msg("image-1", "这是什么", "2025-05-01T00:00:00Z");
        user.attachments = Some(vec![MessageAttachment {
            kind: "image".into(),
            name: "image.png".into(),
            reference: "attachments/abc123".into(),
            mime_type: Some("image/png".into()),
            size: Some(42),
            text: None,
            inline_path: Some("@/scratch/pasted/image.png".into()),
        }]);

        append_message(&db, &session.id, &user, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[0].attachments, user.attachments);
        assert_eq!(detail.messages[0].content, "这是什么");

        let record = transcripts::read_transcript(db.data_dir(), &session.id)
            .unwrap()
            .into_iter()
            .find(|record| record.id == user.id)
            .expect("attachment message record");
        let blocks = record.blocks;
        assert_eq!(blocks[1]["type"], "attachment");
        assert_eq!(blocks[1]["ref"], "attachments/abc123");
        assert_eq!(blocks[1]["inlinePath"], "@/scratch/pasted/image.png");
        assert!(blocks[1].get("data").is_none());
    }

    #[test]
    fn a_window_over_a_duplicated_id_stays_complete_and_reaches_the_head() {
        // Physical lines can exceed distinct messages: a retried append leaves
        // one id on two lines and reads dedupe keep-last. A window is therefore
        // allowed to return fewer messages than its limit, and what matters is
        // that paging still covers every message exactly once.
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..4 {
            append_message(
                &db,
                &session.id,
                &user_msg(
                    &format!("m{index}"),
                    &format!("body {index}"),
                    "2025-05-01T00:00:00Z",
                ),
                None,
            )
            .unwrap();
        }
        // Duplicate an *older* line so the duplicate pair straddles a page edge.
        let (record, _) = ui_to_record(&user_msg("m1", "body 1 retried", "2025-05-01T00:00:01Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
            .unwrap();

        let mut collected: Vec<String> = Vec::new();
        let mut before: Option<i64> = None;
        loop {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    message_around: None,
                    message_before: before,
                    message_limit: Some(2),
                    content_limit: None,
                    announce_order: false,
                    project_child_facts: false,
                    delegation_runs: false,
                },
            )
            .unwrap()
            .unwrap();
            let mut ids: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
            ids.append(&mut collected);
            collected = ids;
            let start = page.message_start.unwrap();
            if start == 0 || page.has_more_before != Some(true) {
                break;
            }
            before = Some(start);
        }
        // Every message stays reachable by paging, which is the guarantee that
        // matters: the pre-change clamp against `last_seq` dropped the newest
        // ones entirely.
        for id in ["m0", "m1", "m2", "m3"] {
            assert!(
                collected.iter().any(|seen| seen == id),
                "missing {id} in {collected:?}"
            );
        }
        // The retried line is physically last, so it is the newest line the tail
        // window returns; the keep-last content wins and the renderer merges the
        // two sightings of that id. A page is always internally deduplicated.
        let newest = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(2),
                content_limit: None,
                announce_order: false,
                project_child_facts: false,
                delegation_runs: false,
            },
        )
        .unwrap()
        .unwrap();
        let newest_ids: Vec<&str> = newest.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(newest_ids, ["m3", "m1"]);
        assert_eq!(newest.messages[1].content, "body 1 retried");
        // An uncapped read still collapses the pair to one message.
        let whole = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(whole.messages.len(), 4);
    }

    #[test]
    fn bounded_reads_use_physical_line_positions_not_the_dedup_counter() {
        // A retried append leaves the same message id on two file lines. The
        // index counter (`last_seq`) counts it once, so a window clamped
        // against that counter cut one line short and hid the newest message.
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..4 {
            append_message(
                &db,
                &session.id,
                &user_msg(
                    &format!("m{index}"),
                    &format!("body {index}"),
                    "2025-05-01T00:00:00Z",
                ),
                None,
            )
            .unwrap();
        }
        // Append one line straight to the file, as a crash between the durable
        // file append and its index commit does. `last_seq` stays at 4 while the
        // file holds 5 message lines, and it never catches up.
        let (record, _) = ui_to_record(&user_msg("m4", "newest", "2025-05-01T00:00:04Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
            .unwrap();
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 4);

        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(2),
                content_limit: None,
                announce_order: false,
                project_child_facts: false,
                delegation_runs: false,
            },
        )
        .unwrap()
        .unwrap();
        // Clamping the window to `last_seq` used to cut the newest line off the
        // tail, so the message existed on disk but never reached the renderer.
        let ids: Vec<&str> = page.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m3", "m4"]);
        assert_eq!(page.has_more_before, Some(true));

        // Paging backwards from the reported start reaches the true head
        // without skipping a message.
        let mut seen: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
        let mut start = page.message_start.unwrap();
        while start > 0 {
            let older = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    message_around: None,
                    message_before: Some(start),
                    message_limit: Some(2),
                    content_limit: None,
                    announce_order: false,
                    project_child_facts: false,
                    delegation_runs: false,
                },
            )
            .unwrap()
            .unwrap();
            let mut ids: Vec<String> = older.messages.iter().map(|m| m.id.clone()).collect();
            ids.append(&mut seen);
            seen = ids;
            start = older.message_start.unwrap();
        }
        assert_eq!(seen, ["m0", "m1", "m2", "m3", "m4"]);
    }

    #[test]
    fn a_replaced_message_keeps_its_position_for_an_around_window() {
        // A branch stamp and a terminal steering snapshot both rewrite one
        // existing message through `transcripts::update_message`. That call
        // splices the line where it stands. Writing the replacement at the end
        // of the file instead would still resolve the *content* — reads dedupe
        // keep-last — but it would move the line, and an `around` window is
        // centred on a physical position, so a search jump to an updated message
        // would open on the tail of the session. This pins the geometry, not
        // just the text.
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..12 {
            append_message(
                &db,
                &session.id,
                &user_msg(
                    &format!("m{index}"),
                    &format!("body {index}"),
                    "2025-05-01T00:00:00Z",
                ),
                None,
            )
            .unwrap();
        }
        let replaced = user_msg("m5", "body 5 newest snapshot", "2025-05-01T00:00:00Z");
        let (record, _) = ui_to_record(&replaced);
        assert!(transcripts::update_message(db.data_dir(), &session.id, &record).unwrap());

        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: Some("m5".to_string()),
                message_before: None,
                message_limit: Some(4),
                content_limit: None,
                announce_order: false,
                project_child_facts: false,
                delegation_runs: false,
            },
        )
        .unwrap()
        .unwrap();
        let ids: Vec<&str> = page.messages.iter().map(|m| m.id.as_str()).collect();
        assert!(
            ids.contains(&"m5"),
            "the anchor must be inside its own window: {ids:?}"
        );
        // Numeric, not lexicographic: "m10" < "m5" as strings, which would let
        // a tail-window regression through.
        let index_of = |id: &str| id.strip_prefix('m').and_then(|n| n.parse::<usize>().ok());
        assert!(
            ids.iter().any(|id| index_of(id).is_some_and(|n| n < 5)),
            "messages before the anchor must stay reachable: {ids:?}"
        );
        assert!(
            ids.iter().any(|id| index_of(id).is_some_and(|n| n > 5)),
            "messages after the anchor must stay reachable: {ids:?}"
        );
        assert_eq!(
            page.has_more_after,
            Some(true),
            "an anchor in the middle of the history is not the end of the session"
        );
        assert_eq!(
            page.messages
                .iter()
                .find(|message| message.id == "m5")
                .unwrap()
                .content,
            "body 5 newest snapshot"
        );
    }

    #[test]
    fn bounded_session_reads_page_history_and_cap_display_content() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "old", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m2", &"x".repeat(80_000), "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();

        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(1),
                content_limit: Some(128),
                announce_order: false,
                project_child_facts: false,
                delegation_runs: false,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.message_start, Some(1));
        assert_eq!(page.has_more_before, Some(true));
        assert_eq!(page.messages.len(), 1);
        assert!(page.messages[0].content.len() < 256);
        assert!(page.messages[0].content.contains("truncated for display"));

        let full = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(full.messages[1].content.len(), 80_000);
    }

    #[test]
    fn nested_lineage_roundtrips_independently_of_legacy_task_parent() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, task, nested) in [
            ("legacy", Some("task-1"), None),
            ("nested-root", None, Some("code-root")),
            ("nested-delegate", Some("task-1"), Some("code-child")),
        ] {
            let mut message = user_msg(id, "result", "2026-09-30T00:00:00Z");
            message.role = "assistant".into();
            message.parent_tool_call_id = task.map(str::to_owned);
            message.nested_parent_tool_call_id = nested.map(str::to_owned);
            append_message(&db, &session.id, &message, None).unwrap();
        }
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[0].parent_tool_call_id.as_deref(),
            Some("task-1")
        );
        assert_eq!(detail.messages[0].nested_parent_tool_call_id, None);
        assert_eq!(detail.messages[1].parent_tool_call_id, None);
        assert_eq!(
            detail.messages[1].nested_parent_tool_call_id.as_deref(),
            Some("code-root")
        );
        assert_eq!(
            detail.messages[2].parent_tool_call_id.as_deref(),
            Some("task-1")
        );
        assert_eq!(
            detail.messages[2].nested_parent_tool_call_id.as_deref(),
            Some("code-child")
        );
    }

    #[test]
    fn usage_accounting_roundtrips_without_rewriting_legacy_tokens() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let fixtures = [
            json!({"inputTokens": 12, "outputTokens": 3, "totalTokens": 15}),
            json!({
                "inputTokens": 12, "outputTokens": 3, "totalTokens": 15,
                "operationId": "request-1", "usageOrigin": "pi",
                "providerId": "physical-account", "modelId": "physical-model",
                "costStatus": "reported", "aggregation": "operation",
                "cost": {"input": 0.12, "output": 0.03, "cacheRead": 0, "cacheWrite": 0, "total": 0.15}
            }),
            json!({
                "inputTokens": 12, "outputTokens": 3, "totalTokens": 15,
                "costStatus": "unknown", "aggregation": "aggregate",
                "operations": [
                    {"operationId": "child-1", "usageOrigin": "pi", "inputTokens": 10, "outputTokens": 2, "totalTokens": 12, "costStatus": "unknown"},
                    {"operationId": "classifier-1", "usageOrigin": "pi", "inputTokens": 2, "outputTokens": 1, "totalTokens": 3, "costStatus": "estimated", "cost": {"input": 0.2, "output": 0.1, "cacheRead": 0, "cacheWrite": 0, "total": 0.3}}
                ]
            }),
        ];
        for (index, usage) in fixtures.iter().enumerate() {
            let mut message = user_msg(&format!("usage-{index}"), "answer", "2026-09-30T00:00:00Z");
            message.role = "assistant".into();
            message.usage = Some(serde_json::from_value(usage.clone()).unwrap());
            append_message(&db, &session.id, &message, None).unwrap();
            // Replayed message_end replaces a row; it must not duplicate usage.
            append_message(&db, &session.id, &message, None).unwrap();
        }
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), fixtures.len());
        for (message, expected) in detail.messages.iter().zip(fixtures) {
            assert_eq!(json!(message.usage), expected);
        }
    }

    #[test]
    fn assistant_thinking_roundtrips_as_canonical_blocks() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let assistant = UiMessage {
            id: "assistant-1".into(),
            role: "assistant".into(),
            content: "final answer".into(),
            command: None,
            skill_mentions: None,
            attachments: None,
            voice_origin: None,
            steering: None,
            created_at: "2025-05-01T00:00:01Z".into(),
            thinking: Some("first plan\nsecond plan".into()),
            thinking_signature: None,
            thinking_redacted: None,
            status: Some("complete".into()),
            response_finality: None,
            model_id: Some("model-1".into()),
            provider_id: Some("provider-1".into()),
            usage: Some(MessageUsage {
                input_tokens: 12,
                output_tokens: 34,
                cache_read_tokens: Some(2),
                cache_write_tokens: None,
                reasoning_tokens: Some(5),
                total_tokens: 48,
                accounting: serde_json::Map::new(),
            }),
            response_duration_ms: Some(2_000),
            model_stream_duration_ms: Some(1_800),
            response_output_tokens: Some(34),
            throughput: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            provider_tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            nested_parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            model_system: None,
            session_message: None,
            announce_order: None,
            context_anchor: None,
            canonical_coord: None,
            canonical_position: None,
            child_payload_summary: None,
            child_run_facts: None,
            chain_description: None,
        };
        append_message(&db, &session.id, &assistant, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(records.len(), 1);
        let blocks = &records[0].blocks;
        assert_eq!(
            blocks[0],
            json!({
                "type": "thinking",
                "text": "first plan\nsecond plan"
            })
        );
        assert_eq!(
            blocks[1],
            json!({
                "type": "text",
                "text": "final answer"
            })
        );

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[0].thinking.as_deref(),
            Some("first plan\nsecond plan")
        );
        assert_eq!(detail.messages[0].content, "final answer");
        assert_eq!(detail.messages[0].model_id.as_deref(), Some("model-1"));
        assert_eq!(
            detail.messages[0].provider_id.as_deref(),
            Some("provider-1")
        );
        let usage = detail.messages[0].usage.as_ref().expect("usage");
        assert_eq!(usage.input_tokens, 12);
        assert_eq!(usage.output_tokens, 34);
        assert_eq!(usage.cache_read_tokens, Some(2));
        assert_eq!(usage.reasoning_tokens, Some(5));
        assert_eq!(usage.total_tokens, 48);
        assert_eq!(detail.messages[0].response_duration_ms, Some(2_000));
        assert_eq!(detail.messages[0].model_stream_duration_ms, Some(1_800));
        assert_eq!(detail.messages[0].response_output_tokens, Some(34));
    }

    #[test]
    fn model_stream_duration_roundtrips_and_legacy_rows_stay_valid() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut timed = user_msg("timed", "answer", "2025-05-01T00:00:01Z");
        timed.role = "assistant".into();
        timed.status = Some("complete".into());
        timed.response_duration_ms = Some(2_000);
        timed.model_stream_duration_ms = Some(1_800);
        timed.response_output_tokens = Some(20);
        timed.throughput = Some(ThroughputTotals {
            tokens: 423,
            duration_ms: 10_000.0,
            samples: 1,
            basis: Some("client-estimate".into()),
            version: Some(2),
        });
        append_message(&db, &session.id, &timed, None).unwrap();

        // A row written before the field existed has no such key and must
        // still load, with the duration simply unknown.
        let mut legacy = user_msg("legacy", "old answer", "2025-05-01T00:00:02Z");
        legacy.role = "assistant".into();
        legacy.status = Some("complete".into());
        append_message(&db, &session.id, &legacy, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        let timed_meta = records[0].meta.as_ref().expect("timed metadata");
        assert_eq!(timed_meta["modelStreamDurationMs"], json!(1_800));
        assert_eq!(timed_meta["responseDurationMs"], json!(2_000));
        assert_eq!(timed_meta["responseOutputTokens"], json!(20));
        assert_eq!(
            timed_meta["throughput"],
            json!({ "tokens": 423, "durationMs": 10_000.0, "samples": 1, "basis": "client-estimate", "version": 2 })
        );
        let legacy_meta = records[1].meta.as_ref().expect("legacy metadata");
        assert!(legacy_meta.get("modelStreamDurationMs").is_none());
        assert!(legacy_meta.get("throughput").is_none());

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[0].model_stream_duration_ms, Some(1_800));
        assert_eq!(detail.messages[0].response_output_tokens, Some(20));
        assert_eq!(
            detail.messages[0].throughput,
            Some(ThroughputTotals {
                tokens: 423,
                duration_ms: 10_000.0,
                samples: 1,
                basis: Some("client-estimate".into()),
                version: Some(2),
            })
        );
        assert_eq!(detail.messages[1].model_stream_duration_ms, None);
        assert_eq!(detail.messages[1].throughput, None);
    }

    /// The runtime sampler measures a monotonic content span, so the wire
    /// carries a real fraction. Append and rewrite must store that exact
    /// figure — not a rounded one — and the read must return it unchanged.
    #[test]
    fn fractional_throughput_survives_append_and_read() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        // The exact payload the runtime emits for a settled turn.
        let message: UiMessage = serde_json::from_value(json!({
            "id": "fractional",
            "role": "assistant",
            "content": "answer",
            "createdAt": "2025-05-01T00:00:01Z",
            "status": "complete",
            "throughput": { "tokens": 42, "durationMs": 1234.567, "samples": 1, "basis": "client-estimate", "version": 2 }
        }))
        .unwrap();
        append_message(&db, &session.id, &message, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        let totals = detail.messages[0].throughput.as_ref().expect("throughput");
        assert_eq!(totals.tokens, 42);
        assert_eq!(totals.duration_ms, 1234.567);
        assert!(
            totals.duration_ms.fract() > 0.0,
            "the fraction is preserved"
        );
        assert_eq!(totals.samples, 1);
        assert_eq!(totals.basis.as_deref(), Some("client-estimate"));
        assert_eq!(totals.version, Some(2));
        // The stored metadata keeps the same figure the renderer re-sums.
        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        let meta = records[0].meta.as_ref().expect("metadata");
        assert_eq!(meta["throughput"]["durationMs"], json!(1234.567));

        // A transcript rewrite (regenerate/revision paths) carries it across.
        replace_messages(&db, &session.id, &[message]).unwrap();
        let rewritten = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            rewritten.messages[0]
                .throughput
                .as_ref()
                .expect("throughput after rewrite")
                .duration_ms,
            1234.567
        );
    }

    /// Rows written before the fractional and discriminator contracts stored
    /// whole milliseconds and no basis: they still load unchanged, and the
    /// earlier stream, request, and client-estimate discriminators remain
    /// readable too (only a valid request total folds into a rate).
    #[test]
    fn legacy_integer_and_request_throughput_payloads_still_load() {
        let totals: ThroughputTotals =
            serde_json::from_value(json!({ "tokens": 423, "durationMs": 10_000, "samples": 1 }))
                .unwrap();
        assert_eq!(totals.duration_ms, 10_000.0);
        assert_eq!(totals.tokens, 423);
        assert_eq!(totals.samples, 1);
        assert_eq!(totals.basis, None);
        // Pre-correction rows keep no revision and stay readable.
        assert_eq!(totals.version, None);
        let request: ThroughputTotals = serde_json::from_value(
            json!({ "tokens": 423, "durationMs": 10_000, "samples": 1, "basis": "request" }),
        )
        .unwrap();
        assert_eq!(request.basis.as_deref(), Some("request"));
        let stream: ThroughputTotals = serde_json::from_value(
            json!({ "tokens": 423, "durationMs": 10_000.25, "samples": 1, "basis": "stream" }),
        )
        .unwrap();
        assert_eq!(stream.basis.as_deref(), Some("stream"));
        assert_eq!(stream.duration_ms, 10_000.25);
        let client: ThroughputTotals = serde_json::from_value(
            json!({ "tokens": 423, "durationMs": 10_000.25, "samples": 1, "basis": "client-estimate" }),
        )
        .unwrap();
        assert_eq!(client.basis.as_deref(), Some("client-estimate"));
    }

    /// A payload that cannot index a rate is refused at the message boundary
    /// with the same serde failure the RPC maps to `INVALID_PARAMS`, so no
    /// write path can persist it and no stats are silently normalized away.
    #[test]
    fn invalid_throughput_payload_is_refused_before_any_write() {
        let base = json!({
            "id": "bad",
            "role": "assistant",
            "content": "answer",
            "createdAt": "2025-05-01T00:00:01Z",
            "status": "complete"
        });
        for throughput in [
            json!({ "tokens": 1, "durationMs": -5.5, "samples": 1 }),
            json!({ "tokens": -1, "durationMs": 10.0, "samples": 1 }),
            json!({ "tokens": 1, "durationMs": 10.0, "samples": -1 }),
            json!({ "tokens": 1, "durationMs": 10.5, "samples": 0.5 }),
            json!({ "tokens": 1, "durationMs": "slow", "samples": 1 }),
            json!({ "tokens": 1, "durationMs": null, "samples": 1 }),
            json!({ "tokens": 1, "durationMs": 10.0, "samples": 1, "basis": "first-content" }),
        ] {
            let mut wire = base.clone();
            wire["throughput"] = throughput.clone();
            assert!(
                serde_json::from_value::<UiMessage>(wire).is_err(),
                "invalid throughput must fail message parsing: {throughput}"
            );
        }
    }

    #[test]
    fn assistant_hosted_search_roundtrips_as_canonical_blocks() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let assistant = UiMessage {
            id: "assistant-search-1".into(),
            role: "assistant".into(),
            content: "answer with sources".into(),
            command: None,
            skill_mentions: None,
            attachments: None,
            voice_origin: None,
            steering: None,
            created_at: "2025-05-01T00:00:01Z".into(),
            thinking: None,
            thinking_signature: None,
            thinking_redacted: None,
            status: Some("complete".into()),
            response_finality: None,
            model_id: Some("model-1".into()),
            provider_id: Some("provider-1".into()),
            usage: None,
            response_duration_ms: None,
            model_stream_duration_ms: None,
            response_output_tokens: None,
            throughput: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            provider_tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            nested_parent_tool_call_id: None,
            agent_name: None,
            model_system: None,
            hosted_search: Some(json!({
                "status": "completed",
                "rounds": [
                    {
                        "id": "srvtoolu_01",
                        "status": "completed",
                        "query": "pi-desktop release notes",
                        "sources": [
                            { "url": "https://example.com/a", "title": "A" }
                        ]
                    }
                ],
                "replay": [
                    {
                        "type": "hostedSearch",
                        "phase": "server_tool_use",
                        "blockId": "srvtoolu_01",
                        "name": "web_search",
                        "input": { "query": "pi-desktop release notes" }
                    }
                ]
            })),
            session_message: None,
            announce_order: None,
            context_anchor: None,
            canonical_coord: None,
            canonical_position: None,
            child_payload_summary: None,
            child_run_facts: None,
            chain_description: None,
        };
        append_message(&db, &session.id, &assistant, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(records.len(), 1);
        let blocks = &records[0].blocks;
        assert_eq!(
            blocks[0],
            json!({
                "type": "hostedSearch",
                "status": "completed",
                "rounds": [
                    {
                        "id": "srvtoolu_01",
                        "status": "completed",
                        "query": "pi-desktop release notes",
                        "sources": [
                            { "url": "https://example.com/a", "title": "A" }
                        ]
                    }
                ],
                "replay": [
                    {
                        "type": "hostedSearch",
                        "phase": "server_tool_use",
                        "blockId": "srvtoolu_01",
                        "name": "web_search",
                        "input": { "query": "pi-desktop release notes" }
                    }
                ]
            })
        );

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[0].hosted_search,
            Some(json!({
                "status": "completed",
                "rounds": [
                    {
                        "id": "srvtoolu_01",
                        "status": "completed",
                        "query": "pi-desktop release notes",
                        "sources": [
                            { "url": "https://example.com/a", "title": "A" }
                        ]
                    }
                ],
                "replay": [
                    {
                        "type": "hostedSearch",
                        "phase": "server_tool_use",
                        "blockId": "srvtoolu_01",
                        "name": "web_search",
                        "input": { "query": "pi-desktop release notes" }
                    }
                ]
            }))
        );
        // The additive block must not disturb text reconstruction.
        assert_eq!(detail.messages[0].content, "answer with sources");
    }

    #[test]
    fn assistant_error_roundtrips_in_message_metadata() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut assistant = user_msg("assistant-error", "", "2025-05-01T00:00:01Z");
        assistant.role = "assistant".into();
        assistant.status = Some("error".into());
        assistant.is_error = Some(true);
        assistant.error = Some(json!({
            "code": "MODEL_NOT_CONFIGURED",
            "message": "404: model not found",
            "retriable": false
        }));

        append_message(&db, &session.id, &assistant, None).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        let restored = &detail.messages[0];

        assert_eq!(restored.status.as_deref(), Some("error"));
        assert_eq!(restored.is_error, Some(true));
        assert_eq!(restored.error, assistant.error);
    }

    #[test]
    fn import_and_replace_preserve_thinking() {
        let db = test_db();
        let summary = SessionSummary {
            id: "thinking-import".into(),
            title: "Thinking".into(),
            message_count: 0,
            project_path: None,
            model_id: None,
            provider_id: None,
            model_selection_source: None,
            agent_id: "agent".into(),
            mode: "agent".into(),
            thinking_level: "medium".into(),
            permission_mode: "inherit".into(),
            // Ownership is derived from `task_runs`, so an import is never one.
            scheduled_run: false,
            worktree: None,
            created_at: "2025-01-01T00:00:00Z".into(),
            updated_at: "2025-01-01T00:00:00Z".into(),
        };
        let mut message = user_msg("m1", "prompt", "2025-01-01T00:00:01Z");
        message.role = "assistant".into();
        message.thinking = Some("persist me".into());
        assert!(import_session(&db, &summary, &[message.clone()]).unwrap());
        let detail = get_session(&db, &summary.id).unwrap().unwrap();
        assert_eq!(detail.summary.thinking_level, "medium");
        assert_eq!(detail.messages[0].thinking.as_deref(), Some("persist me"));

        let session = create_session(&db, None, None, None, None, None).unwrap();
        message.id = "m2".into();
        replace_messages(&db, &session.id, &[message]).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[0].thinking.as_deref(), Some("persist me"));
    }

    #[test]
    fn transcript_survives_reopen_from_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "durable", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        assert!(transcript.exists());

        drop(db);
        let db = Database::open(&path).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "durable");
    }

    #[test]
    fn delete_session_removes_transcript_files() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let root = user_msg("m1", "x", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &root, None).unwrap();
        save_message_revision(&db, &session.id, "m1", &[root], true).unwrap();
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let revisions = transcripts::revisions_path(db.data_dir(), &session.id).unwrap();
        assert!(transcript.exists());
        assert!(revisions.exists());

        assert!(delete_session(&db, &session.id).unwrap());
        assert!(!transcript.exists());
        assert!(!revisions.exists());
    }

    #[test]
    fn missing_session_row_is_restored_from_transcript() {
        let db = test_db();
        let session = create_session(&db, Some("Keep me".into()), None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello world", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u2", "second", "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        assert!(get_session(&db, &session.id).unwrap().is_none());

        assert!(restore_orphaned_session(&db, &session.id).unwrap());
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 2);
        assert_eq!(restored.messages[0].content, "hello world");
        assert_eq!(restored.summary.title, "hello world");
        assert_eq!(restored.summary.message_count, 2);
        assert!(!restore_orphaned_session(&db, &session.id).unwrap());
    }

    #[test]
    fn recover_orphaned_sessions_restores_transcript_files_without_rows() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "keep", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        assert_eq!(recover_orphaned_sessions(&db).unwrap(), 1);
        assert!(get_session(&db, &session.id).unwrap().is_some());
        assert_eq!(recover_orphaned_sessions(&db).unwrap(), 0);
    }

    #[test]
    fn append_recreates_a_missing_session_row_so_the_outbox_can_drain() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "first", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u2", "queued", "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 2);
        assert_eq!(restored.messages[1].content, "queued");
    }

    #[test]
    fn append_creates_a_stub_session_when_the_transcript_is_also_gone() {
        let db = test_db();
        let id = "11111111-2222-4333-8444-555555555555";
        append_message(
            &db,
            id,
            &user_msg("u1", "from outbox", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let restored = get_session(&db, id).unwrap().unwrap();
        assert_eq!(restored.summary.title, "Recovered session");
        assert_eq!(restored.messages[0].content, "from outbox");
    }

    #[test]
    fn get_session_dedupes_retried_file_lines_keep_last() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "old", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        // Simulate a retried append whose first file line lost its index
        // transaction: the same id lands twice and the newest line wins.
        let (record, _) = ui_to_record(&user_msg("m1", "new", "2025-05-01T00:00:01Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
            .unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "new");
    }

    #[test]
    fn replace_messages_resets_stream() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("a", "one", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("b", "two", "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();
        replace_messages(
            &db,
            &session.id,
            &[user_msg("c", "compacted", "2025-05-01T00:00:02Z")],
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "compacted");
        // Appending after replace continues from the new stream head.
        append_message(
            &db,
            &session.id,
            &user_msg("d", "next", "2025-05-01T00:00:03Z"),
            None,
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].content, "next");
    }

    #[test]
    fn fork_index_failure_removes_copied_inputs_and_transcript() {
        let db = test_db();
        let source = create_session(&db, None, None, None, None, None).unwrap();
        let pasted = crate::scratch::session_dir(db.data_dir(), &source.id)
            .unwrap()
            .join("pasted");
        std::fs::create_dir_all(&pasted).unwrap();
        let file = pasted.join("note.txt");
        std::fs::write(&file, "keep source").unwrap();
        append_message(
            &db,
            &source.id,
            &user_msg(
                "input",
                &format!("@{}", file.display()),
                "2025-05-01T00:00:00Z",
            ),
            None,
        )
        .unwrap();
        let files_before = std::fs::read_dir(db.data_dir().join("sessions"))
            .unwrap()
            .count();
        db.conn().execute_batch("CREATE TRIGGER fail_fork BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'injected index failure'); END;").unwrap();
        let result = fork_session_through(&db, &source.id, None, None);
        assert!(result.is_err());
        assert_eq!(
            std::fs::read_dir(db.data_dir().join("sessions"))
                .unwrap()
                .count(),
            files_before
        );
        assert_eq!(
            std::fs::read_dir(crate::scratch::base_dir(db.data_dir()))
                .unwrap()
                .count(),
            1
        );
        assert_eq!(std::fs::read_to_string(file).unwrap(), "keep source");
    }

    #[test]
    fn fork_preserves_referenced_pasted_files_independently() {
        let db = test_db();
        let source =
            create_session(&db, Some("Attachments".into()), None, None, None, None).unwrap();
        let scratch = crate::scratch::session_dir(db.data_dir(), &source.id).unwrap();
        let pasted = scratch.join("pasted");
        std::fs::create_dir_all(&pasted).unwrap();
        let first = pasted.join("first note.txt");
        let later = pasted.join("later.png");
        std::fs::write(&first, "original reference bytes").unwrap();
        std::fs::write(&later, b"image bytes").unwrap();
        std::fs::write(pasted.join("unused.txt"), "do not copy").unwrap();
        let first_text = format!("Read @\"{}\"", first.display());
        append_message(
            &db,
            &source.id,
            &user_msg("paste-1", &first_text, "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &source.id,
            &user_msg(
                "paste-2",
                &format!("@{}", later.display()),
                "2025-05-01T00:00:01Z",
            ),
            None,
        )
        .unwrap();
        let ForkSessionResult::Created(child) =
            fork_session_through(&db, &source.id, None, Some("paste-1")).unwrap()
        else {
            panic!("expected child")
        };
        let child_scratch = crate::scratch::session_dir(db.data_dir(), &child.summary.id).unwrap();
        let child_file = child_scratch.join("pasted").join("first note.txt");
        assert_eq!(
            std::fs::read_to_string(&child_file).unwrap(),
            "original reference bytes"
        );
        assert_eq!(
            child.messages[0].content,
            format!("Read @\"{}\"", child_file.display())
        );
        assert!(!child_scratch.join("pasted/later.png").exists());
        assert!(!child_scratch.join("pasted/unused.txt").exists());
        assert_eq!(
            get_session(&db, &source.id).unwrap().unwrap().messages[0].content,
            first_text
        );
        delete_session(&db, &source.id).unwrap();
        crate::scratch::remove_session_dir(db.data_dir(), &source.id);
        assert_eq!(
            std::fs::read_to_string(&child_file).unwrap(),
            "original reference bytes"
        );
        assert_eq!(
            get_session(&db, &child.summary.id)
                .unwrap()
                .unwrap()
                .messages[0]
                .content,
            child.messages[0].content
        );
        let ForkSessionResult::Created(grandchild) =
            fork_session_through(&db, &child.summary.id, None, None).unwrap()
        else {
            panic!("expected grandchild")
        };
        let grandchild_file = crate::scratch::session_dir(db.data_dir(), &grandchild.summary.id)
            .unwrap()
            .join("pasted")
            .join("first note.txt");
        assert_eq!(
            std::fs::read_to_string(&grandchild_file).unwrap(),
            "original reference bytes"
        );
        assert_eq!(
            grandchild.messages[0].content,
            format!("Read @\"{}\"", grandchild_file.display())
        );
    }

    #[test]
    fn fork_session_clones_active_transcript_and_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let source = create_session_with_thinking(
            &db,
            Some("Source".into()),
            Some("chat".into()),
            Some("provider-1".into()),
            Some("model-1".into()),
            Some("/tmp/project".into()),
            Some("high".into()),
        )
        .unwrap();
        configure_session_with_thinking(
            &db,
            &source.id,
            "chat",
            Some("provider-1"),
            Some("model-1"),
            Some("high"),
            Some("auto"),
        )
        .unwrap();

        let mut user = user_msg("user-1", "fork this", "2025-05-01T00:00:00Z");
        user.revision_root_id = Some("user-1".into());
        user.revision_count = Some(2);
        user.active_revision = Some(2);
        let mut tool = user_msg("tool-1", "ok", "2025-05-01T00:00:01Z");
        tool.role = "tool".into();
        tool.tool_name = Some("Read".into());
        tool.tool_call_id = Some("call-1".into());
        tool.tool_status = Some("success".into());
        append_message(&db, &source.id, &user, None).unwrap();
        append_message(&db, &source.id, &tool, None).unwrap();
        save_message_revision(&db, &source.id, "user-1", &[user.clone()], true).unwrap();

        let ForkSessionResult::Created(fork) =
            fork_session_through(&db, &source.id, Some("Source (branch)"), None).unwrap()
        else {
            panic!("expected forked session");
        };
        let source_after = get_session(&db, &source.id).unwrap().unwrap();

        assert_ne!(fork.summary.id, source.id);
        assert_eq!(fork.summary.title, "Source (branch)");
        assert_eq!(fork.summary.project_path, source.project_path);
        assert_eq!(fork.summary.provider_id.as_deref(), Some("provider-1"));
        assert_eq!(fork.summary.model_id.as_deref(), Some("model-1"));
        assert_eq!(fork.summary.agent_id, BUILTIN_DEFAULT_AGENT_ID);
        assert_eq!(fork.summary.thinking_level, "high");
        assert_eq!(fork.summary.permission_mode, "auto");
        assert_eq!(fork.messages.len(), 2);
        assert_eq!(source_after.messages[0].id, "user-1");
        assert_eq!(
            source_after.messages[1].tool_call_id.as_deref(),
            Some("call-1")
        );
        assert_ne!(fork.messages[0].id, source_after.messages[0].id);
        assert_ne!(fork.messages[1].id, source_after.messages[1].id);
        assert_ne!(
            fork.messages[1].tool_call_id,
            source_after.messages[1].tool_call_id
        );
        assert_eq!(fork.messages[0].content, "fork this");
        assert_eq!(fork.messages[0].revision_root_id, None);
        assert_eq!(fork.messages[0].revision_count, None);
        assert_eq!(fork.messages[0].active_revision, None);
        assert!(list_message_revisions(&db, &fork.summary.id, "user-1")
            .unwrap()
            .is_empty());
        assert!(
            !transcripts::revisions_path(db.data_dir(), &fork.summary.id)
                .unwrap()
                .exists()
        );
        assert!(search_messages(&db, "fork", 10)
            .unwrap()
            .iter()
            .any(|hit| hit.session_id == fork.summary.id));

        append_message(
            &db,
            &fork.summary.id,
            &user_msg("child-only", "continue here", "2025-05-01T00:00:02Z"),
            None,
        )
        .unwrap();
        configure_session_with_thinking(
            &db,
            &fork.summary.id,
            // `agent` is an ordinary user id, so it is stored as given.
            "agent",
            Some("provider-2"),
            Some("model-2"),
            Some("off"),
            Some("ask"),
        )
        .unwrap();
        let source_final = get_session(&db, &source.id).unwrap().unwrap();
        let fork_final = get_session(&db, &fork.summary.id).unwrap().unwrap();
        assert_eq!(source_final.messages.len(), 2);
        // The legacy `chat` id normalized to the builtin default at creation.
        assert_eq!(source_final.summary.agent_id, BUILTIN_DEFAULT_AGENT_ID);
        assert_eq!(source_final.summary.model_id.as_deref(), Some("model-1"));
        assert_eq!(fork_final.messages.len(), 3);
        // The configured user id `agent` stays an ordinary identity.
        assert_eq!(fork_final.summary.mode, "agent");
        assert_eq!(fork_final.summary.model_id.as_deref(), Some("model-2"));
        assert_eq!(fork_final.summary.thinking_level, "off");
        assert_eq!(fork_final.summary.permission_mode, "ask");

        drop(db);
        let db = Database::open(&path).unwrap();
        let source_reopened = get_session(&db, &source.id).unwrap().unwrap();
        let fork_reopened = get_session(&db, &fork.summary.id).unwrap().unwrap();
        assert_eq!(source_reopened.messages.len(), 2);
        assert_eq!(fork_reopened.messages.len(), 3);
        assert_eq!(fork_reopened.messages[2].content, "continue here");

        assert!(matches!(
            fork_session_through(&db, "missing", None, None).unwrap(),
            ForkSessionResult::NotFound
        ));
        let turn = begin_turn(&db, &source.id, None, None).unwrap();
        assert!(matches!(
            fork_session_through(&db, &source.id, None, None).unwrap(),
            ForkSessionResult::Busy
        ));
        end_turn(&db, &turn, "aborted", None, None, false).unwrap();
        delete_session(&db, &source.id).unwrap();
        assert!(get_session(&db, &source.id).unwrap().is_none());
        assert_eq!(
            get_session(&db, &fork.summary.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            3
        );
    }

    #[test]
    fn completed_reply_fork_during_later_turn_preserves_the_running_source() {
        let db = test_db();
        let source = create_session(&db, Some("Source".into()), None, None, None, None).unwrap();
        let first = begin_turn(&db, &source.id, None, None).unwrap();
        let mut reply = user_msg("reply", "finished reply", "2025-05-01T00:00:01Z");
        reply.role = "assistant".into();
        append_message(
            &db,
            &source.id,
            &user_msg("first", "first prompt", "2025-05-01T00:00:00Z"),
            Some(&first),
        )
        .unwrap();
        append_message(&db, &source.id, &reply, Some(&first)).unwrap();
        end_turn(&db, &first, "completed", None, None, false).unwrap();
        let running = begin_turn(&db, &source.id, None, None).unwrap();
        // Admission can precede persistence of the next user row.
        let ForkSessionResult::Created(early) =
            fork_session_through(&db, &source.id, None, Some("reply")).unwrap()
        else {
            panic!("completed history should fork during a later turn");
        };
        assert_eq!(early.messages.len(), 2);
        append_message(
            &db,
            &source.id,
            &user_msg("second", "second prompt", "2025-05-01T00:00:02Z"),
            Some(&running),
        )
        .unwrap();
        let mut current = reply.clone();
        current.id = "current".into();
        current.content = "intermediate completed response in a running tool loop".into();
        append_message(&db, &source.id, &current, Some(&running)).unwrap();
        let before = get_session(&db, &source.id).unwrap().unwrap();
        let ForkSessionResult::Created(child) =
            fork_session_through(&db, &source.id, None, Some("reply")).unwrap()
        else {
            panic!("completed history should fork while the source streams");
        };
        assert_eq!(child.messages.len(), 2);
        assert_eq!(child.messages[1].content, "finished reply");
        assert_ne!(child.messages[1].id, "reply");
        assert!(session_has_running_turn(&db, &source.id).unwrap());
        assert!(!session_has_running_turn(&db, &child.summary.id).unwrap());
        assert_eq!(
            get_session(&db, &source.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            before.messages.len()
        );
        for anchor in [
            None,
            Some(""),
            Some("first"),
            Some("second"),
            Some("current"),
        ] {
            assert!(matches!(
                fork_session_through(&db, &source.id, None, anchor).unwrap(),
                ForkSessionResult::Busy
            ));
        }
        assert!(matches!(
            fork_session_through(&db, &source.id, None, Some("missing")).unwrap(),
            ForkSessionResult::NotFound
        ));
        // The original turn can still finish after the child was published.
        current.id = "final".into();
        current.content = "source finished independently".into();
        append_message(&db, &source.id, &current, Some(&running)).unwrap();
        end_turn(&db, &running, "completed", None, None, false).unwrap();
        assert_eq!(
            get_session(&db, &source.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            5
        );
        assert_eq!(
            get_session(&db, &child.summary.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            2
        );
        // A child has no copied turn ids, but its completed history remains forkable.
        let child_turn = begin_turn(&db, &child.summary.id, None, None).unwrap();
        assert!(matches!(
            fork_session_through(&db, &child.summary.id, None, Some(&child.messages[1].id))
                .unwrap(),
            ForkSessionResult::Created(_)
        ));
        end_turn(&db, &child_turn, "aborted", None, None, false).unwrap();
    }

    #[test]
    fn message_scoped_fork_stops_at_selected_assistant_response() {
        let db = test_db();
        let source = create_session(&db, Some("Source".into()), None, None, None, None).unwrap();
        let mut assistant_a = user_msg("assistant-a", "first response", "2025-05-01T00:00:01Z");
        assistant_a.role = "assistant".into();
        let mut assistant_b = user_msg("assistant-b", "second response", "2025-05-01T00:00:03Z");
        assistant_b.role = "assistant".into();
        for message in [
            user_msg("user-a", "first prompt", "2025-05-01T00:00:00Z"),
            assistant_a,
            user_msg("user-b", "second prompt", "2025-05-01T00:00:02Z"),
            assistant_b,
        ] {
            append_message(&db, &source.id, &message, None).unwrap();
        }

        let ForkSessionResult::Created(fork) = fork_session_through(
            &db,
            &source.id,
            Some("Response branch"),
            Some("assistant-a"),
        )
        .unwrap() else {
            panic!("expected message-scoped fork");
        };

        assert_eq!(fork.messages.len(), 2);
        assert_eq!(fork.messages[0].content, "first prompt");
        assert_eq!(fork.messages[1].content, "first response");
        assert_ne!(fork.messages[1].id, "assistant-a");
        assert_eq!(
            get_session(&db, &source.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            4
        );
        assert!(matches!(
            fork_session_through(&db, &source.id, None, Some("missing")).unwrap(),
            ForkSessionResult::NotFound
        ));
    }

    #[test]
    fn turns_lifecycle() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let ended = end_turn(
            &db,
            &turn,
            "completed",
            None,
            Some(&json!({ "inputTokens": 10, "outputTokens": 20 })),
            true,
        )
        .unwrap();
        assert!(ended.updated);
        assert_eq!(ended.notification.unwrap().kind, "task.completed");
        // Ending twice is a no-op.
        let duplicate = end_turn(&db, &turn, "completed", None, None, true).unwrap();
        assert!(!duplicate.updated);
        assert!(duplicate.notification.is_none());
        let (status, input, output): (String, i64, i64) = db
            .conn()
            .query_row(
                "SELECT status, input_tokens, output_tokens FROM turns WHERE id = ?1",
                params![turn],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "completed");
        assert_eq!((input, output), (10, 20));
    }

    #[test]
    fn begin_turn_rejects_a_second_running_turn_with_agent_busy() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let first = begin_turn(&db, &session.id, None, None).unwrap();

        let error = begin_turn(&db, &session.id, None, None).unwrap_err();
        assert_eq!(error.to_string(), "AGENT_BUSY");

        end_turn(&db, &first, "aborted", None, None, false).unwrap();
        assert!(begin_turn(&db, &session.id, None, None).is_ok());
    }

    #[test]
    fn move_session_project_reassigns_only_the_project_and_rejects_running_turns() {
        let db = test_db();
        let source_dir = tempfile::tempdir().unwrap();
        let target_dir = tempfile::tempdir().unwrap();
        let source = source_dir.path();
        let target = target_dir.path();
        let session = create_session(
            &db,
            Some("Move me".into()),
            Some("agent".into()),
            Some("provider".into()),
            Some("model".into()),
            Some(source.to_string_lossy().to_string()),
        )
        .unwrap();

        // The host stores the same canonical spelling it derives here: resolved,
        // with forward slashes.
        let target_path = crate::db::canonical_project_path(&target.to_string_lossy())
            .expect("canonical project path");
        let moved = move_session_project(&db, &session.id, &target.to_string_lossy()).unwrap();
        let MoveSessionProjectResult::Moved(summary) = moved else {
            panic!("an idle session must move to the requested project");
        };
        assert_eq!(summary.project_path.as_deref(), Some(target_path.as_str()));
        // Title, provider, model, and message count stay with the session.
        assert_eq!(summary.title, "Move me");
        assert_eq!(summary.provider_id.as_deref(), Some("provider"));
        assert_eq!(summary.model_id.as_deref(), Some("model"));
        assert_eq!(summary.message_count, 0);

        // A running turn blocks the move so the live agent cannot switch
        // instruction roots mid-turn.
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(matches!(
            move_session_project(&db, &session.id, &source.to_string_lossy()).unwrap(),
            MoveSessionProjectResult::Busy
        ));
        end_turn(&db, &turn, "aborted", None, None, false).unwrap();
        assert!(matches!(
            move_session_project(&db, &session.id, &source.to_string_lossy()).unwrap(),
            MoveSessionProjectResult::Moved(_)
        ));

        assert!(matches!(
            move_session_project(&db, "missing-session", &source.to_string_lossy()).unwrap(),
            MoveSessionProjectResult::NotFound
        ));
        assert!(move_session_project(&db, &session.id, "   ").is_err());
    }

    #[test]
    fn aborted_turn_does_not_create_notification() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();

        let ended = end_turn(&db, &turn, "aborted", None, None, true).unwrap();

        assert!(ended.updated);
        assert!(ended.notification.is_none());
        let notification_count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
            .unwrap();
        assert_eq!(notification_count, 0);
    }

    #[test]
    fn visible_turn_does_not_create_notification() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();

        let ended = end_turn(&db, &turn, "completed", None, None, false).unwrap();

        assert!(ended.updated);
        assert!(ended.notification.is_none());
        let (status, notification_count): (String, i64) = db
            .conn()
            .query_row(
                "SELECT t.status, COUNT(n.id)
                 FROM turns t
                 LEFT JOIN notifications n ON n.turn_id = t.id
                 WHERE t.id = ?1
                 GROUP BY t.status",
                params![turn],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, "completed");
        assert_eq!(notification_count, 0);
    }

    #[test]
    fn search_finds_cjk_and_short_queries() {
        let db = test_db();
        let session = create_session(&db, Some("重构".into()), None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "帮我重构数据库结构", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let hits = search_messages(&db, "数据库", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, session.id);
        // 2-char query falls back to LIKE.
        let hits = search_messages(&db, "重构", 10).unwrap();
        assert_eq!(hits.len(), 1);
        // Deleting the session clears the index (cascade + FTS trigger).
        delete_session(&db, &session.id).unwrap();
        assert!(search_messages(&db, "数据库", 10).unwrap().is_empty());
    }

    /// The search snippets must show the window around the match. FTS5's
    /// `snippet()` reads the phrase list of the MATCH that positioned its
    /// cursor, so a reformulation that reaches a document by rowid alone
    /// silently degrades to the head of the document — which still looks like a
    /// plausible preview. This pins the observable property.
    #[test]
    fn search_snippets_center_on_the_match_not_the_document_head() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let filler = "lorem ipsum dolor sit amet ".repeat(60);
        append_message(
            &db,
            &session.id,
            &user_msg(
                "m1",
                &format!("{filler}needle-window-tail"),
                "2025-05-01T00:00:00Z",
            ),
            None,
        )
        .unwrap();
        let hits = search_messages(&db, "needle-window-tail", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(
            hits[0].snippet.contains("needle-window-tail"),
            "snippet is not the window around the match: {:?}",
            hits[0].snippet
        );
        assert!(
            hits[0].snippet.len() < filler.len(),
            "snippet returned the whole body: {} bytes",
            hits[0].snippet.len()
        );
    }

    /// The ordering indexes are a plan change and must not be a result change.
    /// Both branches of `search_messages` are compared with the indexes present
    /// and dropped, on the same rows.
    #[test]
    fn search_results_do_not_depend_on_the_ordering_indexes() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..40 {
            append_message(
                &db,
                &session.id,
                &user_msg(
                    &format!("m{index:02}"),
                    &format!("needle body {index}"),
                    &format!("2025-05-01T00:00:{index:02}Z"),
                ),
                None,
            )
            .unwrap();
        }
        let project = |hits: Vec<SearchHit>| {
            hits.into_iter()
                .map(|hit| (hit.message_id, hit.snippet))
                .collect::<Vec<_>>()
        };
        let indexed_fts = project(search_messages(&db, "needle body", 10).unwrap());
        let indexed_like = project(search_messages(&db, "ne", 10).unwrap());
        assert_eq!(indexed_fts.len(), 10);
        assert_eq!(indexed_like.len(), 10);
        // Newest first: the query must rank by created_at, not by row order.
        assert_eq!(indexed_fts[0].0, "m39");

        db.conn()
            .execute_batch(
                "DROP INDEX idx_messages_created;
                 DROP INDEX idx_messages_session_created;",
            )
            .unwrap();
        assert_eq!(
            project(search_messages(&db, "needle body", 10).unwrap()),
            indexed_fts
        );
        assert_eq!(
            project(search_messages(&db, "ne", 10).unwrap()),
            indexed_like
        );
    }

    /// `boot_maintenance` adds the ordering indexes to an existing database
    /// without a schema-version bump, the same way it has always added
    /// `idx_turns_ended_at`.
    #[test]
    fn opening_a_database_creates_the_message_ordering_indexes() {
        let db = test_db();
        for name in ["idx_messages_created", "idx_messages_session_created"] {
            let present: i64 = db
                .conn()
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    params![name],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(present, 1, "{name} was not created");
        }
    }

    #[test]
    fn save_and_activate_message_revision() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let user = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        let mut a1 = user_msg("a1", "first", "2025-05-01T00:00:01Z");
        a1.role = "assistant".into();
        let mut a2 = user_msg("a2", "second", "2025-05-01T00:00:02Z");
        a2.role = "assistant".into();
        let branch1 = vec![user.clone(), a1.clone()];
        let branch2 = vec![user.clone(), a2.clone()];
        let r1 = save_message_revision(&db, &session.id, "u1", &branch1, true).unwrap();
        assert_eq!(r1.revision_index, 1);
        let r2 = save_message_revision(&db, &session.id, "u1", &branch2, true).unwrap();
        assert_eq!(r2.revision_index, 2);
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|r| r.revision_index == 1 && !r.is_active));
        assert!(listed.iter().any(|r| r.revision_index == 2 && r.is_active));
        let activated = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(activated.len(), 2);
        assert_eq!(activated[1].content, "first");
        assert_eq!(activated[0].revision_root_id.as_deref(), Some("u1"));
        assert_eq!(activated[0].active_revision, Some(1));
        assert_eq!(activated[0].revision_count, Some(2));
        // Revision-switch return serves canonicalCoord like main builders (F3).
        assert_eq!(activated[0].canonical_coord, Some(1));
        assert_eq!(activated[1].canonical_coord, Some(2));
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[1].content, "first");
        assert_eq!(detail.messages[0].active_revision, Some(1));
        assert_eq!(detail.messages[0].revision_count, Some(2));

        // Switching forward restores the second branch and keeps the family key.
        let activated2 = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
        assert_eq!(activated2[1].content, "second");
        assert_eq!(activated2[0].active_revision, Some(2));
        assert_eq!(activated2[0].revision_root_id.as_deref(), Some("u1"));
    }

    #[test]
    fn save_active_branch_revision_keeps_a_message_appended_after_its_read() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        // Regenerate archived the discarded original branch as revision 1 and
        // stamped the rewritten prompt as revision 2 of the same family.
        let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
        let mut discarded_answer = user_msg("a1", "the discarded answer", "2025-04-30T00:00:01Z");
        discarded_answer.role = "assistant".into();
        discarded.revision_root_id = Some("u1".into());
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[discarded, discarded_answer],
            false,
        )
        .unwrap();
        let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(2);
        root.active_revision = Some(2);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut tool = user_msg("t1", "ran a command", "2025-05-01T00:00:01Z");
        tool.role = "assistant".into();
        append_message(&db, &session.id, &tool, Some(&turn)).unwrap();

        // The turn's final assistant message lands while the archive is already
        // in flight — the case that used to lose it to a stale rewrite.
        let mut answer = user_msg("a9", "the finished answer", "2025-05-01T00:00:02Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();

        let saved = save_active_branch_revision(&db, &session.id)
            .unwrap()
            .expect("a revision-bearing root is archived");
        assert!(saved.archived);
        assert_eq!(saved.root_user_id, "u1");
        assert_eq!(saved.active_revision, 2);

        // Nothing was dropped, and the pager stamp landed on the root.
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u2", "t1", "a9"],
        );
        assert_eq!(detail.messages[0].revision_count, Some(2));
        assert_eq!(detail.messages[0].active_revision, Some(2));
        assert_eq!(detail.messages[0].revision_root_id.as_deref(), Some("u1"));

        // The branch carries the final answer, so switching back to it later
        // restores a complete turn. It is still live, so what the file holds is
        // a reference to the transcript suffix rather than a second copy of it.
        let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 2)
            .unwrap()
            .expect("branch payload");
        assert!(matches!(payload, transcripts::RevisionPayload::Live(_)));
        let branch = &detail.messages[live_branch_start(&detail.messages, "u1").unwrap()..];
        assert_eq!(branch.last().unwrap().id, "a9");

        // A one-line stamp must not reseat the index: seq order and the owning
        // turn stay intact.
        let rows: Vec<(String, i64, Option<String>)> = {
            let conn = db.conn();
            let mut stmt = conn
                .prepare("SELECT id, seq, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
                .unwrap();
            let mapped = stmt
                .query_map(params![session.id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .unwrap();
            mapped.map(|row| row.unwrap()).collect()
        };
        assert_eq!(
            rows,
            vec![
                ("u2".to_string(), 0, Some(turn.clone())),
                ("t1".to_string(), 1, Some(turn.clone())),
                ("a9".to_string(), 2, Some(turn.clone())),
            ],
        );
    }

    #[test]
    fn save_active_branch_revision_is_none_without_regenerate_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        assert!(save_active_branch_revision(&db, &session.id)
            .unwrap()
            .is_none());
        assert!(list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn save_active_branch_revision_restamps_an_already_archived_branch() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, None).unwrap();
        save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

        let saved = save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();
        assert!(!saved.archived, "revision 1 is already on disk");
        assert_eq!(saved.revision_count, 1);
        assert_eq!(
            list_message_revisions(&db, &session.id, "u1")
                .unwrap()
                .len(),
            1,
        );
    }

    #[test]
    fn save_active_branch_revision_refreshes_an_already_archived_branch() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, None).unwrap();
        save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

        // A later prompt on the same branch: the archived copy is now short.
        append_message(
            &db,
            &session.id,
            &user_msg("u2", "and then", "2025-05-01T00:01:00Z"),
            None,
        )
        .unwrap();
        let mut answer = user_msg("a2", "done", "2025-05-01T00:01:01Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, None).unwrap();

        let saved = save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();
        assert!(!saved.archived, "no new index is minted");
        assert_eq!(saved.revision_count, 1);
        // The branch is still live, so the refresh records a reference and the
        // messages stay in the transcript instead of being copied into the
        // revisions file again on every turn.
        let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        assert!(matches!(payload, transcripts::RevisionPayload::Live(_)));
        let live = get_session(&db, &session.id).unwrap().unwrap().messages;
        let branch = &live[live_branch_start(&live, "u1").unwrap()..];
        assert_eq!(
            branch.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u1", "u2", "a2"],
        );
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed[0].message_count, 3);
        assert!(listed[0].is_active);
    }

    /// The reason a live branch is referenced and not copied: a branch that is
    /// still in the transcript must cost the revisions file nothing, however
    /// many turns run over it. Copying it per turn is what made a real session
    /// reach 107 MB for 1152 messages — every turn rewrote a tail that had grown
    /// since the turn before, which is O(N²) bytes for content the transcript
    /// already held.
    #[test]
    fn a_live_branch_is_referenced_and_never_copied() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let mut root = user_msg("u1", "start", "2025-05-01T00:00:00Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();

        // Ten finished turns, each appending a sizeable answer, each archived
        // exactly the way a real turn ends.
        for index in 0..10 {
            let mut answer = user_msg(
                &format!("a{index}"),
                &"x".repeat(20_000),
                "2025-05-01T00:01:00Z",
            );
            answer.role = "assistant".into();
            append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
            assert!(
                save_active_branch_revision(&db, &session.id)
                    .unwrap()
                    .is_some(),
                "the stamped root archives on every turn"
            );
        }

        let path = transcripts::revisions_path(db.data_dir(), &session.id).unwrap();
        let written = std::fs::metadata(&path).unwrap().len();
        assert!(
            written < 8 * 1024,
            "ten turns over a 200 KB branch wrote {written} bytes; \
             a live branch must be referenced, not copied"
        );

        // The branch is still one revision, still counted, and still resolves
        // to every message the transcript holds.
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].message_count, 11);
        assert!(matches!(
            transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
                .unwrap()
                .unwrap(),
            transcripts::RevisionPayload::Live(_)
        ));
        let live = get_session(&db, &session.id).unwrap().unwrap().messages;
        let branch = &live[live_branch_start(&live, "u1").unwrap()..];
        assert_eq!(branch.len(), 11);
        assert_eq!(branch.last().unwrap().id, "a9");
        // The reference carries no turn map: a live branch's rows are the
        // session's own index rows, so a restore reads their turns from there.
        // That is what keeps the reference constant-sized instead of one entry
        // per branch message on every turn.
        let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        assert!(payload.turns().is_empty());
        let line_bytes = {
            let raw = std::fs::read_to_string(
                transcripts::revisions_path(db.data_dir(), &session.id).unwrap(),
            )
            .unwrap();
            raw.lines().last().unwrap().len()
        };
        assert!(
            line_bytes < 160,
            "the newest reference is {line_bytes} bytes; it must not grow with the branch"
        );

        // And the restore still re-attaches every message to its turn.
        let restored = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(restored.len(), 11);
        let with_turn: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM messages
                 WHERE session_id = ?1 AND turn_id = ?2",
                params![session.id, turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(with_turn, 11, "all eleven rows keep their owning turn");
    }

    /// Deleting the turn that owns a regenerate family takes its branch out of
    /// the transcript, so the reference written while that branch was live has
    /// to become a stored payload in the same breath. Otherwise the file names
    /// a suffix that no longer exists and paging back to the variant fails.
    #[test]
    fn dropping_a_branch_root_stores_its_live_reference_first() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let mut root = user_msg("u1", "start", "2025-05-01T00:00:00Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut answer = user_msg("a1", "the answer", "2025-05-01T00:01:00Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
        save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();
        assert!(matches!(
            transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
                .unwrap()
                .unwrap(),
            transcripts::RevisionPayload::Live(_)
        ));

        // The user deletes the turn. No revision call of its own runs for it.
        let mut other = user_msg("u2", "another question", "2025-05-01T00:02:00Z");
        other.role = "assistant".into();
        replace_messages(&db, &session.id, &[other]).unwrap();

        let stored = match transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .expect("the dropped branch was stored before the rewrite")
        {
            transcripts::RevisionPayload::Stored(record) => record,
            transcripts::RevisionPayload::Live(_) => {
                panic!("a branch that left the transcript must be stored")
            }
        };
        assert_eq!(
            stored
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1"]
        );
    }

    /// Two user turns each own a regenerate family and both are referenced, then
    /// an edit cuts the earlier one away. The later family's root leaves the
    /// transcript in that same rewrite, so its reference has to be stored in
    /// full — it is not the branch the truncate archives itself.
    #[test]
    fn truncate_from_stores_a_later_familys_reference_first() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let mut first = user_msg("u1", "one", "2025-05-01T00:00:00Z");
        first.revision_count = Some(1);
        first.active_revision = Some(1);
        append_message(&db, &session.id, &first, Some(&turn)).unwrap();
        let mut first_answer = user_msg("a1", "first answer", "2025-05-01T00:00:01Z");
        first_answer.role = "assistant".into();
        append_message(&db, &session.id, &first_answer, Some(&turn)).unwrap();
        save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();

        let mut second = user_msg("u2", "two", "2025-05-01T00:01:00Z");
        second.revision_count = Some(1);
        second.active_revision = Some(1);
        append_message(&db, &session.id, &second, Some(&turn)).unwrap();
        let mut second_answer = user_msg("a2", "second answer", "2025-05-01T00:01:01Z");
        second_answer.role = "assistant".into();
        append_message(&db, &session.id, &second_answer, Some(&turn)).unwrap();
        save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();

        let second_index =
            list_message_revisions(&db, &session.id, "u2").unwrap()[0].revision_index;
        assert!(matches!(
            transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
                .unwrap()
                .unwrap(),
            transcripts::RevisionPayload::Live(_)
        ));

        // Editing the FIRST turn cuts the whole second turn away from the
        // transcript, and only the first family is the regenerate root.
        truncate_from(&db, &session.id, Some("u1"), None).unwrap();

        let stored =
            match transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
                .unwrap()
                .expect("the later family was stored before its root left the transcript")
            {
                transcripts::RevisionPayload::Stored(record) => record,
                transcripts::RevisionPayload::Live(_) => {
                    panic!("a branch that left the transcript must be stored")
                }
            };
        assert_eq!(
            stored
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u2", "a2"]
        );
    }

    /// The other half of the same hazard: a revision switch restores a prefix
    /// from before a later family, and that later family leaves the transcript
    /// without the switch ever naming it.
    #[test]
    fn activate_message_revision_stores_a_later_familys_reference_first() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        // Family u1 has two variants: the first does not contain u2 at all.
        let mut first = user_msg("u1", "one", "2025-05-01T00:00:00Z");
        first.revision_count = Some(2);
        first.active_revision = Some(2);
        append_message(&db, &session.id, &first, Some(&turn)).unwrap();
        let mut first_answer = user_msg("a1", "v1 answer", "2025-05-01T00:00:01Z");
        first_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[first.clone(), first_answer.clone()],
            false,
        )
        .unwrap();
        append_message(&db, &session.id, &first_answer, Some(&turn)).unwrap();

        let mut second = user_msg("u2", "two", "2025-05-01T00:01:00Z");
        second.revision_count = Some(1);
        second.active_revision = Some(1);
        append_message(&db, &session.id, &second, Some(&turn)).unwrap();
        let mut second_answer = user_msg("a2", "second answer", "2025-05-01T00:01:01Z");
        second_answer.role = "assistant".into();
        append_message(&db, &session.id, &second_answer, Some(&turn)).unwrap();
        save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();

        let second_index =
            list_message_revisions(&db, &session.id, "u2").unwrap()[0].revision_index;
        assert!(matches!(
            transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
                .unwrap()
                .unwrap(),
            transcripts::RevisionPayload::Live(_)
        ));

        // Variant 1 of u1 predates u2, so restoring it drops u2 entirely.
        let restored = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(
            restored.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u1", "a1"]
        );

        let stored =
            match transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
                .unwrap()
                .expect("the later family was stored before the switch dropped it")
            {
                transcripts::RevisionPayload::Stored(record) => record,
                transcripts::RevisionPayload::Live(_) => {
                    panic!("a branch that left the transcript must be stored")
                }
            };
        assert_eq!(
            stored
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u2", "a2"]
        );
    }

    /// The incident shape: a branch archived on agent_end kept growing (later
    /// prompts, an error-ended turn that never re-archived it). Paging away and
    /// back must restore all of it, not the copy taken at the first archive.
    #[test]
    fn activate_message_revision_archives_the_grown_live_branch_first() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let prefix_msg = user_msg("u0", "earlier", "2025-04-29T00:00:00Z");
        append_message(&db, &session.id, &prefix_msg, Some(&turn)).unwrap();
        // Regenerate archived the original tail as revision 1 ...
        let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
        discarded.revision_root_id = Some("u1".into());
        let mut discarded_answer = user_msg("a1", "old answer", "2025-04-30T00:00:01Z");
        discarded_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[discarded, discarded_answer],
            false,
        )
        .unwrap();
        // ... and the rewritten prompt finished and was archived as revision 2.
        let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(2);
        root.active_revision = Some(2);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut answer = user_msg("a2", "new answer", "2025-05-01T00:00:01Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
        save_message_revision(&db, &session.id, "u1", &[root, answer], true).unwrap();
        // The conversation went on; this turn ended in an error, so nothing
        // re-archived the branch.
        append_message(
            &db,
            &session.id,
            &user_msg("u3", "continue", "2025-05-01T00:05:00Z"),
            Some(&turn),
        )
        .unwrap();
        let mut failed = user_msg("a3", "", "2025-05-01T00:05:01Z");
        failed.role = "assistant".into();
        failed.status = Some("error".into());
        append_message(&db, &session.id, &failed, Some(&turn)).unwrap();

        // Page back to the original, with a deliberately wrong renderer prefix:
        // the durable transcript decides what stays in front of the branch.
        let back = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(
            back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u0", "u1", "a1"],
        );
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 2, "no extra variant was minted");
        assert_eq!(
            listed[1].message_count, 4,
            "revision 2 now holds the grown branch"
        );

        // Page forward again: the whole grown branch is back, including the
        // failed turn, and the prefix kept its owning turn.
        let forward = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
        assert_eq!(
            forward.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u0", "u2", "a2", "u3", "a3"],
        );
        assert_eq!(forward[1].active_revision, Some(2));
        assert_eq!(forward[1].revision_count, Some(2));
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 5);
        let prefix_turn: Option<String> = db
            .conn()
            .query_row(
                "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'u0'",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(prefix_turn.as_deref(), Some(turn.as_str()));
        let restored_with_turn: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM messages
                 WHERE session_id = ?1 AND turn_id = ?2 AND id IN ('u2', 'a2', 'u3', 'a3')",
                params![session.id, turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            restored_with_turn, 4,
            "rows that left the index with the branch get their turn back"
        );
    }

    /// A regenerate stamped the new prompt as variant 2, then its turn failed
    /// before agent_end archived it. Paging away must store that tail as its
    /// own variant instead of writing it over variant 1.
    #[test]
    fn activate_message_revision_keeps_a_stamped_unarchived_branch_as_its_own_variant() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
        discarded.revision_root_id = Some("u1".into());
        let mut discarded_answer = user_msg("a1", "old answer", "2025-04-30T00:00:01Z");
        discarded_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[discarded, discarded_answer],
            false,
        )
        .unwrap();
        let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(2);
        root.active_revision = Some(2);
        append_message(&db, &session.id, &root, None).unwrap();
        let mut failed = user_msg("a2", "", "2025-05-01T00:00:01Z");
        failed.role = "assistant".into();
        failed.status = Some("error".into());
        append_message(&db, &session.id, &failed, None).unwrap();

        let back = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(
            back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u1", "a1"],
        );
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 2);
        let original = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        let stored = match original {
            transcripts::RevisionPayload::Stored(record) => record,
            transcripts::RevisionPayload::Live(_) => {
                panic!("variant 1 was archived before the switch and stays stored")
            }
        };
        assert_eq!(
            stored.messages.last().unwrap().id,
            "a1",
            "variant 1 is intact"
        );
        let forward = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
        assert_eq!(
            forward.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u2", "a2"],
        );
    }

    #[test]
    fn refresh_message_revision_rejects_an_unknown_index() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        assert!(refresh_message_revision(&db, &session.id, "u1", 1, &[root]).is_err());
    }

    #[test]
    fn replace_messages_preserves_owning_turn_ids() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let kept = user_msg("a", "one", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &kept, Some(&turn)).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("b", "two", "2025-05-01T00:00:01Z"),
            Some(&turn),
        )
        .unwrap();

        replace_messages(&db, &session.id, &[kept]).unwrap();
        let owning: Option<String> = db
            .conn()
            .query_row(
                "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'a'",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owning.as_deref(), Some(turn.as_str()));
    }

    #[test]
    fn truncate_from_drops_the_tail_and_archives_the_discarded_branch() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u0", "earlier", "2025-05-01T00:00:00Z"),
            Some(&turn),
        )
        .unwrap();
        let mut root = user_msg("u1", "do it", "2025-05-01T00:00:01Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut answer = user_msg("a1", "old answer", "2025-05-01T00:00:02Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();

        let result = truncate_from(&db, &session.id, Some("u1"), None).unwrap();
        assert_eq!(result.kept_count, 1);
        assert_eq!(result.discarded_count, 2);
        assert_eq!(result.aborted_turn_id.as_deref(), Some(turn.as_str()));
        let revision = result.revision.unwrap();
        assert_eq!(revision.root_user_id, "u1");
        assert_eq!(revision.revision_count, 2);
        assert_eq!(revision.active_revision, 2);

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u0"]
        );
        let status: String = db
            .conn()
            .query_row(
                "SELECT status FROM turns WHERE id = ?1",
                params![turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "aborted");
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].message_count, 2);
        assert!(!listed[0].is_active);
        let owning: Option<String> = db
            .conn()
            .query_row(
                "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'u0'",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owning.as_deref(), Some(turn.as_str()));
    }

    #[test]
    fn truncate_from_rejects_an_unknown_message() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let error = truncate_from(&db, &session.id, Some("gone"), None).unwrap_err();
        assert!(error.to_string().contains("NOT_FOUND"));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn truncate_from_refreshes_the_stamped_revision() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut original = user_msg("u1", "do it", "2025-05-01T00:00:00Z");
        original.revision_root_id = Some("u1".into());
        original.active_revision = Some(1);
        let mut original_answer = user_msg("a0", "stale", "2025-05-01T00:00:01Z");
        original_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[original.clone(), original_answer],
            true,
        )
        .unwrap();
        append_message(&db, &session.id, &original, None).unwrap();
        let mut grown = user_msg("a1", "grown answer", "2025-05-01T00:00:02Z");
        grown.role = "assistant".into();
        append_message(&db, &session.id, &grown, None).unwrap();

        truncate_from(&db, &session.id, Some("u1"), None).unwrap();
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].message_count, 2);
        let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        let stored = match payload {
            transcripts::RevisionPayload::Stored(record) => record,
            transcripts::RevisionPayload::Live(_) => {
                panic!("a branch that left the transcript must be stored in full")
            }
        };
        assert_eq!(
            stored
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1"]
        );
    }

    fn streaming_assistant(id: &str, content: &str) -> UiMessage {
        let mut message = user_msg(id, content, "2025-05-01T00:00:01Z");
        message.role = "assistant".into();
        message.status = Some("streaming".into());
        message.thinking = Some("still thinking".into());
        message
    }

    fn streaming_flag(db: &Database, id: &str) -> Option<i64> {
        db.conn()
            .query_row(
                "SELECT streaming FROM messages WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn messages_have_streaming_column(db: &Database) -> bool {
        db.conn()
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM pragma_table_info('messages') WHERE name = 'streaming'
                 )",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// Randomized differential check of the one fact this change caches. A
    /// session is driven through provisional appends, settled snapshots, retried
    /// duplicates of the same id and checkpoint recovery, and after every step the
    /// index's `streaming` bit and the guard's answer have to agree with the
    /// transcript itself.
    #[test]
    fn the_streaming_bit_matches_the_transcript_under_random_appends() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut seed = 0x2545_F491_4F6C_DD1Du64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for step in 0..80 {
            let id = format!("m{}", next() % 6);
            let mut message = user_msg(&id, &format!("body {step}"), "2025-05-01T00:00:00Z");
            message.role = if next() % 4 == 0 {
                "user".into()
            } else {
                "assistant".into()
            };
            if message.role == "assistant" {
                message.status = Some(
                    if next() % 2 == 0 {
                        "streaming"
                    } else {
                        "complete"
                    }
                    .into(),
                );
            }
            let appended = append_message(&db, &session.id, &message, None);
            assert!(
                !format!("{appended:?}").contains("missing from its transcript"),
                "step {step}: the settled row could not reach the transcript: {appended:?}"
            );
            if next() % 3 == 0 {
                let _ = save_inflight_message(&db, &session.id, None, &message);
            }
            if next() % 7 == 0 {
                let _ = recover_inflight_message(&db, &session.id, next() % 2 == 0);
            }
            let records =
                dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
            for record in &records {
                assert_eq!(
                    streaming_flag(&db, &record.id),
                    Some(i64::from(record_is_streaming(record))),
                    "step {step}: the index disagrees with the transcript for {}",
                    record.id
                );
                assert_eq!(
                    streaming_assistant_indexed(&db, &session.id, &record.id).unwrap(),
                    record_is_streaming(record),
                    "step {step}: the guard disagrees with the transcript for {}",
                    record.id
                );
            }
        }
    }

    /// The guard reads the index, not the transcript: a live streaming row keeps
    /// its checkpoint even when the transcript file is gone.
    #[test]
    fn the_streaming_guard_answers_from_the_index_not_from_the_transcript() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &streaming_assistant("a1", "partial"),
            None,
        )
        .unwrap();
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        assert!(transcript.exists());
        std::fs::remove_file(&transcript).unwrap();

        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
    }

    /// The mirror image: a row the index cannot answer for is resolved from the
    /// transcript, which is what makes an unrebuilt database behave exactly as it
    /// did before the cache existed. Clearing the column *and* deleting the file
    /// makes the two sources disagree, so the answer says which one was read.
    #[test]
    fn a_message_written_before_the_streaming_column_answers_from_the_transcript() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &streaming_assistant("a1", "partial"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("UPDATE messages SET streaming = NULL WHERE id = 'a1'", [])
            .unwrap();

        // The transcript has the streaming row, and the fallback finds it.
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        // Now only the column could answer "streaming"; the file cannot. The
        // checkpoint is dropped, so the file is the source that answered.
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        std::fs::remove_file(&transcript).unwrap();
        assert!(!save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
    }

    /// The column is a cache of the transcript's last copy, so landing a terminal
    /// snapshot has to re-stamp it. A stale row would keep answering "still
    /// streaming", refuse the terminal row and lose the reply.
    #[test]
    fn the_streaming_column_tracks_the_last_copy_of_a_message() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let settled = |id: &str, text: &str| {
            let mut message = streaming_assistant(id, text);
            message.status = Some("complete".into());
            message
        };

        append_message(
            &db,
            &session.id,
            &streaming_assistant("a1", "partial"),
            None,
        )
        .unwrap();
        assert_eq!(streaming_flag(&db, "a1"), Some(1));
        append_message(
            &db,
            &session.id,
            &settled("a1", "partial and complete"),
            None,
        )
        .unwrap();
        assert_eq!(streaming_flag(&db, "a1"), Some(0));
        append_message(&db, &session.id, &streaming_assistant("a2", "second"), None).unwrap();
        assert_eq!(streaming_flag(&db, "a2"), Some(1));

        // Every row agrees with the transcript's own last copy of its id.
        let records =
            dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
        assert_eq!(records.len(), 2);
        for record in records {
            assert_eq!(
                streaming_flag(&db, &record.id),
                Some(i64::from(record_is_streaming(&record))),
                "the index disagrees with the transcript for {}",
                record.id
            );
        }
    }

    /// The column arrives through boot maintenance, not a versioned migration: no
    /// row is rewritten and no backup is taken, so a database that predates it
    /// keeps working and simply answers from the transcript until its rows are
    /// rewritten by an append.
    #[test]
    fn opening_a_database_adds_the_streaming_column() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &streaming_assistant("a1", "partial"),
            None,
        )
        .unwrap();
        assert!(messages_have_streaming_column(&db));
        db.conn()
            .execute_batch("ALTER TABLE messages DROP COLUMN streaming")
            .unwrap();
        drop(db);

        let db = Database::open(&path).unwrap();
        assert!(messages_have_streaming_column(&db));
        assert_eq!(streaming_flag(&db, "a1"), None);
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
    }
    /// A device that lost a settled row's bytes leaves the index claiming the
    /// reply is finished while the transcript still ends on the provisional row.
    /// The checkpoint is then the durable copy, so recovery has to promote it —
    /// and re-stamp the index — instead of dropping it as a settled duplicate.
    #[test]
    fn a_settled_index_row_over_a_provisional_transcript_row_still_recovers() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &streaming_assistant("a1", "partial"),
            None,
        )
        .unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial reply")
        )
        .unwrap());
        // The crash window: the index was re-stamped, the row's bytes never were.
        db.conn()
            .execute("UPDATE messages SET streaming = 0 WHERE id = 'a1'", [])
            .unwrap();

        let recovered = recover_inflight_messages(&db, false).unwrap();
        assert_eq!(recovered.len(), 1, "the reply was dropped as a duplicate");
        assert_eq!(recovered[0].1.content, "partial reply");
        assert_eq!(streaming_flag(&db, "a1"), Some(0));
        let records =
            dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
        assert_eq!(records.len(), 1);
        assert_eq!(
            record_index_text(&records[0]).as_deref(),
            Some("partial reply")
        );
    }

    /// The mirror window: the transcript lost the provisional row while the index
    /// kept it. The checkpoint is again the only copy, and the promotion has to
    /// append the row back instead of failing because the file does not have it.
    #[test]
    fn a_reply_whose_transcript_row_was_lost_is_appended_back_on_recovery() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &streaming_assistant("a1", "partial"),
            None,
        )
        .unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial reply")
        )
        .unwrap());
        // The transcript lost the row's bytes; only the index still has it.
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        std::fs::write(&transcript, "").unwrap();

        let recovered = recover_inflight_messages(&db, false).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(streaming_flag(&db, "a1"), Some(0));
        let records =
            dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
        assert_eq!(records.len(), 1, "the promoted row never reached the file");
        assert_eq!(
            record_index_text(&records[0]).as_deref(),
            Some("partial reply")
        );
    }

    #[test]
    fn inflight_checkpoint_is_promoted_as_aborted_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
            Some(&turn),
        )
        .unwrap();

        // Two checkpoints of the same reply: the file is replaced, not appended.
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "par")
        )
        .unwrap());
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        drop(db);

        // A new process: the boot sweep aborts the turn, then the checkpoint
        // becomes the aborted tail of the transcript.
        let db = Database::open(&path).unwrap();
        let recovered = recover_inflight_messages(&db, false).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].0, session.id);
        assert_eq!(recovered[0].1.content, "partial");
        assert_eq!(recovered[0].1.status.as_deref(), Some("aborted"));
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].id, "a1");
        assert_eq!(messages[1].thinking.as_deref(), Some("still thinking"));
        assert_eq!(messages[1].status.as_deref(), Some("aborted"));
        let owning: Option<String> = db
            .conn()
            .query_row("SELECT turn_id FROM messages WHERE id = 'a1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(owning.as_deref(), Some(turn.as_str()));
        // Running it again finds nothing to do.
        assert!(recover_inflight_messages(&db, false).unwrap().is_empty());
    }

    #[test]
    fn final_row_supersedes_checkpoint_and_late_checkpoint_cannot_resurrect_it() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let mut final_row = streaming_assistant("a1", "partial and complete");
        final_row.status = Some("complete".into());
        append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        // A checkpoint call that was already in flight when the final row landed.
        assert!(!save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert!(recover_inflight_message(&db, &session.id, true)
            .unwrap()
            .is_none());

        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "partial and complete");
        assert_eq!(messages[0].status.as_deref(), Some("complete"));
    }

    #[test]
    fn checkpoint_for_a_newer_fragment_survives_an_older_final_row() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a2", "second")
        )
        .unwrap());

        let mut earlier = streaming_assistant("a1", "first");
        earlier.status = Some("complete".into());
        append_message(&db, &session.id, &earlier, Some(&turn)).unwrap();
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
    }

    #[test]
    fn empty_streaming_message_is_not_checkpointed() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut empty = streaming_assistant("a1", "   ");
        empty.thinking = None;
        assert!(!save_inflight_message(&db, &session.id, None, &empty).unwrap());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &user_msg("u1", "x", "2025-05-01T00:00:00Z")
        )
        .is_err());
    }

    #[test]
    fn completed_turn_end_keeps_an_unindexed_checkpoint() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let ended = end_turn_settling(&db, &turn, "completed", None, None, false, false).unwrap();
        assert!(ended.updated);
        assert!(ended.recovered.is_none());
        assert!(
            transcripts::inflight_path(db.data_dir(), &session.id)
                .unwrap()
                .exists(),
            "outbox may still be draining; do not drop the only copy (D327)"
        );
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .is_empty());

        assert!(
            recover_inflight_messages(&db, false).unwrap().is_empty(),
            "boot leaves a completed leftover for the outbox"
        );
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        let recovered = recover_inflight_messages(&db, true).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].1.content, "partial");
        assert_eq!(recovered[0].1.status.as_deref(), Some("complete"));
        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id, "a1");
        assert_eq!(messages[0].status.as_deref(), Some("complete"));
    }

    #[test]
    fn completed_turn_end_drops_checkpoint_once_the_final_row_landed() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        let mut final_row = streaming_assistant("a1", "partial and complete");
        final_row.status = Some("complete".into());
        append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();

        let ended = end_turn_settling(&db, &turn, "completed", None, None, false, false).unwrap();
        assert!(ended.updated);
        assert!(ended.recovered.is_none());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "partial and complete");
        assert_eq!(messages[0].status.as_deref(), Some("complete"));
    }

    #[test]
    fn sidecar_loss_recovers_the_checkpoint_at_turn_end() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let ended = end_turn_settling(
            &db,
            &turn,
            "aborted",
            Some("TURN_ABORTED"),
            None,
            false,
            true,
        )
        .unwrap();
        assert!(ended.updated);
        let recovered = ended.recovered.expect("checkpoint promoted");
        assert_eq!(recovered.id, "a1");
        assert_eq!(recovered.status.as_deref(), Some("aborted"));
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "partial");

        // The final row for the same id, should it still arrive, is a no-op.
        let mut late = streaming_assistant("a1", "partial");
        late.status = Some("aborted".into());
        append_message(&db, &session.id, &late, Some(&turn)).unwrap();
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn user_stop_keeps_the_checkpoint_until_the_final_row_lands() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let ended = end_turn_settling(
            &db,
            &turn,
            "aborted",
            Some("TURN_ABORTED"),
            None,
            false,
            false,
        )
        .unwrap();
        assert!(ended.updated);
        assert!(ended.recovered.is_none());
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        let mut final_row = streaming_assistant("a1", "partial");
        final_row.status = Some("aborted".into());
        append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn delete_session_removes_the_checkpoint_file() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        let path = transcripts::inflight_path(db.data_dir(), &session.id).unwrap();
        assert!(path.exists());
        assert!(delete_session(&db, &session.id).unwrap());
        assert!(!path.exists());
        assert!(recover_inflight_messages(&db, true).unwrap().is_empty());
    }

    #[test]
    fn token_usage_history_aggregation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();

        let usage = json!({
            "inputTokens": 120,
            "outputTokens": 80,
            "cacheReadTokens": 40,
            "cacheWriteTokens": 10,
            "reasoningTokens": 20
        });

        let ended =
            end_turn_settling(&db, &turn, "completed", None, Some(&usage), false, false).unwrap();
        assert!(ended.updated);
        let ended_at: i64 = db
            .conn()
            .query_row(
                "SELECT ended_at FROM turns WHERE id = ?1",
                params![turn],
                |r| r.get(0),
            )
            .unwrap();

        let history =
            get_token_usage_history(&db, Some(ended_at - 1_000), Some(ended_at + 1_000), "day")
                .unwrap();
        let totals = history.get("totals").unwrap();
        assert_eq!(totals.get("inputTokens").unwrap().as_i64(), Some(120));
        assert_eq!(totals.get("outputTokens").unwrap().as_i64(), Some(80));
        assert_eq!(totals.get("totalTokens").unwrap().as_i64(), Some(250));
        assert_eq!(totals.get("cacheReadTokens").unwrap().as_i64(), Some(40));
        assert_eq!(totals.get("turnCount").unwrap().as_i64(), Some(1));

        let items = history.get("items").unwrap().as_array().unwrap();
        assert!(!items.is_empty());
        let active = items
            .iter()
            .find(|item| item.get("turnCount").and_then(|v| v.as_i64()) == Some(1))
            .expect("active day");
        assert_eq!(active.get("totalTokens").unwrap().as_i64(), Some(250));
    }

    #[test]
    fn token_usage_history_uses_iso_week_year() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        let usage = json!({ "inputTokens": 1, "outputTokens": 1 });
        end_turn_settling(&db, &turn, "completed", None, Some(&usage), false, false).unwrap();
        // Monday 2025-12-29 is ISO week 1 of 2026.
        let ended_at = chrono::TimeZone::with_ymd_and_hms(&chrono::Utc, 2025, 12, 29, 12, 0, 0)
            .unwrap()
            .timestamp_millis();
        db.conn()
            .execute(
                "UPDATE turns SET ended_at = ?1 WHERE id = ?2",
                params![ended_at, turn],
            )
            .unwrap();

        let history = get_token_usage_history(
            &db,
            Some(ended_at - 86_400_000),
            Some(ended_at + 86_400_000),
            "week",
        )
        .unwrap();
        let items = history.get("items").unwrap().as_array().unwrap();
        let active = items
            .iter()
            .find(|item| item.get("turnCount").and_then(|v| v.as_i64()) == Some(1))
            .expect("iso week");
        assert_eq!(
            active.get("date").and_then(|v| v.as_str()),
            Some("2026-W01")
        );
    }

    #[test]
    fn token_usage_history_defaults_to_a_bounded_window() {
        let db = test_db();
        let history = get_token_usage_history(&db, None, None, "day").unwrap();
        let items = history.get("items").unwrap().as_array().unwrap();
        assert!(items.len() >= 365);
        assert!(items.len() <= 53 * 7 + 1);
        assert_eq!(
            history
                .get("totals")
                .unwrap()
                .get("turnCount")
                .unwrap()
                .as_i64(),
            Some(0)
        );
    }

    /// A review record's identity must survive the display trim applied to a
    /// re-read transcript, or its snapshot disappears from the review.
    #[test]
    fn a_large_review_record_keeps_its_identity_under_display_trimming() {
        let hunks: Vec<Value> = (0..1_200)
            .map(|index| {
                json!({
                    "header": format!("@@ -{index},1 +{index},1 @@"),
                    "lines": [{ "type": "add", "text": "x".repeat(400) }],
                })
            })
            .collect();
        let result = json!({
            "ok": true,
            "details": {
                "root": "workspace",
                "review": {
                    "version": 1,
                    "snapshotId": "snapshot-1",
                    "messageId": "tool-1",
                    "path": "src/large.ts",
                    "operation": "edit",
                    "status": "modified",
                    "state": "active",
                    "additions": 1_200,
                    "deletions": 0,
                    "hunks": hunks,
                    "reversible": true
                }
            }
        });

        let trimmed = preview_value(result, 64 * 1024);
        assert_eq!(trimmed["details"]["root"], json!("workspace"));
        assert_eq!(
            trimmed["details"]["review"]["snapshotId"],
            json!("snapshot-1")
        );
        assert_eq!(trimmed["details"]["review"]["path"], json!("src/large.ts"));
        assert_eq!(trimmed["details"]["review"]["reversible"], json!(true));
        assert_eq!(trimmed["details"]["review"]["additions"], json!(1_200));
    }

    /// A per-call edit preview must survive the display trim applied to a
    /// re-read transcript: identity and actual counts stay parseable after
    /// `record_to_ui_for_display`, and a count the host could not compute
    /// stays absent instead of reading as zero when the hunks are cut.
    #[test]
    fn a_large_edit_preview_keeps_identity_and_counts_under_display_trimming() {
        let hunks: Vec<Value> = (0..1_200)
            .map(|index| {
                json!({
                    "header": format!("@@ -{index},1 +{index},1 @@"),
                    "lines": [{ "type": "add", "text": "x".repeat(400) }],
                })
            })
            .collect();
        let record = MessageRecord {
            id: "tool-1".into(),
            role: "tool".into(),
            tool_name: Some("Edit".into()),
            is_error: false,
            blocks: json!([{
                "type": "tool_call",
                "callId": "call-1",
                "name": "Edit",
                "args": {
                    "path": "outside/large.ts",
                    "tag": "0000",
                    "ops": "x".repeat(100_000),
                },
                "result": {
                    "ok": true,
                    "details": {
                        "root": "external",
                        "editDiff": {
                            "version": 1,
                            "path": "outside/large.ts",
                            "root": "external",
                            "operation": "edit",
                            "status": "modified",
                            "additions": 1_200,
                            "deletions": 0,
                            "hunks": hunks.clone(),
                        },
                    },
                },
                "status": "success",
            }]),
            meta: None,
            created_at: "2026-10-18T00:00:00.000Z".into(),
            announce_order: None,
            context_anchor: None,
        };

        let message = record_to_ui_for_display(record, 64 * 1024);
        let preview = &message
            .tool_result
            .as_ref()
            .expect("tool result survives display trim")["details"]["editDiff"];
        assert_eq!(preview["version"], json!(1));
        assert_eq!(preview["root"], json!("external"));
        assert_eq!(preview["path"], json!("outside/large.ts"));
        assert_eq!(preview["operation"], json!("edit"));
        assert_eq!(preview["status"], json!("modified"));
        assert_eq!(preview["additions"], json!(1_200));
        assert_eq!(preview["deletions"], json!(0));
        // The hunks were cut by the bound while the counts stayed actual.
        let cut = preview["hunks"]
            .as_array()
            .expect("hunks stay an array under display trim");
        assert!(cut
            .iter()
            .any(|hunk| hunk.as_str() == Some("[truncated for display]")));

        // An uncounted preview carries no counts; trimming its hunks must not
        // invent zeros the renderer could mistake for a real +0/-0.
        let uncounted = json!({
            "details": {
                "root": "scratch",
                "editDiff": {
                    "version": 1,
                    "path": "note.txt",
                    "root": "scratch",
                    "operation": "edit",
                    "status": "modified",
                    "hunks": hunks,
                    "reason": "fileTooLarge",
                    "truncated": true
                }
            }
        });
        let trimmed = preview_value(uncounted, 64 * 1024);
        let preview = &trimmed["details"]["editDiff"];
        assert_eq!(preview["root"], json!("scratch"));
        assert_eq!(preview["status"], json!("modified"));
        assert!(preview.get("additions").is_none());
        assert!(preview.get("deletions").is_none());
    }

    #[test]
    fn thinking_signature_roundtrips_and_legacy_json_has_none() {
        let signature = r#"[{"type":"reasoning.text","text":"trace","signature":"upstream-sig"}]"#;
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut assistant = user_msg("replay-1", "answer", "2026-01-01T00:00:00Z");
        assistant.role = "assistant".into();
        assistant.thinking = Some("trace".into());
        assistant.thinking_signature = Some(signature.into());
        assistant.thinking_redacted = Some(false);
        append_message(&db, &session.id, &assistant, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(
            records[0].blocks[0],
            json!({
                "type": "thinking",
                "text": "trace",
                "thinkingSignature": signature,
                "redacted": false,
            })
        );
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[0].thinking_signature.as_deref(),
            Some(signature)
        );
        assert_eq!(detail.messages[0].thinking_redacted, Some(false));

        let legacy = json!({
            "id": "legacy-1",
            "role": "assistant",
            "content": "answer",
            "createdAt": "2025-01-01T00:00:00Z",
            "thinking": "old trace",
        });
        let parsed: UiMessage = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.thinking.as_deref(), Some("old trace"));
        assert_eq!(parsed.thinking_signature, None);
        assert_eq!(parsed.thinking_redacted, None);
        let rewritten = serde_json::to_value(&parsed).unwrap();
        assert!(rewritten.get("thinkingSignature").is_none());
    }
}

#[cfg(test)]
mod model_selection_source_tests {
    use super::tests::test_db;
    use super::*;

    #[test]
    fn create_configure_and_query_carry_selection_source() {
        let db = test_db();
        // Default: automatic (null), never stamped as an explicit choice.
        let plain = create_session(&db, None, None, None, None, None).unwrap();
        assert_eq!(plain.model_selection_source, None);
        let wire = serde_json::to_value(&plain).unwrap();
        assert_eq!(wire["modelSelectionSource"], Value::Null);
        assert_eq!(wire["providerId"], Value::Null);

        // Create with an explicit user source, same layer as provider/model.
        let user = create_session_with_options(
            &db,
            SessionCreateOptions {
                provider_id: Some("prov".into()),
                model_id: Some("model-a".into()),
                model_selection_source: Some("user".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(user.model_selection_source.as_deref(), Some("user"));
        let reread = session_summary(&db, &user.id).unwrap().unwrap();
        assert_eq!(reread.model_selection_source.as_deref(), Some("user"));
        assert_eq!(reread.provider_id.as_deref(), Some("prov"));
        let listed = list_sessions(&db).unwrap();
        assert_eq!(
            listed
                .iter()
                .find(|row| row.id == user.id)
                .unwrap()
                .model_selection_source
                .as_deref(),
            Some("user")
        );

        // Bogus sources are rejected on create and configure.
        assert!(create_session_with_options(
            &db,
            SessionCreateOptions {
                model_selection_source: Some("composer".into()),
                ..Default::default()
            },
        )
        .is_err());
        assert!(configure_session_with_selection(
            &db,
            &user.id,
            "default",
            None,
            None,
            None,
            None,
            Some(Some("root")),
        )
        .is_err());

        // Historical configure (no source argument) preserves provenance:
        // changing provider/model without naming a source never stamps user.
        let kept = configure_session(&db, &user.id, "default", Some("prov2"), Some("model-b"))
            .unwrap()
            .unwrap();
        assert_eq!(kept.model_selection_source.as_deref(), Some("user"));
        assert_eq!(kept.model_id.as_deref(), Some("model-b"));

        // Agent/default sources stamp as given; explicit null clears to
        // automatic.
        let agent = configure_session_with_selection(
            &db,
            &user.id,
            "default",
            Some("prov3"),
            Some("model-c"),
            None,
            None,
            Some(Some("agent")),
        )
        .unwrap()
        .unwrap();
        assert_eq!(agent.model_selection_source.as_deref(), Some("agent"));
        let cleared = configure_session_with_selection(
            &db,
            &user.id,
            "default",
            None,
            None,
            None,
            None,
            Some(None),
        )
        .unwrap()
        .unwrap();
        assert_eq!(cleared.model_selection_source, None);
        assert_eq!(cleared.model_id.as_deref(), Some("model-c"));
    }
}
