//! Durable snapshot record shape and Task-row identity helpers.

use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::MessageRecord;

/// Bumped when the sidecar line shape changes incompatibly.
pub const SNAPSHOT_SCHEMA: i64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnapshotLine {
    pub(super) schema: i64,
    pub(super) session_id: String,
    pub(super) saved_at: String,
    pub(super) call_id: String,
    pub(super) delegation_id: String,
    pub(super) message: MessageRecord,
}

pub(super) fn snapshot_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    super::super::path_for(data_dir, session_id, ".snapshots.jsonl")
}

pub(super) fn index_key(call_id: &str, delegation_id: &str) -> String {
    format!("{call_id}\u{0}{delegation_id}")
}

/// The Task call identity a record speaks for. Non-Task rows and Task rows
/// without both identities are not snapshot subjects.
pub(super) fn task_identity(record: &MessageRecord) -> Option<(String, String)> {
    if record.role != "tool" || record.tool_name.as_deref() != Some("Task") {
        return None;
    }
    let block = record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block["type"] == "tool_call")?;
    let call_id = block["callId"].as_str().filter(|id| !id.is_empty())?;
    let delegation_id = block["result"]["details"]["delegationId"]
        .as_str()
        .filter(|id| !id.is_empty())?;
    Some((call_id.to_string(), delegation_id.to_string()))
}

pub(super) fn record_key(record: &MessageRecord) -> Option<String> {
    task_identity(record).map(|(call_id, delegation_id)| index_key(&call_id, &delegation_id))
}

pub(super) fn task_block(record: &MessageRecord) -> Option<&Value> {
    record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block["type"] == "tool_call")
}

pub(super) fn record_status(record: &MessageRecord) -> Option<&str> {
    task_block(record)?
        .get("result")?
        .get("details")?
        .get("status")?
        .as_str()
}

/// Generation of an installed handoff checkpoint, when the value records one.
/// Absent, malformed, or non-object values are "no checkpoint".
pub(super) fn checkpoint_generation(checkpoint: &Value) -> Option<i64> {
    if !checkpoint.is_object() {
        return None;
    }
    checkpoint["generation"]
        .as_i64()
        .filter(|generation| *generation >= 1)
}

pub(super) fn snapshot_equivalent(left: &MessageRecord, right: &MessageRecord) -> bool {
    left.id == right.id
        && left.role == right.role
        && left.tool_name == right.tool_name
        && left.is_error == right.is_error
        && left.blocks == right.blocks
        && left.meta == right.meta
}
