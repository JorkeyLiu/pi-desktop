//! Durable per-Task-call delegation run records: the self-verified,
//! generation-published aggregate a parent read folds instead of
//! enumerating packed child frames.
//!
//! Format (schema 2), all files beside the owner transcript. Every digest
//! is session- and generation-scoped, and the head binds the owner source
//! stamp (identity|len|mtime_ns|ctime_ns), so cross-session transplants,
//! generation swaps, and same-length in-place owner mutation are rejected
//! (transplant/tamper = hard error; source moved = stale/legacy).
//! * `<id>.delegation-runs.gen<N>.snap` — complete state: one header line
//!   (`baseSeq`, `seededMessageCount`, `preexistingCalls`) plus one line per
//!   run. The header line carries `pay = sha256(domain || canonical header
//!   body)`; run lines carry no per-line pay — the whole snapshot file is
//!   bound by the head's `snapPay`/`snapLen`.
//! * `<id>.delegation-runs.gen<N>.tail` — append-only revisions since the
//!   snapshot, one self-digested line per revision, chained by `prev`.
//! * `<id>.delegation-runs.head` — the trusted head, one JSON line:
//!   `{v, gen, snapPay, snapLen, tailPay, tailLen, tailCount, seq,
//!   messageCount, packGen, ownerLen, ownerIdentity}`. It is published
//!   last on every revision (unique temp + rename + dir sync), so a
//!   terminated valid tail truncation, a swapped snapshot, or a stale
//!   generation is detected against it: `pay`/length/bind mismatch on a
//!   present head is a hard error, never a fallback. An absent head is
//!   simply a session this build never recorded runs for (legacy read).
//!
//! Publication order per revision (session write lock held): append the
//! tail line and sync it, fold into the in-process cache, then rename
//! the head. Compaction writes generation N+1's snapshot (current runs)
//! and an empty tail, syncs both, publishes the head naming N+1, then
//! deletes generation N's files — a crash anywhere leaves either the
//! old head+generation or the new pair, both complete, never a mix.
//!
//! Source fence: the head binds the owner file identity, its length at
//! publish time, the physical message count covered, and the pack
//! generation. Reads compare against the live layout: a different
//! identity, a shrunken owner, a changed pack generation, or a child
//! row beyond the covered count (an old build appended children this
//! log never saw) makes the view stale — `Ok(None)`, the legacy read,
//! never stale facts. Parent-only appends and splices beyond the fence
//! are benign: they cannot change any recorded run. Full rewrites and
//! migrations invalidate by deleting the run files (and the identity
//! fence catches any rewrite that raced past them). Canonical data is
//! never read from here: the transcript and pack remain the authority
//! for detail, resume, and audit reads.
//!
//! Cold cost is O(runs): snapshot lines + tail revisions, with the tail
//! kept bounded by compaction on append (512 revisions), so a restart
//! never parses O(child revisions). Append maintenance is one tail
//! line plus one head rename; the in-process cache is incremental.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Seek, Write},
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

const RUN_SCHEMA: u64 = 2;
const DOMAIN: &[u8] = b"pi-desktop.delegation-runs.v2\0";
const SNAPSHOT_MAX_FINAL_BYTES: usize = 256 * 1024;
const COMPACT_TAIL_REVISIONS: u64 = 512;
const COMPACT_TAIL_BYTES: u64 = 512 * 1024;
/// Bound on distinct read targets kept per run; past it the run is
/// ineligible (legacy read) rather than silently truncated.
const MAX_READ_FILES: usize = 256;
/// Hard bound on run-log bytes read under a head (snapshot + tail).
const MAX_RUN_LOG_BYTES: u64 = 64 * 1024 * 1024;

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

/// Open `path` refusing symlinks at open time (`O_NOFOLLOW` where the
/// platform exposes it, plus the metadata refusal), so a swapped-in link
/// cannot redirect a verified read or a write.
fn open_nofollow(path: &Path, write: bool, append: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    if append {
        options.append(true).create(true);
    } else if write {
        options.write(true).create_new(true);
    } else {
        options.read(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

/// Read exactly the committed prefix of a tail file: a longer file (tail
/// synced, head rename crashed) verifies against the head's prefix digest
/// and its unpublished suffix is ignored here and truncated by the next
/// writer under the session lock. Shorter, or a prefix-hash mismatch, is
/// a hard error.
fn read_verified_prefix(
    path: &Path,
    expected_len: u64,
    _expected_pay: &str,
    what: &str,
) -> Result<Vec<u8>> {
    refuse_symlink(path)?;
    if expected_len > MAX_RUN_LOG_BYTES {
        return Err(anyhow!(
            "delegation-runs {what} exceeds size bound {MAX_RUN_LOG_BYTES}"
        ));
    }
    let mut file = open_nofollow(path, false, false)
        .with_context(|| format!("open delegation-runs {what}"))?;
    let len = file.metadata().context("stat delegation-runs file")?.len();
    if len < expected_len {
        return Err(anyhow!(
            "delegation-runs {what} shorter than committed prefix: head {expected_len}, file {len}"
        ));
    }
    let mut buf = vec![0u8; expected_len as usize];
    file.read_exact(&mut buf)
        .with_context(|| format!("read delegation-runs {what}"))?;
    // No whole-file hash here: head.tailPay is the revision-chain head
    // (last line's scoped pay), not sha256(prefix). The caller binds the
    // prefix by verifying every line's scoped pay + chain and requiring
    // the final pay == head.tailPay; any in-prefix tamper breaks a line.
    Ok(buf)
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
        // legacy path serves): deduped target in first-seen order,
        // summed result line count. Bounded: past the cap the call is
        // ineligible rather than silently truncated.
        if hint.role == "tool" {
            if let Some(tool_name) = record.tool_name.as_deref() {
                if child_pack::is_read_tool_name(Some(tool_name)) {
                    self.read_line_count = self
                        .read_line_count
                        .saturating_add(read_tool_line_count(record));
                    if let Some(target) = read_tool_target(record) {
                        if !self.read_files.iter().any(|f| f == &target) {
                            if self.read_files.len() < MAX_READ_FILES {
                                self.read_files.push(target);
                            } else {
                                self.mark_ineligible("read-files-overflow");
                            }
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
    tail_pay: String,
    tail_len: u64,
    tail_count: u64,
    seq: u64,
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
    #[serde(default)]
    base_seq: u64,
    seeded_message_count: u64,
    preexisting_calls: Vec<String>,
    pay: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TailLine {
    v: u64,
    seq: u64,
    prev: String,
    run: DelegationRunRecord,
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
    let mut file = open_nofollow(path, false, false)
        .with_context(|| format!("open delegation-runs {what}"))?;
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

/// Outcome of loading the run log: absent (never seeded — legacy), stale
/// (verified log, but the canonical source moved outside it — legacy for
/// this read; writers must not reseed over it), or ready.
pub(crate) enum LoadedRuns {
    Absent,
    Stale,
    Ready(RunsView),
}

/// The verified run view one opted-in read consumes.
pub(crate) struct RunsView {
    pub(crate) by_call: HashMap<String, DelegationRunRecord>,
    pub(crate) preexisting_calls: std::collections::HashSet<String>,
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
        "tailPay": head.tail_pay,
        "tailLen": head.tail_len,
        "tailCount": head.tail_count,
        "seq": head.seq,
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

/// Load and verify the run view against `layout`'s fence. `Ok(None)` is
/// the legacy answer (no head, or a provably stale fence); any checksum,
/// chain, or bind failure under a present head is a hard error.
/// Load for reads: the fence must cover every row in `layout`.
pub(crate) fn load_runs(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
) -> Result<LoadedRuns> {
    load_runs_inner(data_dir, id, layout, false)
}

/// Load for the writer's own post-append hooks: the one row the hook is
/// about to record (the physical last row) is excluded from the
/// beyond-head child scan, so a hook never reads its own append as an
/// external gap. Every earlier uncovered child is still stale.
fn load_runs_writer(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
) -> Result<LoadedRuns> {
    load_runs_inner(data_dir, id, layout, true)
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

fn load_runs_inner(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    exclude_last: bool,
) -> Result<LoadedRuns> {
    let head_file = head_path(data_dir, id)?;
    refuse_symlink(&head_file)?;
    let head_bytes = match open_nofollow(&head_file, false, false) {
        Ok(mut file) => {
            let mut bytes = Vec::new();
            std::io::Read::by_ref(&mut file)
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
    // Schema-1 heads carry no session/generation binding: legacy read,
    // never trusted. A present v2 head must name this session and carry
    // a valid digest — transplant/tamper is a hard error, not stale.
    if head.v < RUN_SCHEMA {
        return Ok(LoadedRuns::Stale);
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
    // Verified payloads: any mismatch under a present head fails closed.
    let snap = read_verified(
        &snap_path(data_dir, id, head.gen)?,
        head.snap_len,
        &head.snap_pay,
        "snapshot",
    )?;
    let tail = read_verified_prefix(
        &tail_path(data_dir, id, head.gen)?,
        head.tail_len,
        &head.tail_pay,
        "tail",
    )?;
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
    let header_body = serde_json::to_value(&serde_json::json!({
        "v": header.v,
        "sessionId": header.session_id,
        "gen": header.gen,
        "seededMessageCount": header.seeded_message_count,
        "baseSeq": header.base_seq,
        "preexistingCalls": header.preexisting_calls,
    }))
    .unwrap_or(Value::Null);
    if header.pay != scoped_pay(id, head.gen, &header_body) {
        return Err(anyhow!("delegation-runs snapshot header checksum mismatch"));
    }
    for line in snap_lines {
        if line.is_empty() {
            continue;
        }
        let record: DelegationRunRecord =
            serde_json::from_str(line).context("decode delegation-runs snapshot record")?;
        verify_record(id, &record)?;
        if by_call.insert(record.call_id.clone(), record).is_some() {
            return Err(anyhow!("delegation-runs snapshot duplicates a call id"));
        }
    }
    // Tail revisions chain from the snapshot digest; each must carry the
    // head's seqs exactly, so a truncated-but-terminated tail (fewer
    // lines than tail_count, or a different chain head) fails here even
    // before the byte checksum — the head checksum is the backstop.
    let tail_text = String::from_utf8(tail).context("delegation-runs tail is not UTF-8")?;
    let mut prev = head.snap_pay.clone();
    let mut count: u64 = 0;
    let mut last_seq: u64 = header.base_seq;
    for line in tail_text.lines() {
        if line.is_empty() {
            continue;
        }
        let revision: TailLine =
            serde_json::from_str(line).context("decode delegation-runs tail revision")?;
        if revision.v != RUN_SCHEMA || revision.prev != prev {
            return Err(anyhow!(
                "delegation-runs tail chain mismatch at revision {}",
                revision.seq
            ));
        }
        let body = serde_json::to_value(&serde_json::json!({
            "v": revision.v, "seq": revision.seq, "prev": revision.prev, "run": revision.run,
        }))
        .unwrap_or(Value::Null);
        if revision.pay != scoped_pay(id, head.gen, &body) {
            return Err(anyhow!(
                "delegation-runs tail revision {} checksum mismatch",
                revision.seq
            ));
        }
        verify_record(id, &revision.run)?;
        prev = revision.pay.clone();
        last_seq = revision.seq;
        count += 1;
        by_call.insert(revision.run.call_id.clone(), revision.run);
    }
    if count != head.tail_count
        || last_seq != head.seq
        || (count > 0 && prev != head.tail_pay)
        || (count == 0 && head.tail_pay != sha256_hex(b""))
    {
        return Err(anyhow!(
            "delegation-runs tail coverage mismatch: head seq {}, file seq {last_seq} ({count} revisions)",
            head.seq
        ));
    }
    // Source fence, checked only after every checksum above passed:
    // tampering can never be swallowed as staleness. A mismatch here
    // proves a writer outside this log touched the canonical source
    // (old build append, rewrite, fork replacement) — legacy read.
    if !fence_matches(
        data_dir,
        id,
        layout,
        &head,
        &final_checks(&by_call),
        exclude_last,
    ) {
        return Ok(LoadedRuns::Stale);
    }
    Ok(LoadedRuns::Ready(RunsView {
        by_call,
        preexisting_calls: header.preexisting_calls.into_iter().collect(),
        head,
    }))
}
fn fence_matches(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    head: &RunHead,
    final_checks: &[(String, String, usize)],
    exclude_last: bool,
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
    let scan_end = if exclude_last {
        total.saturating_sub(1)
    } else {
        total
    };
    for index in (head.message_count as usize)..scan_end {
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

// ---------------------------------------------------------------- writer

struct CacheEntry {
    gen: u64,
    seq: u64,
    tail_count: u64,
    tail_len: u64,
    tail_pay: String,
    snap_pay: String,
    snap_len: u64,
    runs: Vec<DelegationRunRecord>,
    index_by_call: HashMap<String, usize>,
    pack_gen: u64,
    preexisting_calls: HashSet<String>,
    message_count: u64,
    owner_len: u64,
    owner_identity: String,
    owner_stamp: String,
}

static CACHE: OnceLock<Mutex<HashMap<PathBuf, CacheEntry>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<PathBuf, CacheEntry>> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Per-session writer serialization for `with_entry`. The global cache
/// only guards the map insert/remove, not the load→append→publish
/// sequence: two concurrent hooks for one session could both load the
/// same head, append divergent revisions (same seq, conflicting
/// prev/tailPay), and publish interleaved heads/tails that then fail
/// chain/prefix verification forever. Holding this lock for the whole
/// `with_entry` operation makes load+append+publish atomic per session
/// even when the outer session write lock is not held (tests calling
/// hooks directly, any future lock-free caller). Keyed by session;
/// distinct sessions never block each other.
static WRITER_LOCKS: OnceLock<Mutex<HashMap<PathBuf, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();

fn writer_lock_for(key: &Path) -> std::sync::Arc<Mutex<()>> {
    let locks = WRITER_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = locks.lock().unwrap_or_else(|poison| poison.into_inner());
    if map.len() > 1024 {
        map.clear();
    }
    map.entry(key.to_path_buf())
        .or_insert_with(|| std::sync::Arc::new(Mutex::new(())))
        .clone()
}

fn cache_key(data_dir: &Path, id: &str) -> PathBuf {
    head_path(data_dir, id).unwrap_or_else(|_| data_dir.join(id))
}

fn drop_cache_entry(data_dir: &Path, id: &str) {
    if let Ok(mut cache) = cache().lock() {
        cache.remove(&cache_key(data_dir, id));
    }
}

pub(crate) fn invalidate(data_dir: &Path, id: &str) {
    drop_cache_entry(data_dir, id);
    let prefix = format!("{id}.delegation-runs.");
    match fs::read_dir(super::base_dir(data_dir)) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name
                    .to_str()
                    .is_some_and(|name| name.starts_with(prefix.as_str()))
                {
                    if let Err(error) = fs::remove_file(entry.path()) {
                        if error.kind() != std::io::ErrorKind::NotFound {
                            tracing::warn!(session = %id, path = %entry.path().display(), %error, "failed to remove delegation-runs file on invalidate");
                        }
                    }
                }
            }
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            tracing::warn!(session = %id, %error, "failed to list delegation-runs files on invalidate");
        }
        Err(_) => {}
    }
}

fn publish_head(data_dir: &Path, id: &str, entry: &mut CacheEntry) -> Result<()> {
    entry.pack_gen = child_pack::current_gen(data_dir, id).unwrap_or(0);
    let (owner_len, owner_identity) = current_owner_state(data_dir, id);
    let owner_stamp = live_owner_stamp(data_dir, id);
    entry.owner_len = owner_len;
    entry.owner_identity.clone_from(&owner_identity);
    entry.owner_stamp.clone_from(&owner_stamp);
    let mut head = RunHead {
        v: RUN_SCHEMA,
        session_id: id.to_string(),
        gen: entry.gen,
        pay: String::new(),
        snap_pay: entry.snap_pay.clone(),
        snap_len: entry.snap_len,
        tail_pay: entry.tail_pay.clone(),
        tail_len: entry.tail_len,
        tail_count: entry.tail_count,
        seq: entry.seq,
        message_count: entry.message_count,
        pack_gen: entry.pack_gen,
        owner_len,
        owner_identity,
        owner_stamp,
    };
    head.pay = scoped_pay(id, entry.gen, &head_body(&head));
    let tmp = child_pack::unique_tmp_path(&head_path(data_dir, id)?);
    write_synced(
        &tmp,
        format!("{}\n", serde_json::to_string(&head)?).as_bytes(),
    )?;
    fs::rename(&tmp, head_path(data_dir, id)?)
        .with_context(|| format!("publish delegation-runs head for {id}"))?;
    if let Some(parent) = head_path(data_dir, id)?.parent() {
        fsync_dir(parent);
    }
    Ok(())
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<()> {
    refuse_symlink(path)?;
    let mut file = child_pack::create_new_file(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.sync_all()?;
    Ok(())
}
fn snapshot_bytes(id: &str, gen: u64, entry: &CacheEntry) -> Result<Vec<u8>> {
    let mut preexisting: Vec<String> = entry.preexisting_calls.iter().cloned().collect();
    preexisting.sort();
    let header_body = serde_json::json!({
        "v": RUN_SCHEMA,
        "sessionId": id,
        "gen": gen,
        "baseSeq": entry.seq,
        "seededMessageCount": entry.message_count,
        "preexistingCalls": preexisting,
    });
    let header = SnapHeader {
        v: RUN_SCHEMA,
        session_id: id.to_string(),
        gen,
        base_seq: entry.seq,
        seeded_message_count: entry.message_count,
        preexisting_calls: preexisting,
        pay: scoped_pay(id, gen, &header_body),
    };
    let mut out = serde_json::to_string(&header)?;
    out.push('\n');
    for run in &entry.runs {
        out.push_str(&serde_json::to_string(run)?);
        out.push('\n');
    }
    Ok(out.into_bytes())
}

fn publish_generation(data_dir: &Path, id: &str, entry: &mut CacheEntry, gen: u64) -> Result<()> {
    let bytes = snapshot_bytes(id, gen, entry)?;
    let snap = snap_path(data_dir, id, gen)?;
    let tail = tail_path(data_dir, id, gen)?;
    let snap_tmp = child_pack::unique_tmp_path(&snap);
    let tail_tmp = child_pack::unique_tmp_path(&tail);
    write_synced(&snap_tmp, &bytes)?;
    write_synced(&tail_tmp, b"")?;
    fs::rename(&snap_tmp, &snap)?;
    fs::rename(&tail_tmp, &tail)?;
    if let Some(parent) = snap.parent() {
        fsync_dir(parent);
    }
    let previous = entry.gen;
    entry.gen = gen;
    entry.snap_pay = sha256_hex(&bytes);
    entry.snap_len = bytes.len() as u64;
    entry.tail_count = 0;
    entry.tail_len = 0;
    entry.tail_pay = sha256_hex(b"");
    publish_head(data_dir, id, entry)?;
    if previous != gen {
        for old in [
            snap_path(data_dir, id, previous)?,
            tail_path(data_dir, id, previous)?,
        ] {
            if let Err(error) = fs::remove_file(&old) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(session = %id, path = %old.display(), %error, "failed to remove superseded delegation-runs generation");
                }
            }
        }
        if let Some(parent) = snap.parent() {
            fsync_dir(parent);
        }
    }
    Ok(())
}

fn current_owner_state(data_dir: &Path, id: &str) -> (u64, String) {
    let Ok(path) = super::transcript_path(data_dir, id) else {
        return (0, String::new());
    };
    match fs::metadata(&path) {
        Ok(m) => (
            m.len(),
            identity_token(&super::layout::file_identity(&path, &m)),
        ),
        Err(_) => (0, String::new()),
    }
}

fn append_revision(
    data_dir: &Path,
    id: &str,
    entry: &mut CacheEntry,
    run: DelegationRunRecord,
) -> Result<()> {
    let seq = entry.seq + 1;
    let prev = if entry.tail_count == 0 {
        entry.snap_pay.clone()
    } else {
        entry.tail_pay.clone()
    };
    let body = serde_json::json!({"v": RUN_SCHEMA, "seq": seq, "prev": prev, "run": run});
    let pay = scoped_pay(id, entry.gen, &body);
    let line = format!(
        "{}\n",
        serde_json::to_string(&TailLine {
            v: RUN_SCHEMA,
            seq,
            prev,
            run: run.clone(),
            pay: pay.clone()
        })?
    );
    let path = tail_path(data_dir, id, entry.gen)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    refuse_symlink(&path)?;
    let existed = path.exists();
    {
        // Heal an unpublished suffix (tail synced, head rename crashed)
        // before appending: truncate to the committed prefix this entry
        // publishes. A shorter file is a hard error — the committed
        // prefix is gone.
        let mut file = open_nofollow(&path, true, true)?;
        let len = file.metadata()?.len();
        if len < entry.tail_len {
            return Err(anyhow!(
                "delegation-runs tail shorter than committed prefix: entry {}, file {len}",
                entry.tail_len
            ));
        }
        if len > entry.tail_len {
            // F1 heal: never truncate blind — verify every retained
            // prefix line's scoped pay + chain (prev starts at snapPay)
            // and require the chain head == committed tailPay (or the
            // empty-prefix marker when tail_count == 0) before dropping
            // the unpublished suffix.
            let prefix = read_verified_prefix(&path, entry.tail_len, &entry.tail_pay, "tail")?;
            let text = String::from_utf8(prefix)
                .map_err(|e| anyhow!("delegation-runs tail prefix is not UTF-8: {e}"))?;
            let mut chain_prev = entry.snap_pay.clone();
            let mut seen: u64 = 0;
            for rev_line in text.lines() {
                if rev_line.is_empty() {
                    continue;
                }
                let revision: TailLine = serde_json::from_str(rev_line)
                    .context("decode delegation-runs tail prefix revision")?;
                if revision.v != RUN_SCHEMA || revision.prev != chain_prev {
                    return Err(anyhow!(
                        "delegation-runs tail prefix chain mismatch; refusing heal"
                    ));
                }
                let rev_body = serde_json::json!({"v": revision.v, "seq": revision.seq, "prev": revision.prev, "run": revision.run});
                if revision.pay != scoped_pay(id, entry.gen, &rev_body) {
                    return Err(anyhow!(
                        "delegation-runs tail prefix checksum mismatch; refusing heal"
                    ));
                }
                chain_prev = revision.pay;
                seen += 1;
            }
            let head_ok = if entry.tail_count == 0 {
                seen == 0 && entry.tail_pay == sha256_hex(b"")
            } else {
                seen == entry.tail_count && chain_prev == entry.tail_pay
            };
            if !head_ok {
                return Err(anyhow!(
                    "delegation-runs tail prefix does not match committed head; refusing heal"
                ));
            }
        }
        if len > entry.tail_len {
            file.set_len(entry.tail_len)?;
            file.sync_data()?;
        }
        file.seek(std::io::SeekFrom::End(0))?;
        file.write_all(line.as_bytes())?;
        file.flush()?;
        file.sync_data()?;
    }
    if !existed {
        if let Some(parent) = path.parent() {
            fsync_dir(parent);
        }
    }
    entry.seq = seq;
    entry.tail_count += 1;
    entry.tail_len += line.len() as u64;
    entry.tail_pay = pay;
    match entry.index_by_call.get(&run.call_id) {
        Some(&slot) => entry.runs[slot] = run,
        None => {
            entry
                .index_by_call
                .insert(run.call_id.clone(), entry.runs.len());
            entry.runs.push(run);
        }
    }
    publish_head(data_dir, id, entry)?;
    if entry.tail_count >= COMPACT_TAIL_REVISIONS || entry.tail_len >= COMPACT_TAIL_BYTES {
        publish_generation(data_dir, id, entry, entry.gen + 1)?;
    }
    Ok(())
}

fn seed_entry(data_dir: &Path, id: &str, layout: &super::TranscriptLayout) -> CacheEntry {
    CacheEntry {
        gen: 0,
        seq: 0,
        tail_count: 0,
        tail_len: 0,
        tail_pay: sha256_hex(b""),
        snap_pay: String::new(),
        snap_len: 0,
        runs: Vec::new(),
        index_by_call: HashMap::new(),
        preexisting_calls: layout.parent_call_pool().iter().cloned().collect(),
        message_count: layout.message_count() as u64,
        owner_len: 0,
        owner_identity: String::new(),
        owner_stamp: String::new(),
        pack_gen: child_pack::current_gen(data_dir, id).unwrap_or(0),
    }
}

/// Cheap cached-entry fence revalidation (no pack IO): pack generation,
/// owner identity/length, no uncovered child in the gap (the hook's own
/// just-appended last row excluded when `exclude_last`), and every
/// retained final row still at its recorded index/id.
fn cache_fence_ok(
    data_dir: &Path,
    id: &str,
    entry: &CacheEntry,
    layout: &super::TranscriptLayout,
    exclude_last: bool,
) -> bool {
    if child_pack::current_gen(data_dir, id).unwrap_or(0) != entry.pack_gen {
        return false;
    }
    if !stamp_allows(&entry.owner_stamp, &live_owner_stamp(data_dir, id)) {
        return false;
    }
    let total = layout.message_count() as u64;
    if total < entry.message_count {
        return false;
    }
    let scan_end = if exclude_last {
        total.saturating_sub(1)
    } else {
        total
    };
    for index in (entry.message_count as usize)..(scan_end as usize) {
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
    // F6/cross-process: O(1) fresh disk-head revalidation instead of an
    // O(all-runs) final-row scan per append. The on-disk head must be a
    // valid v2 head for this session naming exactly this entry's
    // generation/seq/snap/tail; any drift (another process appended,
    // compacted, or invalidated) evicts to the full verified load.
    // Per-run final revalidation happens on that load path
    // (fence_matches/final_checks), not on every child append.
    if !disk_head_matches_entry(data_dir, id, entry) {
        return false;
    }
    true
}

fn disk_head_matches_entry(data_dir: &Path, id: &str, entry: &CacheEntry) -> bool {
    let Ok(head_file) = head_path(data_dir, id) else {
        return false;
    };
    if refuse_symlink(&head_file).is_err() {
        return false;
    }
    let Ok(mut file) = open_nofollow(&head_file, false, false) else {
        return false;
    };
    let mut bytes = Vec::new();
    if std::io::Read::by_ref(&mut file)
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > 1024 * 1024
    {
        return false;
    }
    let Ok(head) = parse_head(bytes.trim_ascii()) else {
        return false;
    };
    head.v == RUN_SCHEMA
        && head.session_id == id
        && verify_head_pay(&head).is_ok()
        && head.gen == entry.gen
        && head.seq == entry.seq
        && head.snap_pay == entry.snap_pay
        && head.tail_pay == entry.tail_pay
        && head.tail_len == entry.tail_len
}

/// Run `f` against the session's run entry. The entry is taken out of
/// the cache for the whole operation (no cache lock across IO) and only
/// reinserted on success — any failure evicts, never caches broken state.
/// `Stale` (verified log, source moved outside it) never reseeds: the
/// hook is a no-op via `on_stale`. `Absent` seeds gen 0 exactly once.
fn with_entry<R>(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    exclude_last: bool,
    f: impl FnOnce(&mut CacheEntry) -> Result<R>,
    on_stale: impl FnOnce() -> Result<R>,
) -> Result<R> {
    let key = cache_key(data_dir, id);
    let writer_lock = writer_lock_for(&key);
    let _writer_guard = writer_lock
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let cached = cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .remove(&key);
    let mut entry = match cached {
        Some(mut entry) if cache_fence_ok(data_dir, id, &entry, layout, exclude_last) => {
            entry.message_count = layout.message_count() as u64;
            entry
        }
        Some(_) => match load_runs_writer(data_dir, id, layout)? {
            LoadedRuns::Ready(view) => entry_from_view(view),
            LoadedRuns::Stale => return on_stale(),
            LoadedRuns::Absent => {
                let mut seeded = seed_entry(data_dir, id, layout);
                publish_generation(data_dir, id, &mut seeded, 0)?;
                seeded
            }
        },
        None => match load_runs_writer(data_dir, id, layout)? {
            LoadedRuns::Ready(view) => entry_from_view(view),
            LoadedRuns::Stale => return on_stale(),
            LoadedRuns::Absent => {
                let mut seeded = seed_entry(data_dir, id, layout);
                publish_generation(data_dir, id, &mut seeded, 0)?;
                seeded
            }
        },
    };
    let result = f(&mut entry);
    if result.is_ok() {
        let mut cache = cache().lock().unwrap_or_else(|poison| poison.into_inner());
        if cache.len() > 256 {
            cache.clear();
        }
        cache.insert(key, entry);
    }
    result
}

fn entry_from_view(view: RunsView) -> CacheEntry {
    let mut entry = CacheEntry {
        gen: view.head.gen,
        seq: view.head.seq,
        tail_count: view.head.tail_count,
        tail_len: view.head.tail_len,
        tail_pay: view.head.tail_pay.clone(),
        snap_pay: view.head.snap_pay.clone(),
        snap_len: view.head.snap_len,
        runs: Vec::new(),
        index_by_call: HashMap::new(),
        preexisting_calls: view.preexisting_calls,
        message_count: view.head.message_count,
        owner_len: view.head.owner_len,
        owner_identity: view.head.owner_identity.clone(),
        owner_stamp: view.head.owner_stamp.clone(),
        pack_gen: view.head.pack_gen,
    };
    entry.runs = view.by_call.into_values().collect();
    entry.index_by_call = entry
        .runs
        .iter()
        .enumerate()
        .map(|(slot, run)| (run.call_id.clone(), slot))
        .collect();
    entry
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

/// Backfill one preexisting call from the canonical transcript + pack +
/// snapshot overlay, reusing the same fold semantics as the live hooks.
/// Only a settled Task row qualifies; anything else is `Skip`.
#[allow(clippy::too_many_lines)]
fn backfill_one_call(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    call_id: &str,
    child_indices: &[usize],
) -> Result<BackfillOutcome> {
    let task_entries: Vec<_> = layout
        .task_calls()
        .iter()
        .filter(|task| task.call_id == call_id)
        .collect();
    if task_entries.len() != 1 {
        // Zero (not a Task call in layout) or duplicate Task rows for one
        // call: ambiguous attribution stays legacy.
        return Ok(BackfillOutcome::Skip);
    }
    let task_index = task_entries[0].message_index;
    let mut task_records = read_records_batched(data_dir, id, layout, &[task_index])?;
    super::snapshots::overlay(data_dir, id, &mut task_records)?;
    let Some(task_record) = task_records.into_iter().next() else {
        return Ok(BackfillOutcome::Skip);
    };
    let Some((identity_call, delegation_id)) = child_pack::exact_task_identity(&task_record) else {
        return Ok(BackfillOutcome::Skip);
    };
    if identity_call != call_id {
        return Ok(BackfillOutcome::Skip);
    }
    // Settled only: running / unknown status means the call may still
    // gain children, so no disposition is recorded yet.
    if !matches!(
        super::snapshots::record_status(&task_record),
        Some("completed" | "stopped" | "aborted" | "failed" | "timed_out")
    ) {
        return Ok(BackfillOutcome::Skip);
    }
    let mut run = DelegationRunRecord::new(id, call_id, &task_record.id, delegation_id);
    run.task_agent_name = task_agent_name(&task_record);
    let records = read_records_batched(data_dir, id, layout, child_indices)?;
    if records.len() != child_indices.len() {
        return Ok(BackfillOutcome::Skip);
    }
    for (index, record) in child_indices.iter().copied().zip(records.iter()) {
        let meta = layout.child_ref(index);
        if let Some(meta) = meta {
            if meta.nested_parent.is_some() {
                run.mark_ineligible("nested");
                break;
            }
            if record.id != meta.id {
                run.mark_ineligible("identity-mismatch");
                break;
            }
        }
        // Never attribute a foreign row to this call.
        if child_pack::parent_tool_call_id(record) != Some(call_id) {
            run.mark_ineligible("foreign-child");
            break;
        }
        if child_pack::nested_parent_tool_call_id(record).is_some() {
            run.mark_ineligible("nested");
            break;
        }
        if is_structural_child(record) {
            if record.tool_name.as_deref() == Some("Task") {
                run.mark_ineligible("nested-task");
                break;
            }
            // TaskWait structural rows are not folded (mirrors the hook).
            continue;
        }
        let Some(hint) = crate::sessions::child_facts::derive_packed_child_hint(record) else {
            run.mark_ineligible("unsupported-shape");
            break;
        };
        if let Some(meta) = meta {
            if let Some(stamped) = &meta.hint {
                if stamped != &hint {
                    run.mark_ineligible("hint-mismatch");
                    break;
                }
            }
        }
        if hint.role == "assistant"
            && serde_json::to_string(record).map_or(usize::MAX, |s| s.len())
                > SNAPSHOT_MAX_FINAL_BYTES
        {
            run.mark_ineligible("oversized-final-assistant");
            break;
        }
        run.fold_child(record, &hint, index);
        if !run.eligible {
            break;
        }
    }
    Ok(BackfillOutcome::Settled(Box::new(run)))
}

/// Whether an existing record needs no backfill attempt: already eligible,
/// or terminally ineligible (cheap skip — no slow repeats). A record whose
/// only verdict is the `preexisting` placeholder is rebuilt.
fn record_is_terminal(view: &RunsView, record: &DelegationRunRecord) -> bool {
    if view.preexisting_calls.contains(&record.call_id) {
        return false;
    }
    if record.eligible {
        return true;
    }
    record.reason.as_deref() != Some("preexisting")
}

/// Opt-in-read backfill for preexisting (imported / old-v2) calls.
///
/// Called only from gated display/runtime reads. `Stale` never backfills
/// and publishes nothing; an invalid present log errors via `load_runs`
/// before anything here runs (fail closed). `Absent` starts from a seed
/// entry; `Ready` starts from the verified view. Each wanted call with a
/// settled Task row is folded from canonical rows (bounded batches), and
/// all terminal dispositions are published as one generation under the
/// session write lock, snapshot write guard, and per-session writer lock,
/// after rechecking the live owner stamp / pack generation / layout.
/// The owner transcript, pack, and snapshots are never mutated. Callers
/// treat `Ok(None)` (stale, aborted, or publish failure) as legacy.
pub(crate) fn ensure_preexisting_runs(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    wanted_calls: &[String],
) -> Result<Option<RunsView>> {
    // Load first: a present-but-invalid log fails closed even when no
    // call is wanted, exactly as a plain `load_runs` read would.
    let loaded = load_runs(data_dir, id, layout)?;
    if matches!(loaded, LoadedRuns::Stale) {
        return Ok(None);
    }
    let wanted: Vec<String> = {
        let mut seen = std::collections::HashSet::new();
        wanted_calls
            .iter()
            .filter(|call| seen.insert((*call).clone()))
            .cloned()
            .collect()
    };
    let needed: Vec<String> = match &loaded {
        LoadedRuns::Ready(view) => wanted
            .iter()
            .filter(|call| match view.by_call.get(call.as_str()) {
                None => true,
                Some(record) => !record_is_terminal(view, record),
            })
            .cloned()
            .collect(),
        _ => {
            let pool: std::collections::HashSet<&str> = layout
                .parent_call_pool()
                .iter()
                .map(String::as_str)
                .collect();
            wanted
                .iter()
                .filter(|call| pool.contains(call.as_str()))
                .cloned()
                .collect()
        }
    };
    if needed.is_empty() {
        return Ok(match loaded {
            LoadedRuns::Ready(view) => Some(view),
            _ => None,
        });
    }
    drop(loaded);

    // Serialize against canonical writers in the existing lock order:
    // session write lock, then the shared snapshot guard, then the
    // per-session delegation writer lock.
    let _session_guard = child_pack::session_write_lock(data_dir, id);
    let _snapshot_guard = super::snapshots::snapshot_write_guard(data_dir)?;
    let key = cache_key(data_dir, id);
    let writer_lock = writer_lock_for(&key);
    let _writer_guard = writer_lock
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());

    // Fresh layout + reload under the locks: decide from current state.
    let fresh = super::layout::session_layout(data_dir, id)?;
    let (mut entry, was_absent) = match load_runs(data_dir, id, &fresh)? {
        LoadedRuns::Ready(view) => (entry_from_view(view), false),
        LoadedRuns::Absent => (seed_entry(data_dir, id, &fresh), true),
        LoadedRuns::Stale => return Ok(None),
    };
    // Recompute needed against the reloaded view (a concurrent backfill
    // or append may have settled some calls while we queued).
    let needed_now: Vec<String> = if was_absent {
        let pool: std::collections::HashSet<&str> = fresh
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
        let view = RunsView {
            by_call: entry
                .runs
                .iter()
                .map(|run| (run.call_id.clone(), run.clone()))
                .collect(),
            preexisting_calls: entry.preexisting_calls.clone(),
            head: RunHead {
                v: RUN_SCHEMA,
                session_id: id.to_string(),
                gen: entry.gen,
                pay: String::new(),
                snap_pay: entry.snap_pay.clone(),
                snap_len: entry.snap_len,
                tail_pay: entry.tail_pay.clone(),
                tail_len: entry.tail_len,
                tail_count: entry.tail_count,
                seq: entry.seq,
                message_count: entry.message_count,
                pack_gen: entry.pack_gen,
                owner_len: entry.owner_len,
                owner_identity: entry.owner_identity.clone(),
                owner_stamp: entry.owner_stamp.clone(),
            },
        };
        needed
            .iter()
            .filter(|call| match view.by_call.get(call.as_str()) {
                None => true,
                Some(record) => !record_is_terminal(&view, record),
            })
            .cloned()
            .collect()
    };
    if needed_now.is_empty() {
        if was_absent {
            return Ok(None);
        }
        return Ok(match load_runs(data_dir, id, &fresh)? {
            LoadedRuns::Ready(view) => Some(view),
            _ => None,
        });
    }

    // One scan for the wanted calls' child rows (bounded by wanted).
    let wanted_set: std::collections::HashSet<&str> =
        needed_now.iter().map(String::as_str).collect();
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

    // Source snapshot taken before the walk; rechecked before publish.
    let stamp_before = live_owner_stamp(data_dir, id);
    let pack_gen_before = child_pack::current_gen(data_dir, id).unwrap_or(0);
    let file_len_before = fresh.file_len;
    let message_count_before = fresh.message_count();

    let mut settled: Vec<DelegationRunRecord> = Vec::new();
    for call in &needed_now {
        let empty: &[usize] = &[];
        let indices = children_by_call
            .get(call)
            .map(Vec::as_slice)
            .unwrap_or(empty);
        match backfill_one_call(data_dir, id, &fresh, call, indices)? {
            BackfillOutcome::Settled(record) => settled.push(*record),
            BackfillOutcome::Skip => {}
        }
    }
    if settled.is_empty() {
        // Nothing terminal: publish nothing, serve legacy. (For Absent
        // this also avoids seeding a head for a still-active session.)
        if was_absent {
            return Ok(None);
        }
        return Ok(match load_runs(data_dir, id, &fresh)? {
            LoadedRuns::Ready(view) => Some(view),
            _ => None,
        });
    }

    // Recheck the canonical source immediately before publication: any
    // movement (owner stamp, pack generation, layout extent) aborts the
    // publish and falls back to legacy for this read.
    let source_moved = live_owner_stamp(data_dir, id) != stamp_before
        || child_pack::current_gen(data_dir, id).unwrap_or(0) != pack_gen_before
        || fresh.file_len != file_len_before
        || fresh.message_count() != message_count_before;
    if source_moved {
        tracing::warn!(session = %id, "preexisting delegation-run backfill aborted: source moved during walk");
        drop_cache_entry(data_dir, id);
        return Ok(None);
    }

    for record in settled {
        entry.preexisting_calls.remove(&record.call_id);
        match entry.index_by_call.get(&record.call_id) {
            Some(&slot) => entry.runs[slot] = record,
            None => {
                entry
                    .index_by_call
                    .insert(record.call_id.clone(), entry.runs.len());
                entry.runs.push(record);
            }
        }
    }
    entry.message_count = message_count_before as u64;
    let next_gen = if was_absent { 0 } else { entry.gen + 1 };
    if let Err(error) = publish_generation(data_dir, id, &mut entry, next_gen) {
        tracing::warn!(session = %id, %error, "preexisting delegation-run backfill publish failed");
        drop_cache_entry(data_dir, id);
        return Ok(None);
    }
    // Refresh the writer cache with the published entry.
    {
        let mut cache = cache().lock().unwrap_or_else(|poison| poison.into_inner());
        if cache.len() > 256 {
            cache.clear();
        }
        cache.insert(key, entry);
    }
    // Reload the verified published view; a fence miss serves legacy.
    Ok(match load_runs(data_dir, id, &fresh)? {
        LoadedRuns::Ready(view) => Some(view),
        _ => {
            drop_cache_entry(data_dir, id);
            None
        }
    })
}

/// Hook: a Task row was appended, or its settlement/progress refresh
/// was accepted through the snapshot sidecar. `record` is the Task row.
pub(crate) fn note_task_row(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    record: &MessageRecord,
    call_id: &str,
    delegation_id: Option<String>,
) -> Result<()> {
    with_entry(
        data_dir,
        id,
        layout,
        false,
        |entry| {
            entry.message_count = entry.message_count.max(layout.message_count() as u64);
            if let Some(&slot) = entry.index_by_call.get(call_id) {
                let existing = entry.runs[slot].clone();
                if existing.task_message_id == record.id {
                    let mut refreshed = existing;
                    // Settlement details.agent is authoritative over the
                    // launch args: override, then REGATE the retained final
                    // (mismatch clears it, mirroring fold_child; no revival).
                    if let Some(agent) = task_agent_name(record) {
                        refreshed.task_agent_name = Some(agent);
                    }
                    if refreshed.final_assistant.is_some()
                        && refreshed.final_agent_name != refreshed.task_agent_name
                    {
                        refreshed.final_assistant = None;
                        refreshed.final_assistant_index = None;
                    }
                    if refreshed.delegation_id.is_none() && delegation_id.is_some() {
                        refreshed.delegation_id = delegation_id;
                        refreshed.task_bind =
                            task_bind(id, &record.id, call_id, refreshed.delegation_id.as_deref());
                    }
                    return append_revision(data_dir, id, entry, refreshed);
                }
                let mut record2 = existing;
                record2.mark_ineligible("duplicate-call");
                return append_revision(data_dir, id, entry, record2);
            }
            let mut run = DelegationRunRecord::new(id, call_id, &record.id, delegation_id);
            run.task_agent_name = task_agent_name(record);
            if entry.preexisting_calls.contains(call_id) {
                run.mark_ineligible("preexisting");
            }
            append_revision(data_dir, id, entry, run)
        },
        || Ok(()),
    )
}

/// Hook: a child row was appended through the pack at physical `index`.
pub(crate) fn note_child_appended(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    record: &MessageRecord,
    parent_call_id: &str,
    index: usize,
) -> Result<()> {
    with_entry(
        data_dir,
        id,
        layout,
        true,
        |entry| {
            entry.message_count = entry.message_count.max(layout.message_count() as u64);
            if child_pack::nested_parent_tool_call_id(record).is_some() {
                let mut run = entry
                    .index_by_call
                    .get(parent_call_id)
                    .map(|&slot| entry.runs[slot].clone())
                    .unwrap_or_else(|| {
                        let mut r = DelegationRunRecord::new(id, parent_call_id, "", None);
                        r.mark_ineligible("nested");
                        r
                    });
                run.mark_ineligible("nested");
                return append_revision(data_dir, id, entry, run);
            }
            if is_structural_child(record) {
                if record.tool_name.as_deref() == Some("Task") {
                    if let Some(&slot) = entry.index_by_call.get(parent_call_id) {
                        let mut run = entry.runs[slot].clone();
                        run.mark_ineligible("nested-task");
                        return append_revision(data_dir, id, entry, run);
                    }
                }
                return Ok(());
            }
            let mut run = match entry.index_by_call.get(parent_call_id) {
                Some(&slot) => entry.runs[slot].clone(),
                None => {
                    let mut r = DelegationRunRecord::new(id, parent_call_id, "", None);
                    r.mark_ineligible("preexisting");
                    r
                }
            };
            if !run.eligible {
                return append_revision(data_dir, id, entry, run);
            }
            let Some(hint) = crate::sessions::child_facts::derive_packed_child_hint(record) else {
                run.mark_ineligible("unsupported-shape");
                return append_revision(data_dir, id, entry, run);
            };
            if hint.role == "assistant"
                && serde_json::to_string(record).map_or(usize::MAX, |s| s.len())
                    > SNAPSHOT_MAX_FINAL_BYTES
            {
                run.mark_ineligible("oversized-final-assistant");
                return append_revision(data_dir, id, entry, run);
            }
            run.fold_child(record, &hint, index);
            append_revision(data_dir, id, entry, run)
        },
        || Ok(()),
    )
}

fn is_structural_child(record: &MessageRecord) -> bool {
    matches!(record.tool_name.as_deref(), Some("Task") | Some("TaskWait"))
}

/// Hook: a packed child row was spliced in place. Recorded aggregates
/// no longer describe the canonical row: ineligible, never stale.
pub(crate) fn note_child_replaced(
    data_dir: &Path,
    id: &str,
    layout: &super::TranscriptLayout,
    record: &MessageRecord,
) -> Result<()> {
    let Some(parent_call_id) = child_pack::parent_tool_call_id(record).map(str::to_string) else {
        return Ok(());
    };
    with_entry(
        data_dir,
        id,
        layout,
        false,
        |entry| {
            entry.message_count = entry.message_count.max(layout.message_count() as u64);
            let mut run = match entry.index_by_call.get(&parent_call_id) {
                Some(&slot) => entry.runs[slot].clone(),
                None => {
                    let mut r = DelegationRunRecord::new(id, &parent_call_id, "", None);
                    r.mark_ineligible("preexisting");
                    r
                }
            };
            run.mark_ineligible("child-replaced");
            append_revision(data_dir, id, entry, run)
        },
        || Ok(()),
    )
}

#[cfg(test)]
pub(crate) fn reset_cache_for_tests() {
    if let Ok(mut cache) = cache().lock() {
        cache.clear();
    }
}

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

    fn record(id: &str, created_at: &str) -> MessageRecord {
        MessageRecord {
            id: id.to_string(),
            role: "assistant".to_string(),
            tool_name: None,
            is_error: false,
            blocks: serde_json::json!([{"type": "text", "text": "hello"}]),
            meta: None,
            created_at: created_at.to_string(),
            announce_order: None,
            context_anchor: None,
        }
    }

    #[test]
    fn timestamp_ms_parses_rfc3339_and_int() {
        assert_eq!(timestamp_ms("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(timestamp_ms("1500"), Some(1500));
        assert_eq!(timestamp_ms("not-a-date"), None);
        assert_eq!(timestamp_ms(""), None);
    }

    #[test]
    fn longer_tail_prefix_loads_and_next_append_truncates_suffix() {
        let dir = tmpdir("tail");
        let id = "sess-tail";
        // Seed a session transcript file so owner identity exists.
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        let mut seeded = CacheEntry {
            gen: 0,
            seq: 0,
            tail_count: 0,
            tail_len: 0,
            tail_pay: sha256_hex(b""),
            snap_pay: String::new(),
            snap_len: 0,
            runs: Vec::new(),
            index_by_call: HashMap::new(),
            preexisting_calls: HashSet::new(),
            message_count: 0,
            owner_len: 0,
            owner_identity: String::new(),
            owner_stamp: String::new(),
            pack_gen: 0,
        };
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        publish_generation(&dir, id, &mut seeded, 0).unwrap();
        let mut run = DelegationRunRecord::new(id, "call-1", "task-1", None);
        run.child_count = 1;
        append_revision(&dir, id, &mut seeded, run).unwrap();
        // Simulate tail synced, head rename crashed: extra unpublished bytes.
        let tail = tail_path(&dir, id, 0).unwrap();
        let mut bytes = fs::read(&tail).unwrap();
        bytes.extend_from_slice(b"{\"unpublished\":true}\n");
        fs::write(&tail, &bytes).unwrap();
        // Prefix still loads (layout: empty layout fences on identity only
        // when message_count 0 and no finals — use a fresh layout read).
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout).unwrap() {
            LoadedRuns::Ready(view) => assert!(view.by_call.contains_key("call-1")),
            other => panic!("expected Ready, got {}", matches!(other, LoadedRuns::Stale)),
        }
        // Next append truncates the suffix and chains from committed seq.
        let committed_len = seeded.tail_len;
        let mut run2 = DelegationRunRecord::new(id, "call-1", "task-1", None);
        run2.child_count = 2;
        append_revision(&dir, id, &mut seeded, run2).unwrap();
        let after = fs::read(&tail).unwrap();
        assert_eq!(after.len() as u64, seeded.tail_len);
        assert!(after.len() as u64 > committed_len);
        assert!(!String::from_utf8_lossy(&after).contains("unpublished"));
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout).unwrap() {
            LoadedRuns::Ready(view) => assert_eq!(view.by_call["call-1"].child_count, 2),
            _ => panic!("expected Ready after heal"),
        }
        let _ = record("x", "2026-01-01T00:00:00.000Z");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn compaction_empty_tail_loads_with_base_seq() {
        let dir = tmpdir("compact");
        let id = "sess-compact";
        let owner = super::super::transcript_path(&dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        let mut entry = CacheEntry {
            gen: 0,
            seq: 0,
            tail_count: 0,
            tail_len: 0,
            tail_pay: sha256_hex(b""),
            snap_pay: String::new(),
            snap_len: 0,
            runs: Vec::new(),
            index_by_call: HashMap::new(),
            preexisting_calls: HashSet::new(),
            message_count: 0,
            owner_len: 0,
            owner_identity: String::new(),
            owner_stamp: String::new(),
            pack_gen: 0,
        };
        publish_generation(&dir, id, &mut entry, 0).unwrap();
        let run = DelegationRunRecord::new(id, "call-9", "task-9", None);
        append_revision(&dir, id, &mut entry, run).unwrap();
        // Force compaction onto gen 1 with an empty tail (F2 shape).
        publish_generation(&dir, id, &mut entry, 1).unwrap();
        assert_eq!(entry.tail_count, 0);
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout).unwrap() {
            LoadedRuns::Ready(view) => assert!(view.by_call.contains_key("call-9")),
            _ => panic!("expected Ready after compaction"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    fn seeded_entry(dir: &Path, id: &str) -> CacheEntry {
        let owner = super::super::transcript_path(dir, id).unwrap();
        fs::create_dir_all(owner.parent().unwrap()).unwrap();
        fs::write(&owner, b"{\"type\":\"session\"}\n").unwrap();
        let mut entry = CacheEntry {
            gen: 0,
            seq: 0,
            tail_count: 0,
            tail_len: 0,
            tail_pay: sha256_hex(b""),
            snap_pay: String::new(),
            snap_len: 0,
            runs: Vec::new(),
            index_by_call: HashMap::new(),
            preexisting_calls: HashSet::new(),
            message_count: 0,
            owner_len: 0,
            owner_identity: String::new(),
            owner_stamp: String::new(),
            pack_gen: 0,
        };
        publish_generation(dir, id, &mut entry, 0).unwrap();
        entry
    }

    #[test]
    fn same_length_owner_mutation_is_stale() {
        // Unit-level proof: equal length, differing mtime_ns => reject.
        let published = "win:1:aa|100|1000|1000";
        assert!(!stamp_allows(published, "win:1:aa|100|2000|1000"));
        assert!(!stamp_allows(published, "win:1:aa|100|1000|2000"));
        assert!(stamp_allows(published, published));
        assert!(stamp_allows(published, "win:1:aa|200|3000|3000"));
        assert!(!stamp_allows(published, "win:1:aa|50|3000|3000"));
        assert!(!stamp_allows("", published));
        // Integration: rewrite owner in place, same length.
        let dir = tmpdir("samelen");
        let id = "sess-samelen";
        let mut entry = seeded_entry(&dir, id);
        append_revision(
            &dir,
            id,
            &mut entry,
            DelegationRunRecord::new(id, "c1", "t1", None),
        )
        .unwrap();
        let owner = super::super::transcript_path(&dir, id).unwrap();
        let before = fs::read(&owner).unwrap();
        let mut mutated = before.clone();
        mutated[2] = if mutated[2] == b'X' { b'Y' } else { b'X' };
        assert_eq!(mutated.len(), before.len());
        fs::write(&owner, &mutated).unwrap();
        // Ensure stamp sees the mutation even on coarse-clock filesystems:
        // if mtime/ctime ns did not move, filetime-less rewrite is
        // undetectable by any metadata stamp; assert only when stamp moved.
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        if live_owner_stamp(&dir, id) != entry.owner_stamp {
            assert!(matches!(
                load_runs(&dir, id, &layout).unwrap(),
                LoadedRuns::Stale
            ));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cross_session_transplant_is_hard_error() {
        let dir = tmpdir("transplant");
        let a = "sess-a";
        let b = "sess-b";
        let mut entry = seeded_entry(&dir, a);
        append_revision(
            &dir,
            a,
            &mut entry,
            DelegationRunRecord::new(a, "c1", "t1", None),
        )
        .unwrap();
        // B gets its own owner file; transplant A's run files under B.
        let b_owner = super::super::transcript_path(&dir, b).unwrap();
        let base = super::super::base_dir(&dir);
        fs::write(&b_owner, b"{\"type\":\"session\"}\n").unwrap();
        for suffix in [
            ".delegation-runs.head",
            ".delegation-runs.gen0.snap",
            ".delegation-runs.gen0.tail",
        ] {
            fs::copy(
                base.join(format!("{a}{suffix}")),
                base.join(format!("{b}{suffix}")),
            )
            .unwrap();
        }
        let layout = super::super::layout::session_layout(&dir, b).unwrap();
        assert!(
            load_runs(&dir, b, &layout).is_err(),
            "transplanted runs must hard-error"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalidate_removes_files_and_loads_absent() {
        let dir = tmpdir("invalidate");
        let id = "sess-inv";
        let mut entry = seeded_entry(&dir, id);
        append_revision(
            &dir,
            id,
            &mut entry,
            DelegationRunRecord::new(id, "c1", "t1", None),
        )
        .unwrap();
        invalidate(&dir, id);
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        assert!(matches!(
            load_runs(&dir, id, &layout).unwrap(),
            LoadedRuns::Absent
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_hooks_same_session_serialize() {
        // Parallel regression: concurrent with_entry hooks for one
        // session must serialize load→append→publish; divergent
        // revisions would corrupt the tail chain permanently.
        let dir = tmpdir("conc");
        let id = "sess-conc";
        let _entry = seeded_entry(&dir, id);
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        let mut handles = Vec::new();
        for n in 0..8 {
            let d = dir.clone();
            let l = layout.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..10 {
                    let call = format!("call-{n}-{i}");
                    note_task_row(&d, id, &l, &super::super::MessageRecord {
                        id: format!("task-{call}"),
                        role: "assistant".to_string(),
                        tool_name: Some("Task".to_string()),
                        is_error: false,
                        blocks: serde_json::json!([{"type": "tool_call", "name": "Task", "id": call, "args": {"agent": "worker"}}]),
                        meta: None,
                        created_at: "2026-01-01T00:00:00.000Z".to_string(),
                        announce_order: None,
                        context_anchor: None,
                    }, &call, None).unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let layout = super::super::layout::session_layout(&dir, id).unwrap();
        match load_runs(&dir, id, &layout) {
            Ok(LoadedRuns::Ready(view)) => assert_eq!(view.by_call.len(), 80),
            Ok(LoadedRuns::Stale) => panic!("concurrent hooks left runs stale"),
            Ok(LoadedRuns::Absent) => panic!("concurrent hooks left runs absent"),
            Err(e) => panic!("concurrent hooks corrupted runs: {e}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
