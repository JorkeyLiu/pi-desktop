//! Durable per-Task-call delegation run records: the self-verified,
//! generation-published snapshot a parent read folds instead of
//! enumerating packed child frames.
//!
//! Format (schema 4), all files beside the owner transcript. Every digest
//! is session- and generation-scoped, and the head binds the owner source
//! stamp (identity|len|mtime_ns|ctime_ns), so cross-session transplants,
//! generation swaps, and same-length in-place owner mutation are rejected
//! (transplant/tamper = hard error; source moved = stale/legacy), and the
//! head binds the covered pack generation:
//! * `<id>.delegation-runs.gen<N>.snap` — complete state: one header line
//!   (`seededMessageCount`, `preexistingCalls`) plus one line per run. The
//!   whole snapshot file is bound by the head's `snapPay`/`snapLen`, and
//!   the header line additionally carries its own scoped pay.
//! * `<id>.delegation-runs.head` — the trusted head, one JSON line naming
//!   the generation plus snapshot hash/length, the covered message count,
//!   the pack generation, and the owner stamp. It is published last on
//!   every snapshot (unique temp + rename + dir sync), so a crash before
//!   the rename keeps the previous head+generation pair complete; an
//!   orphaned newer generation is simply unreferenced until a later
//!   snapshot overwrites it. A present head whose digests, binds, or
//!   coverage do not verify is a hard error, never a fallback. An absent
//!   head is a session this build never built runs for (legacy read).
//! * No tail/journal and no per-child publication: child appends and
//!   Task progress snapshots write nothing here. A snapshot is built
//!   once, atomically, on an opted-in read when the calls that read needs
//!   are settled (or otherwise terminal), in three phases: capture the
//!   pinned layout descriptors and the exact source version under the
//!   short session write lock; fold off-lock in bounded batches of
//!   child bodies (one batch resident at a time, epoch-revalidated
//!   after every read, nothing held across the fold); then publish in
//!   a short session -> snapshot guard -> build stripe window that
//!   rechecks the captured version exactly. A competing builder that
//!   loses the window reloads the winner's generation. Writers bound the
//!   serialized snapshot to the loader maximum (`MAX_RUN_LOG_BYTES`): a
//!   run that does not fit is demoted to a slim ineligible record (or
//!   omitted, leaving the legacy fold) instead of publishing unreadable
//!   state. That is the whole write contract: the durable
//!   pack+snapshot+owner syncs the append paths already pay are the only
//!   per-child syncs. Later appends are picked up by the fence (covered
//!   count / owner stamp / pack gen / final-row revalidation): a moved
//!   fence is `Stale` and the next opted-in read rebuilds. On rebuild, a
//!   prior run whose covered-children digest still matches a digest
//!   recomputed from the fresh layout (and whose stamp/pack-gen gate
//!   passes) is reused without re-reading its pack frames; anything not
//!   provably append-only refolds. Stale never serves stale facts and
//!   never publishes.
//!   Pre-existing data (recorded before any snapshot, or a schema-2/3
//!   snapshot) is covered by the same build path: an older head fences
//!   as `Stale` and the next build replaces it wholesale.
//!
//! Publication per snapshot (only in the final window: session write
//! lock, shared snapshot guard, and build-lock stripe held): the
//! publisher revalidates the captured source version (owner stamp,
//! pack generation, sidecar stamp); a mismatch publishes
//! nothing (the previous head stays authoritative). Otherwise: write
//! generation N+1's snapshot to a unique temp, sync it, rename it into
//! place, sync the directory, publish the head naming N+1, then delete
//! generation N's file — a crash anywhere leaves either the old
//! head+generation or the new pair, both complete, never a mix. Build
//! locks are a fixed set of stripes hashed by key, so every key always
//! rendezvouses on a shared lock (no cap can drop to unlocked).
//!
//! Source fence: the head binds the owner file identity, its length at
//! publish time, the physical message count covered, and the pack
//! generation. Reads compare against the live layout: a different
//! identity, a shrunken owner, a changed pack generation, or a child row
//! beyond the covered count (a writer outside this build appended
//! children) makes the view stale — `Ok(None)`, the legacy read, never
//! stale facts. Parent-only appends beyond the fence are benign: they
//! cannot change any recorded run. Canonical data is never read from
//! here: the transcript and pack remain the authority for detail,
//! resume, and audit reads.
//!
//! Cold cost is O(runs): one snapshot parse. Rebuild cost is bounded by
//! the calls the opted-in read needs, batched 128 canonical rows at a
//! time, and happens only when the fence moved or a needed call is not
//! yet terminal — never per child append.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::child_pack;
use super::layout::FileIdentity;
use super::{path_for, MessageRecord};

const RUN_SCHEMA: u64 = 4;
const DOMAIN: &[u8] = b"pi-desktop.delegation-runs.v4\0";
const SNAPSHOT_MAX_FINAL_BYTES: usize = 256 * 1024;
/// Hard bound on run-snapshot bytes read under a head; writers must
/// never publish a snapshot the loader would reject.
const MAX_RUN_LOG_BYTES: u64 = 64 * 1024 * 1024;
/// Bound on the total bytes of distinct read targets kept per run
/// (deduped, first-seen order preserved; there is no per-file count
/// cap — 276 short paths are fine); past it the run is ineligible
/// (legacy read) rather than silently truncated. Same global max as
/// the snapshot bound above.
const MAX_READ_FILES_BYTES: u64 = MAX_RUN_LOG_BYTES;
/// Reason recorded when a run is dropped from the snapshot to stay
/// within `MAX_RUN_LOG_BYTES` (see `bounded_snapshot`).
const REASON_TOO_LARGE_FOR_SNAPSHOT: &str = "snapshot-too-large";

fn snap_path(data_dir: &Path, id: &str, gen: u64) -> Result<PathBuf> {
    path_for(data_dir, id, &format!(".delegation-runs.gen{gen}.snap"))
}
fn tail_path(data_dir: &Path, id: &str, gen: u64) -> Result<PathBuf> {
    path_for(data_dir, id, &format!(".delegation-runs.gen{gen}.tail"))
}
fn head_path(data_dir: &Path, id: &str) -> Result<PathBuf> {
    path_for(data_dir, id, ".delegation-runs.head")
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn part(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

/// Bind of a run to the Task row that opened it, scoped to its session: a
/// transplanted record, a settlement refresh for a different row, or a
/// record replayed under another session fails this.
fn task_bind(
    session_id: &str,
    task_message_id: &str,
    call_id: &str,
    delegation_id: Option<&str>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(DOMAIN);
    hasher.update(b"task");
    part(&mut hasher, session_id.as_bytes());
    part(&mut hasher, task_message_id.as_bytes());
    part(&mut hasher, call_id.as_bytes());
    part(&mut hasher, delegation_id.unwrap_or_default().as_bytes());
    hex::encode(hasher.finalize())
}

/// Digest over a canonical body value, additionally bound to the session
/// and the run generation being written/read, so snapshot/tail/head
/// payloads cannot be transplanted across sessions or generations.
fn scoped_pay(session_id: &str, gen: u64, body: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(DOMAIN);
    hasher.update(b"scoped");
    part(&mut hasher, session_id.as_bytes());
    hasher.update(gen.to_le_bytes());
    part(
        &mut hasher,
        serde_json::to_string(body).unwrap_or_default().as_bytes(),
    );
    hex::encode(hasher.finalize())
}

/// Epoch ms for an RFC3339 `createdAt` (TS `timestampMs` unit), or a plain
/// signed-integer string; invalid input yields `None`.
fn timestamp_ms(value: &str) -> Option<u64> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(ms) = value.parse::<i64>() {
        return u64::try_from(ms).ok();
    }
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .and_then(|parsed| u64::try_from(parsed.timestamp_millis()).ok())
}

/// First tool-call block of a record, if any.
fn first_tool_call_block(record: &MessageRecord) -> Option<&Value> {
    record.blocks.as_array().and_then(|blocks| {
        blocks
            .iter()
            .find(|block| block.get("type").and_then(Value::as_str) == Some("tool_call"))
    })
}

/// Read-tool target exactly as `extractReadFiles` derives it from the
/// served UiMessage's toolArgs (first tool-call block's args):
/// `path`, else `file_path`, else `pattern`, trimmed, non-empty.
fn read_tool_target(record: &MessageRecord) -> Option<String> {
    let args = first_tool_call_block(record)?.get("args")?;
    for key in ["path", "file_path", "pattern"] {
        if let Some(text) = args.get(key).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
            return None;
        }
    }
    None
}

/// Line count of the first tool-call block's result, JS split semantics
/// via the shared pack helper.
fn read_tool_line_count(record: &MessageRecord) -> u64 {
    first_tool_call_block(record)
        .and_then(|block| block.get("result"))
        .map_or(0, child_pack::read_result_line_count)
}

/// Agent name recorded on a Task row: `result.details.agent` is
/// authoritative, `args.agent` is the launch-row fallback.
pub(crate) fn task_agent_name(record: &MessageRecord) -> Option<String> {
    let block = first_tool_call_block(record)?;
    let from_details = block
        .get("result")
        .and_then(|result| result.get("details"))
        .and_then(|details| details.get("agent"))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    from_details.or_else(|| {
        block
            .get("args")
            .and_then(|args| args.get("agent"))
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    })
}

/// Open `path` for reading, refusing symlinks at open time where the
/// platform exposes it: Unix `O_NOFOLLOW`, and on Windows
/// `FILE_FLAG_OPEN_REPARSE_POINT` (via `OpenOptionsExt::custom_flags`,
/// no new dependency) so a symlink/reparse point is opened as the
/// link itself and the `refuse_symlink` metadata check on the opened
/// handle's path rejects it — a link swapped in after that check
/// cannot redirect a verified read. The metadata refusal in
/// `refuse_symlink` runs immediately before this open under the same
/// build/session locks, and the head/snapshot digests and session
/// binds fail closed behind both.
fn open_nofollow(path: &Path, _write: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT (0x0020_0000): open the reparse
        // point itself instead of following it; `refuse_symlink` on
        // the path then rejects symlink/junction targets. Opening a
        // regular file with this flag is a no-op for reads.
        options.custom_flags(0x0020_0000);
    }
    options.open(path)
}

/// Incremental SHA-256 over the ordered covered-child entries of one
/// `Task` call: the compact reuse proof a later build revalidates
/// against the fresh layout instead of storing one ref per child.
/// Every entry is length-delimited and domain-separated, and carries
/// the same distinctions the former per-child refs compared: position
/// (physical index), message id, pack generation/offset/length/pay,
/// nested lineage, inline-vs-packed kind, and the packed hint. `pay`
/// binds the frame bytes, so an unchanged digest proves the folded
/// rows unchanged without re-reading the pack.
#[derive(Clone)]
struct CoveredDigestBuilder {
    hasher: Sha256,
}

impl CoveredDigestBuilder {
    fn new() -> Self {
        let mut hasher = Sha256::new();
        hasher.update(DOMAIN);
        hasher.update(b"covered-children");
        Self { hasher }
    }

    #[allow(clippy::too_many_arguments)]
    fn push_packed(
        &mut self,
        index: usize,
        id: &str,
        gen: u64,
        off: u64,
        len: u64,
        pay: &str,
        nested_parent: Option<&str>,
        hint: Option<&child_pack::PackedChildHint>,
    ) {
        hash_packed_entry(
            &mut self.hasher,
            index,
            id,
            gen,
            off,
            len,
            pay,
            nested_parent,
            hint,
        );
    }

    fn push_inline(&mut self, index: usize, id: &str) {
        self.hasher.update([0u8]);
        self.hasher.update((index as u64).to_le_bytes());
        part(&mut self.hasher, id.as_bytes());
    }

    fn finish(self, count: u64) -> String {
        let mut hasher = self.hasher;
        hasher.update(count.to_le_bytes());
        hex::encode(hasher.finalize())
    }
}

fn part_opt_str(hasher: &mut Sha256, value: Option<&str>) {
    match value {
        Some(text) => {
            hasher.update([1u8]);
            part(hasher, text.as_bytes());
        }
        None => hasher.update([0u8]),
    }
}

fn part_opt_i64(hasher: &mut Sha256, value: Option<i64>) {
    match value {
        Some(number) => {
            hasher.update([1u8]);
            hasher.update(number.to_le_bytes());
        }
        None => hasher.update([0u8]),
    }
}

fn hash_usage(hasher: &mut Sha256, usage: &crate::sessions::MessageUsage) {
    for number in [usage.input_tokens, usage.output_tokens, usage.total_tokens] {
        hasher.update(number.to_le_bytes());
    }
    part_opt_i64(hasher, usage.cache_read_tokens);
    part_opt_i64(hasher, usage.cache_write_tokens);
    part_opt_i64(hasher, usage.reasoning_tokens);
    // Flattened accounting keys are hashed in sorted order so the
    // digest is a pure function of the map contents.
    let mut keys: Vec<&String> = usage.accounting.keys().collect();
    keys.sort();
    hasher.update((keys.len() as u64).to_le_bytes());
    for key in keys {
        part(hasher, key.as_bytes());
        part(
            hasher,
            serde_json::to_string(&usage.accounting[key])
                .unwrap_or_default()
                .as_bytes(),
        );
    }
}

fn hash_hint(hasher: &mut Sha256, hint: &child_pack::PackedChildHint) {
    part(hasher, hint.role.as_bytes());
    part_opt_str(hasher, hint.first_agent_name.as_deref());
    hasher.update([
        u8::from(hint.has_content),
        u8::from(hint.has_thinking),
        u8::from(hint.error_present),
    ]);
    hasher.update(hint.content_len_chars.to_le_bytes());
    hasher.update(hint.thinking_len_chars.to_le_bytes());
    match &hint.valid_usage {
        Some(usage) => {
            hasher.update([1u8]);
            hash_usage(hasher, usage);
        }
        None => hasher.update([0u8]),
    }
}

#[allow(clippy::too_many_arguments)]
fn hash_packed_entry(
    hasher: &mut Sha256,
    index: usize,
    id: &str,
    gen: u64,
    off: u64,
    len: u64,
    pay: &str,
    nested_parent: Option<&str>,
    hint: Option<&child_pack::PackedChildHint>,
) {
    hasher.update([1u8]);
    hasher.update((index as u64).to_le_bytes());
    part(hasher, id.as_bytes());
    hasher.update(gen.to_le_bytes());
    hasher.update(off.to_le_bytes());
    hasher.update(len.to_le_bytes());
    part(hasher, pay.as_bytes());
    part_opt_str(hasher, nested_parent);
    match hint {
        Some(hint) => {
            hasher.update([1u8]);
            hash_hint(hasher, hint);
        }
        None => hasher.update([0u8]),
    }
}

/// The previous on-disk per-child shape. Schema 4 shipped in no
/// release, so these entries are read only to rebuild the equivalent
/// `coveredDigest` in memory on load (see `normalize_covered_digest`);
/// they are never written again.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyCoveredChildRef {
    index: usize,
    id: String,
    gen: u64,
    off: u64,
    len: u64,
    pay: String,
    #[serde(default)]
    nested_parent: Option<String>,
    #[serde(default)]
    inline: Option<bool>,
    #[serde(default)]
    hint: Option<child_pack::PackedChildHint>,
}

/// Rebuild the covered digest from a legacy per-child list. An inline
/// entry (or a mid-list inline entry) yields `None`: inline rows have
/// no pack ref, so no digest over them is provable from the list
/// alone beyond the folded id the entry carries — the former check
/// refused inline reuse on layout evidence alone, and so does this.
fn legacy_covered_digest(entries: &[LegacyCoveredChildRef]) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    let mut builder = CoveredDigestBuilder::new();
    for entry in entries {
        if entry.inline == Some(true) {
            return None;
        }
        builder.push_packed(
            entry.index,
            &entry.id,
            entry.gen,
            entry.off,
            entry.len,
            &entry.pay,
            entry.nested_parent.as_deref(),
            entry.hint.as_ref(),
        );
    }
    Some(builder.finish(entries.len() as u64))
}

/// Digest recomputed from a fresh layout over `indices` in order.
/// `None` when any row is inline (no pack ref binds it) — inline
/// coverage is never provable from layout evidence alone.
fn covered_digest_from_layout(
    layout: &super::TranscriptLayout,
    indices: &[usize],
) -> Option<String> {
    let mut builder = CoveredDigestBuilder::new();
    for &index in indices {
        let meta = layout.child_ref(index)?;
        builder.push_packed(
            index,
            &meta.id,
            meta.gen,
            meta.off,
            meta.len,
            &meta.pay,
            meta.nested_parent.as_deref(),
            meta.hint.as_ref(),
        );
    }
    Some(builder.finish(indices.len() as u64))
}
/// One run's folded state. Presence aggregates keep, per category, the
/// has-verdict inputs the legacy page fold is a pure function of, plus
/// the lengths that make the display-cap verdict exact for any limit:
/// capped presence = `min_len_has <= L || (L >= 3 && max_len > L)`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DelegationRunRecord {
    pub(crate) call_id: String,
    pub(crate) task_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) delegation_id: Option<String>,
    pub(crate) task_bind: String,
    pub(crate) eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) first_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) latest_usage: Option<crate::sessions::MessageUsage>,
    pub(crate) any_tool: bool,
    pub(crate) user_any_content: bool,
    pub(crate) user_any_error: bool,
    pub(crate) user_min_content_len_has: Option<u64>,
    pub(crate) user_max_content_len: u64,
    pub(crate) other_any_content: bool,
    pub(crate) other_any_thinking: bool,
    pub(crate) other_any_error: bool,
    pub(crate) other_min_content_len_has: Option<u64>,
    pub(crate) other_max_content_len: u64,
    pub(crate) other_min_thinking_len_has: Option<u64>,
    pub(crate) other_max_thinking_len: u64,
    /// The last eligible assistant child row, verbatim: the runtime
    /// recovery row served from the record with zero pack IO.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) final_assistant: Option<MessageRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) final_assistant_index: Option<usize>,
    pub(crate) child_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_child_at: Option<String>,
    /// Read-tool aggregate for the runtime recovery echo: deduped targets
    /// in first-seen order (`extractReadFiles` semantics), their summed
    /// result line count, and the greatest child `createdAt` in epoch ms
    /// (`lastRowAt`, TS `timestampMs` unit).
    #[serde(default)]
    pub(crate) read_files: Vec<String>,
    #[serde(default)]
    pub(crate) read_line_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_row_at_ms: Option<u64>,
    /// Agent name recorded on the Task row (`result.details.agent`
    /// authoritative, then `args.agent`): the recovery gate's pinned name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) task_agent_name: Option<String>,
    /// `agentName` of the stored final candidate exactly as folded
    /// (empty/absent preserved as no-name): served only on exact equality
    /// with `task_agent_name`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) final_agent_name: Option<String>,
    /// Ordered SHA-256 digest over every covered child row's layout
    /// entry at build time (index/id/gen/off/len/pay/nested/hint,
    /// dispatched over the packed-vs-inline kind), length-delimited
    /// and domain-separated; `coveredCount` (the `childCount` beside
    /// it) is part of the digest input. One compact digest per call
    /// replaces one stored ref per child. Absent for records built
    /// before covered reuse (and for the no-delegation-id record,
    /// which folds no children, proven instead by its Task
    /// row/index binding). Reuse across an append-only suffix
    /// requires the digest recomputed from the fresh layout to match
    /// exactly; any mismatch drops the run to a refold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) covered_digest: Option<String>,
    /// Pre-digest per-child list, read only to rebuild `coveredDigest`
    #[serde(default, skip_serializing, alias = "coveredChildren")]
    legacy_covered_children: Vec<LegacyCoveredChildRef>,
}

/// Append `target` to `files` (first-seen order) unless already seen
/// or the deduped total would exceed `limit` bytes. Returns `false`
/// only on overflow — the caller marks the run ineligible, so an
/// over-budget run falls back to the legacy read with every target
/// the legacy fold derives, never a truncated list. `seen` keeps
/// dedupe O(1) per row instead of a linear scan that is quadratic in
/// the number of distinct targets. A duplicate never charges bytes.
fn add_read_target(
    files: &mut Vec<String>,
    seen: &mut HashSet<String>,
    total_bytes: &mut u64,
    target: String,
    limit: u64,
) -> bool {
    if seen.contains(&target) {
        return true;
    }
    let Some(next) = total_bytes.checked_add(target.len() as u64) else {
        return false;
    };
    if next > limit {
        return false;
    }
    *total_bytes = next;
    seen.insert(target.clone());
    files.push(target);
    true
}

impl DelegationRunRecord {
    fn new(
        session_id: &str,
        call_id: &str,
        task_message_id: &str,
        delegation_id: Option<String>,
    ) -> Self {
        Self {
            call_id: call_id.to_string(),
            task_message_id: task_message_id.to_string(),
            task_bind: task_bind(
                session_id,
                task_message_id,
                call_id,
                delegation_id.as_deref(),
            ),
            delegation_id,
            eligible: true,
            reason: None,
            first_agent_name: None,
            latest_usage: None,
            any_tool: false,
            user_any_content: false,
            user_any_error: false,
            user_min_content_len_has: None,
            user_max_content_len: 0,
            other_any_content: false,
            other_any_thinking: false,
            other_any_error: false,
            other_min_content_len_has: None,
            other_max_content_len: 0,
            other_min_thinking_len_has: None,
            other_max_thinking_len: 0,
            final_assistant: None,
            final_assistant_index: None,
            child_count: 0,
            last_child_at: None,
            read_files: Vec::new(),
            read_line_count: 0,
            last_row_at_ms: None,
            task_agent_name: None,
            final_agent_name: None,
            covered_digest: None,
            legacy_covered_children: Vec::new(),
        }
    }

    fn mark_ineligible(&mut self, reason: &str) {
        self.eligible = false;
        self.reason = Some(reason.to_string());
    }

    /// Fold one packed child row's hint primitives (derived by the same
    /// `record_to_ui` route as the legacy hint) at physical `index`.
    fn fold_child(
        &mut self,
        record: &MessageRecord,
        hint: &child_pack::PackedChildHint,
        index: usize,
        read_seen: &mut HashSet<String>,
        read_bytes: &mut u64,
    ) {
        self.child_count += 1;
        if !record.created_at.trim().is_empty() {
            self.last_child_at = Some(record.created_at.clone());
        }
        if let Some(ms) = timestamp_ms(&record.created_at) {
            if ms > 0 {
                self.last_row_at_ms = Some(self.last_row_at_ms.map_or(ms, |cur| cur.max(ms)));
            }
        }
        // Read-tool aggregate (`extractReadFiles` on the UiMessage the
        // legacy path serves): deduped target in first-seen order
        // (hash-set lookup, not a linear scan), summed result line
        // count. Bounded by total target bytes: past
        // `MAX_READ_FILES_BYTES` the call is ineligible rather than
        // silently truncated.
        if hint.role == "tool" {
            if let Some(tool_name) = record.tool_name.as_deref() {
                if child_pack::is_read_tool_name(Some(tool_name)) {
                    self.read_line_count = self
                        .read_line_count
                        .saturating_add(read_tool_line_count(record));
                    if let Some(target) = read_tool_target(record) {
                        if !add_read_target(
                            &mut self.read_files,
                            read_seen,
                            read_bytes,
                            target,
                            MAX_READ_FILES_BYTES,
                        ) {
                            self.mark_ineligible("read-files-overflow");
                        }
                    }
                }
            }
        }
        if self.first_agent_name.is_none() {
            if let Some(name) = hint
                .first_agent_name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
            {
                self.first_agent_name = Some(name.to_string());
            }
        }
        match hint.role.as_str() {
            "tool" => self.any_tool = true,
            "user" => {
                self.user_any_error |= hint.error_present;
                self.user_max_content_len = self.user_max_content_len.max(hint.content_len_chars);
                if hint.has_content {
                    self.user_any_content = true;
                    self.user_min_content_len_has = Some(
                        self.user_min_content_len_has
                            .unwrap_or(u64::MAX)
                            .min(hint.content_len_chars),
                    );
                }
            }
            _ => {
                self.other_any_error |= hint.error_present;
                self.other_max_content_len = self.other_max_content_len.max(hint.content_len_chars);
                self.other_max_thinking_len =
                    self.other_max_thinking_len.max(hint.thinking_len_chars);
                if hint.has_content {
                    self.other_any_content = true;
                    self.other_min_content_len_has = Some(
                        self.other_min_content_len_has
                            .unwrap_or(u64::MAX)
                            .min(hint.content_len_chars),
                    );
                }
                if hint.has_thinking {
                    self.other_any_thinking = true;
                    self.other_min_thinking_len_has = Some(
                        self.other_min_thinking_len_has
                            .unwrap_or(u64::MAX)
                            .min(hint.thinking_len_chars),
                    );
                }
            }
        }
        if hint.role == "assistant" {
            if let Some(usage) = &hint.valid_usage {
                self.latest_usage = Some(usage.clone());
            }
            // Recovery gate (delegation-recovery.ts:351-370): the LAST
            // qualifying assistant row is the candidate; error/whitespace
            // rows never overwrite it, and a candidate whose agentName does
            // not exactly equal the Task-recorded name (presence required)
            // clears it — an earlier matching row is NOT revived.
            let status_error = record
                .meta
                .as_ref()
                .and_then(|meta| meta.get("status"))
                .and_then(Value::as_str)
                == Some("error");
            if hint.has_content && !hint.error_present && !record.is_error && !status_error {
                let agent = hint
                    .first_agent_name
                    .clone()
                    .filter(|name| !name.is_empty());
                if agent.is_some() && agent == self.task_agent_name {
                    self.final_assistant = Some(record.clone());
                    self.final_assistant_index = Some(index);
                    self.final_agent_name = agent;
                } else {
                    self.final_assistant = None;
                    self.final_assistant_index = None;
                    self.final_agent_name = agent;
                }
            }
        }
    }
}

/// Capped presence for one category, exact against the legacy per-row
/// rule (`capped_presence` in sessions::child_facts).
fn capped(min_len_has: Option<u64>, max_len: u64, any_has: bool, limit: Option<usize>) -> bool {
    match limit {
        None => any_has,
        Some(limit) => {
            let limit = limit as u64;
            min_len_has.is_some_and(|min| min <= limit) || (limit >= 3 && max_len > limit)
        }
    }
}

impl DelegationRunRecord {
    /// The display facts this run folds onto its Task row under a
    /// `contentLimit`, through the same pure rules as the legacy fold.
    pub(crate) fn display_facts(
        &self,
        content_limit: Option<usize>,
    ) -> crate::sessions::ChildRunFacts {
        let user_content = capped(
            self.user_min_content_len_has,
            self.user_max_content_len,
            self.user_any_content,
            content_limit,
        );
        let other_content = capped(
            self.other_min_content_len_has,
            self.other_max_content_len,
            self.other_any_content,
            content_limit,
        );
        let other_thinking = capped(
            self.other_min_thinking_len_has,
            self.other_max_thinking_len,
            self.other_any_thinking,
            content_limit,
        );
        crate::sessions::ChildRunFacts {
            first_agent_name: self.first_agent_name.clone(),
            has_run_facts: self.any_tool
                || user_content
                || self.user_any_error
                || other_thinking
                || other_content
                || self.other_any_error,
            has_answer: other_content || self.other_any_error,
            latest_usage: self.latest_usage.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunHead {
    v: u64,
    #[serde(default)]
    session_id: String,
    gen: u64,
    #[serde(default)]
    pay: String,
    snap_pay: String,
    snap_len: u64,
    message_count: u64,
    pack_gen: u64,
    owner_len: u64,
    #[serde(default)]
    owner_identity: String,
    #[serde(default)]
    owner_stamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapHeader {
    v: u64,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    gen: u64,
    seeded_message_count: u64,
    preexisting_calls: Vec<String>,
    pay: String,
}

fn identity_token(identity: &FileIdentity) -> String {
    match identity {
        FileIdentity::Available {
            platform,
            volume_id,
            file_id,
        } => format!("{platform}:{volume_id:x}:{}", hex::encode(file_id)),
        FileIdentity::Unavailable => String::new(),
    }
}

/// Source stamp binding one published revision to the exact owner-file
/// state after its canonical append: `identity|len|mtime_ns|ctime_ns`.
/// Inode+length alone is not proof of unchanged content (same-length
/// in-place mutation keeps both), so equal-length live state must match
/// the whole stamp; growth is handled separately by the fence.
fn owner_stamp_for(path: &Path, metadata: &fs::Metadata) -> String {
    let identity = identity_token(&super::layout::file_identity(path, metadata));
    #[cfg(unix)]
    let (mtime_ns, ctime_ns) = {
        use std::os::unix::fs::MetadataExt;
        (metadata.mtime_nsec(), metadata.ctime_nsec())
    };
    #[cfg(not(unix))]
    let (mtime_ns, ctime_ns) = {
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
            .unwrap_or(0);
        (mtime_ns, 0)
    };
    format!("{identity}|{}|{}|{}", metadata.len(), mtime_ns, ctime_ns)
}

/// The owner-transcript stamp alone (`identity|len|mtime|ctime`),
/// for readers whose coherence depends only on the owner file and
/// the session summary — never on pack generations or snapshot
/// sidecars. Metadata only; reads no bodies.
pub(crate) fn owner_stamp(data_dir: &Path, id: &str) -> String {
    live_owner_stamp(data_dir, id)
}

fn live_owner_stamp(data_dir: &Path, id: &str) -> String {
    let Ok(path) = super::transcript_path(data_dir, id) else {
        return String::new();
    };
    match fs::metadata(&path) {
        Ok(m) => owner_stamp_for(&path, &m),
        Err(_) => String::new(),
    }
}

/// Stamp comparison shared by the head fence and the cache fence.
/// Empty stamps (identity unavailable) never match. Equal length
/// requires the exact stamp; growth requires at least the same
/// identity, with layout coverage decided by the caller.
fn stamp_allows(published: &str, live: &str) -> bool {
    if published.is_empty() || live.is_empty() {
        return false;
    }
    let mut p = published.split('|');
    let mut l = live.split('|');
    let (Some(p_id), Some(p_len), Some(_), Some(_), None) =
        (p.next(), p.next(), p.next(), p.next(), p.next())
    else {
        return false;
    };
    let (Some(l_id), Some(l_len), Some(_), Some(_), None) =
        (l.next(), l.next(), l.next(), l.next(), l.next())
    else {
        return false;
    };
    if p_id.is_empty() || p_id != l_id {
        return false;
    }
    let (Ok(p_len), Ok(l_len)) = (p_len.parse::<u64>(), l_len.parse::<u64>()) else {
        return false;
    };
    if l_len < p_len {
        return false;
    }
    l_len > p_len || published == live
}

fn fsync_dir(dir: &Path) {
    if let Ok(handle) = File::open(dir) {
        let _ = handle.sync_data();
    }
}

fn refuse_symlink(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => Err(anyhow!(
            "delegation-runs path is a symlink: {}",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("stat {}", path.display())),
    }
}

fn read_verified(
    path: &Path,
    expected_len: u64,
    expected_pay: &str,
    what: &str,
) -> Result<Vec<u8>> {
    refuse_symlink(path)?;
    if expected_len > MAX_RUN_LOG_BYTES {
        return Err(anyhow!(
            "delegation-runs {what} exceeds size bound {MAX_RUN_LOG_BYTES}"
        ));
    }
    let mut file =
        open_nofollow(path, false).with_context(|| format!("open delegation-runs {what}"))?;
    let len = file.metadata().context("stat delegation-runs file")?.len();
    if len != expected_len {
        return Err(anyhow!(
            "delegation-runs {what} length mismatch: head {expected_len}, file {len}"
        ));
    }
    let mut buf = vec![0u8; expected_len as usize];
    file.read_exact(&mut buf)
        .with_context(|| format!("read delegation-runs {what}"))?;
    if sha256_hex(&buf) != expected_pay {
        return Err(anyhow!("delegation-runs {what} checksum mismatch"));
    }
    Ok(buf)
}

/// (callId, final row id, final index) per run carrying a final row:
/// the cheap covered-row revalidation inputs.
fn final_checks(by_call: &HashMap<String, DelegationRunRecord>) -> Vec<(String, String, usize)> {
    by_call
        .values()
        .filter_map(
            |record| match (&record.final_assistant, record.final_assistant_index) {
                (Some(final_row), Some(index)) => {
                    Some((record.call_id.clone(), final_row.id.clone(), index))
                }
                _ => None,
            },
        )
        .collect()
}

fn is_structural_child(record: &MessageRecord) -> bool {
    matches!(record.tool_name.as_deref(), Some("Task") | Some("TaskWait"))
}

fn fence_matches(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    head: &RunHead,
    final_checks: &[(String, String, usize)],
) -> bool {
    let Ok(owner_path) = super::transcript_path(data_dir, id) else {
        return false;
    };
    let Ok(_metadata) = fs::metadata(&owner_path) else {
        return false;
    };
    // Append-aware source stamp: equal length must match the full
    // stamp (identity|len|mtime|ctime) — same-length in-place mutation
    // changes mtime/ctime and is rejected; growth under the same
    // identity is allowed only when the layout gap scan below proves
    // no uncovered child arrived. Empty either side never fences.
    if !stamp_allows(&head.owner_stamp, &live_owner_stamp(data_dir, id)) {
        return false;
    }
    if child_pack::current_gen(data_dir, id).unwrap_or(0) != head.pack_gen {
        return false;
    }
    let total = layout.message_count();
    if (total as u64) < head.message_count {
        return false;
    }
    for index in (head.message_count as usize)..total {
        if layout
            .message_parent
            .get(index)
            .copied()
            .flatten()
            .is_some()
        {
            return false;
        }
    }
    // Covered-row revalidation without pack IO: each retained final row
    // must still sit at its recorded index under the same call, with the
    // layout's child ref naming the same message id. A same-length owner
    // rewrite covering that row fails here.
    for (call_id, final_id, index) in final_checks {
        if layout.parent_call_id(*index) != Some(call_id.as_str()) {
            return false;
        }
        match layout.child_ref(*index) {
            Some(meta) if &meta.id == final_id => {}
            _ => return false,
        }
    }
    true
}

fn verify_record(session_id: &str, record: &DelegationRunRecord) -> Result<()> {
    if record.task_bind
        != task_bind(
            session_id,
            &record.task_message_id,
            &record.call_id,
            record.delegation_id.as_deref(),
        )
    {
        return Err(anyhow!(
            "delegation-runs record bind mismatch for call {}",
            record.call_id
        ));
    }
    if let Some(final_row) = &record.final_assistant {
        if final_row.id.is_empty() {
            return Err(anyhow!("delegation-runs final assistant row carries no id"));
        }
    }
    Ok(())
}

/// Rebuild `covered_digest` from a legacy per-child list on load, so an
/// older (unshipped) sidecar stays readable and its runs stay reusable
/// by the same digest proof. A present digest wins; a list that cannot
/// rebuild (empty, or any inline entry) leaves the digest absent, so
/// the run refolds instead of trusting layout evidence alone. The
/// list is then dropped: the digest is the only coverage state kept.
fn normalize_covered_digest(record: &mut DelegationRunRecord) {
    if record.covered_digest.is_none() && !record.legacy_covered_children.is_empty() {
        record.covered_digest = legacy_covered_digest(&record.legacy_covered_children);
    }
    record.legacy_covered_children.clear();
    record.legacy_covered_children.shrink_to_fit();
}

/// Outcome of loading the run snapshot: absent (never built — legacy),
/// stale (verified snapshot whose fence moved — legacy for this read;
/// `ensure_runs` may reuse individually proven-stable runs from it when
/// rebuilding, never serve it wholesale), or ready.
pub(crate) enum LoadedRuns {
    Absent,
    Stale(Box<RunsView>),
    Ready(Box<RunsView>),
}
pub(crate) struct RunsView {
    pub(crate) by_call: HashMap<String, DelegationRunRecord>,
    pub(crate) preexisting_calls: HashSet<String>,
    pub(crate) head: RunHead,
}

fn parse_head(bytes: &[u8]) -> Result<RunHead> {
    let head: RunHead = serde_json::from_slice(bytes).context("decode delegation-runs head")?;
    if head.v > RUN_SCHEMA {
        return Err(anyhow!(
            "unsupported delegation-runs head version {} (supported {RUN_SCHEMA})",
            head.v
        ));
    }
    Ok(head)
}

/// Canonical head body (everything except `pay`) the head digest binds.
fn head_body(head: &RunHead) -> Value {
    serde_json::json!({
        "v": head.v,
        "sessionId": head.session_id,
        "gen": head.gen,
        "snapPay": head.snap_pay,
        "snapLen": head.snap_len,
        "messageCount": head.message_count,
        "packGen": head.pack_gen,
        "ownerLen": head.owner_len,
        "ownerIdentity": head.owner_identity,
        "ownerStamp": head.owner_stamp,
    })
}

fn verify_head_pay(head: &RunHead) -> Result<()> {
    if head.pay != scoped_pay(&head.session_id, head.gen, &head_body(head)) {
        return Err(anyhow!("delegation-runs head checksum mismatch"));
    }
    Ok(())
}

fn is_not_found_chain(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
    })
}

/// Load and verify the run view against `layout`'s fence. `Ok(None)`-shaped
/// outcomes are the legacy answer (no head, or a provably stale fence); any
/// checksum, bind, or coverage failure under a present head is a hard error.
pub(crate) fn load_runs(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
) -> Result<LoadedRuns> {
    let head_file = head_path(data_dir, id)?;
    refuse_symlink(&head_file)?;
    // Head read -> snapshot open races a concurrent invalidation or
    // generation reclaim (head removed first, then the snapshot it
    // named): the snapshot open can fail NotFound for a head that was
    // valid when read. Retry is bounded and taken only when the head
    // actually changed or disappeared meanwhile; an unchanged head
    // with a missing snapshot is corruption and stays fail-closed.
    let mut head_attempts = 0usize;
    let (head, snap) = loop {
        head_attempts += 1;
        let head_bytes = match open_nofollow(&head_file, false) {
            Ok(mut file) => {
                let mut bytes = Vec::new();
                Read::by_ref(&mut file)
                    .take(1024 * 1024 + 1)
                    .read_to_end(&mut bytes)
                    .with_context(|| format!("read {}", head_file.display()))?;
                if bytes.len() > 1024 * 1024 {
                    return Err(anyhow!("delegation-runs head exceeds 1 MiB bound"));
                }
                bytes
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(LoadedRuns::Absent),
            Err(e) => return Err(e).with_context(|| format!("read {}", head_file.display())),
        };
        if head_bytes.last() != Some(&b'\n') {
            return Err(anyhow!("delegation-runs head is torn"));
        }
        let head = parse_head(head_bytes.trim_ascii())?;
        // Older heads (schema 2 interim journal, schema 3) carry no
        // current-format binding: legacy read, never trusted or reused.
        // A present current head must name this session and carry a valid
        // digest — transplant/tamper is a hard error, not stale.
        if head.v < RUN_SCHEMA {
            return Ok(LoadedRuns::Stale(Box::new(RunsView {
                by_call: HashMap::new(),
                preexisting_calls: HashSet::new(),
                head,
            })));
        }
        if head.session_id.is_empty() {
            return Err(anyhow!("delegation-runs head carries no session binding"));
        }
        if head.session_id != id {
            return Err(anyhow!(
                "delegation-runs head session mismatch: head {}, requested {id}",
                head.session_id
            ));
        }
        verify_head_pay(&head)?;
        match read_verified(
            &snap_path(data_dir, id, head.gen)?,
            head.snap_len,
            &head.snap_pay,
            "snapshot",
        ) {
            Ok(snap) => break (head, snap),
            Err(error) if is_not_found_chain(&error) => {
                // Missing snapshot under a just-read head: retry only
                // when the head has since changed or disappeared.
                // `current_gen` is None for a vanished/invalid head; a
                // torn replacement head fails closed on the retry read.
                if head_attempts < 3 && current_gen(data_dir, id) != Some(head.gen) {
                    continue;
                }
                return Err(error);
            }
            Err(error) => return Err(error),
        }
    };
    let mut by_call: HashMap<String, DelegationRunRecord> = HashMap::new();
    let snap_text = String::from_utf8(snap).context("delegation-runs snapshot is not UTF-8")?;
    let mut snap_lines = snap_text.lines();
    let header_line = snap_lines
        .next()
        .ok_or_else(|| anyhow!("delegation-runs snapshot is empty"))?;
    let header: SnapHeader =
        serde_json::from_str(header_line).context("decode delegation-runs snapshot header")?;
    if header.v != RUN_SCHEMA {
        return Err(anyhow!(
            "unsupported delegation-runs snapshot version {}",
            header.v
        ));
    }
    if header.session_id != id || header.gen != head.gen {
        return Err(anyhow!(
            "delegation-runs snapshot session/generation bind mismatch"
        ));
    }
    let header_body = serde_json::json!({
        "v": header.v,
        "sessionId": header.session_id,
        "gen": header.gen,
        "seededMessageCount": header.seeded_message_count,
        "preexistingCalls": header.preexisting_calls,
    });
    if header.pay != scoped_pay(id, head.gen, &header_body) {
        return Err(anyhow!("delegation-runs snapshot header checksum mismatch"));
    }
    let preexisting_calls: HashSet<String> = header.preexisting_calls.into_iter().collect();
    for line in snap_lines {
        if line.is_empty() {
            continue;
        }
        let mut record: DelegationRunRecord =
            serde_json::from_str(line).context("decode delegation-runs snapshot record")?;
        verify_record(id, &record)?;
        normalize_covered_digest(&mut record);
        if by_call.insert(record.call_id.clone(), record).is_some() {
            return Err(anyhow!("delegation-runs snapshot duplicates a call id"));
        }
    }
    // Source fence, checked only after every checksum above passed:
    // tampering can never be swallowed as staleness. A mismatch here
    // proves a writer outside this build touched the canonical source —
    // legacy read.
    let view = Box::new(RunsView {
        by_call,
        preexisting_calls,
        head,
    });
    if !fence_matches(
        data_dir,
        id,
        layout,
        &view.head,
        &final_checks(&view.by_call),
    ) {
        return Ok(LoadedRuns::Stale(view));
    }
    Ok(LoadedRuns::Ready(view))
}

/// unchanged in `fresh`: the snapshot fence moved only by appends
/// (owner identity preserved and length not shrunk), the record's
/// Task row is still the unique task row for its call at the same
/// covered message count, its own call gained no child beyond the
/// covered count, and the digest recomputed from the fresh layout
/// over this call's covered children still matches. Any doubt is
/// `false` (refold or legacy). Pack bytes are never read here: the
/// `pay` inside every hashed entry binds the frame bytes it names,
/// and a repack bumps the pack generation and rewrites refs, which
/// fails the digest match.
fn prior_run_reusable(
    record: &DelegationRunRecord,
    head: &RunHead,
    fresh: &super::TranscriptLayout,
    children_by_call: &HashMap<String, Vec<usize>>,
    covered_digests: &HashMap<String, Option<String>>,
) -> bool {
    // Append-only prefix: owner identity preserved (stamp prefix before
    // first '|'), never shrunk below the covered count.
    let covers =
        |stamp: &str| -> String { stamp.split('|').next().unwrap_or_default().to_string() };
    if head.owner_stamp.is_empty() || covers(&head.owner_stamp).is_empty() {
        return false;
    }
    // Fresh layout identity is not directly comparable to the stamp
    // token here; the caller additionally requires stamp_allows for
    // identity+growth (see `stable_prefix_reusable`), and this helper
    // is only consulted under that gate.
    let tasks: Vec<_> = fresh
        .task_calls()
        .iter()
        .filter(|task| task.call_id == record.call_id)
        .collect();
    if tasks.len() != 1 {
        return false;
    }
    let task = tasks[0];
    if (task.message_index as u64) >= head.message_count {
        return false;
    }
    if task.delegation_id != record.delegation_id {
        return false;
    }
    // A Task appended after the covered count cannot be this record.
    if (fresh.message_count() as u64) < head.message_count {
        return false;
    }
    // This call gained no child: every live child index is covered.
    if let Some(children) = children_by_call.get(&record.call_id) {
        if children
            .iter()
            .any(|&index| (index as u64) >= head.message_count)
        {
            return false;
        }
        if children.len() as u64 != record.child_count {
            return false;
        }
    } else if record.child_count != 0 {
        return false;
    }
    // Empty coverage is provable only for the no-delegation record
    // (it folds no children by construction).
    if record.child_count == 0 {
        return record.delegation_id.is_none() && record.covered_digest.is_none();
    }
    // The one-pass digest recomputed from the fresh layout is the
    // proof: every covered row is packed (an inline row recomputes
    // to `None`, never reusable on layout evidence alone) and every
    // hashed distinction still matches. The parentage of each live
    // child above comes from this same layout grouping, so a row
    // reparented away also shrinks this call's child list and fails
    // the count check.
    let Some(digest) = record.covered_digest.as_deref() else {
        return false;
    };
    if digest.is_empty() {
        return false;
    }
    match covered_digests.get(&record.call_id) {
        Some(Some(recomputed)) => recomputed == digest,
        _ => false,
    }
}

/// The append-only gate for reusing runs from a stale snapshot: the
/// live owner stamp allows the published one (same identity, grown
/// or equal-exact) and the pack generation is unchanged. A repack
/// (pack generation bump) or a same-length mutation fails here and
/// every prior run falls back to a refold.
fn stable_prefix_reusable(data_dir: &Path, id: &str, head: &RunHead) -> bool {
    stamp_allows(&head.owner_stamp, &live_owner_stamp(data_dir, id))
        && child_pack::current_gen(data_dir, id).unwrap_or(0) == head.pack_gen
}

// ---------------------------------------------------------------- writer

/// One built snapshot generation, held only for the duration of a build:
/// the records, the preexisting set, and the fence the head publishes.
/// Never cached across calls — the verified disk snapshot is the only
/// cross-read state, so there is no in-process entry to go stale.
struct BuiltRuns {
    runs: Vec<DelegationRunRecord>,
    index_by_call: HashMap<String, usize>,
    preexisting_calls: HashSet<String>,
    message_count: u64,
    /// Owner stamp captured before the fold walk (validated again at
    /// publish). Empty only in unit tests that publish directly.
    owner_stamp: String,
    /// Pack generation captured alongside `owner_stamp`.
    pack_gen: u64,
}

fn snapshot_header_line(
    id: &str,
    gen: u64,
    built: &BuiltRuns,
    preexisting: &[String],
) -> Result<String> {
    let header_body = serde_json::json!({
        "v": RUN_SCHEMA,
        "sessionId": id,
        "gen": gen,
        "seededMessageCount": built.message_count,
        "preexistingCalls": preexisting,
    });
    let header = SnapHeader {
        v: RUN_SCHEMA,
        session_id: id.to_string(),
        gen,
        seeded_message_count: built.message_count,
        preexisting_calls: preexisting.to_vec(),
        pay: scoped_pay(id, gen, &header_body),
    };
    Ok(format!("{}\n", serde_json::to_string(&header)?))
}

/// Serialize `built` within `limit` bytes (the loader's hard bound).
/// Runs that do not fit are demoted to terminal ineligible records
/// (final row and covered digest stripped) when even that fits; a run
/// that cannot fit in any form is omitted, which the read path
/// treats as not-yet-built (legacy fold) — never truncated facts.
/// If the header alone exceeds the limit this is an error and the
/// caller must publish nothing (any previous snapshot stays readable).
/// The writer's over-bound demotion, shared by snapshot
/// serialization and the fold's early output bound: strip the heavy
/// fields and record the terminal too-large verdict. No other
/// storage behavior changes.
fn slim_for_snapshot(mut run: DelegationRunRecord) -> DelegationRunRecord {
    run.final_assistant = None;
    run.final_assistant_index = None;
    run.covered_digest = None;
    run.legacy_covered_children.clear();
    run.read_files.clear();
    run.eligible = false;
    run.reason = Some(REASON_TOO_LARGE_FOR_SNAPSHOT.to_string());
    run
}

fn bounded_snapshot_bytes(id: &str, gen: u64, built: &BuiltRuns, limit: u64) -> Result<Vec<u8>> {
    let mut preexisting: Vec<String> = built.preexisting_calls.iter().cloned().collect();
    preexisting.sort();
    let header_line = snapshot_header_line(id, gen, built, &preexisting)?;
    if header_line.len() as u64 > limit {
        return Err(anyhow!(
            "delegation-runs snapshot header {} exceeds size bound {limit}",
            header_line.len()
        ));
    }
    let mut out = String::with_capacity(header_line.len());
    out.push_str(&header_line);
    for run in &built.runs {
        let line = format!("{}\n", serde_json::to_string(run)?);
        if out.len() as u64 + line.len() as u64 <= limit {
            out.push_str(&line);
            continue;
        }
        // Demote to a small terminal ineligible record.
        let slim = slim_for_snapshot(run.clone());
        let slim_line = format!("{}\n", serde_json::to_string(&slim)?);
        if out.len() as u64 + slim_line.len() as u64 <= limit {
            out.push_str(&slim_line);
        }
        // Otherwise omit the run entirely: legacy fold serves it.
    }
    if out.len() as u64 > limit {
        return Err(anyhow!(
            "delegation-runs snapshot {} exceeds size bound {limit}",
            out.len()
        ));
    }
    Ok(out.into_bytes())
}

fn stamp_len_identity(stamp: &str) -> (u64, String) {
    let mut parts = stamp.split('|');
    let identity = parts.next().unwrap_or_default().to_string();
    let len = parts
        .next()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    (len, identity)
}

/// Publish `built` as generation `gen`: snapshot temp + sync + rename,
/// directory sync, head temp + sync + rename (last), directory sync,
/// then delete the superseded generation's files. A crash before the
/// head rename leaves the previous pair authoritative; the new snapshot
/// is an unreferenced orphan the next build overwrites. The head binds
/// the owner stamp / pack generation captured before the fold walk
/// (`built`), revalidated unchanged immediately before the head is
/// written — concurrent canonical mutations are never adopted into
/// this generation's fence. Over-bound builds publish nothing.
#[cfg(test)]
fn publish_snapshot(data_dir: &Path, id: &str, built: &BuiltRuns, gen: u64) -> Result<()> {
    publish_snapshot_limited(data_dir, id, built, gen, MAX_RUN_LOG_BYTES)
}

#[cfg(test)]
fn publish_snapshot_limited(
    data_dir: &Path,
    id: &str,
    built: &BuiltRuns,
    gen: u64,
    limit: u64,
) -> Result<()> {
    let staged = stage_snapshot(data_dir, id, built, gen, limit)?;
    commit_staged_snapshot(data_dir, id, built, gen, &staged)
}

/// A fully serialized, synced snapshot temp awaiting its atomic
/// rename + head publication. Staging (serialization, temp write,
/// sync — the expensive parts) happens before any publication lock;
/// the commit window only renames and revalidates.
struct StagedSnapshot {
    tmp: PathBuf,
    snap: PathBuf,
    snap_pay: String,
    snap_len: u64,
    owner_stamp: String,
    pack_gen: u64,
}

fn stage_snapshot(
    data_dir: &Path,
    id: &str,
    built: &BuiltRuns,
    gen: u64,
    limit: u64,
) -> Result<StagedSnapshot> {
    let bytes = bounded_snapshot_bytes(id, gen, built, limit)?;
    if bytes.len() as u64 > limit {
        return Err(anyhow!(
            "delegation-runs snapshot {} exceeds size bound {limit}",
            bytes.len()
        ));
    }
    // Captured fence (test-only direct publishes capture live here).
    let (owner_stamp, pack_gen) = if built.owner_stamp.is_empty() {
        (
            live_owner_stamp(data_dir, id),
            child_pack::current_gen(data_dir, id).unwrap_or(0),
        )
    } else {
        (built.owner_stamp.clone(), built.pack_gen)
    };
    let snap = snap_path(data_dir, id, gen)?;
    let tmp = child_pack::unique_tmp_path(&snap);
    write_synced(&tmp, &bytes)?;
    Ok(StagedSnapshot {
        tmp,
        snap,
        snap_pay: sha256_hex(&bytes),
        snap_len: bytes.len() as u64,
        owner_stamp,
        pack_gen,
    })
}

fn commit_staged_snapshot(
    data_dir: &Path,
    id: &str,
    built: &BuiltRuns,
    gen: u64,
    staged: &StagedSnapshot,
) -> Result<()> {
    fs::rename(&staged.tmp, &staged.snap)
        .with_context(|| format!("publish delegation-runs snapshot for {id}"))?;
    if let Some(parent) = staged.snap.parent() {
        fsync_dir(parent);
    }
    // Revalidate the captured fence before naming it in the head: a
    // source that moved during the walk/write aborts publication
    // (orphan snapshot only; previous head stays authoritative).
    if live_owner_stamp(data_dir, id) != staged.owner_stamp
        || child_pack::current_gen(data_dir, id).unwrap_or(0) != staged.pack_gen
    {
        return Err(anyhow!(
            "delegation-runs publish aborted for {id}: source moved during publish"
        ));
    }
    let (owner_len, owner_identity) = stamp_len_identity(&staged.owner_stamp);
    let mut head = RunHead {
        v: RUN_SCHEMA,
        session_id: id.to_string(),
        gen,
        pay: String::new(),
        snap_pay: staged.snap_pay.clone(),
        snap_len: staged.snap_len,
        message_count: built.message_count,
        pack_gen: staged.pack_gen,
        owner_len,
        owner_identity,
        owner_stamp: staged.owner_stamp.clone(),
    };
    head.pay = scoped_pay(id, gen, &head_body(&head));
    let head_file = head_path(data_dir, id)?;
    let head_tmp = child_pack::unique_tmp_path(&head_file);
    write_synced(
        &head_tmp,
        format!("{}\n", serde_json::to_string(&head)?).as_bytes(),
    )?;
    fs::rename(&head_tmp, &head_file)
        .with_context(|| format!("publish delegation-runs head for {id}"))?;
    if let Some(parent) = head_file.parent() {
        fsync_dir(parent);
    }
    if gen > 0 {
        for old in [
            snap_path(data_dir, id, gen - 1)?,
            tail_path(data_dir, id, gen - 1)?,
        ] {
            if let Err(error) = fs::remove_file(&old) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(session = %id, path = %old.display(), %error, "failed to remove superseded delegation-runs generation");
                }
            }
        }
        if let Some(parent) = head_file.parent() {
            fsync_dir(parent);
        }
    }
    Ok(())
}

/// Existing v3 generation under the head, if one verifies far enough to
/// name a gen: used only to pick the next generation number and to keep
/// prior records. `None` (absent, schema-2, torn) starts at gen 0.
fn current_gen(data_dir: &Path, id: &str) -> Option<u64> {
    let head_file = head_path(data_dir, id).ok()?;
    let mut file = open_nofollow(&head_file, false).ok()?;
    let mut bytes = Vec::new();
    if Read::by_ref(&mut file)
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.last() != Some(&b'\n')
    {
        return None;
    }
    let head = parse_head(bytes.trim_ascii()).ok()?;
    (head.v == RUN_SCHEMA && head.session_id == id && verify_head_pay(&head).is_ok())
        .then_some(head.gen)
}

/// Per-session build serialization as fixed lock stripes: every key
/// hashes to one of `BUILD_LOCK_STRIPES` mutexes, so two builders (or
/// a builder and an invalidation) for the same session always contend
/// on the same lock — there is no capacity at which a caller proceeds
/// unlocked. Stripes only ever add false sharing between unrelated
/// sessions that collide, never a missed rendezvous for the same key.
/// A single stripe is taken per operation, always after the session
/// write lock and — inside the short publication window only — the
/// shared snapshot guard, so lock ordering cannot deadlock: no path
/// holds two stripes, and no path takes a stripe before those earlier
/// locks. The fold itself holds no stripe (or any other lock).
const BUILD_LOCK_STRIPES: usize = 64;
static BUILD_LOCKS: OnceLock<Vec<std::sync::Arc<Mutex<()>>>> = OnceLock::new();

fn build_lock_stripes() -> &'static [std::sync::Arc<Mutex<()>>] {
    BUILD_LOCKS.get_or_init(|| {
        (0..BUILD_LOCK_STRIPES)
            .map(|_| std::sync::Arc::new(Mutex::new(())))
            .collect()
    })
}

fn build_lock_for(key: &Path) -> std::sync::Arc<Mutex<()>> {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut hasher);
    let stripes = build_lock_stripes();
    stripes[(hasher.finish() as usize) % stripes.len()].clone()
}

fn lock_build(lock: &Mutex<()>) -> std::sync::MutexGuard<'_, ()> {
    lock.lock().unwrap_or_else(|poison| poison.into_inner())
}

fn cache_key(data_dir: &Path, id: &str) -> PathBuf {
    head_path(data_dir, id).unwrap_or_else(|_| data_dir.join(id))
}

/// Per-session build singleflight: concurrent cold builders for the
/// same session share one expensive capture/fold instead of each
/// materializing their own copy. The first caller becomes leader;
/// followers wait on a condition variable holding no session, build,
/// or snapshot lock (admission happens before any of those locks),
/// then retry and normally reload the leader's published generation
/// through the ready fast path. Registration is keyed independently
/// by the session's head path in a weak map (dead flights prune on
/// insert; the leader removes its entry on drop), so unrelated
/// sessions never rendezvous and no global stripe collision applies.
/// Panic-safe: the guard releases waiters from `Drop`.
struct BuildFlight {
    owner: std::thread::ThreadId,
    done: Mutex<bool>,
    ready: std::sync::Condvar,
}

struct BuildFlightGuard {
    key: PathBuf,
    flight: std::sync::Arc<BuildFlight>,
}

impl Drop for BuildFlightGuard {
    fn drop(&mut self) {
        {
            let mut map = build_flights()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            let mine = map
                .get(&self.key)
                .and_then(std::sync::Weak::upgrade)
                .is_some_and(|flight| std::sync::Arc::ptr_eq(&flight, &self.flight));
            if mine {
                map.remove(&self.key);
            }
        }
        let mut done = self
            .flight
            .done
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        *done = true;
        drop(done);
        self.flight.ready.notify_all();
    }
}

fn build_flights() -> &'static Mutex<HashMap<PathBuf, std::sync::Weak<BuildFlight>>> {
    static FLIGHTS: OnceLock<Mutex<HashMap<PathBuf, std::sync::Weak<BuildFlight>>>> =
        OnceLock::new();
    FLIGHTS.get_or_init(|| Mutex::new(HashMap::new()))
}

enum FlightJoin {
    Leader(Option<BuildFlightGuard>),
    Follower,
}

fn join_build_flight(key: &Path) -> FlightJoin {
    let flight = {
        let mut map = build_flights()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(existing) = map.get(key).and_then(std::sync::Weak::upgrade) {
            drop(map);
            if existing.owner == std::thread::current().id() {
                // Re-entrant call from the leader thread itself: run
                // unguarded instead of deadlocking on our own flight.
                return FlightJoin::Leader(None);
            }
            let mut done = existing
                .done
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            while !*done {
                done = existing
                    .ready
                    .wait(done)
                    .unwrap_or_else(|poison| poison.into_inner());
            }
            return FlightJoin::Follower;
        }
        map.retain(|_, weak| weak.upgrade().is_some());
        let flight = std::sync::Arc::new(BuildFlight {
            owner: std::thread::current().id(),
            done: Mutex::new(false),
            ready: std::sync::Condvar::new(),
        });
        map.insert(key.to_path_buf(), std::sync::Arc::downgrade(&flight));
        flight
    };
    FlightJoin::Leader(Some(BuildFlightGuard {
        key: key.to_path_buf(),
        flight,
    }))
}

/// Deterministic test gate parked inside the fold loop: while armed for a
/// `(data_dir, session_id)` key, each fold entry increments the entered
/// count and waits until [`fold_gate::open_key`] for its key. Tests use it to prove which
/// locks are (not) held across the expensive fold — the wait is
/// condition-based, never time-based.
#[cfg(test)]
pub(crate) mod fold_gate {
    use std::collections::{HashMap, HashSet};
    use std::path::{Path, PathBuf};
    use std::sync::{Condvar, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct State {
        armed: HashSet<(PathBuf, String)>,
        entered: HashMap<(PathBuf, String), usize>,
        open: HashSet<(PathBuf, String)>,
    }

    fn gate() -> &'static (Mutex<State>, Condvar) {
        static GATE: OnceLock<(Mutex<State>, Condvar)> = OnceLock::new();
        GATE.get_or_init(|| (Mutex::new(State::default()), Condvar::new()))
    }

    fn key(data_dir: &Path, id: &str) -> (PathBuf, String) {
        (data_dir.to_path_buf(), id.to_string())
    }

    pub(crate) fn arm(data_dir: &Path, id: &str) {
        let (lock, cv) = gate();
        let mut state = lock.lock().unwrap();
        state.armed.insert(key(data_dir, id));
        state.entered.entry(key(data_dir, id)).or_insert(0);
        state.open.remove(&key(data_dir, id));
        cv.notify_all();
    }

    /// Per-key cleanup only: independently parallel tests key their
    /// gates by (data_dir, session_id), so no test may clear or open
    /// another test's gate.
    pub(crate) fn disarm_key(data_dir: &Path, id: &str) {
        let (lock, cv) = gate();
        let mut state = lock.lock().unwrap();
        let k = key(data_dir, id);
        state.armed.remove(&k);
        state.entered.remove(&k);
        state.open.remove(&k);
        cv.notify_all();
    }

    pub(crate) fn open_key(data_dir: &Path, id: &str) {
        let (lock, cv) = gate();
        let mut state = lock.lock().unwrap();
        state.open.insert(key(data_dir, id));
        cv.notify_all();
    }

    pub(crate) fn entered(data_dir: &Path, id: &str) -> usize {
        let (lock, _) = gate();
        lock.lock()
            .unwrap()
            .entered
            .get(&key(data_dir, id))
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn wait_entered(
        data_dir: &Path,
        id: &str,
        wanted: usize,
        timeout: Duration,
    ) -> bool {
        let (lock, cv) = gate();
        let deadline = Instant::now() + timeout;
        let mut state = lock.lock().unwrap();
        loop {
            if state.entered.get(&key(data_dir, id)).copied().unwrap_or(0) >= wanted {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (next, _) = cv.wait_timeout(state, deadline - now).unwrap();
            state = next;
        }
    }

    /// Serializes tests that park a delegated `session.get` leader
    /// inside the fold. Such a leader holds one of the process-global
    /// four `SESSION_GET_MAX_IN_FLIGHT` permits for the whole park, so
    /// several gated RPC tests running in parallel can exhaust the
    /// bound and starve each other's leaders (and their unrelated-B
    /// reads) into spurious timeouts. Holding this lock admits at
    /// most one parked-leader RPC test at a time, leaving permits for
    /// the parked test's own B read and transient delegated reads.
    /// Synchronous direct-builder tests never take those permits and
    /// do not participate.
    pub(crate) fn parked_leader_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    /// RAII handle for one armed gate key. `Drop` opens the gate
    /// (only) so a panicking test can never leave a fold leader
    /// parked forever holding a global admission permit; it must not
    /// disarm as well, because disarming could remove `open` before
    /// the parked leader reacquires the lock and re-park it. The
    /// normal path calls [`ArmedGate::disarm`] explicitly after every
    /// parked thread/task has been joined.
    pub(crate) struct ArmedGate {
        data_dir: PathBuf,
        id: String,
    }

    impl ArmedGate {
        pub(crate) fn arm(data_dir: &Path, id: &str) -> Self {
            arm(data_dir, id);
            Self {
                data_dir: data_dir.to_path_buf(),
                id: id.to_string(),
            }
        }

        pub(crate) fn open(&self) {
            open_key(&self.data_dir, &self.id);
        }

        pub(crate) fn disarm(&mut self) {
            open_key(&self.data_dir, &self.id);
            disarm_key(&self.data_dir, &self.id);
        }
    }

    impl Drop for ArmedGate {
        fn drop(&mut self) {
            let (lock, cv) = gate();
            let mut state = lock.lock().unwrap_or_else(|poison| poison.into_inner());
            state.open.insert(key(&self.data_dir, &self.id));
            cv.notify_all();
        }
    }

    pub(crate) fn hook(data_dir: &Path, id: &str) {
        let (lock, cv) = gate();
        let mut state = lock.lock().unwrap();
        let k = key(data_dir, id);
        if !state.armed.contains(&k) {
            return;
        }
        *state.entered.entry(k.clone()).or_insert(0) += 1;
        cv.notify_all();
        while !state.open.contains(&k) {
            state = cv.wait(state).unwrap();
        }
    }
}

/// Remove this session's run files (schema-3 snapshot/head, schema-2
/// interim generations and tails, and any publication temps) and any
/// in-process build lock registration that is no longer referenced.
/// Callers that mutate the owner (delete, rewrite, migration) hold the
/// session write lock; taking the per-session build lock here as well
/// serializes against a concurrent opted-in build, so a deletion can
/// never be undone by a build that started before it. Ordering matches
/// the publication window in `publish_captured`: session write lock
/// (held by caller if any), then the shared snapshot guard where the
/// caller took it (snapshot discard), then this build lock. The disk
/// head is removed first so a racing reader can never verify a fresh
/// snapshot against a deleted owner after the head is gone.
pub(crate) fn invalidate(data_dir: &Path, id: &str) {
    let key = cache_key(data_dir, id);
    let build_lock = build_lock_for(&key);
    let _guard = lock_build(&build_lock);
    let prefix = format!("{id}.delegation-runs.");
    let Ok(entries) = fs::read_dir(super::base_dir(data_dir)) else {
        return;
    };
    // Head first: until it is gone, a verified load could still serve
    // the snapshot being deleted.
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|name| name.starts_with(prefix.as_str()))
        {
            paths.push(entry.path());
        }
    }
    paths.sort_by_key(|path| path.extension().is_none_or(|ext| ext != "head"));
    for path in paths {
        if let Err(error) = fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(session = %id, path = %path.display(), %error, "failed to remove delegation-runs file on invalidate");
            }
        }
    }
    if let Some(parent) = head_path(data_dir, id)
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
    {
        fsync_dir(&parent);
    }
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<()> {
    refuse_symlink(path)?;
    let mut file = child_pack::create_new_file(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.sync_all()?;
    Ok(())
}

/// One canonical read in bounded batches: `indices` ascending, records
/// returned in the same order, one batch resident at a time.
fn read_records_batched(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    indices: &[usize],
) -> Result<Vec<MessageRecord>> {
    const BATCH: usize = 128;
    let mut out = Vec::with_capacity(indices.len());
    for chunk in indices.chunks(BATCH) {
        let read = super::read_transcript_indices_with_layout(data_dir, id, layout, chunk, &[])?;
        out.extend(read.messages);
    }
    Ok(out)
}

enum BackfillOutcome {
    /// Terminal disposition reached (eligible, or terminally ineligible):
    /// publish this record and clear the call from the preexisting set.
    Settled(Box<DelegationRunRecord>),
    /// Still active, or ambiguous: keep the call preexisting/undealt with;
    /// the legacy read serves it exactly.
    Skip,
}

/// Capture one call's Task record for the fold: the layout's unique
/// Task row for the call, read from the canonical transcript and
/// snapshot-overlaid. Called off-lock; the caller revalidates the
/// captured [`SourceVersion`] immediately after the read and aborts
/// the whole epoch on any move, so the record can never be combined
/// with a newer source. `None` (zero or duplicate Task rows, or the
/// row vanished) folds as `Skip` — ambiguous attribution stays legacy.
fn capture_task_record(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    call_id: &str,
) -> Result<Option<MessageRecord>> {
    let task_entries: Vec<_> = layout
        .task_calls()
        .iter()
        .filter(|task| task.call_id == call_id)
        .collect();
    if task_entries.len() != 1 {
        return Ok(None);
    }
    let task_index = task_entries[0].message_index;
    let mut task_records = read_records_batched(data_dir, id, layout, &[task_index])?;
    super::snapshots::overlay(data_dir, id, &mut task_records)?;
    Ok(task_records.into_iter().next())
}

/// Incremental folder for one settled call, fed one bounded batch of
/// child records at a time (each batch is read off-lock by the caller
/// and dropped after it folds). Only the run accumulator and its
/// read-dedup set live across batches, so resident child bodies are
/// one batch at a time — never the whole pack or all wanted calls at
/// once.
struct CallFolder {
    run: DelegationRunRecord,
    covered: CoveredDigestBuilder,
    covered_count: u64,
    read_seen: HashSet<String>,
    read_bytes: u64,
    stopped: bool,
}

enum FolderInit {
    /// Caller records this outcome verbatim (Skip, or the terminal
    /// no-delegation-id Settled).
    Done(BackfillOutcome),
    Active(Box<CallFolder>),
}

impl CallFolder {
    /// Begin folding `call_id` from its captured (snapshot-overlaid)
    /// Task record. Pure; reads no files.
    fn begin(id: &str, call_id: &str, task_record: Option<MessageRecord>) -> FolderInit {
        let Some(task_record) = task_record else {
            return FolderInit::Done(BackfillOutcome::Skip);
        };
        let Some((identity_call, delegation_id)) = child_pack::exact_task_identity(&task_record)
        else {
            return FolderInit::Done(BackfillOutcome::Skip);
        };
        if identity_call != call_id {
            return FolderInit::Done(BackfillOutcome::Skip);
        }
        // Settled only: running / unknown status means the call may still
        // gain children, so no disposition is recorded yet.
        if !matches!(
            super::snapshots::record_status(&task_record),
            Some("completed" | "stopped" | "aborted" | "failed" | "timed_out")
        ) {
            return FolderInit::Done(BackfillOutcome::Skip);
        }
        // A Task row with no delegation id never dispatched (dispatch refused):
        // it has no chain and no replayable identity, so it can never become a
        // run record. Terminal ineligible, recorded once.
        let Some(delegation_id) = delegation_id else {
            let mut run = DelegationRunRecord::new(id, call_id, &task_record.id, None);
            run.mark_ineligible("no-delegation-id");
            return FolderInit::Done(BackfillOutcome::Settled(Box::new(run)));
        };
        let mut run = DelegationRunRecord::new(id, call_id, &task_record.id, Some(delegation_id));
        run.task_agent_name = task_agent_name(&task_record);
        FolderInit::Active(Box::new(CallFolder {
            run,
            covered: CoveredDigestBuilder::new(),
            covered_count: 0,
            read_seen: HashSet::new(),
            read_bytes: 0,
            stopped: false,
        }))
    }

    fn stopped(&self) -> bool {
        self.stopped
    }

    /// Fold one batch read off-lock by the caller. Returns `false` when the batch does
    /// not cover exactly `indices` (the call folds as Skip, exactly
    /// as a whole-call length mismatch did).
    fn fold_batch(
        &mut self,
        layout: &super::TranscriptLayout,
        call_id: &str,
        indices: &[usize],
        records: &[MessageRecord],
    ) -> bool {
        if records.len() != indices.len() {
            return false;
        }
        if self.stopped {
            return true;
        }
        let Self {
            run,
            covered,
            covered_count,
            read_seen,
            read_bytes,
            stopped,
        } = self;
        for (index, record) in indices.iter().copied().zip(records.iter()) {
            let meta = layout.child_ref(index);
            if let Some(meta) = meta {
                if meta.nested_parent.is_some() {
                    run.mark_ineligible("nested");
                    *stopped = true;
                    break;
                }
                if record.id != meta.id {
                    run.mark_ineligible("identity-mismatch");
                    *stopped = true;
                    break;
                }
            }
            // Never attribute a foreign row to this call.
            if child_pack::parent_tool_call_id(record) != Some(call_id) {
                run.mark_ineligible("foreign-child");
                *stopped = true;
                break;
            }
            if child_pack::nested_parent_tool_call_id(record).is_some() {
                run.mark_ineligible("nested");
                *stopped = true;
                break;
            }
            if is_structural_child(record) {
                if record.tool_name.as_deref() == Some("Task") {
                    run.mark_ineligible("nested-task");
                    *stopped = true;
                    break;
                }
                // TaskWait structural rows are not folded (mirrors the hook).
                continue;
            }
            let Some(hint) = crate::sessions::child_facts::derive_packed_child_hint(record) else {
                run.mark_ineligible("unsupported-shape");
                *stopped = true;
                break;
            };
            if let Some(meta) = meta {
                if let Some(stamped) = &meta.hint {
                    if stamped != &hint {
                        run.mark_ineligible("hint-mismatch");
                        *stopped = true;
                        break;
                    }
                }
            }
            if hint.role == "assistant"
                && serde_json::to_string(record).map_or(usize::MAX, |s| s.len())
                    > SNAPSHOT_MAX_FINAL_BYTES
            {
                run.mark_ineligible("oversized-final-assistant");
                *stopped = true;
                break;
            }
            // Hash the layout entry this fold binds, for append-only
            // reuse proof by a later build. Packed rows hash their pack
            // meta (the same values a fresh-layout recompute hashes);
            // inline rows hash kind/index/id, which a later layout-only
            // recompute can never reproduce, so inline coverage stays
            // non-reusable exactly as before.
            match meta {
                Some(meta) => covered.push_packed(
                    index,
                    &record.id,
                    meta.gen,
                    meta.off,
                    meta.len,
                    &meta.pay,
                    meta.nested_parent.as_deref(),
                    meta.hint.as_ref(),
                ),
                None => covered.push_inline(index, &record.id),
            }
            *covered_count += 1;
            run.fold_child(record, &hint, index, read_seen, read_bytes);
            if !run.eligible {
                *stopped = true;
                break;
            }
        }
        true
    }

    fn finish(mut self) -> Box<DelegationRunRecord> {
        if self.run.eligible {
            self.run.covered_digest = Some(self.covered.finish(self.covered_count));
        }
        Box::new(self.run)
    }
}

/// Whether an existing record needs no backfill attempt: already eligible,
/// or terminally ineligible (cheap skip — no slow repeats). A record whose
/// only verdict is the `preexisting` placeholder is rebuilt.
fn record_is_terminal(preexisting_calls: &HashSet<String>, record: &DelegationRunRecord) -> bool {
    if preexisting_calls.contains(&record.call_id) {
        return false;
    }
    if record.eligible {
        return true;
    }
    record.reason.as_deref() != Some("preexisting")
}

/// Exact source version one captured read binds: the owner transcript
/// stamp (`identity|len|mtime_ns|ctime_ns`), the current child-pack
/// generation, and the snapshot sidecar's file stamp (empty when no
/// sidecar exists). Any canonical mutation that can change a fold
/// input — owner append/rewrite/splice, pack repack, snapshot
/// settlement/forget — moves at least one component, so equality is
/// the coherence proof for a captured fold and for its publication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceVersion {
    pub(crate) owner_stamp: String,
    pub(crate) pack_gen: u64,
    pub(crate) sidecar_stamp: String,
}

fn file_stamp(path: &Path) -> String {
    match fs::metadata(path) {
        Ok(metadata) => owner_stamp_for(path, &metadata),
        Err(_) => String::new(),
    }
}

/// The live [`SourceVersion`] of one session's canonical source.
/// Metadata only; never reads file bodies.
pub(crate) fn source_version(data_dir: &Path, id: &str) -> SourceVersion {
    SourceVersion {
        owner_stamp: live_owner_stamp(data_dir, id),
        pack_gen: child_pack::current_gen(data_dir, id).unwrap_or(0),
        sidecar_stamp: super::snapshots::snapshot_path(data_dir, id)
            .map(|path| file_stamp(&path))
            .unwrap_or_default(),
    }
}

fn serve_loaded(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
) -> Result<Option<Box<RunsView>>> {
    Ok(match load_runs(data_dir, id, layout)? {
        LoadedRuns::Ready(view) => Some(view),
        _ => None,
    })
}

/// Exact-epoch check for an off-lock batch read and for callers
/// revalidating a captured read before serving it: the transcript
/// still exists and its live [`SourceVersion`] still equals the
/// captured one. Metadata only; reads no bodies and takes no locks.
pub(crate) fn source_version_matches(data_dir: &Path, id: &str, version: &SourceVersion) -> bool {
    !super::transcript_path(data_dir, id).map_or(true, |path| !path.exists())
        && source_version(data_dir, id) == *version
}

/// Publish `built` as the next generation, but only over the exact
/// captured source. The three locks are taken only for this final
/// check-and-rename window — never across the fold — in the order
/// session write lock, shared snapshot guard, build stripe (the
/// same order every other writer uses, so no inversion is possible;
/// `snapshots::accept` takes only the snapshot guard under it, and
/// settled overlays are immutable once accepted). Holding the
/// snapshot guard across the recheck and the head rename makes the
/// sidecar component of the captured [`SourceVersion`] atomic with
/// publication: a settlement landing in the window either lands
/// before the recheck (publish aborts) or after the rename (the
/// published records were folded from the captured epoch and the
/// next read refolds the newly settled call). The head generation
/// is allocated here from the current head — never rewritten over
/// a generation a reader may already reference. `Ok(false)` means
/// the source moved, vanished, or a competing builder already
/// published this epoch: nothing was published by this call.
fn publish_captured(
    data_dir: &Path,
    id: &str,
    captured: &SourceVersion,
    prior_gen: Option<u64>,
    built: &BuiltRuns,
) -> Result<bool> {
    let gen = prior_gen.map_or(0, |gen| gen + 1);
    // Stage first, holding nothing: serialization, the bounded
    // snapshot write, and its sync are the expensive parts and must
    // not run under the global snapshot guard.
    let staged = stage_snapshot(data_dir, id, built, gen, MAX_RUN_LOG_BYTES)?;
    // Final window only, in the established writer order: session
    // write lock, shared snapshot guard, build stripe. Under all
    // three, recheck the exact captured source and head generation,
    // then commit by atomic renames (snapshot, then head) — no
    // serialization or bulk IO remains under the guard.
    let _session_guard = child_pack::session_write_lock(data_dir, id);
    let _snapshot_guard = super::snapshots::snapshot_write_guard(data_dir)?;
    let build_lock = build_lock_for(&cache_key(data_dir, id));
    let _build_guard = lock_build(&build_lock);
    let publishable = !super::transcript_path(data_dir, id).map_or(true, |path| !path.exists())
        && source_version(data_dir, id) == *captured
        && current_gen(data_dir, id) == prior_gen;
    if !publishable {
        let _ = fs::remove_file(&staged.tmp);
        return Ok(false);
    }
    // The staged fence is the captured epoch by construction
    // (`built` binds it); commit revalidates owner/pack once more
    // before naming the head.
    commit_staged_snapshot(data_dir, id, built, gen, &staged)?;
    Ok(true)
}

/// Build-once-on-opted-in-read for delegation runs.
///
/// Called only from gated display/runtime reads. A present-but-invalid
/// v3 snapshot fails closed in the initial `load_runs`. `Stale` never
/// publishes here: the caller serves legacy for this read, and any later
/// append that moves the fence further keeps it stale until the next
/// opted-in read rebuilds from the live canonical source; until that
/// publish lands, every read serves legacy, never the stale facts.
///
/// The build runs in three phases so no lock that can slow another
/// session (or a same-session writer) is held across the expensive
/// fold:
///
/// 1. *Capture* (short session write lock): fresh layout, the exact
///    [`SourceVersion`], the reload skeleton, and per-call pinned
///    layout metadata (child indices) only — no record bodies are
///    captured here. When `expected` is given and the live source
///    version differs, the build serves legacy (`None`) immediately:
///    a caller that already captured an older coherent page must
///    never combine it with newer live facts.
/// 2. *Fold* (no locks): each needed call's snapshot-overlaid Task
///    record and one bounded batch of child records at a time are
///    read off-lock, the exact captured source version is revalidated
///    after every read, and batches fold streaming (bodies dropped
///    after folding) — a version move aborts the whole build.
/// 3. *Publish* (session write lock + snapshot guard + build stripe,
///    final window only):
///    [`publish_captured`] revalidates the captured source version
///    exactly and allocates the generation under the build lock.
///
/// Absent (including a schema-2 interim snapshot) starts from an empty
/// built set whose preexisting calls are the layout's current call pool.
/// Ready starts from the verified view: prior records are preserved,
/// terminal ones are kept verbatim, and only wanted non-terminal calls
/// are refolded. Nothing is published per call or per child. A settled
/// call becomes eligible, or terminally ineligible (recorded once); a
/// still-running call gets no record yet (or keeps its preexisting
/// marker), so a later read after settlement builds it. If nothing
/// terminal changed, nothing is published and the verified view (or
/// legacy, when absent) is returned.
pub(crate) fn ensure_runs(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    wanted_calls: &[String],
) -> Result<Option<Box<RunsView>>> {
    ensure_runs_inner(data_dir, id, layout, wanted_calls, None)
}

/// [`ensure_runs`] gated on an exact captured [`SourceVersion`]: when
/// the live source has moved since the caller's capture, serves
/// legacy (`None`) without folding or publishing.
pub(crate) fn ensure_runs_expected(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    wanted_calls: &[String],
    expected: &SourceVersion,
) -> Result<Option<Box<RunsView>>> {
    ensure_runs_inner(data_dir, id, layout, wanted_calls, Some(expected))
}

/// One wanted call awaiting its streaming fold: identity plus the
/// pinned layout child ranges only (metadata — no bodies). Bodies
/// are read one bounded batch at a time off-lock (epoch-revalidated
/// after each read), folded, and dropped.
struct PendingCall {
    call_id: String,
    child_indices: Vec<usize>,
}

/// Child records captured/folded per batch in the streaming build,
/// bounded by count AND by pinned frame bytes: one batch's bodies
/// resident per builder is at most `FOLD_BATCH` records and at most
/// `FOLD_BATCH_MAX_BYTES` of frames, plus the largest single frame
/// (a batch always admits at least one record so oversized rows
/// still progress; individual records keep their existing limits).
/// Retained output on top of the batch is itself bounded: the
/// skeleton comes from a loaded snapshot (<= MAX_RUN_LOG_BYTES) and
/// newly settled records are early-bounded near the same limit.
const FOLD_BATCH: usize = 128;
const FOLD_BATCH_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// Pinned frame length for one physical row: pack frame length for
/// packed children, owner-line span for inline rows. Metadata only.
fn frame_len(layout: &super::TranscriptLayout, index: usize) -> u64 {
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

/// Split `indices` (ascending) into fold batches bounded by count
/// and by summed frame bytes. A slice always contains at least one
/// index, so a single oversized frame forms its own batch.
fn fold_batches(indices: &[usize], frame_len: impl Fn(usize) -> u64) -> Vec<&[usize]> {
    let mut batches = Vec::new();
    let mut start = 0usize;
    let mut bytes = 0u64;
    let mut count = 0usize;
    for (pos, &index) in indices.iter().enumerate() {
        let len = frame_len(index);
        if count > 0 && (count >= FOLD_BATCH || bytes.saturating_add(len) > FOLD_BATCH_MAX_BYTES) {
            batches.push(&indices[start..pos]);
            start = pos;
            bytes = 0;
            count = 0;
        }
        bytes = bytes.saturating_add(len);
        count += 1;
    }
    if start < indices.len() {
        batches.push(&indices[start..]);
    }
    batches
}

/// Append one settled record under the early output bound: once the
/// newly folded records approach the writer's `MAX_RUN_LOG_BYTES`
/// semantics, further records are demoted with the exact
/// `slim_for_snapshot` treatment the serializer applies. A record
/// that cannot fit even slimmed is dropped — the same omission the
/// serializer would make — so retained settled output stays within
/// the bound instead of growing with the call count. Dropped records
/// are never claimed as served: the call stays absent from the built
/// set, so the read falls back to the legacy fold for it, exactly as
/// a serializer-omitted run does. Retained records keep fold order.
fn push_settled(
    settled: &mut Vec<DelegationRunRecord>,
    settled_bytes: &mut u64,
    record: DelegationRunRecord,
) {
    let mut record = record;
    let mut len = serde_json::to_string(&record).map_or(MAX_RUN_LOG_BYTES, |s| s.len() as u64 + 1);
    if settled_bytes.saturating_add(len) > MAX_RUN_LOG_BYTES {
        record = slim_for_snapshot(record);
        len = serde_json::to_string(&record).map_or(MAX_RUN_LOG_BYTES, |s| s.len() as u64 + 1);
        if settled_bytes.saturating_add(len) > MAX_RUN_LOG_BYTES {
            return;
        }
    }
    *settled_bytes = settled_bytes.saturating_add(len);
    settled.push(record);
}

enum CaptureOutcome {
    /// Fold the captured calls off-lock, then publish.
    Fold {
        fresh: std::sync::Arc<super::TranscriptLayout>,
        version: SourceVersion,
        built: BuiltRuns,
        was_stale: bool,
        prior_gen: Option<u64>,
        folds: Vec<PendingCall>,
    },
    /// No call needs a fold, but proven-stable runs were recovered
    /// from a stale snapshot: advance the fence by publishing the
    /// recovered built set over the captured source.
    AdvanceFence {
        fresh: std::sync::Arc<super::TranscriptLayout>,
        version: SourceVersion,
        built: BuiltRuns,
        prior_gen: Option<u64>,
    },
}

fn ensure_runs_inner(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    wanted_calls: &[String],
    expected: Option<&SourceVersion>,
) -> Result<Option<Box<RunsView>>> {
    // Singleflight admission before any capture work or lock: the
    // leader builds; followers wait lock-free and retry, reloading
    // the winner's generation through the ready path.
    loop {
        match join_build_flight(&cache_key(data_dir, id)) {
            FlightJoin::Leader(_guard) => {
                return ensure_runs_build(data_dir, id, layout, wanted_calls, expected);
            }
            FlightJoin::Follower => continue,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn ensure_runs_build(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    wanted_calls: &[String],
    expected: Option<&SourceVersion>,
) -> Result<Option<Box<RunsView>>> {
    // Load first: a present-but-invalid snapshot fails closed even when
    // no call is wanted, exactly as a plain `load_runs` read would.
    let loaded = load_runs(data_dir, id, layout)?;
    // A stale-but-unaffected snapshot (only parent rows appended beyond
    // the fence) still fences stale in `load_runs` only when coverage
    // fails; append-only parent growth passes the fence, so the common
    // stale case here is a real source move — handled by the rebuild
    // under the locks below, never by serving the stale view.
    let wanted: Vec<String> = {
        let mut seen = std::collections::HashSet::new();
        wanted_calls
            .iter()
            .filter(|call| seen.insert((*call).clone()))
            .cloned()
            .collect()
    };
    let (needed, loaded_ready) = match &loaded {
        LoadedRuns::Ready(view) => {
            let needed = wanted
                .iter()
                .filter(|call| match view.by_call.get(call.as_str()) {
                    None => true,
                    Some(record) => !record_is_terminal(&view.preexisting_calls, record),
                })
                .cloned()
                .collect::<Vec<_>>();
            (needed, true)
        }
        _ => {
            let pool: HashSet<&str> = layout
                .parent_call_pool()
                .iter()
                .map(String::as_str)
                .collect();
            (
                wanted
                    .iter()
                    .filter(|call| pool.contains(call.as_str()))
                    .cloned()
                    .collect(),
                false,
            )
        }
    };
    if needed.is_empty() && loaded_ready {
        return Ok(match loaded {
            LoadedRuns::Ready(view) => Some(view),
            _ => None,
        });
    }
    if needed.is_empty() {
        // Absent/stale with nothing wanted in the pool: building an empty
        // snapshot would only resurrect a head over a live source. Legacy.
        drop(loaded);
        return Ok(None);
    }
    let was_stale = matches!(loaded, LoadedRuns::Stale(_));
    drop(loaded);

    // ---- Capture. Only the atomic layout+version pair is taken
    // under the short session write lock (the layout scan itself);
    // the skeleton reload (snapshot load bounded by
    // MAX_RUN_LOG_BYTES) and the covered-digest metadata scans run
    // off-lock against the pinned layout — epoch revalidation after
    // every fold batch and exact recheck at publication keep a
    // mid-capture move from ever being served or published.
    let outcome = {
        let (fresh, version) = {
            let _session_guard = child_pack::session_write_lock(data_dir, id);
            // A missing owner (session deleted under us) serves legacy,
            // never a resurrected snapshot.
            if super::transcript_path(data_dir, id).map_or(true, |path| !path.exists()) {
                return Ok(None);
            }
            let fresh = super::layout::session_layout(data_dir, id)?;
            let version = source_version(data_dir, id);
            if let Some(expected) = expected {
                if version != *expected {
                    return Ok(None);
                }
            }
            (fresh, version)
        };
        let stamp_before = version.owner_stamp.clone();
        let pack_gen_before = version.pack_gen;
        let mut children_all: HashMap<String, Vec<usize>> = HashMap::new();
        for index in 0..fresh.message_count() {
            if let Some(parent) = fresh.parent_call_id(index) {
                children_all
                    .entry(parent.to_string())
                    .or_default()
                    .push(index);
            }
        }
        let (built, was_absent, prior_gen) = match load_runs(data_dir, id, &fresh)? {
            LoadedRuns::Ready(view) => {
                let gen = view.head.gen;
                let mut built = BuiltRuns {
                    message_count: view.head.message_count,
                    preexisting_calls: view.preexisting_calls.clone(),
                    runs: Vec::new(),
                    index_by_call: HashMap::new(),
                    owner_stamp: stamp_before.clone(),
                    pack_gen: pack_gen_before,
                };
                for record in view.by_call.into_values() {
                    let slot = built.runs.len();
                    built.index_by_call.insert(record.call_id.clone(), slot);
                    built.runs.push(record);
                }
                (built, false, Some(gen))
            }
            LoadedRuns::Absent => (
                BuiltRuns {
                    runs: Vec::new(),
                    index_by_call: HashMap::new(),
                    preexisting_calls: fresh.parent_call_pool().iter().cloned().collect(),
                    message_count: fresh.message_count() as u64,
                    owner_stamp: stamp_before.clone(),
                    pack_gen: pack_gen_before,
                },
                true,
                None,
            ),
            LoadedRuns::Stale(view) => {
                // Verified snapshot, moved fence. Reuse only runs proven
                // same pack generation, covered-children digest unchanged
                // in the fresh layout, their own call gained no child); all
                // other prior runs fall back to a refold of the wanted calls.
                // An older-schema stale view carries no records to reuse.
                let is_current = view.head.v == RUN_SCHEMA;
                let prior_head = view.head.clone();
                let prior_preexisting = view.preexisting_calls.clone();
                let gate = is_current && stable_prefix_reusable(data_dir, id, &prior_head);
                let mut built = BuiltRuns {
                    runs: Vec::new(),
                    index_by_call: HashMap::new(),
                    preexisting_calls: fresh.parent_call_pool().iter().cloned().collect(),
                    message_count: fresh.message_count() as u64,
                    owner_stamp: stamp_before.clone(),
                    pack_gen: pack_gen_before,
                };
                if gate {
                    // One pass over the fresh layout recomputes each prior
                    // run's covered digest; per-run checks below are then
                    // map lookups, not a re-hash per run.
                    let mut covered_digests: HashMap<String, Option<String>> = HashMap::new();
                    for (call, children) in &children_all {
                        if view.by_call.contains_key(call) {
                            covered_digests
                                .insert(call.clone(), covered_digest_from_layout(&fresh, children));
                        }
                    }
                    for record in view.by_call.into_values() {
                        if prior_run_reusable(
                            &record,
                            &prior_head,
                            &fresh,
                            &children_all,
                            &covered_digests,
                        ) {
                            if !prior_preexisting.contains(&record.call_id) {
                                built.preexisting_calls.remove(&record.call_id);
                            }
                            let slot = built.runs.len();
                            built.index_by_call.insert(record.call_id.clone(), slot);
                            built.runs.push(record);
                        }
                    }
                }
                let gen = if is_current {
                    Some(prior_head.gen)
                } else {
                    current_gen(data_dir, id)
                };
                (built, false, gen)
            }
        };
        // Recompute needed against the reloaded state (a concurrent build or
        // settlement may have changed things while we queued).
        let needed_now: Vec<String> = if was_absent || prior_gen.is_none() && built.runs.is_empty()
        {
            let pool: HashSet<&str> = fresh
                .parent_call_pool()
                .iter()
                .map(String::as_str)
                .collect();
            needed
                .iter()
                .filter(|call| pool.contains(call.as_str()))
                .cloned()
                .collect()
        } else {
            needed
                .iter()
                .filter(|call| match built.index_by_call.get(call.as_str()) {
                    None => true,
                    Some(&slot) => !record_is_terminal(&built.preexisting_calls, &built.runs[slot]),
                })
                .cloned()
                .collect()
        };
        // Nothing wanted needs a fold: still advance the fence when this
        // build recovered proven-stable runs from a stale snapshot, so
        // repeated opens of the recovered call do not stay stale forever.
        if needed_now.is_empty() && was_stale && !built.runs.is_empty() {
            CaptureOutcome::AdvanceFence {
                fresh,
                version,
                built,
                prior_gen,
            }
        } else if needed_now.is_empty() {
            if was_absent {
                return Ok(None);
            }
            return serve_loaded(data_dir, id, &fresh);
        } else {
            let wanted_set: HashSet<&str> = needed_now.iter().map(String::as_str).collect();
            let mut children_by_call: HashMap<String, Vec<usize>> = HashMap::new();
            for index in 0..fresh.message_count() {
                if let Some(parent) = fresh.parent_call_id(index) {
                    if wanted_set.contains(parent) {
                        children_by_call
                            .entry(parent.to_string())
                            .or_default()
                            .push(index);
                    }
                }
            }
            let mut folds = Vec::with_capacity(needed_now.len());
            for call in &needed_now {
                let child_indices = children_by_call.get(call).cloned().unwrap_or_default();
                folds.push(PendingCall {
                    call_id: call.clone(),
                    child_indices,
                });
            }
            CaptureOutcome::Fold {
                fresh,
                version,
                built,
                was_stale,
                prior_gen,
                folds,
            }
        }
    };

    // ---- Fold (no locks) + publish (session + build locks).
    match outcome {
        CaptureOutcome::AdvanceFence {
            fresh,
            version,
            mut built,
            prior_gen,
        } => {
            built.message_count = fresh.message_count() as u64;
            match publish_captured(data_dir, id, &version, prior_gen, &built) {
                Ok(true) => serve_loaded(data_dir, id, &fresh),
                // Exact epoch but not published here: a competing
                // builder won it — serve the winner's generation.
                Ok(false) if source_version_matches(data_dir, id, &version) => {
                    serve_loaded(data_dir, id, &fresh)
                }
                Ok(false) => Ok(None),
                Err(error) => {
                    tracing::warn!(session = %id, %error, "delegation-run snapshot publish failed");
                    Ok(None)
                }
            }
        }
        CaptureOutcome::Fold {
            fresh,
            version,
            mut built,
            was_stale,
            prior_gen,
            folds,
        } => {
            // Streaming fold: one call (one batch of bodies) at a
            // time, read and folded entirely off-lock with the
            // exact captured SourceVersion revalidated after each
            // read; unrelated sessions and this session's writers
            // proceed throughout.
            // A version move mid-stream aborts the whole build to
            // legacy — captured batches are never combined with
            // newer live facts, and nothing is published.
            let mut settled: Vec<DelegationRunRecord> = Vec::new();
            let mut settled_bytes: u64 = 0;
            let mut source_moved = false;
            'calls: for pending in &folds {
                // Task body off-lock; epoch revalidated after the
                // read. A move (or a read error caused by one)
                // aborts the whole epoch — never a mixed fold.
                let task = match capture_task_record(data_dir, id, &fresh, &pending.call_id) {
                    Ok(task) => task,
                    Err(error) => {
                        if !source_version_matches(data_dir, id, &version) {
                            source_moved = true;
                            break 'calls;
                        }
                        return Err(error);
                    }
                };
                if !source_version_matches(data_dir, id, &version) {
                    source_moved = true;
                    break 'calls;
                }
                let mut folder = match CallFolder::begin(id, &pending.call_id, task) {
                    FolderInit::Done(BackfillOutcome::Settled(record)) => {
                        push_settled(&mut settled, &mut settled_bytes, *record);
                        continue 'calls;
                    }
                    FolderInit::Done(BackfillOutcome::Skip) => continue 'calls,
                    FolderInit::Active(folder) => folder,
                };
                #[cfg(test)]
                fold_gate::hook(data_dir, id);
                let mut batch_ok = true;
                for chunk in fold_batches(&pending.child_indices, |index| frame_len(&fresh, index))
                {
                    // Batch bodies off-lock (no session/global lock
                    // across body IO); the epoch is revalidated
                    // immediately after the read, before folding.
                    let records = match read_records_batched(data_dir, id, &fresh, chunk) {
                        Ok(records) => records,
                        Err(error) => {
                            if !source_version_matches(data_dir, id, &version) {
                                source_moved = true;
                                break 'calls;
                            }
                            return Err(error);
                        }
                    };
                    if !source_version_matches(data_dir, id, &version) {
                        source_moved = true;
                        break 'calls;
                    }
                    if !folder.fold_batch(&fresh, &pending.call_id, chunk, &records) {
                        batch_ok = false;
                        break;
                    }
                    if folder.stopped() {
                        break;
                    }
                }
                if batch_ok {
                    push_settled(&mut settled, &mut settled_bytes, *folder.finish());
                }
            }
            if source_moved {
                tracing::warn!(session = %id, "delegation-run build aborted: source moved during walk");
                return Ok(None);
            }
            // Nothing newly settled: publish only when this build recovered
            // proven-stable runs from a stale snapshot (the fence itself moved
            // to the captured stamp) or when no prior snapshot exists; when a
            // prior snapshot was dropped wholesale as unproven and nothing
            // settled, publish nothing and serve legacy for this read.
            let recovered = was_stale && !built.runs.is_empty();
            if settled.is_empty() && !recovered {
                return serve_loaded(data_dir, id, &fresh);
            }
            for record in settled {
                built.preexisting_calls.remove(&record.call_id);
                match built.index_by_call.get(&record.call_id) {
                    Some(&slot) => built.runs[slot] = record,
                    None => {
                        built
                            .index_by_call
                            .insert(record.call_id.clone(), built.runs.len());
                        built.runs.push(record);
                    }
                }
            }
            built.message_count = fresh.message_count() as u64;
            match publish_captured(data_dir, id, &version, prior_gen, &built) {
                Ok(true) => serve_loaded(data_dir, id, &fresh),
                Ok(false) => {
                    // A competing same-session builder may have won
                    // this exact epoch (its publish does not move the
                    // SourceVersion): reload the winner's generation
                    // instead of falling back to a massive legacy
                    // fold. A moved source still serves legacy.
                    if source_version_matches(data_dir, id, &version) {
                        serve_loaded(data_dir, id, &fresh)
                    } else {
                        tracing::warn!(session = %id, "delegation-run build aborted: source moved during walk");
                        Ok(None)
                    }
                }
                Err(error) => {
                    tracing::warn!(session = %id, %error, "delegation-run snapshot publish failed");
                    Ok(None)
                }
            }
        }
    }
}

/// Backcompat name for the read-side entry point.
pub(crate) fn ensure_preexisting_runs(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    wanted_calls: &[String],
) -> Result<Option<Box<RunsView>>> {
    ensure_runs(data_dir, id, layout, wanted_calls)
}

// ---------------------------------------------------------------- append hooks
//
// Child appends and Task snapshot settlements write NOTHING here. The
// canonical pack/owner/snapshot syncs are already durable; run records
// are a derived snapshot, rebuilt once on the next opted-in read whose
// fence the append moved (see `ensure_runs`). These hooks therefore
// exist only as the invalidation seam for owner mutations that replace
// or splice canonical rows in place: such a mutation can leave the
// fence comparing equal on length/identity while the covered content
// changed underneath a record, so the snapshot is dropped wholesale
// and the next opted-in read rebuilds (or serves legacy). They never
// publish.

/// A packed child row was spliced/replaced in place: drop the snapshot.
pub(crate) fn note_child_replaced(data_dir: &Path, id: &str) {
    invalidate(data_dir, id);
}

/// Test-only reset: there is no in-process run cache and no lock
/// registry to clear (fixed stripes), so this is intentionally a
/// no-op kept for existing test call sites.
#[cfg(test)]
pub(crate) fn reset_cache_for_tests() {}

#[cfg(test)]
mod crash_fix_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmpdir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "pi-delegation-runs-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn built_with(run: DelegationRunRecord) -> BuiltRuns {
        let mut built = BuiltRuns {
            runs: Vec::new(),
            index_by_call: HashMap::new(),
            preexisting_calls: HashSet::new(),
            message_count: 0,
            owner_stamp: String::new(),
            pack_gen: 0,
        };
        built.index_by_call.insert(run.call_id.clone(), 0);
        built.runs.push(run);
        built
    }

    #[test]
    fn timestamp_ms_parses_rfc3339_and_int() {
        assert_eq!(timestamp_ms("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(timestamp_ms("1500"), Some(1500));
        assert_eq!(timestamp_ms("not-a-date"), None);
        assert_eq!(timestamp_ms(""), None);
    }

    #[test]
    fn same_length_owner_mutation_stamp_mismatch_is_stale() {
        let published = "win:1:aa|100|1000|1000";
        assert!(!stamp_allows(published, "win:1:aa|100|2000|1000"));
        assert!(!stamp_allows(published, "win:1:aa|100|1000|2000"));
        assert!(stamp_allows(published, published));
        assert!(stamp_allows(published, "win:1:aa|200|3000|3000"));
        assert!(!stamp_allows(published, "win:1:aa|50|3000|3000"));
        assert!(!stamp_allows("", published));
    }

    #[test]
    fn publish_snapshot_writes_no_tail_and_loads_ready() {
        let dir = tmpdir("snap");
        let id = "sess-snap";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        let run = DelegationRunRecord::new(id, "call-1", "task-1", None);
        publish_snapshot(&dir, id, &built_with(run), 0).unwrap();
        publish_snapshot(
            &dir,
            id,
            &built_with(DelegationRunRecord::new(id, "call-1", "task-1", None)),
            1,
        )
        .unwrap();
        // No tail/journal file is ever created by a build.
        assert!(!tail_path(&dir, id, 0).unwrap().exists());
        assert!(!tail_path(&dir, id, 1).unwrap().exists());
        // Superseded generation removed after the new head lands.
        assert!(!snap_path(&dir, id, 0).unwrap().exists());
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout).unwrap() {
            LoadedRuns::Ready(view) => assert!(view.by_call.contains_key("call-1")),
            _ => panic!("expected Ready"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    fn read_child_record(id: &str, target: &str) -> MessageRecord {
        MessageRecord {
            id: id.to_string(),
            role: "tool".to_string(),
            tool_name: Some("Read".to_string()),
            is_error: false,
            blocks: serde_json::json!([
                { "type": "tool_call", "callId": format!("{id}-call"), "args": { "path": target }, "result": "x" }
            ]),
            meta: None,
            created_at: "2026-10-11T00:00:00.000Z".to_string(),
            announce_order: None,
            context_anchor: None,
        }
    }

    fn tool_hint() -> child_pack::PackedChildHint {
        child_pack::PackedChildHint {
            role: "tool".to_string(),
            first_agent_name: None,
            has_content: false,
            has_thinking: false,
            content_len_chars: 0,
            thinking_len_chars: 0,
            error_present: false,
            valid_usage: None,
        }
    }

    #[test]
    fn read_targets_276_short_paths_stay_eligible_in_order() {
        let id = "sess-reads";
        let mut run = DelegationRunRecord::new(id, "call-1", "task-1", Some("d1".to_string()));
        let hint = tool_hint();
        let mut seen: HashSet<String> = HashSet::new();
        let mut bytes: u64 = 0;
        for i in 0..276usize {
            let record = read_child_record(&format!("child-{i}"), &format!("f{i}.txt"));
            run.fold_child(&record, &hint, i, &mut seen, &mut bytes);
        }
        // A duplicate charges nothing and keeps first-seen order.
        let dup = read_child_record("child-dup", "f0.txt");
        run.fold_child(&dup, &hint, 276, &mut seen, &mut bytes);
        assert!(
            run.eligible,
            "276 short targets must stay eligible: {:?}",
            run.reason
        );
        assert_eq!(run.read_files.len(), 276);
        assert_eq!(run.read_files[0], "f0.txt");
        assert_eq!(run.read_files[275], "f275.txt");
    }

    #[test]
    fn read_target_byte_budget_overflow_fails_safe() {
        let mut files: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut total: u64 = 0;
        assert!(add_read_target(
            &mut files,
            &mut seen,
            &mut total,
            "123456".to_string(),
            10
        ));
        assert!(add_read_target(
            &mut files,
            &mut seen,
            &mut total,
            "123456".to_string(),
            10
        ));
        assert_eq!(total, 6, "duplicate must not charge bytes");
        assert!(!add_read_target(
            &mut files,
            &mut seen,
            &mut total,
            "12345".to_string(),
            10
        ));
        assert_eq!(
            files,
            vec!["123456".to_string()],
            "overflow keeps the prior list untouched"
        );
        assert_eq!(total, 6);
    }

    #[test]
    fn bounded_publish_never_publishes_unreadable_snapshot() {
        let dir = tmpdir("bounded");
        let id = "sess-bounded";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        publish_snapshot(
            &dir,
            id,
            &built_with(DelegationRunRecord::new(id, "call-1", "task-1", None)),
            0,
        )
        .unwrap();
        // A run that cannot fit whole is demoted, never published over
        // the loader bound: the result still loads Ready.
        let mut big = DelegationRunRecord::new(id, "call-1", "task-1", None);
        big.read_files = (0..50)
            .map(|i| format!("dir/file-{i}-{}", "x".repeat(80)))
            .collect();
        publish_snapshot_limited(&dir, id, &built_with(big), 1, 1024).unwrap();
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout).unwrap() {
            LoadedRuns::Ready(view) => {
                let record = &view.by_call["call-1"];
                assert!(!record.eligible);
                assert_eq!(
                    record.reason.as_deref(),
                    Some(REASON_TOO_LARGE_FOR_SNAPSHOT)
                );
            }
            _ => panic!("expected Ready after bounded publish"),
        }
        // Even the header over budget publishes nothing; the previous
        // (readable) generation stays authoritative.
        let head_before = fs::read(head_path(&dir, id).unwrap()).unwrap();
        assert!(publish_snapshot_limited(
            &dir,
            id,
            &built_with(DelegationRunRecord::new(id, "call-1", "task-1", None)),
            2,
            10,
        )
        .is_err());
        assert_eq!(fs::read(head_path(&dir, id).unwrap()).unwrap(), head_before);
        assert!(matches!(
            load_runs(&dir, id, &layout).unwrap(),
            LoadedRuns::Ready(_)
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_lock_stripes_rendezvous_same_key_at_any_count() {
        let key = cache_key(Path::new("/data"), "sess-x");
        let first = build_lock_for(&key);
        for _ in 0..5000 {
            let again = build_lock_for(&key);
            assert!(std::sync::Arc::ptr_eq(&first, &again));
        }
        // Every key resolves to a stripe (never an unlocked proceed).
        for i in 0..256 {
            let other = build_lock_for(&cache_key(Path::new("/data"), &format!("sess-{i}")));
            let _guard = lock_build(&other);
        }
    }

    #[test]
    fn tampered_snapshot_and_transplant_fail_closed() {
        let dir = tmpdir("tamper");
        let a = "sess-a";
        let b = "sess-b";
        for id in [a, b] {
            let owner = super::super::transcript_path(&dir, id).unwrap();
            fs::create_dir_all(owner.parent().unwrap()).unwrap();
            fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        }
        publish_snapshot(
            &dir,
            a,
            &built_with(DelegationRunRecord::new(a, "c1", "t1", None)),
            0,
        )
        .unwrap();
        // Tamper the snapshot bytes under a present head: hard error.
        let snap = snap_path(&dir, a, 0).unwrap();
        let orig = fs::read(&snap).unwrap();
        let mut tampered = orig.clone();
        tampered[10] = if tampered[10] == b'X' { b'Y' } else { b'X' };
        fs::write(&snap, &tampered).unwrap();
        let layout = super::super::layout::session_layout(&dir, a).unwrap();
        assert!(load_runs(&dir, a, &layout).is_err());
        fs::write(&snap, &orig).unwrap();
        // Transplant under another session: hard error (session-scoped pays).
        let base = super::super::base_dir(&dir);
        for suffix in [".delegation-runs.head", ".delegation-runs.gen0.snap"] {
            fs::copy(
                base.join(format!("{a}{suffix}")),
                base.join(format!("{b}{suffix}")),
            )
            .unwrap();
        }
        let layout_b = super::super::layout::session_layout(&dir, b).unwrap();
        assert!(load_runs(&dir, b, &layout_b).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema2_interim_head_is_stale_not_served() {
        let dir = tmpdir("v2");
        let id = "sess-v2";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        // A schema-2-shaped head file (journal format): stale, never served.
        let head = head_path(&dir, id).unwrap();
        fs::write(
            &head,
            b"{\"v\":2,\"gen\":0,\"snapPay\":\"x\",\"snapLen\":1,\"messageCount\":0,\"packGen\":0,\"ownerLen\":0}\n",
        )
        .unwrap();
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        assert!(matches!(
            load_runs(&dir, id, &layout).unwrap(),
            LoadedRuns::Stale(_)
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalidate_waits_for_build_lock_and_removes_everything() {
        let dir = tmpdir("inv");
        let id = "sess-inv";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        publish_snapshot(
            &dir,
            id,
            &built_with(DelegationRunRecord::new(id, "c1", "t1", None)),
            0,
        )
        .unwrap();
        // Hold the per-session build lock (what `ensure_runs` holds while
        // publishing): invalidate must wait, then remove every run file.
        let key = cache_key(&dir, id);
        let lock = build_lock_for(&key);
        let guard = lock.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn({
            let dir = dir.clone();
            let id = id.to_string();
            move || {
                invalidate(&dir, &id);
                let _ = tx.send(());
            }
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "invalidate must serialize behind an in-flight build"
        );
        drop(guard);
        rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
        worker.join().unwrap();
        assert!(!head_path(&dir, id).unwrap().exists());
        assert!(!snap_path(&dir, id, 0).unwrap().exists());
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        assert!(matches!(
            load_runs(&dir, id, &layout).unwrap(),
            LoadedRuns::Absent
        ));
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn covered_digest_distinguishes_every_field() {
        let base = || LegacyCoveredChildRef {
            index: 3,
            id: "child-1".to_string(),
            gen: 2,
            off: 100,
            len: 50,
            pay: "a".repeat(64),
            nested_parent: None,
            inline: None,
            hint: Some(tool_hint()),
        };
        let digest = legacy_covered_digest(&[base()]).expect("packed entry digests");
        let mut variants: Vec<LegacyCoveredChildRef> = Vec::new();
        let mut v = base();
        v.index = 4;
        variants.push(v);
        let mut v = base();
        v.id = "child-2".to_string();
        variants.push(v);
        let mut v = base();
        v.gen = 3;
        variants.push(v);
        let mut v = base();
        v.off = 101;
        variants.push(v);
        let mut v = base();
        v.len = 51;
        variants.push(v);
        let mut v = base();
        v.pay = "b".repeat(64);
        variants.push(v);
        let mut v = base();
        v.nested_parent = Some("call-parent".to_string());
        variants.push(v);
        let mut v = base();
        v.inline = Some(true);
        assert_eq!(legacy_covered_digest(&[v]), None, "inline never digests");
        let mut v = base();
        v.hint = None;
        variants.push(v);
        let mut v = base();
        v.hint.as_mut().unwrap().content_len_chars = 9;
        variants.push(v);
        let mut v = base();
        v.hint.as_mut().unwrap().role = "user".to_string();
        variants.push(v);
        for variant in &variants {
            assert_ne!(
                legacy_covered_digest(std::slice::from_ref(variant)).as_deref(),
                Some(digest.as_str()),
                "every covered distinction must change the digest"
            );
        }
        // Order and count are bound too.
        let mut swapped = vec![base(), base()];
        swapped[0].id = "child-0".to_string();
        let forward = legacy_covered_digest(&swapped).unwrap();
        swapped.reverse();
        assert_ne!(legacy_covered_digest(&swapped).unwrap(), forward);
        assert_ne!(
            legacy_covered_digest(&[base(), base()]).unwrap(),
            digest,
            "count is part of the digest input"
        );
    }

    #[test]
    fn legacy_snapshot_record_rebuilds_digest_on_load() {
        let dir = tmpdir("legacy-digest");
        let id = "sess-legacy-digest";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        let mut run = DelegationRunRecord::new(id, "call-1", "task-1", Some("d1".to_string()));
        run.child_count = 1;
        run.legacy_covered_children = vec![LegacyCoveredChildRef {
            index: 1,
            id: "child-1".to_string(),
            gen: 1,
            off: 0,
            len: 10,
            pay: "a".repeat(64),
            nested_parent: None,
            inline: None,
            hint: None,
        }];
        publish_snapshot(&dir, id, &built_with(run), 0).unwrap();
        let snap = fs::read_to_string(snap_path(&dir, id, 0).unwrap()).unwrap();
        assert!(
            !snap.contains("legacyCoveredChildren"),
            "the per-child list is never written again: {snap}"
        );
        // An older sidecar carrying the list still loads and the digest
        // is rebuilt in memory.
        let mut legacy: serde_json::Value =
            serde_json::from_str(snap.lines().nth(1).unwrap()).unwrap();
        legacy["coveredDigest"] = Value::Null;
        legacy["coveredChildren"] = serde_json::json!([{
            "index": 1, "id": "child-1", "gen": 1, "off": 0, "len": 10,
            "pay": "a".repeat(64),
        }]);
        let legacy_line = legacy.to_string();
        let mut text = String::new();
        for (index, line) in snap.lines().enumerate() {
            text.push_str(if index == 1 { &legacy_line } else { line });
            text.push('\n');
        }
        // Re-seal the head over the rewritten snapshot bytes.
        let head_file = head_path(&dir, id).unwrap();
        let mut head: RunHead = serde_json::from_slice(&fs::read(&head_file).unwrap()).unwrap();
        head.snap_pay = sha256_hex(text.as_bytes());
        head.snap_len = text.len() as u64;
        head.pay = scoped_pay(id, head.gen, &head_body(&head));
        fs::write(snap_path(&dir, id, 0).unwrap(), text).unwrap();
        fs::write(
            &head_file,
            format!("{}\n", serde_json::to_string(&head).unwrap()),
        )
        .unwrap();
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout).unwrap() {
            LoadedRuns::Ready(view) => {
                let record = &view.by_call["call-1"];
                assert!(
                    record
                        .covered_digest
                        .as_deref()
                        .is_some_and(|d| d.len() == 64),
                    "legacy list rebuilds the digest: {:?}",
                    record.covered_digest
                );
                assert!(record.legacy_covered_children.is_empty());
            }
            _ => panic!("expected Ready for legacy-list record"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_settled_drops_records_beyond_the_slim_bound() {
        // Each record serializes to ~1 MiB and stays ~1 MiB slimmed
        // (first_agent_name survives slimming), so the accumulator
        // must stop retaining near MAX_RUN_LOG_BYTES instead of
        // growing one slim record per call forever.
        let id = "sess-overflow";
        let mut settled: Vec<DelegationRunRecord> = Vec::new();
        let mut settled_bytes: u64 = 0;
        for n in 0..100u64 {
            let mut record = DelegationRunRecord::new(id, &format!("call-{n}"), "task-1", None);
            record.first_agent_name = Some("x".repeat(1024 * 1024));
            push_settled(&mut settled, &mut settled_bytes, record);
        }
        assert!(
            settled_bytes <= MAX_RUN_LOG_BYTES,
            "accumulator bytes stay bounded: {settled_bytes}"
        );
        assert!(
            settled.len() < 100,
            "overflow records are dropped, retained {} of 100",
            settled.len()
        );
        assert!(
            !settled.is_empty() && settled.len() > 1,
            "records that fit are retained"
        );
        // Retained records are the earliest in fold order, unslimmed
        // while they fit whole; dropped tail calls stay absent (the
        // legacy fallback), never claimed served.
        assert_eq!(settled[0].call_id, "call-0");
        assert!(settled[0].eligible, "fitting records keep full fidelity");
        assert_eq!(
            settled[0].first_agent_name.as_ref().map(String::len),
            Some(1024 * 1024)
        );
        assert_eq!(
            settled.last().unwrap().call_id,
            format!("call-{}", settled.len() - 1),
            "retention is a prefix of fold order"
        );
        // Writer semantics agree: serializing the retained set plus
        // one dropped full record yields only retained records (the
        // extra is omitted or slimmed by the same bound), and the
        // published bytes never exceed the limit.
        let mut built = built_with(settled[0].clone());
        built.runs = settled.clone();
        built.index_by_call = settled
            .iter()
            .enumerate()
            .map(|(slot, record)| (record.call_id.clone(), slot))
            .collect();
        let bytes = bounded_snapshot_bytes(id, 0, &built, MAX_RUN_LOG_BYTES).unwrap();
        assert!(bytes.len() as u64 <= MAX_RUN_LOG_BYTES);
    }

    #[test]
    fn fold_batches_bound_count_and_frame_bytes() {
        // Byte bound: an oversized frame forms its own batch and the
        // next frame starts a fresh batch instead of joining it.
        let indices = vec![0usize, 1, 2, 3];
        let lens = [9 * 1024 * 1024u64, 1, 1, 9 * 1024 * 1024];
        let batches = fold_batches(&indices, |i| lens[i]);
        let shapes: Vec<Vec<usize>> = batches.iter().map(|b| b.to_vec()).collect();
        assert_eq!(shapes, vec![vec![0], vec![1, 2], vec![3]]);
        // Count bound: 130 zero-length frames split 128 + 2.
        let many: Vec<usize> = (0..130).collect();
        let batches = fold_batches(&many, |_| 0);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].len(), FOLD_BATCH);
        assert_eq!(batches[1].len(), 2);
        // Empty input yields no batches.
        assert!(fold_batches(&[], |_| 0).is_empty());
    }

    #[test]
    fn load_runs_head_snapshot_race_never_errors_on_missing_snapshot() {
        // A reader racing invalidation/republication must land on
        // Absent/Ready/Stale — never a hard error merely because the
        // snapshot named by the head it just read was reclaimed.
        // An unchanged head with a missing snapshot (at rest) still
        // fails closed; that direction is covered by the tamper tests.
        let dir = tmpdir("load-race");
        let id = "sess-load-race";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        let run = DelegationRunRecord::new(id, "call-1", "task-1", None);
        publish_snapshot(&dir, id, &built_with(run.clone()), 0).unwrap();
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let writer_dir = dir.clone();
        let writer_id = id.to_string();
        let writer = std::thread::spawn(move || {
            let mut gen = 1u64;
            while stop_rx.try_recv().is_err() {
                invalidate(&writer_dir, &writer_id);
                let _ = publish_snapshot(&writer_dir, &writer_id, &built_with(run.clone()), gen);
                gen += 1;
            }
        });
        for _ in 0..200 {
            match load_runs(&dir, id, &layout) {
                Ok(_) => {}
                Err(error) => panic!("racing load must not error on reclaimed snapshot: {error:#}"),
            }
        }
        let _ = stop_tx.send(());
        let _ = writer.join();
        let _ = fs::remove_dir_all(&dir);
    }
}
