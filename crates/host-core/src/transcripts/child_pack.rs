//! Independent child-payload storage: owner-scoped append-only pack
//! generations plus the small ordered refs that replace child lines in the
//! owner transcript. The owner `.jsonl` is the single authority for row
//! existence and order; a pack frame is reachable only through a ref, and a
//! ref is published only after its frame is synced.
//!
//! Format (schema 2): see scratch storage-design.md. Downgrade safety rests
//! on the DB schema gate (SCHEMA_VERSION 28 refuses older builds at startup
//! before any transcript write); this module additionally fails closed on
//! schema > 2 and on any corrupt/missing frame for a resolved row.

use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    header_line_with_schema, path_for, sniff_line_kind, swap_into_place, tagged, MessageRecord,
    TRANSCRIPT_SCHEMA,
};

/// Transcript header schema carrying child refs.
pub(crate) const PACK_SCHEMA: i64 = 2;
/// The only ref version this build reads.
pub(crate) const CHILD_REF_VERSION: u64 = 1;
/// Internal meta key stamped on Runtime shells. Its presence marks a row as
/// a projection: write paths refuse it so a shell can never overwrite the
/// full stored row.
pub(crate) const RUNTIME_CHILD_PAYLOAD_KEY: &str = "runtimeChildPayload";
/// Tool names whose arguments survive shell reduction (runtime agreement).
pub(crate) const READ_TOOL_NAMES: [&str; 4] = ["Read", "Glob", "Grep", "BrowserPreview"];

/// The body-free identity of one packed child row, as the layout indexes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct ChildRefMeta {
    pub(crate) gen: u64,
    pub(crate) off: u64,
    pub(crate) len: u64,
    pub(crate) pay: String,
    /// Owner-line message id. The frame's id is checked against this on
    /// every verified read, so a tampered owner id fails closed even
    /// when the row's body is only verified, never deserialized.
    #[serde(default)]
    pub(crate) id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) tool_name: Option<String>,
    /// `meta.nestedParentToolCallId` carried by the owner ref, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) nested_parent: Option<String>,
    /// Compact child-run-facts hint for the bounded MAIN display read,
    /// when this ref was built from an eligible single-block-category
    /// record. Absent on refs written before the hint existed: those
    /// rows materialize normally.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hint: Option<PackedChildHint>,
}

/// Compact per-row evidence for the bounded MAIN `projectChildFacts`
/// display read, stamped on new refs by [`build_ref`] and derived once
/// from the full record at pack time by
/// `sessions::child_facts::derive_packed_child_hint`. It carries only
/// the primitives the shared fact rules are pure functions of, plus the
/// uncapped content/thinking lengths the display cap verdicts are
/// re-derived from. It is evidence, not authority: the hinted frame
/// itself carries a bind over the hint and this row's identity, and a
/// read that omits a row from its hint still verifies that bind (plus
/// SHA-256 + frame id against the ref) fail-closed first — a hint-only
/// owner edit or a hint transplanted onto an unstamped older frame
/// errors instead of folding. Older readers ignore the hint field
/// entirely, and older frames carry no bind.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackedChildHint {
    pub(crate) role: String,
    pub(crate) first_agent_name: Option<String>,
    pub(crate) has_content: bool,
    pub(crate) has_thinking: bool,
    pub(crate) content_len_chars: u64,
    pub(crate) thinking_len_chars: u64,
    pub(crate) error_present: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) valid_usage: Option<crate::sessions::MessageUsage>,
}

/// One `child_ref` owner line: identity + ancestry/Task metadata + the
/// lightweight-shell facts, never block bodies.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChildRef {
    pub(crate) v: u64,
    pub(crate) gen: u64,
    pub(crate) off: u64,
    pub(crate) len: u64,
    pub(crate) pay: String,
    pub(crate) id: String,
    pub(crate) role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) tool_name: Option<String>,
    #[serde(default)]
    pub(crate) is_error: bool,
    pub(crate) created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) announce_order: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) context_anchor: Option<i64>,
    pub(crate) parent_tool_call_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) nested_parent_tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) resume: Option<String>,
    /// Original first tool-call `args`, read-tool rows only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) tool_args: Option<Value>,
    pub(crate) has_content: bool,
    pub(crate) has_thinking: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) read_result_line_count: Option<u64>,
    /// The record's original meta, verbatim (threading/status facts).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) meta: Option<Value>,
    /// Compact child-run-facts hint (see [`PackedChildHint`]). Optional
    /// and additive: refs without it deserialize to `None` and their
    /// rows materialize normally on every read path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) child_facts_hint: Option<PackedChildHint>,
}

impl ChildRef {
    pub(crate) fn meta_index(&self) -> ChildRefMeta {
        ChildRefMeta {
            gen: self.gen,
            off: self.off,
            len: self.len,
            pay: self.pay.clone(),
            id: self.id.clone(),
            call_id: self.call_id.clone(),
            tool_name: self.tool_name.clone(),
            nested_parent: self.nested_parent_tool_call_id.clone(),
            hint: self.child_facts_hint.clone(),
        }
    }
}

/// Whether a record is a child row: a non-empty `meta.parentToolCallId`
/// string. The one classification every pack path shares.
pub(crate) fn parent_tool_call_id(record: &MessageRecord) -> Option<&str> {
    record
        .meta
        .as_ref()
        .and_then(|meta| meta.get("parentToolCallId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

pub(crate) fn is_child_record(record: &MessageRecord) -> bool {
    parent_tool_call_id(record).is_some()
}

pub(crate) fn is_read_tool_name(tool_name: Option<&str>) -> bool {
    tool_name.is_some_and(|name| READ_TOOL_NAMES.contains(&name))
}

/// Refuse a projected shell at every write path.
pub(crate) fn refuse_shell(record: &MessageRecord) -> Result<()> {
    let projected = record
        .meta
        .as_ref()
        .and_then(|meta| meta.get(RUNTIME_CHILD_PAYLOAD_KEY))
        .is_some();
    if projected {
        return Err(anyhow!(
            "refusing to persist a projected child shell (message {})",
            record.id
        ));
    }
    Ok(())
}

struct TaskIdentity {
    call_id: Option<String>,
    delegation_id: Option<String>,
    resume: Option<String>,
}

/// Task identity from the record's blocks, mirroring the layout probe:
/// first tool-call block owns the call id; delegation/resume facts ride a
/// `Task` block's result details / args.
fn task_identity(record: &MessageRecord) -> TaskIdentity {
    let mut identity = TaskIdentity {
        call_id: None,
        delegation_id: None,
        resume: None,
    };
    let Some(blocks) = record.blocks.as_array() else {
        return identity;
    };
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_call") {
            continue;
        }
        if identity.call_id.is_none() {
            identity.call_id = block
                .get("callId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
        }
        // Structured delegation identity is preserved from ANY tool block
        // (an arbitrary child tool may carry result.details.delegationId);
        // the layout still only enters Task-named rows into task_calls, so
        // these rows never become false chain entries.
        if identity.delegation_id.is_none() {
            identity.delegation_id = block
                .get("result")
                .and_then(|result| result.get("details"))
                .and_then(|details| details.get("delegationId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
        }
        if block.get("name").and_then(Value::as_str) == Some("Task") && identity.resume.is_none() {
            identity.resume = block
                .get("args")
                .and_then(|args| args.get("resume"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
        }
    }
    identity
}

/// Exact-`Task` identity for the delegation-run log, mirroring the layout
/// probe (`probe_message`): top-level `toolName == "Task"`, the FIRST
/// tool-call block named `Task`, non-empty `callId`; delegation id from
/// that block's `result.details.delegationId`. Alias rows (`functions.Task`,
/// `subagent`) never qualify. Returns `(call_id, delegation_id)`.
pub(crate) fn exact_task_identity(record: &MessageRecord) -> Option<(String, Option<String>)> {
    if record.tool_name.as_deref() != Some("Task") {
        return None;
    }
    let block = record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block.get("type").and_then(Value::as_str) == Some("tool_call"))?;
    if block.get("name").and_then(Value::as_str) != Some("Task") {
        return None;
    }
    let call_id = block
        .get("callId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?
        .to_string();
    let delegation_id = block
        .get("result")
        .and_then(|result| result.get("details"))
        .and_then(|details| details.get("delegationId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    Some((call_id, delegation_id))
}

/// Text of one tool result under the JS semantics the runtime counts with:
/// string result, else `content[]` block texts (non-text block = "") joined
/// by '\n', else top-level `text`, else none.
pub(crate) fn tool_result_text(result: &Value) -> Option<String> {
    match result {
        Value::String(text) => Some(text.clone()),
        Value::Object(_) => {
            if let Some(content) = result.get("content").and_then(Value::as_array) {
                let parts: Vec<String> = content
                    .iter()
                    .map(|block| {
                        block
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string()
                    })
                    .collect();
                return Some(parts.join("\n"));
            }
            result
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_owned)
        }
        _ => None,
    }
}

/// JS `split("\n").length` line count: 0 for none/empty, else newlines + 1.
pub(crate) fn read_result_line_count(result: &Value) -> u64 {
    match tool_result_text(result) {
        Some(text) if !text.is_empty() => text.matches('\n').count() as u64 + 1,
        _ => 0,
    }
}

struct ShellFacts {
    has_content: bool,
    has_thinking: bool,
    read_result_line_count: Option<u64>,
    tool_args: Option<Value>,
}

/// The lightweight-shell facts of a record, computed once at pack time from
/// the full record. Parity with the display redact formula (rpc-design §6),
/// i.e. exactly the UiMessage fields `record_to_ui` would produce:
/// `hasContent` = the FIRST tool_call block's `text` trimmed-non-empty —
/// a tool *result* never counts (output is not content), and neither does
/// a separate text block on a tool row. `hasThinking` = any thinking
/// block's `text` (only the `text` field) trimmed-non-empty.
fn shell_facts(record: &MessageRecord) -> ShellFacts {
    let mut has_content = false;
    let mut has_thinking = false;
    let mut seen_tool_call = false;
    let mut first_result: Option<&Value> = None;
    let mut tool_args: Option<Value> = None;
    if let Some(blocks) = record.blocks.as_array() {
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("thinking") => {
                    if block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty())
                    {
                        has_thinking = true;
                    }
                }
                Some("tool_call") => {
                    if !seen_tool_call {
                        seen_tool_call = true;
                        has_content = block
                            .get("text")
                            .and_then(Value::as_str)
                            .is_some_and(|text| !text.trim().is_empty());
                    }
                    if tool_args.is_none() {
                        tool_args = block.get("args").cloned();
                    }
                    if first_result.is_none() {
                        first_result = block.get("result");
                    }
                }
                _ => {}
            }
        }
    }
    let read_result_line_count = is_read_tool_name(record.tool_name.as_deref())
        .then(|| first_result.map_or(0, read_result_line_count));
    ShellFacts {
        has_content,
        has_thinking,
        read_result_line_count,
        tool_args: if is_read_tool_name(record.tool_name.as_deref()) {
            tool_args
        } else {
            None
        },
    }
}

/// Build the ref for one packed frame of `record`.
pub(crate) fn build_ref(
    record: &MessageRecord,
    gen: u64,
    off: u64,
    len: u64,
    pay: &str,
    hint: Option<PackedChildHint>,
) -> ChildRef {
    let facts = shell_facts(record);
    let identity = task_identity(record);
    ChildRef {
        v: CHILD_REF_VERSION,
        gen,
        off,
        len,
        pay: pay.to_string(),
        id: record.id.clone(),
        role: record.role.clone(),
        tool_name: record.tool_name.clone(),
        is_error: record.is_error,
        created_at: record.created_at.clone(),
        announce_order: record.announce_order,
        context_anchor: record.context_anchor,
        parent_tool_call_id: parent_tool_call_id(record).unwrap_or_default().to_string(),
        nested_parent_tool_call_id: nested_parent_tool_call_id(record),
        call_id: identity.call_id,
        delegation_id: identity.delegation_id,
        resume: identity.resume,
        tool_args: facts.tool_args,
        has_content: facts.has_content,
        has_thinking: facts.has_thinking,
        read_result_line_count: facts.read_result_line_count,
        meta: record.meta.clone(),
        child_facts_hint: hint,
    }
}

/// The lightweight shell a Runtime read serves for a reduced child row: the
/// original record cloned minus tool bodies, plus the internal carrier.
pub(crate) fn shell_record(reference: &ChildRef) -> MessageRecord {
    let mut carrier = serde_json::json!({
        "hasContent": reference.has_content,
        "hasThinking": reference.has_thinking,
    });
    if let Some(count) = reference.read_result_line_count {
        carrier["readResultLineCount"] = Value::from(count);
    }
    let mut meta = reference
        .meta
        .clone()
        .unwrap_or_else(|| Value::Object(Default::default()));
    if let Some(fields) = meta.as_object_mut() {
        fields.insert(RUNTIME_CHILD_PAYLOAD_KEY.to_string(), carrier);
    }
    let blocks = match &reference.call_id {
        Some(call_id) => {
            let mut block = serde_json::json!({
                "type": "tool_call",
                "callId": call_id,
            });
            if let Some(name) = &reference.tool_name {
                block["name"] = Value::String(name.clone());
            }
            if let Some(args) = &reference.tool_args {
                block["args"] = args.clone();
            }
            serde_json::json!([block])
        }
        None => serde_json::json!([]),
    };
    MessageRecord {
        id: reference.id.clone(),
        role: reference.role.clone(),
        tool_name: reference.tool_name.clone(),
        is_error: reference.is_error,
        blocks,
        meta: Some(meta),
        created_at: reference.created_at.clone(),
        announce_order: reference.announce_order,
        context_anchor: reference.context_anchor,
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Top-level frame field carrying the hint bind (see `hint_bind`) on
/// hinted frames. Additive: older readers never name it, so it is
/// ignored by `MessageRecord` deserialization, by `record_to_ui`, and
/// by the prefix-digest projection (which hashes `MessageRecord`
/// values, not frame bytes).
pub(crate) const HINT_BIND_KEY: &str = "childFactsHintBind";
const HINT_BIND_DOMAIN: &[u8] = b"pi-desktop.child-facts-hint.v1\0";

/// The record's `meta.nestedParentToolCallId`, verbatim when it is a
/// string — including `Some("")`: legacy parity treats any present
/// string as nested lineage, so the ref must carry the empty spelling
/// too for every nested guard to block identically.
pub(crate) fn nested_parent_tool_call_id(record: &MessageRecord) -> Option<String> {
    record
        .meta
        .as_ref()
        .and_then(|meta| meta.get("nestedParentToolCallId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// The bind stamped inside a hinted frame: SHA-256 over the domain,
/// the record id, its parent call, its nested-parent lineage and the
/// canonical serialization of the derived hint. A tampered owner hint
/// fails against it on every projected read; a hint transplanted onto
/// an unstamped (older) frame finds no bind and also fails.
fn hint_bind(id: &str, parent: &str, nested: Option<&str>, hint: &PackedChildHint) -> String {
    fn part(hasher: &mut Sha256, bytes: &[u8]) {
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    }
    let mut hasher = Sha256::new();
    hasher.update(HINT_BIND_DOMAIN);
    part(&mut hasher, id.as_bytes());
    part(&mut hasher, parent.as_bytes());
    part(&mut hasher, &[u8::from(nested.is_some())]);
    part(&mut hasher, nested.unwrap_or_default().as_bytes());
    part(
        &mut hasher,
        serde_json::to_string(hint).unwrap_or_default().as_bytes(),
    );
    hex::encode(hasher.finalize())
}

/// A prepared pack frame plus the single hint derived for it. The
/// frame's bind and the ref's `childFactsHint` are both built from
/// this one derivation — [`build_ref`] never re-derives.
pub(crate) struct PreparedPackFrame {
    pub(crate) frame: String,
    pub(crate) hint: Option<PackedChildHint>,
}

/// The exact pack frame for `record`: the plain tagged line, plus —
/// when the record derives a hint — the bind as one extra top-level
/// field ahead of the body fields, so the existing frame checksum
/// (`pay`) covers it and the fast probe finds it without scanning the
/// body. The record itself is serialized once, as before.
pub(crate) fn prepare_frame(record: &MessageRecord) -> Result<PreparedPackFrame> {
    let hint = crate::sessions::child_facts::derive_packed_child_hint(record);
    let Some(hint_ref) = hint.as_ref() else {
        return Ok(PreparedPackFrame {
            frame: tagged("message", record)?,
            hint,
        });
    };
    let bind = hint_bind(
        &record.id,
        parent_tool_call_id(record).unwrap_or_default(),
        nested_parent_tool_call_id(record).as_deref(),
        hint_ref,
    );
    let body = tagged("message", record)?;
    let prefix = "{\"type\":\"message\",";
    let rest = body
        .strip_prefix(prefix)
        .ok_or_else(|| anyhow!("tagged message frame lacks expected prefix"))?;
    let bind_json = Value::String(bind).to_string();
    Ok(PreparedPackFrame {
        frame: format!("{prefix}\"{HINT_BIND_KEY}\":{bind_json},{rest}"),
        hint,
    })
}
/// The relocation twin of [`prepare_frame`]: stamp the bind onto an
/// already-remapped tagged frame value for `record`, then serialize.
/// Records deriving no hint serialize unchanged.
pub(crate) fn prepare_frame_value(
    record: &MessageRecord,
    frame_value: &mut Value,
) -> Result<PreparedPackFrame> {
    let hint = crate::sessions::child_facts::derive_packed_child_hint(record);
    if let Some(hint_ref) = hint.as_ref() {
        let bind = hint_bind(
            &record.id,
            parent_tool_call_id(record).unwrap_or_default(),
            nested_parent_tool_call_id(record).as_deref(),
            hint_ref,
        );
        let object = frame_value
            .as_object_mut()
            .ok_or_else(|| anyhow!("tagged message frame value must be an object"))?;
        object.insert(HINT_BIND_KEY.into(), Value::String(bind));
    }
    Ok(PreparedPackFrame {
        frame: frame_value.to_string(),
        hint,
    })
}

pub(crate) fn pack_path(data_dir: &Path, session_id: &str, gen: u64) -> Result<PathBuf> {
    path_for(data_dir, session_id, &format!(".children.gen{gen}.pack"))
}

fn pack_tmp_path(data_dir: &Path, session_id: &str, gen: u64) -> Result<PathBuf> {
    Ok(unique_tmp_path(
        &pack_path(data_dir, session_id, gen)?.with_extension("pack.tmp"),
    ))
}

/// A non-existent sibling temp path derived from `preferred`, unique per
/// call (pid + a process counter + wall-clock nanos). Publication temps are
/// created with `create_new_file`, never `File::create` on a fixed name: a
/// planted symlink or a stale temp at the fixed name can neither redirect
/// the write nor be truncated.
pub(crate) fn unique_tmp_path(preferred: &Path) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let unique = format!(
        ".tmp{}-{}-{nanos}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let mut name = preferred
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    name.push_str(&unique);
    preferred.with_file_name(name)
}

/// Create `path` exclusively (`O_CREAT|O_EXCL`): fails rather than follow a
/// symlink or truncate whatever already sits there.
pub(crate) fn create_new_file(path: &Path) -> Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("create {} exclusively", path.display()))
}

/// Existing pack generations for a session, ascending.
pub(crate) fn list_gens(data_dir: &Path, session_id: &str) -> Vec<u64> {
    let prefix = format!("{session_id}.children.gen");
    let mut gens = Vec::new();
    if let Ok(entries) = fs::read_dir(super::base_dir(data_dir)) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some(rest) = name
                .strip_prefix(prefix.as_str())
                .and_then(|rest| rest.strip_suffix(".pack"))
            {
                if let Ok(gen) = rest.parse::<u64>() {
                    gens.push(gen);
                }
            }
        }
    }
    gens.sort_unstable();
    gens
}

pub(crate) fn next_gen(data_dir: &Path, session_id: &str) -> u64 {
    list_gens(data_dir, session_id)
        .last()
        .map_or(0, |gen| gen + 1)
}

pub(crate) fn current_gen(data_dir: &Path, session_id: &str) -> Option<u64> {
    list_gens(data_dir, session_id).pop()
}

fn delete_gens_except(data_dir: &Path, session_id: &str, keep: Option<u64>) {
    for gen in list_gens(data_dir, session_id) {
        if Some(gen) != keep {
            let _ = fs::remove_file(pack_path(data_dir, session_id, gen).unwrap());
        }
    }
}

/// Remove every pack generation and temp for a session (deletion path).
pub(crate) fn remove_packs(data_dir: &Path, session_id: &str) {
    super::delegation_runs::invalidate(data_dir, session_id);
    let prefix = format!("{session_id}.children.");
    if let Ok(entries) = fs::read_dir(super::base_dir(data_dir)) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name
                .to_str()
                .is_some_and(|name| name.starts_with(prefix.as_str()))
            {
                if let Err(error) = fs::remove_file(entry.path()) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        tracing::warn!(path = %entry.path().display(), %error, "pack cleanup failed");
                    }
                }
            }
        }
    }
}

/// One session's pack/transcript write lock. Owner-transcript appends,
/// migration and generation publication for one session serialize on it;
/// reads never take it except migration itself. Implemented as a
/// condvar-backed mutex held by `Arc` in the registry: no leaked boxes,
/// dropping the guard releases the lock.
struct LockInner {
    locked: Mutex<bool>,
    available: std::sync::Condvar,
}

pub(crate) struct SessionWriteGuard {
    inner: std::sync::Arc<LockInner>,
}

impl Drop for SessionWriteGuard {
    fn drop(&mut self) {
        let mut locked = self
            .inner
            .locked
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        *locked = false;
        self.inner.available.notify_one();
    }
}

pub(crate) fn session_write_lock(data_dir: &Path, session_id: &str) -> SessionWriteGuard {
    let inner = session_lock_inner(data_dir, session_id);
    let mut locked = inner
        .locked
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    while *locked {
        locked = inner
            .available
            .wait(locked)
            .unwrap_or_else(|poison| poison.into_inner());
    }
    *locked = true;
    drop(locked);
    SessionWriteGuard { inner }
}

fn session_lock_inner(data_dir: &Path, session_id: &str) -> std::sync::Arc<LockInner> {
    type Registry = Mutex<HashMap<PathBuf, std::sync::Arc<LockInner>>>;
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    let registry = REGISTRY.get_or_init(|| Mutex::new(HashMap::new()));
    let path = super::transcript_path(data_dir, session_id)
        .unwrap_or_else(|_| super::base_dir(data_dir).join(session_id));
    let mut guard = registry.lock().unwrap_or_else(|poison| poison.into_inner());
    guard
        .entry(path)
        .or_insert_with(|| {
            std::sync::Arc::new(LockInner {
                locked: Mutex::new(false),
                available: std::sync::Condvar::new(),
            })
        })
        .clone()
}

/// Non-blocking variant of [`session_write_lock`]: `None` while a
/// writer holds the session (the caller stands down instead of
/// racing it). Cleanup paths that must never queue behind — or
/// deadlock against — an active writer use this.
pub(crate) fn try_session_write_lock(
    data_dir: &Path,
    session_id: &str,
) -> Option<SessionWriteGuard> {
    let inner = session_lock_inner(data_dir, session_id);
    let mut locked = inner
        .locked
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if *locked {
        return None;
    }
    *locked = true;
    drop(locked);
    Some(SessionWriteGuard { inner })
}

/// The header schema of a transcript file, `None` when the file is missing.
pub(crate) fn file_schema(data_dir: &Path, session_id: &str) -> Result<Option<i64>> {
    let path = super::transcript_path(data_dir, session_id)?;
    file_schema_at(&path)
}

pub(crate) fn file_schema_at(path: &Path) -> Result<Option<i64>> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let mut line = String::new();
    if BufReader::new(&mut file).read_line(&mut line)? == 0 {
        return Ok(Some(TRANSCRIPT_SCHEMA));
    }
    let schema = serde_json::from_str::<Value>(line.trim())
        .ok()
        .and_then(|value| value.get("schema").and_then(Value::as_i64))
        .unwrap_or(1);
    if schema > PACK_SCHEMA {
        return Err(anyhow!(
            "unsupported transcript schema {schema} in {} (supported <= {PACK_SCHEMA})",
            path.display()
        ));
    }
    Ok(Some(schema))
}

/// Whether a v1-line stream holds any child row (bounded substring probe,
/// confirmed by parse on the hit).
fn stream_has_child(path: &Path) -> Result<bool> {
    #[cfg(test)]
    super::read_stats::count_stream_has_child_scan();
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(false);
        }
        // A committed ref is a child row too: a schema-1 header over
        // packed refs (crash-interrupted publish shape) must migrate --
        // and repack -- on first useful read, not just on append.
        if sniff_line_kind(line.trim_end()) == Some("child_ref") {
            return Ok(true);
        }
        if sniff_line_kind(line.trim_end()) != Some("message")
            || !line.contains("\"parentToolCallId\":\"")
        {
            continue;
        }
        let parsed: Value = match serde_json::from_str(line.trim()) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if parsed
            .get("meta")
            .and_then(|meta| meta.get("parentToolCallId"))
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty())
        {
            return Ok(true);
        }
    }
}

pub(crate) fn fsync_dir(dir: &Path) {
    if let Ok(handle) = File::open(dir) {
        let _ = handle.sync_data();
    }
}

/// Checked directory sync for durability-ordered publish sequences
/// (scoped-delete intent): unlike [`fsync_dir`], which swallows every
/// failure, this reports them so the caller can refuse to rename on a
/// failed sync (nothing has been published yet) instead of silently
/// claiming durability it does not have.
///
/// Unix: open the directory and `sync_all`. Windows: there is no
/// in-tree verified portable directory-flush primitive (opening a
/// directory handle for flushing needs `CreateFileW` with
/// `FILE_FLAG_BACKUP_SEMANTICS`, whose NTFS flush semantics are not
/// established here), so this returns an unsupported error and
/// callers fall back to the legacy best-effort [`fsync_dir`] path —
/// never a refusal to delete, and never a false durability claim.
/// The Windows branch choice is escalated to the caller of the
/// scoped-delete work; see the phase report.
pub(crate) fn fsync_dir_checked(dir: &Path) -> Result<()> {
    #[cfg(test)]
    if dir_sync_failure_armed_for(dir) {
        anyhow::bail!("injected directory sync failure for {}", dir.display());
    }
    #[cfg(unix)]
    {
        let handle =
            File::open(dir).with_context(|| format!("open directory {}", dir.display()))?;
        handle
            .sync_all()
            .with_context(|| format!("sync directory {}", dir.display()))
    }
    #[cfg(windows)]
    {
        let _ = dir;
        Err(anyhow!(
            "directory sync unsupported on windows; legacy best-effort path required"
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = dir;
        Err(anyhow!("directory sync unsupported on this platform"))
    }
}

/// Whether the checked directory sync is supported-and-checked on
/// this platform (Unix today). Callers that must not silently lose
/// durability use this to choose the legacy fallback explicitly.
pub(crate) fn dir_sync_checked_supported() -> bool {
    cfg!(unix)
}

#[cfg(test)]
static DIR_SYNC_FAILURES: std::sync::OnceLock<std::sync::Mutex<Vec<(String, usize)>>> =
    std::sync::OnceLock::new();

/// Test-only one-shot directory-sync failure, keyed by a path
/// fragment so parallel tests never consume another's injection.
/// `skip` matching checked syncs pass first; the next one fails.
#[cfg(test)]
pub(crate) fn arm_dir_sync_failure_for_test(path_fragment: &str) {
    arm_dir_sync_failure_after_for_test(path_fragment, 0);
}

#[cfg(test)]
pub(crate) fn arm_dir_sync_failure_after_for_test(path_fragment: &str, skip: usize) {
    DIR_SYNC_FAILURES
        .get_or_init(|| std::sync::Mutex::new(Vec::new()))
        .lock()
        .unwrap()
        .push((path_fragment.to_string(), skip));
}

#[cfg(test)]
fn dir_sync_failure_armed_for(dir: &Path) -> bool {
    let Some(registered) = DIR_SYNC_FAILURES.get() else {
        return false;
    };
    let text = dir.to_string_lossy().into_owned();
    let mut registered = registered.lock().unwrap();
    let Some(index) = registered
        .iter()
        .position(|(fragment, _)| text.contains(fragment.as_str()))
    else {
        return false;
    };
    if registered[index].1 > 0 {
        registered[index].1 -= 1;
        return false;
    }
    registered.remove(index);
    true
}
/// Refuse a symlinked pack path: pack files are app-owned siblings, and a
/// planted link must not redirect frame writes or reads outside the
/// sessions directory.
fn refuse_symlink_pack(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(anyhow!("child pack path is a symlink: {}", path.display()))
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("stat {}", path.display())),
    }
}

/// Append one frame to a pack generation and sync it. Returns (off, len, pay).
/// Caller holds the session write lock and must publish the ref only after
/// this returns.
pub(crate) fn append_frame(
    data_dir: &Path,
    session_id: &str,
    gen: u64,
    frame: &str,
) -> Result<(u64, u64, String)> {
    let path = pack_path(data_dir, session_id, gen)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    refuse_symlink_pack(&path)?;
    let existed = path.exists();
    let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
    let off = file.metadata()?.len();
    file.write_all(frame.as_bytes())?;
    file.flush()?;
    file.sync_data()
        .with_context(|| format!("flush {}", path.display()))?;
    if !existed {
        // The generation file itself is new: its directory entry must be
        // durable before any ref can point at it.
        if let Some(parent) = path.parent() {
            fsync_dir(parent);
        }
    }
    Ok((off, frame.len() as u64, sha256_hex(frame.as_bytes())))
}

/// Random-access frame reader over pack generations.
pub(crate) struct PackReader {
    data_dir: PathBuf,
    session_id: String,
    file: Option<File>,
    open_gen: Option<u64>,
}

impl PackReader {
    pub(crate) fn new(data_dir: &Path, session_id: &str) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            session_id: session_id.to_string(),
            file: None,
            open_gen: None,
        }
    }

    /// Verify one frame before its hint may fold, without deserializing
    /// its body: the frame bytes must hash to `meta.pay`, carry exactly
    /// this id, and — when the ref carries a hint — carry the bind for
    /// that hint plus this ref's id/parent/nested lineage as its
    /// top-level `childFactsHintBind` field. A hint-only owner edit
    /// (usage, name, verdicts, parent) therefore fails closed here, and
    /// a hint transplanted onto an older unstamped frame finds no bind
    /// and fails too. Any failure is a hard error exactly like a
    /// resolved read of a corrupt frame.
    pub(crate) fn verify_frame_for_hint_omission(
        &mut self,
        meta: &ChildRefMeta,
        reference: &ChildRef,
    ) -> Result<()> {
        let frame = self.read_frame_bytes(meta)?;
        let frame_id = frame_string_field_probe(&frame, "id").ok_or_else(|| {
            anyhow!(
                "packed child frame carries no readable top-level id at gen {} off {}",
                meta.gen,
                meta.off
            )
        })?;
        if frame_id != reference.id {
            return Err(anyhow!(
                "packed child frame id mismatch: ref {:?}, frame {:?}",
                reference.id,
                frame_id
            ));
        }
        if let Some(hint) = &reference.child_facts_hint {
            let expected = hint_bind(
                &reference.id,
                &reference.parent_tool_call_id,
                reference.nested_parent_tool_call_id.as_deref(),
                hint,
            );
            let found = frame_string_field_probe(&frame, HINT_BIND_KEY);
            if found.as_deref() != Some(expected.as_str()) {
                return Err(anyhow!(
                    "packed child frame hint bind mismatch at gen {} off {}",
                    meta.gen,
                    meta.off
                ));
            }
        }
        Ok(())
    }

    /// Verify one retained frame to the same acceptance bar as
    /// [`Self::read_record`] without deserializing a `MessageRecord`,
    /// and return its projected `messages` index columns. The frame
    /// bytes are read and hashed once; the columns come from a shape parse
    /// of that same buffer whose field types mirror `MessageRecord`
    /// (`blocks`/`meta` materialize as `Value`, as they do there), so the
    /// acceptance bar is identical — a frame this rejects fails the full
    /// deserialize too, and vice versa. Callers treat any failure as "not
    /// eligible" and fall back to the full validating read.
    pub(crate) fn verify_retained_frame_with_columns(
        &mut self,
        meta: &ChildRefMeta,
        expected_id: &str,
    ) -> Result<IndexColumns> {
        let frame = self.read_frame_bytes(meta)?;
        let shape: FrameColumnsShape =
            serde_json::from_str(&frame).context("decode packed child frame columns")?;
        if shape.id != expected_id {
            return Err(anyhow!(
                "packed child frame id mismatch: ref {expected_id:?}, frame {:?}",
                shape.id
            ));
        }
        let streaming = shape.role == "assistant"
            && shape
                .meta
                .as_ref()
                .and_then(|meta| meta.get("status"))
                .and_then(Value::as_str)
                == Some("streaming");
        Ok(IndexColumns {
            text: index_text(&shape.role, &shape.blocks),
            role: shape.role,
            tool_name: shape.tool_name,
            is_error: shape.is_error,
            created_at_ms: crate::db::ts_to_ms(&shape.created_at),
            streaming: i64::from(streaming),
        })
    }

    /// Resolve and verify one frame. Any failure is a hard error: a resolved
    /// row is never served truncated or substituted.
    pub(crate) fn read_record(
        &mut self,
        meta: &ChildRefMeta,
        expected_id: &str,
    ) -> Result<MessageRecord> {
        #[cfg(test)]
        super::read_stats::count_pack_record_deserialize();
        let record = self.read_frame_bytes(meta)?;
        let parsed: MessageRecord =
            serde_json::from_str(&record).context("decode packed child frame")?;
        if parsed.id != expected_id {
            return Err(anyhow!(
                "packed child frame id mismatch: ref {expected_id:?}, frame {:?}",
                parsed.id
            ));
        }
        Ok(parsed)
    }

    pub(crate) fn read_frame_bytes(&mut self, meta: &ChildRefMeta) -> Result<String> {
        #[cfg(test)]
        super::read_stats::count_pack_frame_read();
        if self.open_gen != Some(meta.gen) {
            let path = pack_path(&self.data_dir, &self.session_id, meta.gen)?;
            refuse_symlink_pack(&path)?;
            // A missing generation under a layout the caller already holds
            // is the stale-layout race (the writer published a new
            // generation and reclaimed this one since the layout was
            // taken): report it as a boundary failure so layout recovery
            // rebuilds once. On a fresh layout the rebuild repeats the
            // same answer and the read fails closed with that context.
            self.file = Some(match File::open(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Err(super::layout::invalid_boundary())
                }
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("open child pack {}", path.display()))
                }
            });
            self.open_gen = Some(meta.gen);
        }
        let file = self.file.as_mut().expect("pack opened above");
        let pack_len = file.metadata().context("stat child pack")?.len();
        let frame_end = meta
            .off
            .checked_add(meta.len)
            .ok_or_else(|| anyhow!("packed child frame range overflow"))?;
        if frame_end > pack_len {
            // Same stale-generation race as a missing pack: the layout may
            // predate a repack. Boundary failure, not a corruption verdict.
            return Err(super::layout::invalid_boundary());
        }
        let len =
            usize::try_from(meta.len).map_err(|_| anyhow!("packed child frame length overflow"))?;
        let mut buf = vec![0u8; len];
        file.seek(SeekFrom::Start(meta.off))
            .context("seek child pack")?;
        match file.read_exact(&mut buf) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {
                return Err(super::layout::invalid_boundary())
            }
            Err(error) => return Err(error).context("read child pack frame (truncated pack)"),
        }
        #[cfg(test)]
        super::read_stats::count_pack_bytes_read(buf.len());
        if sha256_hex(&buf) != meta.pay {
            return Err(anyhow!(
                "child pack frame checksum mismatch at gen {} off {}",
                meta.gen,
                meta.off
            ));
        }
        String::from_utf8(buf).context("packed child frame is not UTF-8")
    }
}

/// The acceptance shape of a persisted record row (owner `message` line
/// or pack frame body): identical field names and types to
/// `MessageRecord`, except `blocks`/`meta` traverse as `IgnoredAny`
/// instead of materializing `Value` trees. `meta` as `Option<IgnoredAny>`
/// still accepts every JSON spelling `Option<Value>` accepts. If a line
/// decodes as this shape it decodes as a `MessageRecord`; the converse
/// can fail only where this shape is stricter (none today for these
/// fields), which callers treat as ineligible and fall back.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)] // field types are the gate; only `id` is read back
pub(crate) struct RetainedRecordShape {
    pub(crate) id: String,
    pub(crate) role: String,
    #[serde(default)]
    pub(crate) tool_name: Option<String>,
    #[serde(default)]
    pub(crate) is_error: bool,
    pub(crate) blocks: serde::de::IgnoredAny,
    #[serde(default)]
    pub(crate) meta: Option<serde::de::IgnoredAny>,
    pub(crate) created_at: String,
    #[serde(default)]
    pub(crate) announce_order: Option<i64>,
    #[serde(default)]
    pub(crate) context_anchor: Option<i64>,
}

/// One record's projected `messages` index columns — the values
/// `insert_index_row` writes — derivable without a full
/// `MessageRecord` deserialize of a packed frame (the frame shape parse
/// in [`PackReader::verify_retained_frame_with_columns`] carries exactly
/// the fields this needs).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct IndexColumns {
    pub(crate) role: String,
    pub(crate) tool_name: Option<String>,
    pub(crate) is_error: bool,
    pub(crate) text: Option<String>,
    pub(crate) created_at_ms: i64,
    pub(crate) streaming: i64,
}

/// The shape parsed to project index columns from a frame body: every
/// field carries the identical serde type as `MessageRecord`, so decode
/// acceptance matches the full deserialize exactly.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrameColumnsShape {
    id: String,
    role: String,
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    is_error: bool,
    blocks: Value,
    #[serde(default)]
    meta: Option<Value>,
    created_at: String,
}

/// The `messages.text` index column for one record: the concatenated
/// `text` of its text blocks, `None` for tool rows and for records with
/// no text block at all. An explicit empty text block is `Some("")` —
/// the value `ui_to_record` stores for an empty message — never folded
/// into the absence `None`: the two are distinct stored columns and
/// the splice's strict survivor check must not conflate them (a legacy
/// `NULL` over an explicit-empty row is drift the full reseat repairs).
/// This is the single definition `sessions::record_index_text` applies
/// to whole records and the splice path applies to retained frames.
pub(crate) fn index_text(role: &str, blocks: &Value) -> Option<String> {
    if role == "tool" {
        return None;
    }
    let mut seen_text_block = false;
    let mut text = String::new();
    for block in blocks.as_array().into_iter().flatten() {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            seen_text_block = true;
            if let Some(part) = block.get("text").and_then(Value::as_str) {
                text.push_str(part);
            }
        }
    }
    seen_text_block.then_some(text)
}

/// Validate one tagged record line/frame body against
/// [`RetainedRecordShape`], returning its id. Any failure is a hard error
/// with the same acceptance as a `MessageRecord` deserialize.
pub(crate) fn validate_retained_shape(line: &str) -> Result<String> {
    let shape: RetainedRecordShape =
        serde_json::from_str(line).context("decode retained record shape")?;
    Ok(shape.id)
}

/// Exact physical coverage: the referenced `(gen, off, len)` intervals
/// tile every pack generation present for the session, byte for byte,
/// with no gaps, overlaps, extra generations, or symlink packs. A spliced
/// superseded frame (orphan bytes inside a generation) or any stale
/// generation breaks the tiling and returns false, which makes the
/// caller fall back to the full validating repack that reclaims them.
pub(crate) fn pack_coverage_exact(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
) -> bool {
    let on_disk = list_gens(data_dir, session_id);
    let mut referenced: Vec<u64> = metas.iter().map(|m| m.gen).collect();
    referenced.sort_unstable();
    referenced.dedup();
    if on_disk != referenced {
        return false;
    }
    for gen in &referenced {
        let Ok(path) = pack_path(data_dir, session_id, *gen) else {
            return false;
        };
        if refuse_symlink_pack(&path).is_err() {
            return false;
        }
        let Ok(len) = fs::metadata(&path).map(|m| m.len()) else {
            return false;
        };
        let mut intervals: Vec<(u64, u64)> = metas
            .iter()
            .filter(|m| m.gen == *gen)
            .map(|m| (m.off, m.len))
            .collect();
        intervals.sort_unstable();
        let mut cursor: u64 = 0;
        for (off, len) in intervals {
            if off != cursor || len == 0 {
                return false;
            }
            let Some(end) = cursor.checked_add(len) else {
                return false;
            };
            cursor = end;
        }
        if cursor != len {
            return false;
        }
    }
    true
}

/// Fast top-level string-field probe over one verified frame's bytes:
/// scan the outer object for the named key at depth one, skipping
/// nested values and string contents, so a tampered value anywhere in
/// the body or a missing field fails the probe instead of being
/// trusted. Stamp fields sit ahead of the (potentially large) body.
fn frame_string_field_probe(frame: &str, key: &str) -> Option<String> {
    fn scan_string(bytes: &[u8], mut index: usize) -> Option<usize> {
        index += 1;
        while index < bytes.len() {
            match bytes[index] {
                b'\\' => index += 2,
                b'"' => return Some(index + 1),
                _ => index += 1,
            }
        }
        None
    }
    fn quoted(key: &str) -> String {
        serde_json::to_string(key).unwrap_or_default()
    }
    let wanted = quoted(key);
    let bytes = frame.as_bytes();
    let mut depth = 0usize;
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                let start = index;
                let end = scan_string(bytes, index)?;
                if depth == 1 && &bytes[start..end] == wanted.as_bytes() {
                    let mut cursor = end;
                    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                        cursor += 1;
                    }
                    if cursor >= bytes.len() || bytes[cursor] != b':' {
                        return None;
                    }
                    cursor += 1;
                    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                        cursor += 1;
                    }
                    if cursor >= bytes.len() || bytes[cursor] != b'"' {
                        return None;
                    }
                    let value_end = scan_string(bytes, cursor)?;
                    return serde_json::from_slice::<String>(&bytes[cursor..value_end]).ok();
                }
                index = end;
            }
            b'{' | b'[' => {
                depth += 1;
                index += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                index += 1;
            }
            _ => index += 1,
        }
    }
    None
}

pub(crate) fn parse_ref_line(line: &str) -> Result<ChildRef> {
    let reference: ChildRef = serde_json::from_str(line.trim()).context("decode child_ref line")?;
    if reference.v != CHILD_REF_VERSION {
        return Err(anyhow!(
            "unsupported child_ref version {} (supported {CHILD_REF_VERSION})",
            reference.v
        ));
    }
    Ok(reference)
}

/// Rewrite a v1 owner file (already known to hold child rows) into schema 2:
/// child frames go to a fresh pack generation, refs take their physical
/// places, every other line is copied verbatim. Caller holds the session
/// write lock. Publication order: pack synced and renamed before the owner
/// swap, superseded generations deleted after.
fn migrate_locked(data_dir: &Path, session_id: &str, session_created_at: &str) -> Result<()> {
    let path = super::transcript_path(data_dir, session_id)?;
    let gen = next_gen(data_dir, session_id);
    let pack_tmp = pack_tmp_path(data_dir, session_id, gen)?;
    let owner_tmp = unique_tmp_path(&path.with_extension("jsonl.tmp"));
    let outcome: Result<()> = (|| {
        let file = File::open(&path).with_context(|| format!("read {}", path.display()))?;
        let mut reader = BufReader::new(file);
        let mut pack = create_new_file(&pack_tmp)?;
        let mut owner = BufWriter::new(create_new_file(&owner_tmp)?);
        // Header first: preserve the original session identity under the
        // schema-2 line, so the owner temp is publishable in one pass.
        let mut line = String::new();
        let (sid, created) = if reader.read_line(&mut line)? > 0 {
            match serde_json::from_str::<Value>(line.trim()) {
                Ok(value) => (
                    value
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or(session_id)
                        .to_string(),
                    value
                        .get("createdAt")
                        .and_then(Value::as_str)
                        .unwrap_or(session_created_at)
                        .to_string(),
                ),
                Err(_) => (session_id.to_string(), session_created_at.to_string()),
            }
        } else {
            (session_id.to_string(), session_created_at.to_string())
        };
        owner.write_all(header_line_with_schema(&sid, &created, PACK_SCHEMA)?.as_bytes())?;
        owner.write_all(b"\n")?;
        let mut old_pack = PackReader::new(data_dir, session_id);
        let mut off: u64 = 0;
        loop {
            line.clear();
            if reader.read_line(&mut line)? == 0 {
                break;
            }
            let terminated = line.ends_with('\n');
            let trimmed = line.trim_end();
            match sniff_line_kind(trimmed) {
                Some("message") => {
                    let record: MessageRecord = serde_json::from_str(trimmed)
                        .context("decode transcript message during migration")?;
                    if is_child_record(&record) {
                        if !terminated {
                            // Torn final child line: never acknowledged,
                            // dropped like every other torn child_ref.
                            continue;
                        }
                        let PreparedPackFrame { frame, hint } = prepare_frame(&record)?;
                        pack.write_all(frame.as_bytes())?;
                        let reference = build_ref(
                            &record,
                            gen,
                            off,
                            frame.len() as u64,
                            &sha256_hex(frame.as_bytes()),
                            hint,
                        );
                        off += frame.len() as u64;
                        owner.write_all(tagged("child_ref", &reference)?.as_bytes())?;
                        owner.write_all(b"\n")?;
                    } else {
                        owner.write_all(line.as_bytes())?;
                    }
                }
                Some("child_ref") => {
                    if !terminated {
                        // Torn final ref: dropped, never copied forward
                        // pointing at a generation this publish deletes.
                        continue;
                    }
                    // A committed ref already in the file is REPACked into
                    // the new generation (frame bytes verbatim, verified),
                    // never copied: copying would leave it pointing at the
                    // superseded generation deleted below.
                    let reference = parse_ref_line(trimmed)?;
                    let meta = reference.meta_index();
                    let frame = old_pack.read_frame_bytes(&meta)?;
                    let record: MessageRecord =
                        serde_json::from_str(&frame).context("decode packed child frame")?;
                    if record.id != reference.id {
                        return Err(anyhow!(
                            "packed child frame id mismatch during migration: ref {:?}, frame {:?}",
                            reference.id,
                            record.id
                        ));
                    }
                    let PreparedPackFrame { frame, hint } = prepare_frame(&record)?;
                    pack.write_all(frame.as_bytes())?;
                    let repacked = build_ref(
                        &record,
                        gen,
                        off,
                        frame.len() as u64,
                        &sha256_hex(frame.as_bytes()),
                        hint,
                    );
                    off += frame.len() as u64;
                    owner.write_all(tagged("child_ref", &repacked)?.as_bytes())?;
                    owner.write_all(b"\n")?;
                }
                _ => {
                    owner.write_all(line.as_bytes())?;
                }
            }
        }
        // Explicit flush+sync on BOTH writers before anything publishes:
        // a dropped BufWriter would swallow the final flush error and
        // publish a torn owner/pack pair.
        pack.flush()?;
        pack.sync_all()?;
        owner.flush()?;
        owner.get_ref().sync_all()?;
        drop(owner);
        drop(pack);
        Ok(())
    })();
    if let Err(error) = outcome {
        let _ = fs::remove_file(&pack_tmp);
        let _ = fs::remove_file(&owner_tmp);
        return Err(error);
    }
    publish_generation(
        data_dir, session_id, gen, &path, &pack_tmp, &owner_tmp, false,
    )
}

fn publish_generation(
    data_dir: &Path,
    session_id: &str,
    gen: u64,
    owner_path: &Path,
    pack_tmp: &Path,
    owner_tmp: &Path,
    checked: bool,
) -> Result<()> {
    let pack = pack_path(data_dir, session_id, gen)?;
    fs::rename(pack_tmp, &pack)
        .with_context(|| format!("publish child pack {}", pack.display()))?;
    if let Some(parent) = owner_path.parent() {
        if checked && dir_sync_checked_supported() {
            fsync_dir_checked(parent)?;
        } else {
            fsync_dir(parent);
        }
    }
    swap_into_place(owner_tmp, owner_path)?;
    if let Some(parent) = owner_path.parent() {
        if checked && dir_sync_checked_supported() {
            fsync_dir_checked(parent)?;
        } else {
            fsync_dir(parent);
        }
    }
    delete_gens_except(data_dir, session_id, Some(gen));
    super::layout::invalidate(data_dir, session_id);
    super::delegation_runs::invalidate(data_dir, session_id);
    Ok(())
}

/// File stamp a proven childless v1 stream is remembered by: identity,
/// length and modification time must all still match for the negative to
/// be reused. Any append (a later child row, a completed torn tail) or
/// rewrite changes at least the length or the identity, so the next read
/// rescans and migrates exactly as an uncached check would.
#[derive(Clone, PartialEq, Eq)]
struct V1NegativeStamp {
    identity: super::layout::FileIdentity,
    len: u64,
    modified: SystemTime,
}

fn v1_negative_stamp(path: &Path) -> Option<V1NegativeStamp> {
    let metadata = fs::metadata(path).ok()?;
    Some(V1NegativeStamp {
        identity: super::layout::file_identity(path, &metadata),
        len: metadata.len(),
        modified: metadata.modified().ok()?,
    })
}

static V1_NEGATIVE: OnceLock<Mutex<HashMap<PathBuf, V1NegativeStamp>>> = OnceLock::new();

fn v1_negative_cached(path: &Path, stamp: &V1NegativeStamp) -> bool {
    V1_NEGATIVE
        .get()
        .and_then(|cache| cache.lock().ok())
        .and_then(|cache| cache.get(path).cloned())
        .as_ref()
        == Some(stamp)
}

fn remember_v1_negative(path: &Path, stamp: V1NegativeStamp) {
    let cache = V1_NEGATIVE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache.lock() {
        if cache.len() > 1024 {
            cache.clear();
        }
        cache.insert(path.to_path_buf(), stamp);
    }
}

fn forget_v1_negative(path: &Path) {
    if let Some(cache) = V1_NEGATIVE.get() {
        if let Ok(mut cache) = cache.lock() {
            cache.remove(path);
        }
    }
}

/// Whether an already-validated layout proves this v1 file childless, so
/// the O(bytes) stream probe can be skipped. The layout is trusted only
/// in its currency-checked form: it must carry an available file identity
/// matching the file now, describe exactly the file's current length
/// (a shorter `file_len` means appended or torn-tail bytes the layout
/// never classified), have complete per-row parent/child vectors, an
/// empty parent pool, and no parented or packed row. Anything else —
/// hand-built layouts, stale snapshots, partial vectors — falls through
/// to the stream probe.
fn layout_proves_no_child(layout: &super::layout::TranscriptLayout, path: &Path) -> bool {
    if !layout.identity.is_available() {
        return false;
    }
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if metadata.len() != layout.file_len
        || super::layout::file_identity(path, &metadata) != layout.identity
    {
        return false;
    }
    let rows = layout.message_offsets.len();
    if layout.message_parent.len() != rows
        || layout.message_child.len() != rows
        || !layout.parent_call_ids.is_empty()
    {
        return false;
    }
    layout.message_parent.iter().all(Option::is_none)
        && layout.message_child.iter().all(Option::is_none)
}

/// First-use migration entry for resolving reads and child appends. Returns
/// true when this call migrated the file (callers holding a layout must
/// discard it). Schema > supported fails closed here.
pub(crate) fn migrate_if_needed(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
) -> Result<bool> {
    migrate_if_needed_inner(data_dir, session_id, session_created_at, None)
}

/// `migrate_if_needed` for a caller already holding a layout (the bounded
/// windowed reads): a currency-validated layout that proves the v1 file
/// childless answers the check without rescanning the stream, and the
/// remembered-negative stamp covers repeated unlaid-out reads. Any doubt
/// falls through to the exact stream probe, so a later child row or a
/// changed file always migrates as before.
pub(crate) fn migrate_if_needed_with_layout(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    layout: &super::layout::TranscriptLayout,
) -> Result<bool> {
    migrate_if_needed_inner(data_dir, session_id, session_created_at, Some(layout))
}

fn migrate_if_needed_inner(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    layout: Option<&super::layout::TranscriptLayout>,
) -> Result<bool> {
    let schema = file_schema(data_dir, session_id)?;
    match schema {
        None | Some(PACK_SCHEMA) => Ok(false),
        Some(1) => {
            let path = super::transcript_path(data_dir, session_id)?;
            if layout.is_some_and(|layout| layout_proves_no_child(layout, &path)) {
                return Ok(false);
            }
            let before = v1_negative_stamp(&path);
            if before
                .as_ref()
                .is_some_and(|stamp| v1_negative_cached(&path, stamp))
            {
                return Ok(false);
            }
            if !stream_has_child(&path)? {
                // Remember the negative only when the file stood still
                // across the scan; a change during the scan may have
                // appended a child the scan never reached.
                if let Some(stamp) = &before {
                    if v1_negative_stamp(&path).as_ref() == Some(stamp) {
                        remember_v1_negative(&path, stamp.clone());
                    }
                }
                return Ok(false);
            }
            forget_v1_negative(&path);
            let _guard = session_write_lock(data_dir, session_id);
            // Re-check under the lock: a racing append may have migrated.
            if file_schema(data_dir, session_id)? == Some(PACK_SCHEMA) {
                return Ok(false);
            }
            migrate_locked(data_dir, session_id, session_created_at)?;
            Ok(true)
        }
        Some(other) => Err(anyhow!(
            "unsupported transcript schema {other} (supported <= {PACK_SCHEMA})"
        )),
    }
}

/// Append one child record under the session lock (lock held by caller):
/// migrate a v1 file first, sync the frame into the current generation,
/// then append the ref line to the owner.
pub(crate) fn append_child_line(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    record: &MessageRecord,
) -> Result<()> {
    refuse_shell(record)?;
    recover_torn_child_ref_tail(data_dir, session_id)?;
    let path = super::transcript_path(data_dir, session_id)?;
    let schema = file_schema(data_dir, session_id)?;
    if schema == Some(1) {
        migrate_locked(data_dir, session_id, session_created_at)?;
    }
    let gen = current_gen(data_dir, session_id).unwrap_or(0);
    let PreparedPackFrame { frame, hint } = prepare_frame(record)?;
    let (off, len, pay) = append_frame(data_dir, session_id, gen, &frame)?;
    let reference = build_ref(record, gen, off, len, &pay, hint);
    let header = if schema.is_some() {
        None
    } else {
        Some(header_line_with_schema(
            session_id,
            session_created_at,
            PACK_SCHEMA,
        )?)
    };
    super::append_line(&path, header, tagged("child_ref", &reference)?)
        .with_context(|| format!("append child_ref {}", path.display()))
}

/// Append a frame for an in-place splice replacement (update_message on a
/// schema-2 file). Caller holds the session lock and the new owner swap
/// happens after; a crash leaves only unreachable pack bytes.
pub(crate) fn append_frame_for_splice(
    data_dir: &Path,
    session_id: &str,
    record: &MessageRecord,
) -> Result<String> {
    let gen = current_gen(data_dir, session_id).unwrap_or(0);
    let PreparedPackFrame { frame, hint } = prepare_frame(record)?;
    let (off, len, pay) = append_frame(data_dir, session_id, gen, &frame)?;
    tagged("child_ref", &build_ref(record, gen, off, len, &pay, hint))
}

/// Publish a full rewrite's pack generation + owner temp pair (both already
/// written and synced by the caller), then reclaim superseded generations.
/// With no child rows (`has_children` false) every generation is removed.
pub(crate) fn publish_rewrite(
    data_dir: &Path,
    session_id: &str,
    gen: u64,
    has_children: bool,
    pack_tmp: &Path,
    owner_tmp: &Path,
    checked: bool,
) -> Result<()> {
    let path = super::transcript_path(data_dir, session_id)?;
    if has_children {
        publish_generation(
            data_dir, session_id, gen, &path, pack_tmp, owner_tmp, checked,
        )?;
    } else {
        swap_into_place(owner_tmp, &path)?;
        if let Some(parent) = path.parent() {
            if checked && dir_sync_checked_supported() {
                fsync_dir_checked(parent)?;
            } else {
                fsync_dir(parent);
            }
        }
        delete_gens_except(data_dir, session_id, None);
        super::layout::invalidate(data_dir, session_id);
        super::delegation_runs::invalidate(data_dir, session_id);
    }
    Ok(())
}

pub(crate) fn rewrite_gen(data_dir: &Path, session_id: &str) -> u64 {
    next_gen(data_dir, session_id)
}

pub(crate) fn rewrite_pack_tmp(data_dir: &Path, session_id: &str, gen: u64) -> Result<PathBuf> {
    pack_tmp_path(data_dir, session_id, gen)
}

/// Repair the one crash shape an append can leave: an UNTERMINATED final
/// `child_ref` line. Publication of a ref is its terminated, synced owner
/// line (the frame synced first), so an unterminated tail was never
/// acknowledged. Under the session write lock, before the next append:
/// a tail that parses and whose frame verifies is completed (newline +
/// sync — publishing exactly the bytes that landed); any other torn
/// child_ref tail is truncated to the last complete line and synced.
/// A terminated (complete) corrupt ref is NEVER touched here — reads
/// fail closed on it. Non-ref torn tails keep the legacy treatment.
/// Caller holds the session write lock.
pub(crate) fn recover_torn_child_ref_tail(data_dir: &Path, session_id: &str) -> Result<()> {
    let path = super::transcript_path(data_dir, session_id)?;
    let len = match fs::metadata(&path) {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    if len == 0 || super::ends_with_newline(&path)? {
        return Ok(());
    }
    // Locate the last complete line's end by scanning backwards.
    let tail_start = {
        let mut file = File::open(&path)?;
        let mut start = len;
        let mut window_end = len;
        'outer: while window_end > 0 {
            let window_start = window_end.saturating_sub(64 * 1024);
            let mut buf = vec![0u8; (window_end - window_start) as usize];
            file.seek(SeekFrom::Start(window_start))?;
            file.read_exact(&mut buf)?;
            if let Some(pos) = buf.iter().rposition(|byte| *byte == b'\n') {
                start = window_start + pos as u64 + 1;
                break 'outer;
            }
            window_end = window_start;
        }
        start
    };
    let tail_len = len - tail_start;
    let mut publish_tail = false;
    if tail_len <= 1024 * 1024 {
        let mut file = File::open(&path)?;
        file.seek(SeekFrom::Start(tail_start))?;
        let mut tail = vec![0u8; tail_len as usize];
        file.read_exact(&mut tail)?;
        if let Ok(text) = std::str::from_utf8(&tail) {
            let trimmed = text.trim_end();
            if sniff_line_kind(trimmed) == Some("child_ref") {
                if let Ok(reference) = parse_ref_line(trimmed) {
                    let meta = reference.meta_index();
                    let mut pack = PackReader::new(data_dir, session_id);
                    publish_tail = pack.read_record(&meta, &reference.id).is_ok();
                }
            } else {
                return Ok(());
            }
        }
    }
    let mut file = OpenOptions::new().write(true).open(&path)?;
    if publish_tail {
        file.seek(SeekFrom::End(0))?;
        file.write_all(b"\n")?;
    } else {
        file.set_len(tail_start)?;
    }
    file.sync_all()
        .with_context(|| format!("repair torn child_ref tail in {}", path.display()))?;
    Ok(())
}
