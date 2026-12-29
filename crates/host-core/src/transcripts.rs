//! Per-session transcript files (D119).
//!
//! Message content lives on disk, one JSONL file per session, mirroring the
//! codex/claude-code layout; SQLite keeps only index rows (spec 04 §4.7).
//!
//! ```text
//! <data_dir>/sessions/<session_id>.jsonl            live transcript
//! <data_dir>/sessions/<session_id>.revisions.jsonl  regenerate branches
//! <data_dir>/sessions/<session_id>.inflight.json    streaming reply checkpoint
//! ```
//!
//! The transcript starts with a `{"type":"session",...}` header line followed
//! by one `{"type":"message",...}` line per message; `seq` is implied by line
//! order. The revisions file is append-only and holds one line per archived
//! branch. A branch that is still live needs no payload line — it already is
//! the transcript from its root — so `{"type":"revision_live",...}` records
//! its identity only, while `{"type":"revision",...}` stores the messages of
//! the branches that have left the transcript. The active flag lives in the
//! DB index only. Readers skip unknown line types and a torn trailing line, so
//! new line kinds need no migration and a crash mid-append cannot poison the
//! file.
//!
//! Unlike scratch dirs these files are user data: they are removed only with
//! their session, never by an age or orphan sweep.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod child_pack;
pub mod delegation_runs;
pub mod layout;
pub mod prefix_digest;
pub mod projection;
pub mod retained_proof;
pub mod scope;
pub(crate) mod scoped_intent;
pub mod snapshots;
#[cfg(test)]
use layout::refresh_layout;
pub use layout::TranscriptLayout;
#[cfg(test)]
pub use prefix_digest::{prefix_digest, prefix_digest_of};
pub use projection::{read_session_projection, SessionProjection};

/// Bumped when the line format changes shape incompatibly.
pub const TRANSCRIPT_SCHEMA: i64 = 2;

/// One persisted message: the canonical block array plus promoted fields,
/// not the flat UiMessage projection (spec 04 §1 "lossless transcripts").
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRecord {
    pub id: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    /// Canonical block array (text / thinking / tool_call / attachment, open set).
    pub blocks: Value,
    /// usage / modelId / providerId / status / error / revision metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
    /// RFC3339; storage keeps the wire spelling so files stay human-readable.
    pub created_at: String,
    /// First-announcement coordinate: durable, write-once, per-session
    /// monotonic. Absent on pre-feature rows; canonical host reads fall
    /// back to the physical position for those.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub announce_order: Option<i64>,
    /// Causal anchor of a generated row: the raw stamp of the consumed
    /// input its generation answered. Durable and write-once like
    /// `announce_order`. Absent on user input rows (their own stamp is
    /// the anchor) and on all legacy rows; historical attribution of
    /// legacy rows is never guessed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_anchor: Option<i64>,
}

/// Structured transcript position: consumed-input anchor + row's own raw
/// stamp (`local`), compared lexicographically with physical order as the
/// final tie-break. The single ordering key every host read serves; the
/// scalar `canonicalCoord`/`throughCoord` remain legacy projections.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalPosition {
    pub anchor: i64,
    pub local: i64,
}

/// The one tuple derivation shared by every host read: an anchored row
/// sorts at `(contextAnchor, announceOrder)`, an unanchored stamped or
/// legacy row at `(effectiveCoord, 0)` where `effectiveCoord` is the
/// floored CoordWalk scalar. Anchors are raw stamps and are never floored
/// or clamped against physical order.
pub fn canonical_position_of(
    announce_order: Option<i64>,
    context_anchor: Option<i64>,
    effective_coord: i64,
) -> CanonicalPosition {
    match (context_anchor, announce_order) {
        (Some(anchor), Some(local)) if anchor > 0 && local > 0 => {
            CanonicalPosition { anchor, local }
        }
        _ => CanonicalPosition {
            anchor: effective_coord,
            local: 0,
        },
    }
}

/// Durable model-context checkpoint. The visible message transcript remains
/// untouched; this record only changes the context reconstructed for a model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionRecord {
    pub id: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_kept_message_id: Option<String>,
    pub through_message_id: String,
    /// Host-stamped effective canonical coordinate of the through row
    /// (mirroring the layout canonical key, including its per-run remap
    /// for a mixed legacy/stamped line; reprojected on read by message id
    /// when the filed value predates the remap).
    /// Optional/additive: absent on legacy records, which place by anchor.
    /// Single i64; stamped ties remain possible and break by position.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_coord: Option<i64>,
    /// Structured position of the through row, projected at read from
    /// `through_message_id` (the authoritative anchor); `through_coord`
    /// above stays as the legacy scalar projection. Absent on records
    /// whose anchor row is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_position: Option<CanonicalPosition>,
    /// The logical (projection) boundary of a busy rebuild whose physical
    /// filing row (`through_message_id`) is the later drain capture tail:
    /// the frozen cut the projection actually ended at, and the row the
    /// divider belongs after. Carried only when distinct from the filing
    /// row; absent means the physical boundary is the placement anchor.
    /// Coordinates below are host-derived from this id at append/read,
    /// never trusted from the caller.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_through_message_id: Option<String>,
    /// Host-stamped effective canonical coordinate of the logical row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_through_coord: Option<i64>,
    /// Structured position of the logical row, projected at read from
    /// `logical_through_message_id`; absent when that row is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_through_position: Option<CanonicalPosition>,
    pub tokens_before: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retained_tail: Option<Value>,
    /// The durable boundary this checkpoint was generated from. Absent on
    /// records written before the runtime captured a source, and on hosts that
    /// serve no durable transcript read: those are resolved by their
    /// `through_message_id` alone. A record that carries one is only valid
    /// while the host still holds that same prefix and the same base.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<CompactionSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    pub created_at: String,
}

/// The durable position a checkpoint covers, captured before the summary
/// request and verified by the host on append.
///
/// A checkpoint replaces history the host has already written, so it is only
/// valid for the transcript it was generated from. `prefix_digest` names the
/// ordered rows through `through_message_id` at capture time, and
/// `base_checkpoint_id` the checkpoint already in force there; an append is
/// accepted only while both still describe the durable line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionSource {
    pub through_message_id: String,
    pub prefix_digest: String,
    /// Serialized as an explicit `null` when no checkpoint was in force, so the
    /// wire never confuses "none" with "not reported".
    #[serde(default)]
    pub base_checkpoint_id: Option<String>,
}

/// One archived regenerate branch rooted at a user turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionRecord {
    pub root_user_id: String,
    pub revision_index: i64,
    pub created_at: String,
    pub messages: Vec<MessageRecord>,
    /// message id -> owning turn id, for the branch messages that had one.
    /// The turn lives only in the SQLite index row, which a revision switch
    /// deletes; carrying it here lets the switch back restore attribution.
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub turns: std::collections::HashMap<String, String>,
}

/// One `revision_live` line: a branch whose payload is still the live
/// transcript, so only its identity and turn attribution are stored.
///
/// A branch is the transcript suffix rooted at its user turn, so a live branch
/// is byte-identical to content the session already keeps on disk. Refreshing a
/// stored copy on every finished turn therefore copied that suffix once per
/// turn, and because the suffix grows with every turn the file grew
/// quadratically: one measured session wrote 107 MB to hold 16 MB of unique
/// content, 94% of it tool output copied over and over.
///
/// The line is written only while the branch is live, and it must stop being
/// the reader's answer the moment the branch leaves the transcript. Three
/// writers cover that: `archive_live_branch` (revision switch) and
/// `archive_discarded_regenerate_branch` (regenerate, edit) write the full
/// `revision` line before the rewrite that stops holding the branch, and
/// `archive_dropped_live_branches` does the same for a rewrite that deletes the
/// root turn itself (`session.replaceMessages`). A new path that drops a branch
/// from the transcript without archiving it first would strand its reference.
///
/// It carries no `turns` map, unlike a stored branch, and that is not an
/// omission. That map exists for the messages a restore has to re-attach after
/// the branch left the index; a live branch's messages *are* the session's own
/// index rows, so a restore reads their turns from the index directly. Carrying
/// a copy here would put one entry per branch message on every finished turn —
/// 197 bytes on the first turn of a measured session, 1943 bytes by the
/// fortieth — which is the same quadratic growth this line exists to remove.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRevisionRecord {
    pub root_user_id: String,
    pub revision_index: i64,
    pub created_at: String,
}

/// The payload of one archived branch, as the revisions file records it.
#[derive(Debug, Clone)]
pub enum RevisionPayload {
    /// The branch messages are stored in the revisions file.
    Stored(RevisionRecord),
    /// The branch is the live transcript from its root. Resolve it against the
    /// transcript the caller already holds: it is the same suffix
    /// `live_branch_start` picks out for that root.
    Live(LiveRevisionRecord),
}

impl RevisionPayload {
    /// message id -> owning turn id, for a branch that has left the index.
    ///
    /// Empty for a live branch: its messages are still the session's own index
    /// rows, so a restore reads their turns from there. See
    /// [`LiveRevisionRecord`].
    pub fn turns(&self) -> &std::collections::HashMap<String, String> {
        static NONE: std::sync::OnceLock<std::collections::HashMap<String, String>> =
            std::sync::OnceLock::new();
        match self {
            RevisionPayload::Stored(record) => &record.turns,
            RevisionPayload::Live(_) => NONE.get_or_init(Default::default),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionHeader {
    schema: i64,
    session_id: String,
    created_at: String,
}

/// The portions of one transcript read that callers commonly need together.
/// Keeping this as one pass matters for long sessions: the old session loader
/// read the same JSONL file once for messages and once for compactions.
#[derive(Debug, Default)]
pub struct TranscriptRead {
    pub messages: Vec<MessageRecord>,
    pub compactions: Vec<CompactionRecord>,
}

/// Resolve a stable ID without materializing historical message bodies. The
/// reverse scan agrees with last-write-wins transcript deduplication.
pub fn find_message_position(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_id: &str,
) -> Result<Option<usize>> {
    #[derive(Deserialize)]
    struct Identity {
        id: String,
    }
    let mut reader = LayoutLineReader::new(File::open(transcript_path(data_dir, session_id)?)?);
    let mut line = String::new();
    for (position, offset) in layout.message_offsets.iter().enumerate().rev() {
        reader.read_at(*offset, "message", &mut line)?;
        let identity: Identity =
            serde_json::from_str(&line).context("decode indexed transcript message identity")?;
        if identity.id == message_id {
            return Ok(Some(position));
        }
    }
    Ok(None)
}

/// First physical message-line index with `message_id` (forward scan).
/// Matches the keep-first-slot dedupe slot a live read presents for the id.
pub fn find_first_message_position(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_id: &str,
) -> Result<Option<usize>> {
    #[derive(Deserialize)]
    struct Identity {
        id: String,
    }
    let mut reader = LayoutLineReader::new(File::open(transcript_path(data_dir, session_id)?)?);
    let mut line = String::new();
    for (position, offset) in layout.message_offsets.iter().enumerate() {
        reader.read_at(*offset, "message", &mut line)?;
        let identity: Identity =
            serde_json::from_str(&line).context("decode indexed transcript message identity")?;
        if identity.id == message_id {
            return Ok(Some(position));
        }
    }
    Ok(None)
}

/// Resolve the physical row and byte offset of the newest message with an id.
///
/// A tail cut needs a file offset, not a UI index. The reverse walk agrees with
/// last-write-wins deduplication; a verbatim-id byte prefilter keeps serde off
/// rows whose bytes cannot name the anchor.
pub fn find_message_offset(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_id: &str,
) -> Result<Option<(usize, u64)>> {
    #[derive(Deserialize)]
    struct Identity {
        id: String,
    }
    let verbatim = is_json_verbatim(message_id);
    let mut reader = LayoutLineReader::new(File::open(transcript_path(data_dir, session_id)?)?);
    let mut line = String::new();
    for (position, offset) in layout.message_offsets.iter().enumerate().rev() {
        reader.read_at(*offset, "message", &mut line)?;
        if verbatim && !line.contains(message_id) {
            continue;
        }
        let identity: Identity =
            serde_json::from_str(&line).context("decode indexed transcript message identity")?;
        if identity.id == message_id {
            return Ok(Some((position, *offset)));
        }
    }
    Ok(None)
}

/// Read the owning tool row for a nested message, even outside its page.
/// Inspect only call identities while scanning; materialize just the parent.
pub fn read_tool_call(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    call_id: &str,
) -> Result<Option<MessageRecord>> {
    let mut reader = LayoutLineReader::new(File::open(transcript_path(data_dir, session_id)?)?);
    let mut line = String::new();
    // A provider tool-call id is an opaque token, so it appears verbatim in the
    // line that stores it. A byte scan rejects a line before serde walks its
    // payload, which for a tool result is the whole cost of this loop. An id
    // that JSON would escape keeps the unfiltered path.
    let verbatim = is_json_verbatim(call_id);
    for offset in layout.message_offsets.iter().rev() {
        reader.read_at(*offset, "message", &mut line)?;
        if verbatim && !line.contains(call_id) {
            continue;
        }
        if sniff_line_kind(line.trim_end()) == Some("child_ref") {
            if let Ok(reference) = child_pack::parse_ref_line(&line) {
                if reference.role == "tool" && reference.call_id.as_deref() == Some(call_id) {
                    let meta = reference.meta_index();
                    let mut pack = child_pack::PackReader::new(data_dir, session_id);
                    return Ok(Some(pack.read_record(&meta, &reference.id)?));
                }
            }
            continue;
        }
        let identity: Value =
            serde_json::from_str(&line).context("decode indexed transcript tool-call identity")?;
        let matches_call = identity.get("role").and_then(Value::as_str) == Some("tool")
            && identity
                .get("blocks")
                .and_then(Value::as_array)
                .is_some_and(|blocks| {
                    blocks
                        .iter()
                        .any(|block| block.get("callId").and_then(Value::as_str) == Some(call_id))
                });
        if matches_call {
            return Ok(Some(serde_json::from_str(&line)?));
        }
    }
    Ok(None)
}

/// Indexed line reader for one transcript file.
///
/// A seek discards buffered bytes, so seeking to every indexed row re-reads
/// the file in buffer-sized chunks even when wanted rows are physically
/// adjacent. This reader reuses its buffer only when the requested offset
/// is exactly the end of the previous validated complete line (tracked from
/// that line's offset plus the bytes `read_line` actually returned);
/// any discontinuity or error clears the tracking and the next read seeks.
/// Buffer size is unchanged — adjacency only avoids throwing it away.
struct LayoutLineReader {
    inner: BufReader<File>,
    next_offset: Option<u64>,
}

impl LayoutLineReader {
    fn new(file: File) -> Self {
        Self {
            inner: BufReader::new(file),
            next_offset: None,
        }
    }

    fn read_at(&mut self, offset: u64, expected_kind: &str, line: &mut String) -> Result<()> {
        if self.next_offset != Some(offset) {
            self.next_offset = None;
            #[cfg(test)]
            read_stats::count_seek();
            if let Err(error) = self.inner.seek(SeekFrom::Start(offset)) {
                return Err(error.into());
            }
        }
        line.clear();
        let read = match self.inner.read_line(line) {
            Ok(0) => {
                self.next_offset = None;
                return Err(layout::invalid_boundary());
            }
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                self.next_offset = None;
                return Err(layout::invalid_boundary());
            }
            Err(error) => {
                self.next_offset = None;
                return Err(error.into());
            }
        };
        let kind_ok = {
            let sniffed = sniff_line_kind(line.trim_end());
            sniffed == Some(expected_kind)
                || (expected_kind == "message" && sniffed == Some("child_ref"))
        };
        if !line.ends_with('\n') || !kind_ok {
            self.next_offset = None;
            return Err(layout::invalid_boundary());
        }
        // `read` counts every byte of the line including its terminator
        // (CRLF included), so the next row starts exactly here. Checked
        // arithmetic: an overflowing end offset never claims adjacency.
        self.next_offset = offset.checked_add(read as u64);
        Ok(())
    }
}

/// Whether a JSON string for this value is the value itself.
///
/// serde_json escapes only the quote, the backslash and the C0 controls, so a
/// value made of anything else is written verbatim between its quotes and can
/// be looked for with a byte scan. A value that would be escaped has to be
/// parsed instead.
fn is_json_verbatim(value: &str) -> bool {
    !value.is_empty()
        && !value.contains(['"', '\\', '\u{7f}'])
        && !value.chars().any(|ch| (ch as u32) < 0x20)
}

/// Whether a transcript file holds a message record with this id.
///
/// `read_transcript` parses every message line into a full `MessageRecord`,
/// block tree and metadata included, and the one caller only needs presence.
/// This walks the file once, classifies each line with the same bounded prefix
/// scan the window reader uses, and parses nothing but the id of a line whose
/// bytes already contain it.
pub fn transcript_contains_id(data_dir: &Path, session_id: &str, message_id: &str) -> Result<bool> {
    #[derive(Deserialize)]
    struct Identity {
        id: String,
    }
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let verbatim = is_json_verbatim(message_id);
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(false);
        }
        let trimmed = line.trim();
        if !matches!(sniff_line_kind(trimmed), Some("message" | "child_ref")) {
            continue;
        }
        if verbatim && !line.contains(message_id) {
            continue;
        }
        if serde_json::from_str::<Identity>(trimmed).is_ok_and(|identity| identity.id == message_id)
        {
            return Ok(true);
        }
    }
}

/// Classify a JSONL line by reading its top-level `type` value.
///
/// Deserializing a `LineTag` makes serde walk the entire line -- including a
/// multi-megabyte tool payload -- to read one short string, which dominates the
/// cost of scanning a long transcript. This finds the discriminator directly.
///
/// The scan is depth-aware on purpose. Tool results and checkpoint details are
/// open-ended JSON and can nest an object whose own key is `type` with a value
/// that happens to name a line kind, so matching the first `"type":"` in the
/// line would misclassify it. Only a key at the top level of the object counts.
///
/// Lines written before the discriminator moved to the front carry it after
/// their payload; those are found by the same scan, just later in the line. A
/// line in the current format is decided from its first key.
pub(crate) fn sniff_line_kind(line: &str) -> Option<&'static str> {
    let bytes = line.as_bytes();
    let mut index = 0usize;
    // Enter the object.
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'{' {
        return None;
    }
    index += 1;
    let mut depth = 1usize;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                let (text, next) = scan_json_string(bytes, index)?;
                index = next;
                // A key at the top level is followed by ':'; anything else was a
                // value and needs no further attention.
                if depth != 1 || text != b"type" {
                    continue;
                }
                while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                    index += 1;
                }
                if index >= bytes.len() || bytes[index] != b':' {
                    continue;
                }
                index += 1;
                while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                    index += 1;
                }
                if index >= bytes.len() || bytes[index] != b'"' {
                    return None;
                }
                let (value, _) = scan_json_string(bytes, index)?;
                return match value {
                    b"message" => Some("message"),
                    b"compaction" => Some("compaction"),
                    b"session" => Some("session"),
                    b"revision" => Some("revision"),
                    b"revision_live" => Some("revision_live"),
                    b"child_ref" => Some("child_ref"),
                    _ => None,
                };
            }
            b'{' | b'[' => {
                depth += 1;
                index += 1;
            }
            b'}' | b']' => {
                depth -= 1;
                index += 1;
                if depth == 0 {
                    return None;
                }
            }
            _ => index += 1,
        }
    }
    None
}

/// Read one JSON string starting at the opening quote in `bytes[start]`.
///
/// Returns the raw (still-escaped) contents and the index just past the closing
/// quote. Escapes only need to be stepped over, never decoded: the keys and
/// values this scanner compares against contain no escapable characters.
fn scan_json_string(bytes: &[u8], start: usize) -> Option<(&[u8], usize)> {
    let mut index = start + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'"' => return Some((&bytes[start + 1..index], index + 1)),
            _ => index += 1,
        }
    }
    None
}

/// Serialize one JSONL line with its type discriminator first.
fn tagged(tag: &str, body: &impl Serialize) -> Result<String> {
    let body = serde_json::to_string(body)?;
    let fields = body
        .strip_prefix('{')
        .and_then(|rest| rest.strip_suffix('}'))
        .ok_or_else(|| anyhow!("line body must be an object"))?;
    let head = format!("{{\"type\":{}", Value::String(tag.into()));
    if fields.is_empty() {
        return Ok(format!("{head}}}"));
    }
    Ok(format!("{head},{fields}}}"))
}

/// Session ids come from our own DB (UUIDs), but stay defensive: an id that
/// could traverse out of the sessions base gets no file at all.
fn safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '-' || character == '_'
        })
}

pub fn base_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("sessions")
}

fn path_for(data_dir: &Path, session_id: &str, suffix: &str) -> Result<PathBuf> {
    if !safe_session_id(session_id) {
        return Err(anyhow!("invalid session id: {session_id:?}"));
    }
    Ok(base_dir(data_dir).join(format!("{session_id}{suffix}")))
}

pub fn transcript_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    path_for(data_dir, session_id, ".jsonl")
}

pub fn revisions_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    path_for(data_dir, session_id, ".revisions.jsonl")
}

/// Bumped when the in-flight checkpoint shape changes incompatibly.
pub const INFLIGHT_SCHEMA: i64 = 1;

/// The assistant message currently streaming for one session, checkpointed
/// so a quit or crash mid-reply keeps the text the user already saw (D299).
///
/// One file per session, overwritten atomically on every checkpoint; it is
/// never appended to and never read by the sidecar. `turn_id` ties it to the
/// durable turn so recovery can tell a live reply from a stale leftover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InflightRecord {
    pub schema: i64,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// RFC3339 stamp of the checkpoint itself.
    pub saved_at: String,
    pub message: MessageRecord,
}

pub fn inflight_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    path_for(data_dir, session_id, ".inflight.json")
}

/// Atomically replace the session's in-flight checkpoint.
pub fn write_inflight(data_dir: &Path, session_id: &str, record: &InflightRecord) -> Result<()> {
    let path = inflight_path(data_dir, session_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    durability::owe_checkpoint(&path, record)
}

/// Load the session's in-flight checkpoint. A missing or unreadable file is
/// `None`: a torn checkpoint is worth less than the transcript it would sit in.
pub fn read_inflight(data_dir: &Path, session_id: &str) -> Result<Option<InflightRecord>> {
    let path = inflight_path(data_dir, session_id)?;
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    match serde_json::from_str::<InflightRecord>(raw.trim()) {
        Ok(record) if record.schema == INFLIGHT_SCHEMA => Ok(Some(record)),
        Ok(_) => Ok(None),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "skipping invalid inflight checkpoint");
            Ok(None)
        }
    }
}
/// Remove the session's in-flight checkpoint; a missing file is not an error.
pub fn remove_inflight(data_dir: &Path, session_id: &str) -> Result<()> {
    let path = inflight_path(data_dir, session_id)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("remove {}", path.display())),
    }
}

/// Session ids that currently own an in-flight checkpoint file.
pub fn list_inflight_sessions(data_dir: &Path) -> Result<Vec<String>> {
    let dir = base_dir(data_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("read {}", dir.display())),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let name = entry?.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(id) = name.strip_suffix(".inflight.json") {
            if safe_session_id(id) {
                ids.push(id.to_string());
            }
        }
    }
    ids.sort();
    Ok(ids)
}

/// Session ids that still have a live transcript file. Used to restore a
/// missing SQLite sessions row after a WAL/index loss (D318).
pub fn list_transcript_sessions(data_dir: &Path) -> Result<Vec<String>> {
    let dir = base_dir(data_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("read {}", dir.display())),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let name = entry?.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(id) = name.strip_suffix(".jsonl") {
            if id.ends_with(".revisions") {
                continue;
            }
            if safe_session_id(id) {
                ids.push(id.to_string());
            }
        }
    }
    ids.sort();
    Ok(ids)
}

/// Request-scoped durability for in-flight checkpoints.
///
/// Transcript and revision lines are synced by `append_line` before returning,
/// so callers can commit derived SQLite state only after the file is durable.
/// Checkpoints have no corresponding index transaction; their writes can run
/// after the request releases the state lock, before the response is sent.
///
/// Checkpoints for one file keep the order of the decisions that produced them.
/// A checkpoint whose decision is older than one already written is dropped,
/// so a late request cannot put an older reply back. A checkpoint that lands
/// after a terminal append removed it is discarded on recovery because the
/// final row is already indexed.
mod durability {
    use super::*;
    use std::cell::RefCell;
    use std::future::Future;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// What one request owes the device before it may answer.
    enum Owed {
        /// A checkpoint still to write, flush and swap into place. `decided` is
        /// its place in the process-wide order of checkpoint decisions.
        Checkpoint {
            path: PathBuf,
            payload: String,
            decided: u64,
        },
    }

    tokio::task_local! {
        /// Checkpoint writes the request being served owes the device, in the
        /// order they were recorded.
        static PENDING: RefCell<Vec<Owed>>;
    }

    /// Record a checkpoint the request owes, or write it here when no request
    /// will. The record is serialized now, so the commit only touches the file.
    pub(super) fn owe_checkpoint(path: &Path, record: &InflightRecord) -> Result<()> {
        let decided = decision_order();
        let payload = serde_json::to_string(record)?;
        if PENDING.try_with(|_| ()).is_err() {
            return write_checkpoint(path, &payload, decided);
        }
        PENDING.with(|pending| {
            pending.borrow_mut().push(Owed::Checkpoint {
                path: path.to_path_buf(),
                payload,
                decided,
            });
        });
        Ok(())
    }

    /// Serve one request: commit every checkpoint it made before it answers.
    /// The request's own outcome comes back untouched.
    pub async fn serving<F, T>(future: F) -> (T, Result<()>)
    where
        F: Future<Output = T>,
    {
        PENDING
            .scope(RefCell::new(Vec::new()), async move {
                let output = future.await;
                let pending = PENDING.with(|pending| std::mem::take(&mut *pending.borrow_mut()));
                // The work blocks, so it runs off the async worker.
                let committed = tokio::task::spawn_blocking(move || commit(pending))
                    .await
                    .unwrap_or_else(|error| Err(anyhow!("transcript commit did not run: {error}")));
                (output, committed)
            })
            .await
    }

    /// Commit each checkpoint in order, stopping at the first device failure.
    fn commit(pending: Vec<Owed>) -> Result<()> {
        for owed in pending {
            match owed {
                Owed::Checkpoint {
                    path,
                    payload,
                    decided,
                } => write_checkpoint(&path, &payload, decided)?,
            }
        }
        Ok(())
    }

    /// Write one checkpoint: into a temporary file, to the device, and only then
    /// over the checkpoint it replaces.
    ///
    /// A checkpoint whose decision is older than one already written is dropped:
    /// the state lock that used to hold the decision and the write together is
    /// released before this runs, and the file keeps the later decision.
    fn write_checkpoint(path: &Path, payload: &str, decided: u64) -> Result<()> {
        let state = writer_state(path);
        let _per_file = state
            .lock
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if state.written.load(Ordering::SeqCst) >= decided {
            return Ok(());
        }
        let tmp = path.with_extension("json.tmp");
        {
            let mut file = File::create(&tmp)?;
            file.write_all(payload.as_bytes())?;
            file.write_all(b"\n")?;
            file.flush()?;
            file.sync_data()
                .with_context(|| format!("flush {}", tmp.display()))?;
        }
        swap_into_place(&tmp, path)?;
        state.written.store(decided, Ordering::SeqCst);
        Ok(())
    }

    /// Where a checkpoint decision sits in the process-wide decision order. The
    /// state lock used to be that order; it is released before the write now.
    fn decision_order() -> u64 {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        NEXT.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// One checkpoint file's writer state: the lock that makes a decision and its
    /// swap atomic against another writer of the same file, and the decision that
    /// last landed there.
    ///
    /// One entry per checkpoint path ever written is kept for the life of the
    /// process. Evicting could hand two concurrent writers different state for one
    /// file, which is the interleaving this exists to prevent; sessions are
    /// long-lived and few, so the table stays small.
    struct WriterState {
        lock: std::sync::Mutex<()>,
        written: AtomicU64,
    }

    fn writer_state(path: &Path) -> &'static WriterState {
        type Registry = std::sync::Mutex<std::collections::HashMap<PathBuf, &'static WriterState>>;
        static WRITERS: std::sync::OnceLock<Registry> = std::sync::OnceLock::new();
        let registry =
            WRITERS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
        let mut guard = registry.lock().unwrap_or_else(|poison| poison.into_inner());
        let state: &'static WriterState = guard.entry(path.to_path_buf()).or_insert_with(|| {
            Box::leak(Box::new(WriterState {
                lock: std::sync::Mutex::new(()),
                written: AtomicU64::new(0),
            }))
        });
        state
    }
}

/// Serve one RPC, committing the checkpoints it made before it answers.
///
/// Transcript lines are synced inline before their derived index transaction;
/// this returns the checkpoint outcome so the caller can report its failures.
pub use durability::serving as commit_writes_of;

/// Durable single-line append shared by transcript and revision writers.
/// `header` is written first when the file does not exist yet.
fn append_line(path: &Path, header: Option<String>, line: String) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let fresh = !path.exists();
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let mut buf = String::new();
    if fresh {
        if let Some(header) = header {
            buf.push_str(&header);
            buf.push('\n');
        }
    } else if !ends_with_newline(path)? {
        // A crash mid-append left a torn tail. `scan_layout` tolerates it on
        // read, but appending straight after it would fuse the torn bytes and
        // this record into one invalid line and lose both. Terminate the torn
        // line first so this record starts on its own line.
        buf.push('\n');
    }
    buf.push_str(&line);
    buf.push('\n');
    file.write_all(buf.as_bytes())?;
    file.flush()?;
    file.sync_data()
        .with_context(|| format!("flush {}", path.display()))
}

/// Whether a non-empty file ends in a newline; an empty file counts as
/// terminated so the header path above stays untouched.
fn ends_with_newline(path: &Path) -> Result<bool> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    if len == 0 {
        return Ok(true);
    }
    file.seek(SeekFrom::End(-1))?;
    let mut last = [0u8; 1];
    std::io::Read::read_exact(&mut file, &mut last)?;
    Ok(last[0] == b'\n')
}

fn header_line(session_id: &str, session_created_at: &str) -> Result<String> {
    header_line_with_schema(session_id, session_created_at, TRANSCRIPT_SCHEMA)
}

fn header_line_with_schema(
    session_id: &str,
    session_created_at: &str,
    schema: i64,
) -> Result<String> {
    tagged(
        "session",
        &SessionHeader {
            schema,
            session_id: session_id.to_string(),
            created_at: session_created_at.to_string(),
        },
    )
}

/// Delegation run records are a derived snapshot built once on an
/// opted-in read (see `delegation_runs::ensure_runs`); appends write
/// nothing there. The one write-path obligation is in-place mutation:
/// a spliced/replaced row can change covered content without moving
/// the fence, so the snapshot is dropped wholesale here (under the
/// caller's session write lock) and rebuilt on the next opted-in read.
fn note_run_row_replaced(data_dir: &Path, session_id: &str, record: &MessageRecord) {
    // A replaced child row moves covered content directly. A replaced
    // Task parent row is just as load-bearing: published records carry
    // parent-derived facts (agent name, settlement), and a same-id
    // replacement only grows the owner stamp, which the fence allows —
    // without invalidation the stale parent facts would be served
    // forever. Both drop the snapshot wholesale (build lock only; the
    // caller holds the session write lock).
    if child_pack::is_child_record(record) || record.tool_name.as_deref() == Some("Task") {
        delegation_runs::note_child_replaced(data_dir, session_id);
    }
}

/// Append one message to the live transcript, creating the file (with its
/// session header) on first write.
pub fn append_message(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    record: &MessageRecord,
) -> Result<()> {
    child_pack::refuse_shell(record)?;
    let _guard = child_pack::session_write_lock(data_dir, session_id);
    if child_pack::is_child_record(record) {
        child_pack::append_child_line(data_dir, session_id, session_created_at, record)
            .with_context(|| format!("append packed child for session {session_id}"))?;
        return Ok(());
    }
    child_pack::recover_torn_child_ref_tail(data_dir, session_id)?;
    let path = transcript_path(data_dir, session_id)?;
    append_line(
        &path,
        Some(header_line(session_id, session_created_at)?),
        tagged("message", record)?,
    )
    .with_context(|| format!("append transcript {}", path.display()))?;
    Ok(())
}

/// Append a model-context checkpoint without rewriting visible messages.
/// Test-only: production appends go through `append_compaction_locked`
/// under a session write lock the caller already holds.
#[cfg(test)]
pub fn append_compaction(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    record: &CompactionRecord,
) -> Result<CompactionRecord> {
    let _guard = child_pack::session_write_lock(data_dir, session_id);
    append_compaction_locked(data_dir, session_id, session_created_at, record)
}

/// The same append for a caller already holding the session write lock
/// (the lock is not reentrant): proof verification and this append run
/// as one atomic unit against off-lock publishes that take the same
/// lock only at file-publish time.
pub(crate) fn append_compaction_locked(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    record: &CompactionRecord,
) -> Result<CompactionRecord> {
    child_pack::recover_torn_child_ref_tail(data_dir, session_id)?;
    let path = transcript_path(data_dir, session_id)?;
    append_line(
        &path,
        Some(header_line(session_id, session_created_at)?),
        tagged("compaction", record)?,
    )
    .with_context(|| format!("append compaction {}", path.display()))?;
    Ok(record.clone())
}

/// Load the live transcript. A missing file is an empty transcript; unknown
/// line types and a torn trailing line are skipped, not errors.
pub fn read_transcript(data_dir: &Path, session_id: &str) -> Result<Vec<MessageRecord>> {
    Ok(read_transcript_window(data_dir, session_id, 0, None)?.messages)
}

/// The checkpoints a windowed read carries.
///
/// A window carries the divider in force at its first row plus every divider
/// inside it. `window_last_row` is the offset of the last row the window shows;
/// `None` means the window is the tail of its own scope, so nothing follows it
/// and the range stays open to the end of the transcript.
///
/// Bounding the inside range by the window's last row is right for an older
/// page: a checkpoint filed after that row belongs to a later page, where it
/// becomes the divider in force. It was wrong for the tail page, which has no
/// later row to bound against -- a rebuild files its checkpoint once the turn's
/// last record is written -- so the newest checkpoint was dropped there. That
/// one is the active model context and the source of the renderer's summary,
/// usage and undo state, so the tail must carry it even when no message follows.
///
/// This is a line-position rule, which is the only position a legacy record has:
/// it names no boundary of its own. A record that carries a source is placed by
/// the rows it says it covers instead, and its line can sit anywhere after them
/// -- a tail append between capture and filing moves it. Those records are
/// therefore placed at the read layer against the durable chain, and this
/// selection is their candidate set rather than their position.
pub(crate) fn window_compaction_offsets(
    layout: &TranscriptLayout,
    window_start: u64,
    window_last_row: Option<u64>,
) -> Vec<u64> {
    let mut picked = Vec::new();
    if let Some(active) = layout
        .compaction_offsets
        .iter()
        .copied()
        .rfind(|offset| *offset < window_start)
    {
        picked.push(active);
    }
    picked.extend(
        layout
            .compaction_offsets
            .iter()
            .copied()
            .filter(|offset| *offset >= window_start)
            .filter(|offset| window_last_row.is_none_or(|last| *offset <= last)),
    );
    picked
}

/// Read a message window using a precomputed layout, seeking directly to the
/// first selected line.
///
/// `message_start` and `message_limit` are physical message-line positions,
/// the same coordinate space as [`TranscriptLayout::message_count`]. Unlike a
/// sequential scan, the cost here is proportional to the window, not to the
/// history in front of it. A windowed read carries the checkpoints described by
/// [`window_compaction_offsets`]; an unwindowed read carries the whole chain.
pub fn read_transcript_window_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_start: usize,
    message_limit: Option<usize>,
) -> Result<TranscriptRead> {
    if child_pack::migrate_if_needed_with_layout(data_dir, session_id, "", layout)? {
        // The file moved under this layout; rebuild once (recovery path).
        return Err(layout::invalid_boundary());
    }
    let path = transcript_path(data_dir, session_id)?;
    let mut out = TranscriptRead::default();
    let total = layout.message_count();
    let start = message_start.min(total);
    let end = message_limit
        .map(|limit| start.saturating_add(limit).min(total))
        .unwrap_or(total);

    // Compaction lines are merged in full only for a read with no message window:
    // the model context needs the whole chain, while a renderer window needs the
    // divider that is in force at it and the dividers inside it.
    //
    // "The chain is small" was the assumption here, and a real 406 MB session
    // falsified it: 44 compactions, 2.0 MB. A window that asked for one message
    // returned 2014 KB, of which 2012 KB was that chain -- parsed and
    // re-serialized per window read, 85-103 ms of the read path, for one message.
    let active_compactions: Vec<u64> = if message_limit.is_some() {
        match layout.message_offsets.get(start).copied() {
            Some(window_start) => {
                // A window that reaches the last message is the tail: the
                // checkpoint filed after it has no later row to bound against.
                let window_last_row = (end < total).then(|| {
                    layout
                        .message_offsets
                        .get(end.saturating_sub(1))
                        .copied()
                        .unwrap_or(window_start)
                });
                window_compaction_offsets(layout, window_start, window_last_row)
            }
            // A window that starts past the last message has no divider of its own.
            None => Vec::new(),
        }
    } else {
        layout.compaction_offsets.clone()
    };
    // Every offset that has to be visited, in ascending file order, so one
    // forward-only reader can serve both kinds without seeking backwards.
    let mut wanted: Vec<(u64, bool, Option<usize>)> =
        Vec::with_capacity(end.saturating_sub(start) + active_compactions.len());
    wanted.extend(
        layout.message_offsets[start..end]
            .iter()
            .enumerate()
            .map(|(within, offset)| (*offset, true, Some(start + within))),
    );
    wanted.extend(
        active_compactions
            .iter()
            .map(|offset| (*offset, false, None)),
    );
    if wanted.is_empty() {
        return Ok(out);
    }
    wanted.sort_unstable_by_key(|(offset, _, _)| *offset);

    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = LayoutLineReader::new(file);
    let mut pack = child_pack::PackReader::new(data_dir, session_id);
    let mut line = String::new();
    for (offset, is_message, message_index) in wanted {
        let ref_meta = message_index.and_then(|index| layout.child_ref(index));
        let kind = if ref_meta.is_some() {
            "child_ref"
        } else if is_message {
            "message"
        } else {
            "compaction"
        };
        reader
            .read_at(offset, kind, &mut line)
            .with_context(|| format!("read indexed transcript line in {}", path.display()))?;
        let trimmed = line.trim();
        if is_message {
            #[cfg(test)]
            read_stats::count_message_line();
            if let Some(meta) = ref_meta {
                let reference = child_pack::parse_ref_line(trimmed)?;
                if reference.meta_index() != *meta {
                    return Err(layout::invalid_boundary());
                }
                out.messages.push(pack.read_record(meta, &reference.id)?);
            } else {
                out.messages.push(
                    serde_json::from_str::<MessageRecord>(trimmed)
                        .context("decode indexed transcript message")?,
                );
            }
        } else {
            // Match the sequential reader: a malformed compaction line is
            // skipped with a warning, never a hard read failure.
            match serde_json::from_str::<CompactionRecord>(trimmed) {
                Ok(record) => out.compactions.push(record),
                Err(error) => {
                    tracing::warn!(%error, "skipping invalid compaction line");
                }
            }
        }
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// Read an explicit set of physical message lines plus selected compaction
/// lines using a precomputed layout. Used by scoped reads, where the selected
/// rows are not one physical interval.
pub fn read_transcript_indices_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_indices: &[usize],
    compaction_offsets: &[u64],
) -> Result<TranscriptRead> {
    let mut out = TranscriptRead::default();
    let mut wanted: Vec<(u64, bool, Option<usize>)> =
        Vec::with_capacity(message_indices.len() + compaction_offsets.len());
    for index in message_indices {
        let Some(offset) = layout.message_offsets.get(*index) else {
            return Err(layout::invalid_boundary());
        };
        wanted.push((*offset, true, Some(*index)));
    }
    for offset in compaction_offsets {
        if *offset >= layout.file_len {
            return Err(layout::invalid_boundary());
        }
        wanted.push((*offset, false, None));
    }
    if wanted.is_empty() {
        return Ok(out);
    }
    wanted.sort_unstable_by_key(|(offset, _, _)| *offset);
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = LayoutLineReader::new(file);
    let mut pack = child_pack::PackReader::new(data_dir, session_id);
    let mut line = String::new();
    for (offset, is_message, message_index) in wanted {
        let ref_meta = message_index.and_then(|index| layout.child_ref(index));
        let kind = if ref_meta.is_some() {
            "child_ref"
        } else if is_message {
            "message"
        } else {
            "compaction"
        };
        reader
            .read_at(offset, kind, &mut line)
            .with_context(|| format!("read indexed transcript line in {}", path.display()))?;
        let trimmed = line.trim();
        if is_message {
            #[cfg(test)]
            read_stats::count_message_line();
            if let Some(meta) = ref_meta {
                let reference = child_pack::parse_ref_line(trimmed)?;
                if reference.meta_index() != *meta {
                    return Err(layout::invalid_boundary());
                }
                out.messages.push(pack.read_record(meta, &reference.id)?);
            } else {
                out.messages.push(
                    serde_json::from_str::<MessageRecord>(trimmed)
                        .context("decode indexed transcript message")?,
                );
            }
        } else {
            // Match the sequential reader: a malformed compaction line is
            // skipped with a warning, never a hard read failure.
            match serde_json::from_str::<CompactionRecord>(trimmed) {
                Ok(record) => out.compactions.push(record),
                Err(error) => {
                    tracing::warn!(%error, "skipping invalid compaction line");
                }
            }
        }
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// The result of an indexed read that omits verified packed children:
/// the served messages/compactions plus the physical indexes whose
/// packed frames were verified (SHA-256 + id + hint bind) and omitted
/// instead of deserialized.
pub struct ProjectedTranscriptRead {
    pub messages: Vec<MessageRecord>,
    pub compactions: Vec<CompactionRecord>,
    pub omitted: Vec<usize>,
}

/// Indexed read twin that verifies-and-omits the packed rows named in
/// `omit` (physical indexes) instead of deserializing them. Every
/// omitted frame is still verified fail-closed on this read — pack
/// present and not a symlink, SHA-256 against the ref, frame id against
/// the ref id, and the frame's hint bind against the ref's hint and
/// identity — through `PackReader::verify_frame_for_hint_omission`; a
/// mismatch is a hard error exactly like a resolved read of a corrupt
/// frame. Rows not in `omit` resolve and deserialize exactly as
/// [`read_transcript_indices_with_layout`]. The caller owns the hint
/// evidence that named the omissions and folds their facts itself.
pub fn read_transcript_indices_projected(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_indices: &[usize],
    compaction_offsets: &[u64],
    omit: &std::collections::HashSet<usize>,
) -> Result<ProjectedTranscriptRead> {
    let mut out = ProjectedTranscriptRead {
        messages: Vec::new(),
        compactions: Vec::new(),
        omitted: Vec::new(),
    };
    if omit.is_empty() {
        let read = read_transcript_indices_with_layout(
            data_dir,
            session_id,
            layout,
            message_indices,
            compaction_offsets,
        )?;
        return Ok(ProjectedTranscriptRead {
            messages: read.messages,
            compactions: read.compactions,
            omitted: out.omitted,
        });
    }
    let mut wanted: Vec<(u64, bool, Option<usize>)> =
        Vec::with_capacity(message_indices.len() + compaction_offsets.len());
    for index in message_indices {
        let Some(offset) = layout.message_offsets.get(*index) else {
            return Err(layout::invalid_boundary());
        };
        wanted.push((*offset, true, Some(*index)));
    }
    for offset in compaction_offsets {
        if *offset >= layout.file_len {
            return Err(layout::invalid_boundary());
        }
        wanted.push((*offset, false, None));
    }
    wanted.sort_unstable_by_key(|(offset, _, _)| *offset);
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = LayoutLineReader::new(file);
    let mut pack = child_pack::PackReader::new(data_dir, session_id);
    let mut line = String::new();
    for (offset, is_message, message_index) in wanted {
        let ref_meta = message_index.and_then(|index| layout.child_ref(index));
        let kind = if ref_meta.is_some() {
            "child_ref"
        } else if is_message {
            "message"
        } else {
            "compaction"
        };
        reader
            .read_at(offset, kind, &mut line)
            .with_context(|| format!("read indexed transcript line in {}", path.display()))?;
        let trimmed = line.trim();
        if is_message {
            #[cfg(test)]
            read_stats::count_message_line();
            if let Some(meta) = ref_meta {
                let reference = child_pack::parse_ref_line(trimmed)?;
                if reference.meta_index() != *meta {
                    return Err(layout::invalid_boundary());
                }
                let index = message_index.expect("message index present");
                if omit.contains(&index) {
                    pack.verify_frame_for_hint_omission(meta, &reference)?;
                    out.omitted.push(index);
                } else {
                    out.messages.push(pack.read_record(meta, &reference.id)?);
                }
            } else {
                out.messages.push(
                    serde_json::from_str::<MessageRecord>(trimmed)
                        .context("decode indexed transcript message")?,
                );
            }
        } else {
            match serde_json::from_str::<CompactionRecord>(trimmed) {
                Ok(record) => out.compactions.push(record),
                Err(error) => {
                    tracing::warn!(%error, "skipping invalid compaction line");
                }
            }
        }
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// Counts whole-file transcript parses performed by this thread.
///
/// Test-only instrumentation: the bounded-update fixtures report how many
/// complete reads one host call costs, so an optimization that removes a
/// redundant parse is observable as a count and not only as wall-clock time.
///
/// The count is thread-local because the test harness runs every test on its
/// own thread: a process-wide counter would charge one test's parses to
/// another test running beside it. Every host path measured here parses
/// synchronously on the calling thread.
#[cfg(test)]
pub(crate) mod read_stats {
    use std::cell::Cell;

    thread_local! {
        static FULL_PARSES: Cell<usize> = const { Cell::new(0) };
        static LINES_PARSED: Cell<usize> = const { Cell::new(0) };
        static SEEK_CALLS: Cell<usize> = const { Cell::new(0) };
        static STREAM_HAS_CHILD_SCANS: Cell<usize> = const { Cell::new(0) };
        static PACK_FRAMES_READ: Cell<usize> = const { Cell::new(0) };
        static PACK_RECORD_DESERIALIZES: Cell<usize> = const { Cell::new(0) };
        static PACK_BYTES_READ: Cell<usize> = const { Cell::new(0) };
    }

    pub(crate) fn count_full_parse() {
        FULL_PARSES.set(FULL_PARSES.get() + 1);
    }

    pub(crate) fn count_message_line() {
        LINES_PARSED.set(LINES_PARSED.get() + 1);
    }

    pub(crate) fn count_seek() {
        SEEK_CALLS.set(SEEK_CALLS.get() + 1);
    }
    pub(crate) fn count_stream_has_child_scan() {
        STREAM_HAS_CHILD_SCANS.set(STREAM_HAS_CHILD_SCANS.get() + 1);
    }

    pub(crate) fn count_pack_frame_read() {
        PACK_FRAMES_READ.set(PACK_FRAMES_READ.get() + 1);
    }

    pub(crate) fn count_pack_bytes_read(bytes: usize) {
        PACK_BYTES_READ.set(PACK_BYTES_READ.get() + bytes);
    }

    /// Frame bytes read (and hash-verified) on this thread, whether or not
    /// the frame was then deserialized into a full record.
    pub(crate) fn pack_bytes_read() -> usize {
        PACK_BYTES_READ.get()
    }

    pub(crate) fn full_parses() -> usize {
        FULL_PARSES.get()
    }

    /// Message lines decoded through a layout window or index reader on
    /// this thread. A backwards scan that walks past the target is visible
    /// here as a count proportional to the distance; a direct read of a
    /// proven line counts exactly one.
    pub(crate) fn lines_parsed() -> usize {
        LINES_PARSED.get()
    }

    /// Seeks issued by the indexed line reader on this thread. A reader
    /// that reuses its buffer across physically adjacent rows seeks once
    /// per run, not once per row.
    pub(crate) fn seeks() -> usize {
        SEEK_CALLS.get()
    }

    /// Whole-stream `stream_has_child` probes issued on this thread. A
    /// childless v1 file must cost at most one per distinct file stamp,
    /// however many reads follow.
    pub(crate) fn stream_has_child_scans() -> usize {
        STREAM_HAS_CHILD_SCANS.get()
    }

    pub(crate) fn pack_frames_read() -> usize {
        PACK_FRAMES_READ.get()
    }

    pub(crate) fn count_pack_record_deserialize() {
        PACK_RECORD_DESERIALIZES.set(PACK_RECORD_DESERIALIZES.get() + 1);
    }

    /// Full pack-frame deserializations (`PackReader::read_record`) on
    /// this thread. A projected facts read must drive this to zero for
    /// eligible rows while still verifying their frames.
    pub(crate) fn pack_record_deserializes() -> usize {
        PACK_RECORD_DESERIALIZES.get()
    }

    pub(crate) fn reset() {
        FULL_PARSES.set(0);
        LINES_PARSED.set(0);
        SEEK_CALLS.set(0);
        STREAM_HAS_CHILD_SCANS.set(0);
        PACK_FRAMES_READ.set(0);
        PACK_RECORD_DESERIALIZES.set(0);
        PACK_BYTES_READ.set(0);
    }
}

/// Read a message window without materializing the whole JSONL file. Message
/// positions are zero-based and count message lines in file order. A `None`
/// limit reads through the end, which is the full-history path used by the
/// sidecar when it reconstructs model context.
pub fn read_transcript_window(
    data_dir: &Path,
    session_id: &str,
    message_start: usize,
    message_limit: Option<usize>,
) -> Result<TranscriptRead> {
    let _ = child_pack::migrate_if_needed(data_dir, session_id, "")?;
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(TranscriptRead::default()),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    #[cfg(test)]
    if message_limit.is_none() {
        read_stats::count_full_parse();
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let end = message_limit.map(|limit| message_start.saturating_add(limit));
    let mut message_index = 0usize;
    let mut out = TranscriptRead::default();
    let mut pack = child_pack::PackReader::new(data_dir, session_id);
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        // Classify by a bounded prefix scan: a full parse here walks every byte
        // of a large tool payload before the line is even selected.
        let Some(kind) = sniff_line_kind(line.trim_end()) else {
            // Legacy tolerance, schema 2 included: an unaccounted line
            // (unknown kind or junk bytes) is skipped, never a verdict.
            // Fail-closed applies only to COMMITTED refs: a terminated
            // `child_ref` line that does not parse/resolve errors below.
            tracing::warn!(path = %path.display(), "skipping unparseable transcript line");
            continue;
        };
        match kind {
            "message" => {
                let index = message_index;
                message_index += 1;
                let selected = index >= message_start && end.is_none_or(|limit| index < limit);
                if selected {
                    match serde_json::from_str::<MessageRecord>(line.trim()) {
                        Ok(record) => out.messages.push(record),
                        Err(error) => {
                            tracing::warn!(path = %path.display(), %error, "skipping invalid message line");
                        }
                    }
                }
            }
            "session" => {}
            "child_ref" => {
                if !line.ends_with('\n') {
                    // The one tolerated crash shape: an unterminated
                    // final ref was never acknowledged (its frame synced
                    // first; publication is the terminated line). Skip it
                    // here — the layout scan excludes it too — and the
                    // next append repairs it under the session lock.
                    // A terminated corrupt ref never reaches this arm.
                    continue;
                }
                let index = message_index;
                message_index += 1;
                let selected = index >= message_start && end.is_none_or(|limit| index < limit);
                if selected {
                    let reference = child_pack::parse_ref_line(line.trim())
                        .with_context(|| format!("decode child_ref in {}", path.display()))?;
                    let meta = reference.meta_index();
                    out.messages.push(pack.read_record(&meta, &reference.id)?);
                }
            }
            "compaction" => match serde_json::from_str::<CompactionRecord>(line.trim()) {
                Ok(record) => out.compactions.push(record),
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "skipping invalid compaction line");
                }
            },
            _ => {}
        }
        // A skipped 50 MB line must not leave its capacity attached to every
        // following read. The selected full-history path intentionally keeps
        // the buffer reusable because it is already paying for every record.
        if message_limit.is_some() && line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// Read the full transcript and checkpoints in one pass. This is kept as a
/// separate helper so callers that need both do not accidentally regress to
/// two complete file reads.
pub fn read_transcript_with_compactions(
    data_dir: &Path,
    session_id: &str,
) -> Result<TranscriptRead> {
    read_transcript_window(data_dir, session_id, 0, None)
}

/// Return every valid compaction checkpoint in append order.
///
/// Production readers of the checkpoint chain now ask for the messages and the
/// chain together, so only the checkpoint-only projection and its durability
/// tests (ADR 0064) remain. The symbol stays because the chain contract is
/// documented against it.
#[allow(dead_code)]
pub fn read_compactions(data_dir: &Path, session_id: &str) -> Result<Vec<CompactionRecord>> {
    Ok(read_transcript_with_compactions(data_dir, session_id)?.compactions)
}
///
/// Whether the durable checkpoint chain holds any record that names the
/// boundary it was generated from.
///
/// A window read picks its dividers by line position, which is the only
/// position a legacy record has. A record that carries a source is placed by
/// the boundary it names instead, so a window has to know the chain holds one
/// even when the window itself carries none. The answer is bounded by the
/// chain and not the transcript: only compaction lines are read, and the scan
/// stops at the first proven record.
pub(crate) fn chain_carries_source(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
) -> Result<bool> {
    if layout.compaction_offsets.is_empty() {
        return Ok(false);
    }
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = LayoutLineReader::new(file);
    let mut line = String::new();
    for offset in &layout.compaction_offsets {
        reader
            .read_at(*offset, "compaction", &mut line)
            .with_context(|| format!("read indexed transcript line in {}", path.display()))?;
        // The key only a proven record serializes, in the field order the record
        // is written in. A payload that repeats the word costs one parse of that
        // line and nothing else, so the scan stays a byte read for a chain that
        // proves nothing.
        if line.contains("\"source\"")
            && serde_json::from_str::<CompactionRecord>(line.trim())
                .with_context(|| {
                    format!("decode indexed transcript compaction in {}", path.display())
                })?
                .source
                .is_some()
        {
            return Ok(true);
        }
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(false)
}

/// Atomically replace the live transcript (compaction, revision switch,
/// import): write a sibling temp file, fsync, rename over the target.
pub fn write_transcript(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
) -> Result<()> {
    write_transcript_with_compactions(data_dir, session_id, session_created_at, records, &[])
}

/// Atomically replace visible messages and retain the checkpoint chain, in
/// append order. A rewrite drops whichever records the caller filtered out,
/// which is how a truncated anchor invalidates a single checkpoint without
/// discarding the rest of the chain.
pub fn write_transcript_with_compactions(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Result<()> {
    write_transcript_with_compactions_guarded(
        data_dir,
        session_id,
        session_created_at,
        records,
        compactions,
        None,
        None,
    )
    .map(|_| ())
}

/// [`write_transcript_with_compactions`] carrying a durable
/// scoped-delete intent, written inside the funnel's session write
/// lock before anything is published.
pub(crate) fn write_transcript_with_compactions_intent(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    intent: scoped_intent::Payload,
) -> Result<String> {
    // No expected stamp: the publish always lands, so the guarded
    // result is the post-publish stamp captured under the write lock.
    Ok(write_transcript_with_compactions_guarded(
        data_dir,
        session_id,
        session_created_at,
        records,
        compactions,
        None,
        Some(intent),
    )?
    .unwrap_or_default())
}

/// [`write_transcript_with_compactions_intent`] for a caller that
/// already holds the session write lock across a staging window
/// that must stay exclusive until the journal lands (publication
/// stage blob -> intent). The caller keeps and drops the guard;
/// the funnel does not re-acquire the non-reentrant lock.
pub(crate) fn write_transcript_with_compactions_intent_preheld(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    intent: scoped_intent::Payload,
    _held_guard: &child_pack::SessionWriteGuard,
) -> Result<String> {
    Ok(write_transcript_with_compactions_guarded_inner(
        data_dir,
        session_id,
        session_created_at,
        records,
        compactions,
        None,
        Some(intent),
        true,
    )?
    .unwrap_or_default())
}

/// [`write_transcript_with_compactions`] returning the post-publish
/// source stamp captured under the session write lock — the only
/// stamp a later certificate plant may use for this transition.
pub(crate) fn write_transcript_with_compactions_stamped(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Result<String> {
    Ok(write_transcript_with_compactions_guarded(
        data_dir,
        session_id,
        session_created_at,
        records,
        compactions,
        None,
        None,
    )?
    .unwrap_or_default())
}

/// Stamp-guarded intent-carrying rewrite for off-lock prepared scoped
/// publishes: under the session write lock the live source must still
/// carry exactly `expected`; a moved source publishes nothing and the
/// caller retries from a fresh preparation.
pub(crate) fn write_transcript_with_compactions_if_stamp_intent(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    expected: &TranscriptSourceStamp,
    intent: scoped_intent::Payload,
) -> Result<Option<String>> {
    write_transcript_with_compactions_guarded(
        data_dir,
        session_id,
        session_created_at,
        records,
        compactions,
        Some(expected),
        Some(intent),
    )
}

fn write_transcript_with_compactions_guarded(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    expected_stamp: Option<&TranscriptSourceStamp>,
    intent: Option<scoped_intent::Payload>,
) -> Result<Option<String>> {
    write_transcript_with_compactions_guarded_inner(
        data_dir,
        session_id,
        session_created_at,
        records,
        compactions,
        expected_stamp,
        intent,
        false,
    )
}

fn write_transcript_with_compactions_guarded_inner(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    expected_stamp: Option<&TranscriptSourceStamp>,
    intent: Option<scoped_intent::Payload>,
    lock_held: bool,
) -> Result<Option<String>> {
    // Fold every accepted Task snapshot into the rows about to become the
    // transcript, before anything is replaced. The sidecar is derived state and
    // may be pruned afterwards, so the rewritten file has to carry the settled
    // report itself: a rewrite that dropped it would lose the only authoritative
    // copy, which is exactly what an append-only sidecar must never allow.
    // Planning reads the launch rows of the old transcript; a failure here
    // aborts the rewrite before anything is written.
    let overlays = snapshots::plan_rewrite(data_dir, session_id, records)?;
    for record in records {
        child_pack::refuse_shell(record)?;
    }
    // A caller that already holds the session write lock across its
    // own staging window (publication staging -> journal) passes
    // `lock_held` so the window stays mutually exclusive with
    // stage-blob reclaim; the guard token is theirs to drop.
    let _guard = (!lock_held).then(|| child_pack::session_write_lock(data_dir, session_id));
    if let Some(expected) = expected_stamp {
        if !transcript_source_stamp_matches(data_dir, session_id, expected) {
            return Ok(None);
        }
    }
    // Durable scoped-delete intent before anything is published: a
    // checked-sync failure refuses here, with the old file intact and
    // no temp staged yet. The post stamp is filled in after publish
    // (the new generation/owner identities are not predictable
    // beforehand); recovery also guards on exact id sequences.
    if let Some(intent) = &intent {
        let mut payload = intent.clone();
        if payload.pre_stamp.is_empty() {
            if let Some(live) = transcript_source_stamp(data_dir, session_id) {
                payload.pre_stamp = live.encode();
            }
        }
        scoped_intent::write_intent(data_dir, session_id, &payload)?;
    }
    let path = transcript_path(data_dir, session_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = child_pack::unique_tmp_path(&path.with_extension("jsonl.tmp"));
    let gen = child_pack::rewrite_gen(data_dir, session_id);
    let pack_tmp = child_pack::rewrite_pack_tmp(data_dir, session_id, gen)?;
    fn effective_of<'a>(
        overlays: &'a Option<snapshots::RewriteOverlays>,
        index: usize,
        record: &'a MessageRecord,
    ) -> &'a MessageRecord {
        overlays
            .as_ref()
            .and_then(|overlays| overlays.replacements.get(&index))
            .unwrap_or(record)
    }
    let has_children = records
        .iter()
        .enumerate()
        .any(|(index, record)| child_pack::is_child_record(effective_of(&overlays, index, record)));
    let mut proven_metas: Vec<child_pack::ChildRefMeta> = Vec::new();
    // Fold each packed row's columns into the aggregate digest as its
    // frame is written: no per-row columns (and no second copy of any
    // row text) outlives the loop.
    let mut proven_columns_hasher = retained_proof::columns_digest_hasher();
    {
        let mut pack_writer = BufWriter::new(child_pack::create_new_file(&pack_tmp)?);
        let mut pack_off: u64 = 0;
        let file = child_pack::create_new_file(&tmp)?;
        let mut writer = BufWriter::new(file);
        // A rewrite carrying child refs is a schema-2 file, explicitly:
        // the header must never claim the pre-pack schema over ref lines
        // (a later migration would repack-and-delete under them).
        let header_schema = if has_children {
            child_pack::PACK_SCHEMA
        } else {
            TRANSCRIPT_SCHEMA
        };
        writer.write_all(
            header_line_with_schema(session_id, session_created_at, header_schema)?.as_bytes(),
        )?;
        writer.write_all(b"\n")?;
        for (index, record) in records.iter().enumerate() {
            let effective = effective_of(&overlays, index, record);
            child_pack::refuse_shell(effective)?;
            if child_pack::is_child_record(effective) {
                let child_pack::PreparedPackFrame { frame, hint } =
                    child_pack::prepare_frame(effective)?;
                pack_writer.write_all(frame.as_bytes())?;
                let reference = child_pack::build_ref(
                    effective,
                    gen,
                    pack_off,
                    frame.len() as u64,
                    &child_pack::sha256_hex(frame.as_bytes()),
                    hint,
                );
                pack_off += frame.len() as u64;
                writer.write_all(tagged("child_ref", &reference)?.as_bytes())?;
                // This frame was serialized from `effective` by this write
                // itself: its columns are proven without any later read.
                // Fold them into the digest now, in physical order — the
                // same encoding the stored-row drift check recomputes.
                retained_proof::update_columns_digest(
                    &mut proven_columns_hasher,
                    &reference.id,
                    &crate::sessions::index_columns_of(effective),
                );
                proven_metas.push(reference.meta_index());
            } else {
                writer.write_all(tagged("message", effective)?.as_bytes())?;
            }
            writer.write_all(b"\n")?;
        }
        for record in compactions {
            writer.write_all(tagged("compaction", record)?.as_bytes())?;
            writer.write_all(b"\n")?;
        }
        writer.flush()?;
        writer.get_ref().sync_data()?;
        pack_writer.flush()?;
        pack_writer.get_ref().sync_data()?;
    }
    // Intent-covered publishes need the checked directory sync after
    // both the pack rename and the owner rename: a failure propagates
    // here, before any database commit or intent clear, with the
    // durable intent retained for recovery.
    let checked_publish = intent.is_some();
    let published = if has_children {
        child_pack::publish_rewrite(
            data_dir,
            session_id,
            gen,
            true,
            &pack_tmp,
            &tmp,
            checked_publish,
        )
    } else {
        let _ = fs::remove_file(&pack_tmp);
        child_pack::publish_rewrite(
            data_dir,
            session_id,
            gen,
            false,
            &pack_tmp,
            &tmp,
            checked_publish,
        )
    };
    if let Err(error) = published {
        let _ = fs::remove_file(&pack_tmp);
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    // Test-only crash seam: the rewrite rename + checked namespace
    // sync have landed, but no caller-side database transaction can
    // have run yet. Fires for intent-carrying and plain publishes
    // alike (the scoped splice has its own seam in
    // `commit_splice_discard`); production compiles it to a no-op.
    post_swap_crash_test_hook(session_id);
    // Post-publish stamp captured under the write lock: returned to
    // the caller (the only stamp a certificate may plant for this
    // transition) and, for intent-carrying publishes, also refined
    // into the durable intent.
    let published_stamp = transcript_source_stamp(data_dir, session_id)
        .map(|stamp| stamp.encode())
        .unwrap_or_default();
    if intent.is_some() && !published_stamp.is_empty() {
        let mut payload = intent.clone().expect("checked above");
        payload.post_stamp = published_stamp.clone();
        if let Err(error) = scoped_intent::write_intent(data_dir, session_id, &payload) {
            // The pre-publish durable intent (empty post stamp) still
            // guards recovery by exact id sequences; only the stamp
            // refinement is lost.
            tracing::warn!(%error, "failed to refine scoped-delete intent post stamp");
        }
    }
    layout::invalidate(data_dir, session_id);
    // Every packed frame in the published file was written from its record
    // above, so its aggregate proof is established now — a later scoped
    // splice may reuse it instead of re-reading the retained bodies.
    if has_children {
        use sha2::Digest as _;
        let proven_columns_digest = proven_columns_hasher.finalize().into();
        retained_proof::store_with_digests(
            data_dir,
            session_id,
            &proven_metas,
            proven_columns_digest,
        );
    }
    // The rewritten rows now hold every accepted overlay, so their sidecar
    // entries are obsolete. Pruning only after the swap keeps the ordering
    // safe: if the swap failed, the old transcript and its sidecar are both
    // still intact, and if this cleanup fails the file above is already
    // authoritative, so a stale entry can no longer apply (its base row is no
    // longer `running`).
    if let Some(overlays) = overlays {
        if let Err(error) = snapshots::prune_after_rewrite(data_dir, session_id, &overlays.retain) {
            tracing::warn!(%error, "failed to prune delegation snapshot sidecar after rewrite");
        }
    }
    Ok(Some(published_stamp))
}

/// Swap a fully written temp file over its target, atomically.
///
/// Both platforms replace the target in place: POSIX `rename(2)`, and on
/// Windows `std::fs::rename` is `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`.
/// The Windows arm used to `remove_file` first ("Windows cannot rename over an
/// existing file", D010) — but it can, and between that delete and the rename
/// the live transcript did not exist: a failure there lost the whole history
/// while its replacement sat in the temp file. Without the delete, a failed
/// swap leaves the old transcript untouched and keeps the temp file, so the
/// caller can still recover the newest content by hand.
fn swap_into_place(tmp: &Path, path: &Path) -> Result<()> {
    #[cfg(test)]
    if fail_swap_into_place_for_test(path) {
        anyhow::bail!("injected swap failure for {}", path.display());
    }
    fs::rename(tmp, path).with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}

/// Test-only one-shot swap failure, keyed to a destination file-name
/// fragment so parallel tests never consume another test's injection
/// (the splice commit's destination is the live per-session path,
/// whose file name carries the session id). Arming makes the next matching
/// `swap_into_place` fail before any rename, leaving its source temp
/// exactly where the caller staged it.
#[cfg(test)]
static SWAP_FAILURE_DESTINATIONS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn arm_swap_failure_for_test(destination_name_fragment: &str) {
    SWAP_FAILURE_DESTINATIONS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
        .lock()
        .unwrap()
        .insert(destination_name_fragment.to_string());
}

#[cfg(test)]
fn fail_swap_into_place_for_test(destination: &Path) -> bool {
    let Some(registered) = SWAP_FAILURE_DESTINATIONS.get() else {
        return false;
    };
    let Some(name) = destination
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
    else {
        return false;
    };
    let mut registered = registered.lock().unwrap();
    let Some(fragment) = registered
        .iter()
        .find(|fragment| name.contains(fragment.as_str()))
        .cloned()
    else {
        return false;
    };
    registered.remove(&fragment);
    true
}
/// Test-only one-shot crash after the splice rename has landed (and the
/// directory has been synced) but before `commit_splice_discard` returns
/// to its caller — i.e. after the new transcript file is authoritative
/// and before any caller-side database transaction can run. Arming is
/// keyed by exact session id so parallel tests never consume another
/// test's injection; firing panics, which the test catches as the
/// simulated process death. Production builds compile the hook to a
/// no-op at the same seam.
#[cfg(test)]
static POST_SWAP_CRASH_SESSIONS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn arm_post_swap_crash_for_test(session_id: &str) {
    POST_SWAP_CRASH_SESSIONS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
        .lock()
        .unwrap()
        .insert(session_id.to_string());
}

#[cfg(test)]
pub(crate) fn post_swap_crash_test_hook(session_id: &str) {
    let Some(registered) = POST_SWAP_CRASH_SESSIONS.get() else {
        return;
    };
    let armed = registered.lock().unwrap().remove(session_id);
    if armed {
        panic!("injected post-swap crash for session {session_id}");
    }
}

#[cfg(not(test))]
#[inline]
pub(crate) fn post_swap_crash_test_hook(_session_id: &str) {}

/// Rewrite exactly one message line, copying every other line through
/// verbatim. Returns false when the id is not in the file.
///
/// The file is re-read here instead of being handed in by the caller, so a line
/// appended between the caller's own read and this write survives. That is the
/// difference that matters: a metadata stamp must never cost the transcript its
/// newest messages the way a full `write_transcript` from a stale snapshot does.
///
/// Still O(history), deliberately. Appending the replacement instead — which the
/// reader's last-write-wins dedupe resolves correctly for *content* — moves the
/// message's line to the end of the file, and every window in the read path is
/// expressed in physical line coordinates: `find_message_position` returns the
/// last physical occurrence and `get_session_with_options` centres
/// `messageAround` on it. A search jump to an updated message would then open on
/// the tail of the session instead of its neighbourhood. Making the replace
/// cheap needs the window coordinates to become deduplicated-logical first; that
/// is a read-path change, not a write-path one. It costs 4.5 ms at 1.3 MB,
/// 27.1 ms at 21 MB and about 1.3 s at 1 GB.
///
/// One pass is skipped because it only ever costs work: a replacement identical
/// to the line already stored leaves the file untouched instead of rewriting the
/// whole transcript. That is the shape of a retried metadata stamp, and it turns
/// a 3.9 ms rewrite into a 1.0 ms read at 1.3 MB and a 25 ms one into 19 ms at
/// 21 MB, measured against the always-rewrite splice on the same fixture.
pub fn update_message(data_dir: &Path, session_id: &str, record: &MessageRecord) -> Result<bool> {
    child_pack::refuse_shell(record)?;
    let _guard = child_pack::session_write_lock(data_dir, session_id);
    child_pack::recover_torn_child_ref_tail(data_dir, session_id)?;
    let path = transcript_path(data_dir, session_id)?;
    // First-announcement coordinates are write-once, each half of the
    // (announceOrder, contextAnchor) pair independently: a stored positive
    // value wins over the incoming record even when that record carries a
    // different positive value (a stale replay). A copy missing a half
    // inherits the stored one; the clone is paid only when a half changes.
    let last_line = read_last_line(&path)?;
    let (stored_coord, stored_anchor) = last_line
        .as_deref()
        .and_then(|line| line_stamp_pair(line, &record.id))
        .unwrap_or((None, None));
    let inherited = preserve_stored_stamp(record, stored_coord, stored_anchor);
    let effective = inherited.as_ref().unwrap_or(record);
    let replacement = tagged("message", effective)?;
    // Fast path. A message is decided by the *last* occurrence of its id, so
    // when that occurrence is already the file's last line, appending the
    // replacement is indistinguishable from replacing it in place: same id, same
    // new content, same position at the end of the file. It replaces the
    // whole-file rewrite below, which measured 4.5 ms at 1.3 MB and 27 ms at
    // 21 MB — about 1.3 s at 1 GB by the same arithmetic — and that rewrite, not
    // the device, is what bounds a reply in a session holding hundreds of MB.
    if let Some(last) = last_line.as_ref() {
        if last.as_str() != replacement.as_str() && line_carries(last, &record.id) {
            if child_pack::is_child_record(effective)
                && child_pack::file_schema_at(&path)? == Some(child_pack::PACK_SCHEMA)
            {
                // The replacement is the last row: append its frame to the
                // current generation (synced) and publish the new ref.
                child_pack::append_frame_for_splice(data_dir, session_id, effective)
                    .and_then(|ref_line| append_line(&path, None, ref_line))?;
            } else if child_pack::is_child_record(effective) {
                child_pack::append_child_line(data_dir, session_id, "", effective)?;
            } else {
                append_line(&path, None, replacement)?;
            }
            // This row is the caller's explicit content for its Task call, so
            // any accepted overlay for the same call is now stale.
            snapshots::forget(data_dir, session_id, record)?;
            note_run_row_replaced(data_dir, session_id, effective);
            return Ok(true);
        }
    }
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let schema_v2 = child_pack::file_schema_at(&path)? == Some(child_pack::PACK_SCHEMA);
    let tmp = child_pack::unique_tmp_path(&path.with_extension("jsonl.tmp"));
    let mut rewrote = false;
    let mut carries_target = false;
    {
        let file = child_pack::create_new_file(&tmp)?;
        let mut writer = BufWriter::new(file);
        for line in raw.lines() {
            let trimmed = line.trim();
            let mut stored_pair: (Option<i64>, Option<i64>) = (None, None);
            let is_target = !trimmed.is_empty()
                && serde_json::from_str::<Value>(trimmed).is_ok_and(|value| {
                    let hit = matches!(
                        value.get("type").and_then(Value::as_str),
                        Some("message" | "child_ref")
                    ) && value.get("id").and_then(Value::as_str)
                        == Some(record.id.as_str());
                    if hit {
                        stored_pair = (
                            value
                                .get("announceOrder")
                                .and_then(Value::as_i64)
                                .filter(|coord| *coord > 0),
                            value
                                .get("contextAnchor")
                                .and_then(Value::as_i64)
                                .filter(|coord| *coord > 0),
                        );
                    }
                    hit
                });
            if is_target {
                carries_target = true;
                // Every copy of a retried id carries its own stored stamp
                // pair, not whichever value that copy was written with.
                let merged_record = preserve_stored_stamp(record, stored_pair.0, stored_pair.1);
                let line_replacement: String = match &merged_record {
                    Some(merged) if schema_v2 && child_pack::is_child_record(merged) => {
                        child_pack::append_frame_for_splice(data_dir, session_id, merged)?
                    }
                    Some(merged) => tagged("message", merged)?,
                    None if schema_v2 && child_pack::is_child_record(record) => {
                        child_pack::append_frame_for_splice(data_dir, session_id, record)?
                    }
                    None => replacement.clone(),
                };
                if line != line_replacement {
                    // A retried append can leave the same id on two lines; keep-last
                    // dedupe means every copy has to carry the new metadata.
                    writer.write_all(line_replacement.as_bytes())?;
                    rewrote = true;
                } else {
                    writer.write_all(line.as_bytes())?;
                }
            } else {
                writer.write_all(line.as_bytes())?;
            }
            writer.write_all(b"\n")?;
        }
        writer.flush()?;
        if !rewrote {
            // Nothing to swap in: the id is absent, or every copy already
            // carries exactly this metadata. Leave the live transcript alone.
            drop(writer);
            let _ = fs::remove_file(&tmp);
            return Ok(carries_target);
        }
        writer.get_ref().sync_data()?;
    }
    swap_into_place(&tmp, &path)?;
    layout::invalidate(data_dir, session_id);
    // Same rule as the append fast path: the row just written is the authority
    // for its Task call, so its accepted overlay is discarded.
    snapshots::forget(data_dir, session_id, record)?;
    note_run_row_replaced(data_dir, session_id, record);
    Ok(true)
}
/// Exact metadata stamp of one session transcript source: the owner file,
/// every pack generation present, and the snapshot sidecar. Two stamps
/// are equal only when every component file has the same identity,
/// length and modification time, so any append, splice, repack, or
/// sidecar settlement between capture and commit moves the stamp. This
/// is the off-lock coherence fence for splice preparation: stronger than
/// a generation number, which cannot see in-place frame appends to the
/// current generation or a second generation referenced by older refs.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TranscriptSourceStamp {
    owner: (u64, std::time::SystemTime, layout::FileIdentity),
    packs: Vec<(u64, u64, std::time::SystemTime, layout::FileIdentity)>,
    sidecar: Option<(u64, std::time::SystemTime, layout::FileIdentity)>,
}

fn stamp_one(path: &Path) -> Option<(u64, std::time::SystemTime, layout::FileIdentity)> {
    let metadata = fs::metadata(path).ok()?;
    let identity = layout::file_identity(path, &metadata);
    if !identity.is_available() {
        return None;
    }
    Some((metadata.len(), metadata.modified().ok()?, identity))
}

/// Capture the exact source stamp of a session. `None` when the owner is
/// missing or any component lacks a usable file identity — callers treat
/// that as ineligible and take the ordinary path.
pub(crate) fn transcript_source_stamp(
    data_dir: &Path,
    session_id: &str,
) -> Option<TranscriptSourceStamp> {
    let owner_path = transcript_path(data_dir, session_id).ok()?;
    let owner = stamp_one(&owner_path)?;
    let mut packs = Vec::new();
    for gen in child_pack::list_gens(data_dir, session_id) {
        let path = child_pack::pack_path(data_dir, session_id, gen).ok()?;
        let (len, modified, identity) = stamp_one(&path)?;
        packs.push((gen, len, modified, identity));
    }
    let sidecar = snapshots::snapshot_path(data_dir, session_id)
        .ok()
        .and_then(|path| {
            if path.exists() {
                stamp_one(&path)
            } else {
                None
            }
        });
    // A sidecar that exists but cannot be stamped must not silently
    // become "no sidecar": refuse the stamp outright.
    if let Ok(path) = snapshots::snapshot_path(data_dir, session_id) {
        if path.exists() && sidecar.is_none() {
            return None;
        }
    }
    Some(TranscriptSourceStamp {
        owner,
        packs,
        sidecar,
    })
}

/// Whether the live source still carries exactly `stamp`.
pub(crate) fn transcript_source_stamp_matches(
    data_dir: &Path,
    session_id: &str,
    stamp: &TranscriptSourceStamp,
) -> bool {
    transcript_source_stamp(data_dir, session_id).as_ref() == Some(stamp)
}

fn encode_stamp_component(
    out: &mut String,
    kind: &str,
    len: u64,
    modified: std::time::SystemTime,
    identity: &layout::FileIdentity,
) {
    let (secs, nanos) = match modified.duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => (duration.as_secs(), duration.subsec_nanos()),
        Err(_) => (0, 0),
    };
    match identity {
        layout::FileIdentity::Available {
            platform,
            volume_id,
            file_id,
        } => {
            out.push_str(&format!(
                "{kind}:{len}:{secs}.{nanos}:{platform}:{:x}:{};",
                volume_id,
                hex::encode(file_id)
            ));
        }
        layout::FileIdentity::Unavailable => {
            out.push_str(&format!("{kind}:{len}:{secs}.{nanos}:unavailable;"));
        }
    }
}

impl TranscriptSourceStamp {
    /// Canonical string encoding of the full stamp (owner, every pack
    /// generation in capture order, snapshot sidecar), for the durable
    /// scoped-delete intent and the connection-local certificate.
    /// Equality of encodings is equality of stamps.
    pub(crate) fn encode(&self) -> String {
        let mut out = String::new();
        encode_stamp_component(&mut out, "owner", self.owner.0, self.owner.1, &self.owner.2);
        for (gen, len, modified, identity) in &self.packs {
            encode_stamp_component(&mut out, &format!("pack{gen}"), *len, *modified, identity);
        }
        match &self.sidecar {
            Some((len, modified, identity)) => {
                encode_stamp_component(&mut out, "sidecar", *len, *modified, identity)
            }
            None => out.push_str("sidecar:none;"),
        }
        out
    }
}

#[cfg(test)]
struct SplicePrepGate {
    entered: std::sync::mpsc::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
}

#[cfg(test)]
static SPLICE_PREP_GATE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, SplicePrepGate>>,
> = std::sync::OnceLock::new();

/// Test-only deterministic pause inside splice preparation, keyed to one
/// session so parallel tests never consume another test's release. The
/// preparation it pauses may run on a blocking-pool thread off-lock, so
/// the gate is process-global rather than thread-local.
#[cfg(test)]
pub(crate) fn arm_splice_prep_gate(
    session_id: &str,
    entered: std::sync::mpsc::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
) {
    let gate =
        SPLICE_PREP_GATE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    gate.lock()
        .unwrap()
        .insert(session_id.to_string(), SplicePrepGate { entered, release });
}

#[cfg(test)]
pub(crate) fn splice_prep_test_hook(session_id: &str) {
    let Some(gate) = SPLICE_PREP_GATE.get() else {
        return;
    };
    let taken = gate.lock().unwrap().remove(session_id);
    if let Some(gate) = taken {
        let _ = gate.entered.send(());
        let _ = gate.release.recv();
    }
}

/// Test-only deterministic pause between a sourced checkpoint's proof
/// verification and its append (same gate registry as the splice hook,
/// taken once per session). Production appends run proof+append under
/// the session write lock, so an off-lock delete publish cannot land
/// in this window; the gate lets a test prove that interleave.
#[cfg(test)]
pub(crate) fn append_compaction_test_hook(session_id: &str) {
    splice_prep_test_hook(session_id);
}

#[cfg(not(test))]
#[inline]
pub(crate) fn append_compaction_test_hook(_session_id: &str) {}

#[cfg(not(test))]
pub(crate) fn splice_prep_test_hook(_session_id: &str) {}

/// How a prepared splice treats an accepted overlay over a retained
/// Task row. Pure-discard preservation is approved only for the
/// explicit scoped turn/after deletions; every other caller (tail
/// deletion) keeps the pre-existing fold behavior, so a changed
/// retained overlay falls back to the full rewrite there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SpliceOverlayPolicy {
    /// Scoped turn/after: copy the retained launch verbatim and keep
    /// its sidecar entry as the sole settlement authority.
    Preserve,
    /// Tail (and any legacy caller): a changed retained overlay is not
    /// preservable here — preparation falls back (`Ok(None)`) so the
    /// full rewrite folds and prunes exactly as before.
    Fold,
}

/// Owned proof of one prepared splice: the exact source stamp the
/// preparation validated, the physical id sequence it saw, the discarded
/// ids in physical order, and the staged replacement owner file (retained
/// lines only, synced, not yet renamed). Dropping the proof removes the
/// staged file; committing renames it over the owner.
pub(crate) struct SpliceProof {
    pub(crate) stamp: TranscriptSourceStamp,
    pub(crate) discarded_ids: Vec<String>,
    pub(crate) physical_ids: Vec<String>,
    /// Projected index columns of every retained packed frame, keyed by
    /// id — proven during preparation from the same single frame read
    /// that hash/shape-verified it, so commit can refuse on DB column
    /// drift exactly as the full reseat path would repair it. Populated
    /// only when preparation folded no reusable digests (tail/revision
    /// and legacy preparations, an over-bound retained set, or an
    /// empty one): an eligible strict pass folds `retained_digests`
    /// in the same verification and leaves this map empty, so a cold
    /// scoped delete does not keep every retained frame's projected
    /// text resident beside the digest that replaces it.
    pub(crate) retained_columns: std::collections::HashMap<String, child_pack::IndexColumns>,
    /// Aggregate proof over the retained packed refs, when preparation
    /// reused a previously established proof instead of re-reading the
    /// retained frames. Commit revalidates it against the stored index
    /// columns before the rename (see `sessions::survivor_inline_and_proof_match`).
    pub(crate) retained_proof: Option<retained_proof::RetainedProof>,
    /// Both aggregate digests over the retained packed set, folded during
    /// preparation's single pass (proof-hit digests, or the strict loop's
    /// incremental fold) — commit re-registers these directly instead of
    /// re-hashing every retained column under the write lock, and an
    /// eligible strict miss's caller revalidates the stored rows
    /// against these same-pass, frame-derived digests instead of the
    /// retained columns map. `None` when the retained set is empty,
    /// outside the evidence bound, or outside the explicit scoped
    /// turn/after paths (nothing to plant; the strict columns still
    /// ride `retained_columns`).
    pub(crate) retained_digests: Option<retained_proof::RetainedProof>,
    /// Retained packed-ref metas in physical order, for the proof
    /// revalidation at commit.
    pub(crate) retained_metas: Vec<child_pack::ChildRefMeta>,
    /// Whether this splice may re-register the retained proof under the
    /// post-rename key at commit. Only the explicit scoped turn/after
    /// preparations set this (they revalidate the stored index columns
    /// against the proof or the strict columns before committing); tail
    /// and legacy splices never re-register.
    pub(crate) allow_reregister: bool,
    /// Durable scoped-delete intent payload the committing caller
    /// attaches for a scoped deletion; `None` publishes legacy-style
    /// with no crash-gap coverage.
    pub(crate) intent: Option<scoped_intent::Payload>,
    staged_tmp: PathBuf,
}

impl Drop for SpliceProof {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.staged_tmp);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SpliceOutcome {
    /// The rename landed under the session write lock. `post_stamp`
    /// is the exact post-rename source stamp predicted under that
    /// lock (staged owner + proof packs/sidecar) — the only stamp a
    /// later certificate plant may use, never a resample taken after
    /// the lock was released.
    Applied { post_stamp: String },
    /// The source moved (or a component vanished) between preparation
    /// and commit; nothing was renamed and the caller retries or falls
    /// back to the full validating path.
    Stale,
}

/// Read only the compaction lines a layout indexes, in file order,
/// skipping malformed lines exactly as the sequential reader does.
pub(crate) fn read_compactions_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
) -> Result<Vec<CompactionRecord>> {
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = LayoutLineReader::new(file);
    let mut line = String::new();
    let mut out = Vec::with_capacity(layout.compaction_offsets.len());
    for offset in &layout.compaction_offsets {
        reader
            .read_at(*offset, "compaction", &mut line)
            .with_context(|| format!("read indexed transcript line in {}", path.display()))?;
        match serde_json::from_str::<CompactionRecord>(line.trim()) {
            Ok(record) => out.push(record),
            Err(error) => {
                tracing::warn!(%error, "skipping invalid compaction line");
            }
        }
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// Whether accepted snapshot `effective` over launch row `original` stays
/// inside the producer shape `snapshots::accept` writes: every field
/// except the first changed tool-call block's `result`/`text` is identical,
/// so light projections, index columns, and announcement/anchor stamps are
/// unmoved. The pure-discard splice proves this shape wherever the overlay
/// changes a Task row (the retained launch and its entry stay untouched,
/// so the effective row the caller's guards judged must be this shape);
/// anything else falls back to the full rewrite.
fn snapshot_fold_safe(original: &MessageRecord, effective: &MessageRecord) -> bool {
    if original.id != effective.id
        || original.role != effective.role
        || original.tool_name != effective.tool_name
        || original.is_error != effective.is_error
        || original.meta != effective.meta
        || original.created_at != effective.created_at
        || original.announce_order != effective.announce_order
        || original.context_anchor != effective.context_anchor
        || child_pack::refuse_shell(effective).is_err()
        || child_pack::is_child_record(original) != child_pack::is_child_record(effective)
    {
        return false;
    }
    let (Some(original_blocks), Some(effective_blocks)) =
        (original.blocks.as_array(), effective.blocks.as_array())
    else {
        return original.blocks == effective.blocks;
    };
    if original_blocks.len() != effective_blocks.len() {
        return false;
    }
    let mut folded_block_seen = false;
    for (before, after) in original_blocks.iter().zip(effective_blocks) {
        if before == after {
            continue;
        }
        if folded_block_seen {
            return false;
        }
        let (Some(before), Some(after)) = (before.as_object(), after.as_object()) else {
            return false;
        };
        // The producer may gain `result`/`text` on a block that had none
        // (`accept` writes `block["text"] = next["text"]`, inserting null
        // when the launch block carried no text); any other gained or
        // missing key is outside the producer shape.
        if before.keys().any(|key| !after.contains_key(key))
            || after
                .keys()
                .any(|key| !before.contains_key(key) && key != "result" && key != "text")
        {
            return false;
        }
        if before
            .iter()
            .any(|(key, value)| key != "result" && key != "text" && after.get(key) != Some(value))
        {
            return false;
        }
        folded_block_seen = true;
    }
    true
}

/// Prepare a retained-lines splice discarding exactly `discarded_ids`,
/// without deserializing any retained packed child.
///
/// Returns `Ok(None)` for every case the splice cannot prove — the
/// caller then runs the existing full validating materialize/repack,
/// which is the semantic oracle and fails closed on exactly the inputs
/// this preparation refuses. Eligibility, all proven against the live
/// file under its layout stamp:
///
/// * the layout describes the whole file (no torn/unaccounted tail);
/// * physical message ids are unique and the discarded ids form one
///   contiguous physical range containing no `child_ref` rows;
/// * every retained inline row decodes as a record shape and every
///   retained packed frame hash+shape-verifies (see
///   `child_pack::PackReader::verify_retained_frame_with_columns`), or an
///   aggregate retained proof established by an independent complete
///   verification of the same ordered packed refs still matches the
///   current source and refs (see [`retained_proof`]); the proof path
///   reads no retained frame body and the caller revalidates the stored
///   index columns against it before committing;
/// * referenced pack intervals tile every generation on disk exactly
///   (no orphan/superseded bytes), so retaining the generations leaks
///   nothing and drops nothing live;
/// * no surviving compaction anchors into the discarded range, none
///   with a source proof anchors after it (its prefix digest would
///   move), and restamping the retained chain reproduces every filed
///   coordinate byte-for-byte, so the verbatim compaction lines equal
///   what the rewrite funnel would write; a checkpoint whose anchor
///   has not been streamed before its line (forward or dangling)
///   cannot be proven either way in one pass and falls back;
/// * an accepted snapshot overlay over a Task row is producer-shaped
///   (see `snapshot_fold_safe`) wherever it changes the row, and the
///   rewrite plan's replacement for a retained row equals the live
///   overlay (a plan that would fold a different row, or a differing
///   stale snapshot over a settled row, falls back exactly as before).
///   Under [`SpliceOverlayPolicy::Preserve`] (explicit scoped
///   turn/after only) the splice is a pure discard: retained launches
///   and every sidecar entry keep their exact bytes and the overlay
///   stays the settlement authority. Under
///   [`SpliceOverlayPolicy::Fold`] (tail) preparation falls back on
///   the whole relevant sidecar+Task path (past the empty-sidecar,
///   no-Task, and overlay-irrelevant shortcuts), preserving the
///   pre-existing fold-and-prune-on-rewrite behavior exactly —
///   including pruning unchanged decided keys.
///   overlay likewise falls back to the full rewrite, which folds and
///   prunes as before.
///
/// The staged owner temp is written and synced here; the caller commits
/// it with [`commit_splice_discard`] only after re-running its own
/// database guards and rechecking [`SpliceProof::stamp`].
pub(crate) fn prepare_splice_discard(
    data_dir: &Path,
    session_id: &str,
    discarded_ids: &std::collections::HashSet<String>,
    allow_retained_proof: bool,
    overlay_policy: SpliceOverlayPolicy,
) -> Result<Option<SpliceProof>> {
    use std::collections::{HashMap, HashSet};

    let path = transcript_path(data_dir, session_id)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(None),
    };
    if metadata.len() == 0 {
        return Ok(None);
    }
    let layout = layout::session_layout(data_dir, session_id)?;
    if layout.file_len != metadata.len()
        || layout.identity != layout::file_identity(&path, &metadata)
    {
        return Ok(None);
    }
    // The stamp is captured before streaming: the proof must describe
    // exactly the file that was read and staged. A source that moves
    // mid-preparation (its stamp no longer matches at the end) yields
    // no proof — never a proof stamped with post-move state.
    let Some(expected_stamp) = transcript_source_stamp(data_dir, session_id) else {
        return Ok(None);
    };
    // Message offset -> physical index, compaction offsets set.
    let mut message_index_at: HashMap<u64, usize> = HashMap::new();
    for (index, offset) in layout.message_offsets.iter().enumerate() {
        message_index_at.insert(*offset, index);
    }
    let compaction_at: HashSet<u64> = layout.compaction_offsets.iter().copied().collect();

    let mut physical_ids: Vec<String> = Vec::with_capacity(layout.message_offsets.len());
    // Id -> physical index for rows streamed so far; doubles as the
    // duplicate-id set. Compaction retirement during staging
    // consults only this already-read prefix (see the staging loop).
    let mut seen_index: HashMap<String, usize> = HashMap::new();
    let mut retained_metas: Vec<child_pack::ChildRefMeta> = Vec::new();
    let mut discarded_physical: Vec<usize> = Vec::new();
    let mut compactions: Vec<CompactionRecord> = Vec::new();
    // Retirement is decided during the staging pass below, from the
    // streamed prefix only; records it retires are never written to
    // the staged owner, and every later record is retired with them.
    let mut retired_compactions: HashSet<String> = HashSet::new();
    let mut coverage_poisoned = false;
    let task_indices: HashSet<usize> = layout
        .task_calls()
        .iter()
        .map(|task| task.message_index)
        .collect();

    // Pure discard (scoped turn/after only, `SpliceOverlayPolicy::Preserve`):
    // a retained inline running launch is copied verbatim and its
    // exact-pair sidecar entry stays the sole authority for its
    // settlement — the splice neither folds the overlay into the staged
    // owner nor prunes the entry, so the sidecar keeps its exact bytes
    // and identity. (Folding here duplicated every live report into the
    // owner and charged a full sidecar rewrite to prune the redundant
    // copy on every ordinary delete.) The splice still proves the
    // overlay is producer-shaped (`snapshot_fold_safe`) wherever it
    // changes a Task row and that the rewrite plan agrees with the live
    // overlay: retained fields feed the caller's light plan and guards,
    // and a changed packed retained row stays ineligible — either way
    // the caller falls back to the full rewrite, which folds and prunes
    // exactly as before. Tail callers pass `SpliceOverlayPolicy::Fold`,
    // under which any changed retained overlay falls back here. The
    // source stamp rechecked at the end of preparation (and again at
    // commit) covers the sidecar moving under this read. A discarded
    // launch's entry is retained by construction, as before: no sidecar
    // write happens at all.
    let sidecar_nonempty = snapshots::snapshot_path(data_dir, session_id)
        .map(|p| fs::metadata(&p).map(|m| m.len() > 0).unwrap_or(false))
        .unwrap_or(false);
    // Overlay-irrelevant Task shortcut: when accepted-sidecar key evidence
    // proves no Task row's (callId, delegationId) pair is overlayable, the
    // full Task-row read + overlay + rewrite plan below cannot change any
    // row, so it is skipped entirely. The sidecar is covered by the source
    // stamp rechecked at the end of preparation and again at commit, so a
    // sidecar that moves under this scan yields no proof, never a stale one.
    // Packed Task rows never take this shortcut: their (callId,
    // delegationId) pair is derived from the same owner ref the layout
    // indexes, so ref+layout agreement cannot prove the frame body is
    // not overlayable — same-length tampering would move both together.
    // A packed Task row always goes through the Task read + overlay
    // below, which resolves its frame. Only inline Task rows (whose
    // identity rides the very line the splice copies verbatim) may be
    // proven overlay-irrelevant from layout pairs + cache absence.
    let overlay_irrelevant = if sidecar_nonempty
        && !task_indices.is_empty()
        && task_indices
            .iter()
            .all(|index| layout.child_ref(*index).is_none())
    {
        retained_proof::task_indices_without_accepted_overlay(data_dir, session_id, &layout)
            .is_some_and(|irrelevant| {
                irrelevant.len() == task_indices.len()
                    && task_indices.iter().all(|index| irrelevant.contains(index))
            })
    } else {
        false
    };
    if sidecar_nonempty && !task_indices.is_empty() && !overlay_irrelevant {
        // `Fold` (tail) preserves the pre-existing splice semantics
        // wholesale: the old splice planned over the retained rows and
        // pruned every key the plan decided — including unchanged rows
        // already snapshot-equivalent to their entry, which a
        // changed-only check would leave as stale authority. This
        // commit path never prunes, so on the relevant sidecar+Task
        // path (past the empty-sidecar, no-Task, and overlay-irrelevant
        // shortcuts above) `Fold` always falls back to the full
        // rewrite, which folds and prunes exactly as before.
        // `Preserve` (scoped turn/after) keeps its fast path below.
        if overlay_policy == SpliceOverlayPolicy::Fold {
            return Ok(None);
        }
        let mut indices: Vec<usize> = task_indices.iter().copied().collect();
        indices.sort_unstable();
        let read =
            match read_transcript_indices_with_layout(data_dir, session_id, &layout, &indices, &[])
            {
                Ok(read) => read,
                Err(_) => return Ok(None),
            };
        if read.messages.len() != indices.len() {
            return Ok(None);
        }
        let mut effective = read.messages.clone();
        if snapshots::overlay(data_dir, session_id, &mut effective).is_err() {
            return Ok(None);
        }
        // Restored plan gate: the rewrite plan over the retained Task
        // rows must agree with the live overlay row-for-row (its
        // replacement, when it has one, equals the overlaid row). The
        // plan is consulted for validation only here — eligible pure
        // discards neither fold its replacements into the staged owner
        // nor prune against its retain set. Any divergence or plan
        // error falls back exactly as before.
        let retained_records: Vec<MessageRecord> = read
            .messages
            .iter()
            .filter(|record| !discarded_ids.contains(&record.id))
            .cloned()
            .collect();
        let plan = match snapshots::plan_rewrite(data_dir, session_id, &retained_records) {
            Ok(plan) => plan,
            Err(_) => return Ok(None),
        };
        let mut retained_pos = 0usize;
        for (position, &index) in indices.iter().enumerate() {
            let original = &read.messages[position];
            let folded = &effective[position];
            let changed = serde_json::to_value(folded).ok() != serde_json::to_value(original).ok();
            let discarded = discarded_ids.contains(&original.id);
            if discarded {
                if changed && !snapshot_fold_safe(original, folded) {
                    return Ok(None);
                }
                continue;
            }
            let plan_replacement = plan
                .as_ref()
                .and_then(|plan| plan.replacements.get(&retained_pos));
            retained_pos += 1;
            let plan_matches_overlay = match plan_replacement {
                Some(replacement) => {
                    serde_json::to_value(replacement).ok() == serde_json::to_value(folded).ok()
                }
                None => false,
            };
            if changed {
                // No `Fold` disjunct here: `Fold` callers already
                // returned `Ok(None)` at the gate above, so this loop
                // only ever runs under `Preserve`. A changed retained
                // overlay is preserved only when it is inline,
                // producer-shaped, and exactly the row the rewrite
                // plan would fold.
                if layout.child_ref(index).is_some()
                    || !plan_matches_overlay
                    || !snapshot_fold_safe(original, folded)
                {
                    return Ok(None);
                }
            } else if plan_replacement.is_some() {
                // The rewrite plan would fold a snapshot the live
                // overlay does not apply (a stale entry over a settled
                // row): not a shape this splice reproduces. The
                // stale-snapshot check below covers the same shape
                // when no plan replacement exists.
                if !plan_matches_overlay {
                    return Ok(None);
                }
            }
            if !changed
                && snapshots::stale_snapshot_over_settled(data_dir, session_id, original)
                    .unwrap_or(true)
            {
                return Ok(None);
            }
        }
    }

    let file = File::open(&path)?;
    let mut reader = BufReader::new(file);
    let tmp = child_pack::unique_tmp_path(&path.with_extension("jsonl.tmp"));
    let stage = (|| -> Result<()> {
        let mut writer = BufWriter::new(child_pack::create_new_file(&tmp)?);
        let mut line = String::new();
        let mut offset: u64 = 0;
        let mut header_done = false;
        loop {
            line.clear();
            let read = reader.read_line(&mut line)?;
            if read == 0 {
                break;
            }
            if !line.ends_with('\n') {
                anyhow::bail!("torn final line");
            }
            let trimmed = line.trim_end();
            if !header_done {
                header_done = true;
                // The header is the only non-indexed line a splice copies.
                if sniff_line_kind(trimmed) != Some("session") {
                    anyhow::bail!("missing session header");
                }
                writer.write_all(line.as_bytes())?;
            } else if let Some(&index) = message_index_at.get(&offset) {
                let discarded = {
                    // Identity first: refs parse through the owner parser,
                    // inline rows through the retained shape gate.
                    let (id, packed) = if let Some(meta) = layout.child_ref(index) {
                        let reference = child_pack::parse_ref_line(trimmed)
                            .context("decode child_ref during splice preparation")?;
                        if reference.meta_index() != *meta {
                            anyhow::bail!("layout/ref mismatch");
                        }
                        (reference.id.clone(), true)
                    } else if sniff_line_kind(trimmed) == Some("message") {
                        (child_pack::validate_retained_shape(trimmed)?, false)
                    } else {
                        anyhow::bail!("unindexed message line kind");
                    };
                    if seen_index.contains_key(&id) {
                        anyhow::bail!("duplicate physical id");
                    }
                    seen_index.insert(id.clone(), physical_ids.len());
                    physical_ids.push(id.clone());
                    let discarded = discarded_ids.contains(&id);
                    if discarded {
                        if packed {
                            anyhow::bail!("discarded packed child");
                        }
                        discarded_physical.push(index);
                    } else {
                        if packed {
                            match layout.child_ref(index) {
                                Some(meta) => retained_metas.push(meta.clone()),
                                None => anyhow::bail!("layout/ref mismatch"),
                            }
                        }
                    }
                    discarded
                };
                if !discarded {
                    writer.write_all(line.as_bytes())?;
                }
            } else if compaction_at.contains(&offset) {
                let record: CompactionRecord = serde_json::from_str(trimmed)
                    .context("decode compaction during splice preparation")?;
                // One-pass retirement, decided from the streamed
                // prefix: an anchor naming a discarded id retires the
                // record outright (`discarded_ids` is known upfront,
                // before or after its range); otherwise coverage and
                // the sourced-after-discard check need only anchor
                // positions already streamed — a checkpoint filed
                // before the discard range has every streamed anchor
                // before it by file order, and no native field proves
                // a later payload start, so coverage reaching the
                // range retires the record (the rewrite path applies
                // the identical rule). An anchor not yet streamed may
                // sit later in the file (forward legacy) or not exist
                // (dangling): this pass cannot prove either, so it
                // bails to the full-rewrite fallback instead of
                // guessing. The first retired record poisons every
                // later one (each embeds the active tail).
                let anchors: [Option<&str>; 4] = [
                    Some(record.through_message_id.as_str()),
                    record.first_kept_message_id.as_deref(),
                    record.logical_through_message_id.as_deref(),
                    record
                        .source
                        .as_ref()
                        .map(|source| source.through_message_id.as_str()),
                ];
                let mut retire = coverage_poisoned;
                if !retire
                    && anchors
                        .iter()
                        .flatten()
                        .any(|id| discarded_ids.contains(*id))
                {
                    retire = true;
                }
                if !retire {
                    let first_discarded = discarded_physical.first().copied();
                    let mut coverage_end: Option<usize> = None;
                    for anchor in anchors.iter().flatten() {
                        let Some(&anchor_index) = seen_index.get(*anchor) else {
                            anyhow::bail!(
                                "compaction anchor not yet streamed during splice preparation"
                            );
                        };
                        coverage_end =
                            Some(coverage_end.map_or(anchor_index, |end| end.max(anchor_index)));
                    }
                    retire = coverage_end
                        .is_some_and(|end| first_discarded.is_some_and(|first| end >= first))
                        || (record.source.is_some()
                            && seen_index
                                .get(record.through_message_id.as_str())
                                .is_some_and(|&anchor_physical| {
                                    first_discarded.is_some_and(|first| anchor_physical > first)
                                }));
                }
                if retire {
                    coverage_poisoned = true;
                    retired_compactions.insert(record.id.clone());
                } else {
                    writer.write_all(line.as_bytes())?;
                }
                compactions.push(record);
            } else {
                anyhow::bail!("unaccounted transcript line");
            }
            offset += read as u64;
            if line.capacity() > 1024 * 1024 {
                line = String::new();
            }
        }
        if !header_done || offset != layout.file_len {
            anyhow::bail!("layout does not describe the whole file");
        }
        writer.flush()?;
        writer.get_ref().sync_data()?;
        Ok(())
    })();
    if stage.is_err() {
        let _ = fs::remove_file(&tmp);
        return Ok(None);
    }
    if discarded_physical.is_empty()
        || discarded_physical.len() != discarded_ids.len()
        || discarded_physical.windows(2).any(|w| w[1] != w[0] + 1)
    {
        let _ = fs::remove_file(&tmp);
        return Ok(None);
    }
    // Exact pack coverage: no orphan or superseded frame bytes survive.
    if !child_pack::pack_coverage_exact(data_dir, session_id, &retained_metas) {
        let _ = fs::remove_file(&tmp);
        return Ok(None);
    }
    // Retained frames: hash + strict shape + id, zero record deserializes —
    // unless an aggregate proof established by an independent complete
    // verification (a publishing rewrite, or an earlier strict splice
    // preparation) still matches the current source stamp and the current
    // ordered packed refs. The proof path reads no frame body; its
    // columns are revalidated against the stored index rows at commit,
    // and any doubt here simply falls through to the strict loop.
    let mut retained_columns: HashMap<String, child_pack::IndexColumns> = HashMap::new();
    let mut retained_proof_hit: Option<retained_proof::RetainedProof> = None;
    // Only the explicit scoped turn/after paths may reuse the aggregate
    // proof: they alone revalidate the stored index columns against it
    // before committing. Tail and legacy splices always take the strict
    // per-frame verification, exactly as before the proof existed.
    if allow_retained_proof && !retained_metas.is_empty() {
        if let Some(proof) = retained_proof::lookup(data_dir, session_id, &retained_metas) {
            splice_prep_test_hook(session_id);
            retained_proof_hit = Some(proof);
        }
    }
    let mut verify_key: Option<retained_proof::ProofKey> = None;
    // Fold both aggregate digests during the strict pass itself when
    // this preparation may plant (explicit scoped turn/after, within
    // the evidence bound): each frame's verified columns are hashed
    // once, here, instead of again from the retained map at plant /
    // commit time. When folding, the verified columns are consumed by
    // the fold and dropped per frame — never inserted into
    // `retained_columns` — because the caller revalidates the stored
    // rows against these same-pass digests; retaining the full map
    // beside them kept every retained frame's projected text resident
    // for no remaining consumer. Every non-folding preparation
    // (tail/revision/legacy, over-bound, empty) collects the map
    // exactly as before.
    let fold_digests = allow_retained_proof
        && !retained_metas.is_empty()
        && retained_proof::within_evidence_bound(&retained_metas);
    let mut strict_packed_hasher = retained_proof::packed_refs_digest_hasher();
    let mut strict_columns_hasher = retained_proof::columns_digest_hasher();
    if retained_proof_hit.is_none() {
        // Captured BEFORE the strict verification this key will vouch
        // for. The proof is planted only after the end-of-preparation
        // stamp recheck below still matches, and only under this key.
        // Only an explicit scoped turn/after preparation may plant:
        // tail and revision preparations never plant provenance.
        if allow_retained_proof {
            verify_key = retained_proof::capture_key(data_dir, session_id);
        }
        let mut pack_reader = child_pack::PackReader::new(data_dir, session_id);
        for meta in &retained_metas {
            match pack_reader.verify_retained_frame_with_columns(meta, &meta.id) {
                Ok(columns) => {
                    if fold_digests {
                        retained_proof::update_packed_ref_digest(&mut strict_packed_hasher, meta);
                        retained_proof::update_columns_digest(
                            &mut strict_columns_hasher,
                            &meta.id,
                            &columns,
                        );
                        // `columns` drops here, per frame: the fold is
                        // the retained evidence (see `fold_digests`).
                    } else {
                        retained_columns.insert(meta.id.clone(), columns);
                    }
                }
                Err(_) => {
                    let _ = fs::remove_file(&tmp);
                    return Ok(None);
                }
            }
            splice_prep_test_hook(session_id);
        }
        // Establishing the aggregate proof is deferred to after the
        // end-of-preparation stamp recheck below: a source that moved
        // during this strict pass must never be planted under a fresh key.
    }
    // Restamp facts for the surviving checkpoints, against the
    // discarded range known complete now.
    let first_index_of: HashMap<&str, usize> = physical_ids
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect();
    let retained_announce: Vec<i64> = layout
        .message_announce
        .iter()
        .enumerate()
        .filter(|(i, _)| !discarded_ids.contains(&physical_ids[*i]))
        .map(|(_, v)| *v)
        .collect();
    let retained_coords = layout::effective_coords_of(&retained_announce);
    // Retained position (in retained order) of each retained physical row.
    let retained_position_of: HashMap<usize, usize> = physical_ids
        .iter()
        .enumerate()
        .filter(|(i, _)| !discarded_ids.contains(&physical_ids[*i]))
        .zip(0usize..)
        .map(|((i, _), pos)| (i, pos))
        .collect();
    let stamp_of = |anchor_id: &str| -> Option<(i64, CanonicalPosition)> {
        let &physical = first_index_of.get(anchor_id)?;
        let &pos = retained_position_of.get(&physical)?;
        let announce = layout.message_announce[physical];
        let anchor = layout.message_anchor[physical];
        Some((
            retained_coords[pos],
            canonical_position_of(
                (announce > 0).then_some(announce),
                (anchor > 0).then_some(anchor),
                retained_coords[pos],
            ),
        ))
    };
    // Exact restamp identity for every surviving checkpoint: the
    // rewrite funnel reproduces exactly the filed coordinates, so
    // copying the surviving lines verbatim during staging (above) is
    // exact. Retirement itself was already decided during staging —
    // the first record that names a discarded row or whose coverage
    // reaches the discard poisons itself and every later record —
    // so retired records skip this check exactly as they skipped
    // the staged write.
    for record in &compactions {
        if retired_compactions.contains(&record.id) {
            continue;
        }
        let expected_through =
            stamp_of(&record.through_message_id).map(|(c, p)| (Some(c), Some(p)));
        let filed_through = (record.through_coord, record.through_position);
        let expected_logical = record
            .logical_through_message_id
            .as_deref()
            .and_then(stamp_of)
            .map(|(c, p)| (Some(c), Some(p)));
        let filed_logical = (
            record.logical_through_coord,
            record.logical_through_position,
        );
        let want_through = expected_through.unwrap_or((None, None));
        let want_logical = expected_logical.unwrap_or((None, None));
        if filed_through != want_through || filed_logical != want_logical {
            let _ = fs::remove_file(&tmp);
            return Ok(None);
        }
    }
    if transcript_source_stamp(data_dir, session_id).as_ref() != Some(&expected_stamp) {
        let _ = fs::remove_file(&tmp);
        return Ok(None);
    }
    // The source still matches the stamp captured before every read in
    // this preparation, and the strict pass above verified the retained
    // frames under the key captured before it ran. Plant the aggregate
    // proof in memory now — and only now, only under that captured key
    // (the store re-captures and refuses on any inequality or failure).
    // This preparation holds no lock and its commit may still refuse,
    // so durable publication is deferred: `commit_splice_discard`
    // publishes the sidecar only after its locked rename succeeds.
    // `verify_key` is `Some` only on the explicit scoped
    // turn/after path; tail and revision preparations plant nothing.
    use sha2::Digest as _;
    let strict_digests = if fold_digests && retained_proof_hit.is_none() {
        Some(retained_proof::RetainedProof {
            packed_digest: strict_packed_hasher.finalize().into(),
            columns_digest: strict_columns_hasher.finalize().into(),
        })
    } else {
        None
    };
    if let (Some(captured), Some(digests)) = (&verify_key, &strict_digests) {
        retained_proof::store_digest_with_captured_key(
            data_dir,
            session_id,
            &retained_metas,
            digests.packed_digest,
            digests.columns_digest,
            captured,
            false,
        );
    }
    let stamp = expected_stamp;
    let discarded_in_order: Vec<String> = discarded_physical
        .iter()
        .map(|&i| physical_ids[i].clone())
        .collect();
    Ok(Some(SpliceProof {
        stamp,
        discarded_ids: discarded_in_order,
        physical_ids,
        retained_columns,
        retained_digests: retained_proof_hit.or(strict_digests),
        retained_proof: retained_proof_hit,
        retained_metas,
        allow_reregister: allow_retained_proof,
        intent: None,
        staged_tmp: tmp,
    }))
}

/// Commit a prepared splice: under the session write lock, recheck the
/// exact source stamp, then rename the staged owner over the live
/// transcript and invalidate derived caches. A moved source is `Stale`
/// with nothing renamed; the staged temp is removed by the proof's drop.
pub(crate) fn commit_splice_discard(
    data_dir: &Path,
    session_id: &str,
    proof: &SpliceProof,
) -> Result<SpliceOutcome> {
    let _guard = child_pack::session_write_lock(data_dir, session_id);
    if !transcript_source_stamp_matches(data_dir, session_id, &proof.stamp) {
        return Ok(SpliceOutcome::Stale);
    }
    // Durable intent first, inside the session write lock and before
    // the rename: a checked-sync failure here refuses the publish
    // while the old file and the database are both still intact. The
    // post stamp is predictable for a splice (the staged owner keeps
    // its identity across the rename; packs and sidecar are untouched).
    // The exact post-rename stamp, predicted under the write lock:
    // the staged owner keeps its identity across the rename and the
    // packs/sidecar are untouched by a splice. Computed whether or
    // not an intent rides along — callers plant certificates from
    // this value only, never from a post-lock resample.
    let predicted_post_stamp = stamp_one(&proof.staged_tmp)
        .map(|owner| {
            TranscriptSourceStamp {
                owner,
                packs: proof.stamp.packs.clone(),
                sidecar: proof.stamp.sidecar.clone(),
            }
            .encode()
        })
        .unwrap_or_default();
    if let Some(intent) = &proof.intent {
        let mut payload = intent.clone();
        if payload.pre_stamp.is_empty() {
            payload.pre_stamp = proof.stamp.encode();
        }
        if payload.post_stamp.is_empty() {
            payload.post_stamp = predicted_post_stamp.clone();
        }
        scoped_intent::write_intent(data_dir, session_id, &payload)?;
    }
    let path = transcript_path(data_dir, session_id)?;
    swap_into_place(&proof.staged_tmp, &path)?;
    if let Some(parent) = path.parent() {
        if child_pack::dir_sync_checked_supported() {
            child_pack::fsync_dir_checked(parent)?;
        } else {
            child_pack::fsync_dir(parent);
        }
    }
    // Deterministic test seam: the rename above is durable (file synced
    // before the swap, directory synced after it) and no caller-side
    // database transaction has run yet. A crash here is exactly the
    // new-file/old-database window recovery must close.
    post_swap_crash_test_hook(session_id);
    layout::invalidate(data_dir, session_id);
    if proof.allow_reregister && !proof.retained_metas.is_empty() {
        // Only an explicit scoped turn/after splice reaches here with its
        // stored columns already revalidated (against the proof digest on
        // a hit, or against the strict columns otherwise). The rename
        // changed the owner identity, so the key moves; the retained set,
        // refs, and columns digest are unchanged by it. Capture the
        // post-rename key and plant under it with the store's own
        // recheck — a source that moved between capture and insert
        // plants nothing.
        // Re-register the digests preparation already confirmed (proof
        // hit or strict fold): no retained column text is re-hashed
        // here, under the write lock or anywhere else.
        if let Some(digests) = &proof.retained_digests {
            if let Some(captured) = retained_proof::capture_key(data_dir, session_id) {
                retained_proof::store_digest_with_captured_key(
                    data_dir,
                    session_id,
                    &proof.retained_metas,
                    digests.packed_digest,
                    digests.columns_digest,
                    &captured,
                    true,
                );
            }
        }
    }
    // Pure discard: no sidecar write at all. Retained launches keep their
    // exact-pair entries as the sole settlement authority, discarded
    // launches keep theirs for a resurrected revision copy, and every
    // other key is untouched — the sidecar keeps its exact bytes and
    // file identity across an ordinary scoped splice.
    Ok(SpliceOutcome::Applied {
        post_stamp: predicted_post_stamp,
    })
}

/// The stamp pair stored on one transcript line, when the line is the `id`
/// message: `(announceOrder, contextAnchor)`, each positive-filtered.
fn line_stamp_pair(line: &str, id: &str) -> Option<(Option<i64>, Option<i64>)> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    if !matches!(
        value.get("type").and_then(Value::as_str),
        Some("message" | "child_ref")
    ) {
        return None;
    }
    if value.get("id").and_then(Value::as_str) != Some(id) {
        return None;
    }
    Some((
        value
            .get("announceOrder")
            .and_then(Value::as_i64)
            .filter(|coord| *coord > 0),
        value
            .get("contextAnchor")
            .and_then(Value::as_i64)
            .filter(|coord| *coord > 0),
    ))
}

/// Write-once merge of the stored stamp pair into `record`: each stored
/// positive half wins independently over the incoming value (or fills it
/// when absent). `None` when neither half differs from the record's own.
fn preserve_stored_stamp(
    record: &MessageRecord,
    announce_order: Option<i64>,
    context_anchor: Option<i64>,
) -> Option<MessageRecord> {
    let announce_differs = announce_order.is_some_and(|coord| record.announce_order != Some(coord));
    let anchor_differs = context_anchor.is_some_and(|anchor| record.context_anchor != Some(anchor));
    if !announce_differs && !anchor_differs {
        return None;
    }
    let mut candidate = record.clone();
    if announce_differs {
        candidate.announce_order = announce_order;
    }
    if anchor_differs {
        candidate.context_anchor = context_anchor;
    }
    Some(candidate)
}

/// The file's last line, if it can be read on its own. `None` means the file is
/// empty, ends without a record, or its last line is longer than the window this
/// reads — the caller then has to read the whole file.
///
/// Reading the last line instead of the whole transcript is what keeps an update
/// on a long session O(1): the transcript of a session that has been running for
/// months holds hundreds of MB, and every updated message used to be answered by
/// copying all of it.
fn read_last_line(path: &Path) -> Result<Option<String>> {
    const WINDOW: u64 = 64 * 1024;
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let len = file.metadata()?.len();
    if len == 0 {
        return Ok(None);
    }
    let from = len.saturating_sub(WINDOW);
    file.seek(SeekFrom::Start(from))?;
    let mut buf = vec![0u8; (len - from) as usize];
    file.read_exact(&mut buf)?;
    // A line boundary is ASCII, so everything after the last newline in the
    // window is a whole line even when the window itself split a character.
    let (start, end) = match buf.iter().rposition(|byte| *byte == b'\n') {
        Some(nl) if nl + 1 < buf.len() => (nl + 1, buf.len()),
        Some(nl) => match buf[..nl].iter().rposition(|byte| *byte == b'\n') {
            Some(previous) => (previous + 1, nl),
            None if from == 0 => (0, nl),
            None => return Ok(None),
        },
        None => return Ok(None),
    };
    match std::str::from_utf8(&buf[start..end]) {
        Ok(line) if line.trim().is_empty() => Ok(None),
        Ok(line) => Ok(Some(line.to_string())),
        // The window started inside a record: that line reaches back further.
        Err(_) => Ok(None),
    }
}

/// Whether one transcript line is a `message` record carrying `id`.
fn line_carries(line: &str, id: &str) -> bool {
    serde_json::from_str::<Value>(line.trim()).is_ok_and(|value| {
        matches!(
            value.get("type").and_then(Value::as_str),
            Some("message" | "child_ref")
        ) && value.get("id").and_then(Value::as_str) == Some(id)
    })
}

/// Append one archived branch. The file is append-only: the active revision
/// flag lives in the DB index, so switching revisions never rewrites it.
pub fn append_revision(data_dir: &Path, session_id: &str, record: &RevisionRecord) -> Result<()> {
    let path = revisions_path(data_dir, session_id)?;
    append_line(&path, None, tagged("revision", record)?)
        .with_context(|| format!("append revisions {}", path.display()))
}

/// Append one planned archived branch exactly once: when the latest
/// matching revisions line already carries this exact record (the
/// common retry shape after a crash between append and DB commit),
/// nothing is written, so replay and repeated attempts never grow
/// the file. `exact_line` carries the verified staged segment bytes
/// (including its trailing newline) when the record was materialized
/// from the publication stage file; the appended bytes are then the
/// segment verbatim. Comparison is over the parsed record's full
/// serialization, so HashMap iteration order cannot defeat it.
pub fn append_revision_record_once(
    data_dir: &Path,
    session_id: &str,
    record: &RevisionRecord,
    exact_line: Option<&[u8]>,
) -> Result<()> {
    if let Some(RevisionPayload::Stored(existing)) = read_revision(
        data_dir,
        session_id,
        &record.root_user_id,
        record.revision_index,
    )? {
        // Semantic equality, not byte equality of a fresh
        // serialization: `turns` is a HashMap, so its serialized
        // order varies per map instance and must not defeat the
        // skip. Messages compare per record (their fields and
        // Value blocks serialize deterministically).
        let same_messages = existing.messages.len() == record.messages.len()
            && existing
                .messages
                .iter()
                .zip(record.messages.iter())
                .all(|(left, right)| {
                    serde_json::to_vec(left).ok() == serde_json::to_vec(right).ok()
                });
        if existing.root_user_id == record.root_user_id
            && existing.revision_index == record.revision_index
            && existing.created_at == record.created_at
            && existing.turns == record.turns
            && same_messages
        {
            return Ok(());
        }
    }
    let path = revisions_path(data_dir, session_id)?;
    let text = match exact_line {
        Some(bytes) => {
            let trimmed = bytes.strip_suffix(b"\n").unwrap_or(bytes);
            String::from_utf8(trimmed.to_vec()).context("staged revision line is not UTF-8")?
        }
        None => tagged("revision", record)?,
    };
    append_line(&path, None, text).with_context(|| format!("append revisions {}", path.display()))
}

/// Append the reference line for a branch that is still live. Cheap by
/// construction: this is the line every finished turn writes, so it must not
/// scale with the branch it names.
pub fn append_live_revision(
    data_dir: &Path,
    session_id: &str,
    record: &LiveRevisionRecord,
) -> Result<()> {
    let path = revisions_path(data_dir, session_id)?;
    append_line(&path, None, tagged("revision_live", record)?)
        .with_context(|| format!("append revisions {}", path.display()))
}
/// The kind and the family keys at the top level of one revisions line, read
/// without decoding the line.
///
/// `serde_json` sorts the object it serializes, so `messages` sits between
/// `type` and the family keys and a decoder has to walk the whole payload to
/// reach them. This walks the object's top level and skips each value by depth
/// instead, so a multi-megabyte snapshot belonging to another branch costs a
/// byte scan and no allocation.
///
/// It reads the keys the record itself would carry, nested keys and strings
/// that only look like keys are never considered, so the caller can decide a
/// match on this alone. A line that is not a `revision` / `revision_live`
/// record — including one torn before its last key, which cannot be read at all
/// — returns `None`.
fn revision_line_head(line: &str) -> Option<(&'static str, &str, i64)> {
    let bytes = line.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'{' {
        return None;
    }
    index += 1;
    let mut depth = 1usize;
    let mut kind: Option<&'static str> = None;
    let mut root: Option<&str> = None;
    let mut revision: Option<i64> = None;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                let (key, next) = scan_json_string(bytes, index)?;
                index = next;
                // A top-level member is a key only when ':' follows it; a string
                // in value position is stepped over by the next iteration.
                if depth != 1 {
                    continue;
                }
                let mut colon = index;
                while colon < bytes.len() && bytes[colon].is_ascii_whitespace() {
                    colon += 1;
                }
                if colon >= bytes.len() || bytes[colon] != b':' {
                    continue;
                }
                index = colon + 1;
                while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                    index += 1;
                }
                match key {
                    b"type" => {
                        if bytes.get(index) != Some(&b'"') {
                            return None;
                        }
                        let (value, next) = scan_json_string(bytes, index)?;
                        kind = match value {
                            b"revision" => Some("revision"),
                            b"revision_live" => Some("revision_live"),
                            _ => return None,
                        };
                        index = next;
                    }
                    b"rootUserId" => {
                        if bytes.get(index) != Some(&b'"') {
                            return None;
                        }
                        let (value, next) = scan_json_string(bytes, index)?;
                        root = Some(std::str::from_utf8(value).ok()?);
                        index = next;
                    }
                    b"revisionIndex" => {
                        let start = index;
                        while index < bytes.len()
                            && (bytes[index].is_ascii_digit() || bytes[index] == b'-')
                        {
                            index += 1;
                        }
                        revision = Some(
                            std::str::from_utf8(&bytes[start..index])
                                .ok()?
                                .parse::<i64>()
                                .ok()?,
                        );
                    }
                    _ => {}
                }
                if let (Some(kind), Some(root), Some(revision)) = (kind, root, revision) {
                    return Some((kind, root, revision));
                }
            }
            b'{' | b'[' => {
                depth += 1;
                index += 1;
            }
            b'}' | b']' => {
                depth -= 1;
                index += 1;
                if depth == 0 {
                    return None;
                }
            }
            _ => index += 1,
        }
    }
    None
}

/// Find one archived branch by its family key and index. The LAST matching line
/// that decodes wins: a crash between file append and index commit can leave a
/// duplicate on disk, the newest line is the one the DB accepted, and a line
/// torn mid-append must not answer for the copy behind it.
///
/// The file is streamed once to record where its matching lines are, and only
/// the newest of them is decoded. Both halves matter for size. `serde_json`
/// sorts the object it serializes, so `messages` sits *before* the family keys
/// and a decoder has to walk the whole payload to reach them; and every refresh
/// of one branch repeats that branch's key, so matching alone would decode the
/// branch once per refresh. A real 107 MB file of eleven snapshots decoded ten
/// of them — 102 MB — to answer with the eleventh.
///
/// `revision_line_head` reads the top level instead of decoding it, so the
/// match decision is the record's own keys and nothing else: text inside a tool
/// result that happens to be spelled like a family key is not a key, and cannot
/// answer for a family it does not belong to.
///
/// A live reference resolves against the transcript, so a branch that is still
/// live is returned without the file holding a second copy of it.
pub fn read_revision(
    data_dir: &Path,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
) -> Result<Option<RevisionPayload>> {
    let path = revisions_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    // (byte offset, line kind) of every matching line, oldest first.
    let mut matches: Vec<(u64, &'static str)> = Vec::new();
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut offset = 0u64;
    loop {
        // A rejected snapshot must not leave its capacity attached to every
        // following read.
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        // A torn trailing line has no newline yet. `append_line` terminates it
        // before the next record, which turns it into a complete line that this
        // head read rejects on its own; until then there is nothing after it to
        // find, so the scan is done.
        if !line.ends_with('\n') {
            break;
        }
        if let Some((kind, root, index)) = revision_line_head(line.trim()) {
            if root == root_user_id && index == revision_index {
                matches.push((offset, kind));
            }
        }
        offset += read as u64;
    }
    for (offset, kind) in matches.iter().rev() {
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
        line.clear();
        reader.seek(SeekFrom::Start(*offset))?;
        if reader.read_line(&mut line)? == 0 {
            continue;
        }
        let body = line.trim();
        let decoded = if *kind == "revision_live" {
            serde_json::from_str::<LiveRevisionRecord>(body)
                .ok()
                .map(RevisionPayload::Live)
        } else {
            serde_json::from_str::<RevisionRecord>(body)
                .ok()
                .map(RevisionPayload::Stored)
        };
        if decoded.is_some() {
            return Ok(decoded);
        }
    }
    Ok(None)
}

/// Remove a session's transcript, revisions, and any temp leftover
/// (idempotent, best-effort). Called only from session deletion — transcript
/// files are user data and have no age/orphan sweep. Returns whether
/// publication evidence (journal + stage blobs) was retained because
/// the checked intent unlink could not be made durable; callers that
/// track pending/fence state must keep it until recovery finishes.
pub fn remove_session_files(data_dir: &Path, session_id: &str) -> bool {
    // Whole removal under the session write lock: a concurrent
    // delegation-runs publish (session + build locks, exact source
    // recheck) serializes against deletion instead of interleaving
    // with it, so a parked builder can neither resurrect files nor
    // publish over a half-removed session. Lock order matches the
    // existing writers: session, then snapshot guard (in `discard`),
    // then the build stripe (in `invalidate`). No caller holds the
    // session lock across this call (the lock is non-reentrant).
    let _guard = child_pack::session_write_lock(data_dir, session_id);
    // Checked intent unlink FIRST, under the lock, before anything
    // the journal references is removed: stage blobs are dropped
    // only after the unlink is directory-synced, so a lost sync
    // can never strand a resurrected journal without its blob.
    // On sync failure the journal and its stage blobs are retained
    // (everything else still goes); recovery re-runs the checked
    // clear and reclaims the retained evidence.
    let retain_intent_evidence = match scoped_intent::clear_intent(data_dir, session_id) {
        Ok(()) => false,
        Err(error) => {
            tracing::warn!(
                %error,
                %session_id,
                "intent clear sync failed during session removal; stage evidence retained"
            );
            true
        }
    };
    layout::invalidate(data_dir, session_id);
    let Ok(transcript) = transcript_path(data_dir, session_id) else {
        return retain_intent_evidence;
    };
    let Ok(revisions) = revisions_path(data_dir, session_id) else {
        return retain_intent_evidence;
    };
    let Ok(inflight) = inflight_path(data_dir, session_id) else {
        return retain_intent_evidence;
    };
    if let Err(error) = snapshots::discard(data_dir, session_id) {
        tracing::warn!(%error, "snapshot cleanup failed");
    }
    // Run snapshots go with the owner, head first, before any file the
    // fence might still verify against is removed (remove_packs also
    // invalidates; this keeps the ordering explicit in one place).
    delegation_runs::invalidate(data_dir, session_id);
    retained_proof::forget(data_dir, session_id);
    child_pack::remove_packs(data_dir, session_id);
    let intent_file = scoped_intent::intent_path(data_dir, session_id);
    // Publication stage blobs: exact-pattern names for this session
    // alone, removed only after the checked intent unlink above
    // landed. When that unlink sync failed the blobs stay with the
    // retained journal for recovery.
    if !retain_intent_evidence {
        for path in scoped_intent::stage_blob_paths(data_dir, session_id) {
            if let Err(error) = fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(path = %path.display(), %error, "publication stage cleanup failed");
                }
            }
        }
    }
    for path in [
        transcript.with_extension("jsonl.tmp"),
        transcript.with_extension("scoped-delete-intent.json.tmp"),
        transcript.with_extension("jsonl.layout"),
        transcript.with_extension("jsonl.layout.tmp"),
        transcript.with_extension("layout.tmp"),
        transcript,
        revisions,
        inflight.with_extension("json.tmp"),
        inflight,
    ]
    .into_iter()
    .into_iter()
    .chain(intent_file.filter(|_| !retain_intent_evidence))
    .collect::<Vec<_>>()
    .iter()
    {
        if let Err(error) = fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %path.display(), %error, "transcript cleanup failed");
            }
        }
    }
    retain_intent_evidence
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn append_after_torn_tail_terminates_the_torn_line_first() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        let path = dir.path().join("sessions").join("s1.jsonl");
        // Simulate a crash mid-append: a partial record without its newline.
        {
            let mut file = OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(br#"{"type":"message","id":"torn""#).unwrap();
        }
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "two"),
        )
        .unwrap();
        let read = read_transcript(dir.path(), "s1").unwrap();
        let ids: Vec<&str> = read.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["m1", "m2"],
            "the record after a torn tail must survive"
        );
    }

    fn record(id: &str, text: &str) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: "user".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": text }]),
            meta: None,
            created_at: "2026-07-26T00:00:00.000Z".into(),
            announce_order: None,
            context_anchor: None,
        }
    }

    fn compaction() -> CompactionRecord {
        CompactionRecord {
            id: "compact-1".into(),
            summary: "summary".into(),
            first_kept_message_id: Some("m1".into()),
            through_message_id: "m2".into(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 42_000,
            usage: Some(json!({ "input": 100, "output": 20 })),
            retained_tail: Some(json!([{ "role": "user", "content": "again", "timestamp": 1 }])),
            details: None,
            provider_id: Some("provider-1".into()),
            model_id: Some("model-1".into()),
            source: None,
            created_at: "2026-07-26T00:00:02Z".into(),
        }
    }

    #[test]
    fn layout_records_message_offsets_and_grows_incrementally() {
        let dir = tempdir().unwrap();
        for id in ["m1", "m2", "m3"] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, id)).unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 3);

        // An unchanged file reuses the cached layout without rescanning.
        let same = refresh_layout(dir.path(), "s1", layout.clone()).unwrap();
        assert_eq!(same.file_len, layout.file_len);
        assert_eq!(same.message_count(), 3);

        // A later append extends the same layout.
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m4", "m4"),
        )
        .unwrap();
        let grown = refresh_layout(dir.path(), "s1", same).unwrap();
        assert_eq!(grown.message_count(), 4);
        assert!(grown.file_len > layout.file_len);
        assert_eq!(&grown.message_offsets[..3], &layout.message_offsets[..3]);
    }

    #[test]
    fn layout_window_reads_only_the_requested_tail() {
        let dir = tempdir().unwrap();
        for index in 0..10 {
            append_message(
                dir.path(),
                "s1",
                "2026-07-26T00:00:00Z",
                &record(&format!("m{index}"), &format!("body {index}")),
            )
            .unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &layout, 7, Some(3)).unwrap();
        let ids: Vec<&str> = read.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m7", "m8", "m9"]);

        // The same window is produced by the sequential reader.
        let sequential = read_transcript_window(dir.path(), "s1", 7, Some(3)).unwrap();
        let sequential_ids: Vec<&str> = sequential.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, sequential_ids);
    }

    #[test]
    fn layout_window_always_returns_the_whole_compaction_chain() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();
        for id in ["m2", "m3"] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, id)).unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 3);
        // A tail window that excludes the compaction's neighbourhood still needs
        // the checkpoint chain, because the newest element drives model context.
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &layout, 2, Some(1)).unwrap();
        assert_eq!(read.messages.len(), 1);
        assert_eq!(read.messages[0].id, "m3");
        assert_eq!(read.compactions.len(), 1);
    }

    #[test]
    fn layout_is_rebuilt_after_a_shorter_rewrite() {
        let dir = tempdir().unwrap();
        for id in ["m1", "m2", "m3"] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, id)).unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        write_transcript(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &[record("m1", "one")],
        )
        .unwrap();
        let rebuilt = refresh_layout(dir.path(), "s1", layout).unwrap();
        assert_eq!(rebuilt.message_count(), 1);
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &rebuilt, 0, Some(50)).unwrap();
        assert_eq!(read.messages.len(), 1);
        assert_eq!(read.messages[0].id, "m1");
    }

    #[test]
    fn reads_legacy_lines_whose_type_follows_their_blocks() {
        // Before the discriminator moved to the front, `tagged()` inserted it
        // into a sorted map, so it landed after `blocks` - whose entries carry a
        // nested `"type"` of their own. A reader that trusts the first match
        // classifies such a line as its first block and skips it.
        let dir = tempdir().unwrap();
        let path = transcript_path(dir.path(), "legacy").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let legacy_message = json!({
            "blocks": [{ "type": "text", "text": "kept" }],
            "createdAt": "2026-07-26T00:00:00Z",
            "id": "m1",
            "isError": false,
            "role": "user",
            "type": "message",
        });
        let legacy_header = json!({
            "createdAt": "2026-07-26T00:00:00Z",
            "schema": 1,
            "sessionId": "legacy",
            "type": "session",
        });
        fs::write(&path, format!("{legacy_header}\n{legacy_message}\n")).unwrap();

        assert_eq!(
            sniff_line_kind(&legacy_message.to_string()),
            Some("message")
        );
        let sequential = read_transcript(dir.path(), "legacy").unwrap();
        assert_eq!(sequential.len(), 1);
        assert_eq!(sequential[0].id, "m1");

        let layout = refresh_layout(dir.path(), "legacy", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 1);
        let windowed =
            read_transcript_window_with_layout(dir.path(), "legacy", &layout, 0, Some(10)).unwrap();
        assert_eq!(windowed.messages.len(), 1);
        assert_eq!(windowed.messages[0].id, "m1");

        // A line carrying no line-level discriminator is still rejected.
        assert_eq!(
            sniff_line_kind(&json!({ "blocks": [{ "type": "text" }] }).to_string()),
            None,
        );
    }

    #[test]
    fn nested_type_keys_never_decide_a_line_kind() {
        // Tool results and checkpoint details are open-ended JSON. A nested
        // object can carry its own `type` naming a line kind, and in the legacy
        // key order it appears before the real discriminator. Only the top-level
        // key may decide the line.
        let legacy_compaction = json!({
            "createdAt": "2026-07-26T00:00:00Z",
            "details": { "echo": { "type": "message" } },
            "id": "c1",
            "summary": "s",
            "throughMessageId": "m1",
            "tokensBefore": 1,
            "type": "compaction",
        });
        assert_eq!(
            sniff_line_kind(&legacy_compaction.to_string()),
            Some("compaction"),
        );

        // A nested `type` inside a tool payload does not turn a message into
        // something else, and an escaped one inside a string is inert.
        let message = json!({
            "type": "message",
            "id": "m1",
            "role": "tool",
            "blocks": [{ "type": "tool_call", "result": { "text": "{\"type\":\"session\"}" } }],
            "createdAt": "2026-07-26T00:00:00Z",
        });
        assert_eq!(sniff_line_kind(&message.to_string()), Some("message"));

        // An object with no top-level discriminator is not a transcript line,
        // however many nested ones it contains.
        assert_eq!(
            sniff_line_kind(&json!({ "blocks": [{ "type": "message" }] }).to_string()),
            None,
        );
        // Nor is a bare array, a truncated object, or a non-object.
        assert_eq!(sniff_line_kind("[{\"type\":\"message\"}]"), None);
        assert_eq!(sniff_line_kind("{\"type\":\"mess"), None);
        assert_eq!(sniff_line_kind("null"), None);
        // A line whose payload is bigger than any bounded prefix is still
        // classified from its real key.
        let huge = json!({
            "blocks": [{ "type": "text", "text": "x".repeat(200_000) }],
            "createdAt": "2026-07-26T00:00:00Z",
            "id": "m2",
            "isError": false,
            "role": "assistant",
            "type": "message",
        });
        assert_eq!(sniff_line_kind(&huge.to_string()), Some("message"));
    }

    #[test]
    fn sniffing_classifies_lines_without_full_parsing() {
        assert_eq!(
            sniff_line_kind(r#"{"type":"message","id":"m1"}"#),
            Some("message")
        );
        assert_eq!(
            sniff_line_kind(r#"{"schema":1,"type":"session"}"#),
            Some("session")
        );
        assert_eq!(
            sniff_line_kind(r#"{"type":"compaction","id":"c1"}"#),
            Some("compaction")
        );
        assert_eq!(sniff_line_kind(r#"{"type":"unknown"}"#), None);
        assert_eq!(sniff_line_kind("not json"), None);
    }

    #[test]
    fn rejects_unsafe_session_ids() {
        let dir = tempdir().unwrap();
        assert!(transcript_path(dir.path(), "../evil").is_err());
        assert!(transcript_path(dir.path(), "a/b").is_err());
        assert!(transcript_path(dir.path(), "").is_err());
        assert!(transcript_path(dir.path(), "0b0e9a52-1_ok").is_ok());
    }

    #[test]
    fn append_creates_header_then_lines() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "hi"),
        )
        .unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "again"),
        )
        .unwrap();

        let raw = fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), 3);
        let header: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(header["type"], "session");
        assert_eq!(header["schema"], TRANSCRIPT_SCHEMA);
        assert_eq!(header["sessionId"], "s1");

        let loaded = read_transcript(dir.path(), "s1").unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].id, "m1");
        assert_eq!(loaded[1].id, "m2");
    }

    #[test]
    fn read_skips_torn_tail_and_unknown_lines() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "ok"),
        )
        .unwrap();
        let path = transcript_path(dir.path(), "s1").unwrap();
        let mut raw = fs::read_to_string(&path).unwrap();
        raw.push_str("{\"type\":\"future-kind\",\"x\":1}\n");
        raw.push_str("{\"type\":\"message\",\"id\":\"torn"); // crash mid-append
        fs::write(&path, raw).unwrap();

        let loaded = read_transcript(dir.path(), "s1").unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "m1");
    }

    #[test]
    fn window_read_keeps_only_requested_messages_but_returns_checkpoints() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "two"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m3", "three"),
        )
        .unwrap();

        let window = read_transcript_window(dir.path(), "s1", 1, Some(1)).unwrap();
        assert_eq!(
            window
                .messages
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>(),
            vec!["m2"]
        );
        assert_eq!(window.compactions.len(), 1);
    }

    #[test]
    fn compaction_roundtrips_without_hiding_messages() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "hi"),
        )
        .unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "again"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();

        assert_eq!(read_transcript(dir.path(), "s1").unwrap().len(), 2);
        let restored = read_compactions(dir.path(), "s1").unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].id, "compact-1");
        assert_eq!(restored[0].through_message_id, "m2");
        assert_eq!(restored[0].tokens_before, 42_000);
    }

    #[test]
    fn every_appended_compaction_survives_a_reload() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "two"),
        )
        .unwrap();
        let second = CompactionRecord {
            id: "compact-2".into(),
            summary: "later summary".into(),
            first_kept_message_id: Some("m2".into()),
            ..compaction()
        };
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &second).unwrap();

        // One transcript row per compaction needs the whole chain, in order.
        let restored = read_compactions(dir.path(), "s1").unwrap();
        assert_eq!(
            restored.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["compact-1", "compact-2"]
        );
    }

    #[test]
    fn missing_file_is_empty_transcript() {
        let dir = tempdir().unwrap();
        assert!(read_transcript(dir.path(), "nope").unwrap().is_empty());
        assert!(read_revision(dir.path(), "nope", "u1", 1)
            .unwrap()
            .is_none());
    }

    #[test]
    fn write_transcript_replaces_content() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("old", "gone"),
        )
        .unwrap();
        write_transcript(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &[record("a", "one"), record("b", "two")],
        )
        .unwrap();

        let loaded = read_transcript(dir.path(), "s1").unwrap();
        assert_eq!(
            loaded.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        let raw = fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
        assert!(raw.starts_with("{\""));
        assert!(!raw.contains("gone"));
        assert!(!transcript_path(dir.path(), "s1")
            .unwrap()
            .with_extension("jsonl.tmp")
            .exists());
    }
    #[test]
    fn swap_replaces_an_existing_target_with_the_temp_content() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("s1.jsonl");
        std::fs::write(&target, b"old content").unwrap();
        let tmp = dir.path().join("s1.jsonl.tmp");
        std::fs::write(&tmp, b"new content").unwrap();
        swap_into_place(&tmp, &target).unwrap();
        assert_eq!(
            std::fs::read(&target).unwrap(),
            b"new content",
            "the replacement must be byte-identical to the temp file"
        );
        assert!(!tmp.exists(), "a successful swap consumes the temp file");
    }

    #[test]
    fn swap_creates_the_target_when_it_does_not_exist() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("s1.jsonl");
        let tmp = dir.path().join("s1.jsonl.tmp");
        std::fs::write(&tmp, b"first").unwrap();
        swap_into_place(&tmp, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"first");
    }

    #[test]
    fn swap_failure_keeps_the_target_and_the_temp_file() {
        let dir = tempdir().unwrap();
        // A directory cannot be replaced by a file, so the swap fails
        // deterministically on every platform.
        let target = dir.path().join("occupied");
        std::fs::create_dir(&target).unwrap();
        let tmp = dir.path().join("s1.jsonl.tmp");
        std::fs::write(&tmp, b"new content").unwrap();

        let error = swap_into_place(&tmp, &target).unwrap_err();

        assert!(!error.to_string().is_empty(), "the failure must surface");
        assert!(
            target.is_dir(),
            "the original target must survive a failed swap"
        );
        assert!(
            tmp.exists(),
            "the temp file must be kept so the caller can recover"
        );
        assert_eq!(
            std::fs::read(&tmp).unwrap(),
            b"new content",
            "the kept temp file still carries the full replacement"
        );
    }

    /// The regression this file exists for: the old Windows arm deleted the live
    /// transcript *before* renaming, so a rename that then failed left no
    /// transcript at all. A locked temp file is how an external scanner makes it
    /// fail, and the swap must keep the old file instead.
    #[cfg(windows)]
    #[test]
    fn swap_failure_on_a_locked_temp_keeps_the_live_transcript() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempdir().unwrap();
        let target = dir.path().join("s1.jsonl");
        std::fs::write(&target, b"precious transcript").unwrap();
        let tmp = dir.path().join("s1.jsonl.tmp");
        std::fs::write(&tmp, b"replacement").unwrap();

        // Hold the temp file the way an external scanner does: readable by
        // others, but without FILE_SHARE_DELETE (0x0000_0001 is
        // FILE_SHARE_READ), so no replacing move can proceed.
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x0000_0001)
            .open(&tmp)
            .unwrap();

        let result = swap_into_place(&tmp, &target);
        drop(lock);

        assert!(result.is_err(), "a locked temp file must fail the swap");
        assert_eq!(
            std::fs::read(&target).unwrap(),
            b"precious transcript",
            "a failed swap must never lose the live transcript"
        );
        assert!(
            tmp.exists(),
            "the temp file must be kept so the caller can recover"
        );
    }

    #[test]
    fn rewrite_preserves_the_whole_compaction_chain() {
        let dir = tempdir().unwrap();
        let second = CompactionRecord {
            id: "compact-2".into(),
            summary: "later summary".into(),
            ..compaction()
        };
        write_transcript_with_compactions(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &[record("m1", "one"), record("m2", "two")],
            &[compaction(), second],
        )
        .unwrap();

        assert_eq!(read_transcript(dir.path(), "s1").unwrap().len(), 2);
        assert_eq!(
            read_compactions(dir.path(), "s1")
                .unwrap()
                .iter()
                .map(|r| r.summary.as_str())
                .collect::<Vec<_>>(),
            vec!["summary", "later summary"]
        );
    }

    #[test]
    fn revisions_roundtrip_by_root_and_index() {
        let dir = tempdir().unwrap();
        let rev = |i: i64, text: &str| RevisionRecord {
            turns: Default::default(),
            root_user_id: "u1".into(),
            revision_index: i,
            created_at: "2026-07-26T00:00:00Z".into(),
            messages: vec![record("m", text)],
        };
        append_revision(dir.path(), "s1", &rev(1, "first")).unwrap();
        append_revision(dir.path(), "s1", &rev(2, "second")).unwrap();

        let found = read_revision(dir.path(), "s1", "u1", 2).unwrap().unwrap();
        let RevisionPayload::Stored(found) = found else {
            panic!("a stored line must read back as a stored payload");
        };
        assert_eq!(found.messages[0].blocks[0]["text"], "second");
        assert!(read_revision(dir.path(), "s1", "u9", 1).unwrap().is_none());
        assert!(read_revision(dir.path(), "s1", "u1", 3).unwrap().is_none());
    }

    /// The two line kinds coexist in one file and the last matching line is the
    /// answer whichever kind it is: a snapshot written by an older build stays
    /// readable, the reference written after it takes over while the branch is
    /// live, and the full copy written when the branch leaves takes over again
    /// without the reference ever having to be removed.
    #[test]
    fn revisions_resolve_the_newest_line_across_kinds() {
        let dir = tempdir().unwrap();
        let stored = |text: &str| RevisionRecord {
            turns: Default::default(),
            root_user_id: "u1".into(),
            revision_index: 1,
            created_at: "2026-07-26T00:00:00Z".into(),
            messages: vec![record("m", text)],
        };
        let live = LiveRevisionRecord {
            root_user_id: "u1".into(),
            revision_index: 1,
            created_at: "2026-07-26T00:00:00Z".into(),
        };

        append_revision(dir.path(), "s1", &stored("archived")).unwrap();
        append_live_revision(dir.path(), "s1", &live).unwrap();
        assert!(
            matches!(
                read_revision(dir.path(), "s1", "u1", 1).unwrap().unwrap(),
                RevisionPayload::Live(_)
            ),
            "the reference written last is the answer"
        );

        append_revision(dir.path(), "s1", &stored("materialized")).unwrap();
        let found = read_revision(dir.path(), "s1", "u1", 1).unwrap().unwrap();
        let RevisionPayload::Stored(found) = found else {
            panic!("the stored line written last is the answer");
        };
        assert_eq!(found.messages[0].blocks[0]["text"], "materialized");
    }

    /// A branch's messages are arbitrary text, and a transcript prints files. A
    /// tool result that happens to contain the compact spelling of another
    /// family's keys must not be that family's answer: the match is decided on
    /// the line's own top-level keys, not on the bytes somewhere inside it.
    #[test]
    fn a_payload_that_spells_another_family_is_not_an_answer() {
        let dir = tempdir().unwrap();
        let decoy = RevisionRecord {
            turns: Default::default(),
            root_user_id: "u1".into(),
            revision_index: 1,
            created_at: "2026-07-26T00:00:00Z".into(),
            messages: vec![record(
                "m",
                "{\"rootUserId\":\"u2\",\"revisionIndex\":7,\"messages\":[]}",
            )],
        };
        append_revision(dir.path(), "s1", &decoy).unwrap();

        assert!(
            read_revision(dir.path(), "s1", "u2", 7).unwrap().is_none(),
            "text inside a payload is not a family key"
        );
        let RevisionPayload::Stored(found) =
            read_revision(dir.path(), "s1", "u1", 1).unwrap().unwrap()
        else {
            panic!("the family the line actually names is still readable");
        };
        assert_eq!(found.messages.len(), 1);
    }

    /// A crash mid-append is terminated by the next append rather than repaired,
    /// so the fragment becomes a complete line whose head reads and whose body
    /// does not. The newest match has to fall back to the copy behind it instead
    /// of answering with nothing.
    #[test]
    fn a_torn_newest_match_falls_back_to_the_stored_copy() {
        let dir = tempdir().unwrap();
        append_revision(
            dir.path(),
            "s1",
            &RevisionRecord {
                turns: Default::default(),
                root_user_id: "u1".into(),
                revision_index: 1,
                created_at: "2026-07-26T00:00:00Z".into(),
                messages: vec![record("m", "intact")],
            },
        )
        .unwrap();
        let path = revisions_path(dir.path(), "s1").unwrap();

        // The bytes a write that died before its final brace leaves behind, after
        // the next append terminated them and added its own record.
        let torn = tagged(
            "revision",
            &RevisionRecord {
                turns: Default::default(),
                root_user_id: "u1".into(),
                revision_index: 1,
                created_at: "2026-07-26T00:00:00Z".into(),
                messages: vec![record("m", "torn")],
            },
        )
        .unwrap();
        assert!(torn.ends_with('}'));
        {
            let mut file = OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(&torn.as_bytes()[..torn.len() - 1]).unwrap();
            file.write_all(b"\n").unwrap();
        }
        append_revision(
            dir.path(),
            "s1",
            &RevisionRecord {
                turns: Default::default(),
                root_user_id: "u9".into(),
                revision_index: 1,
                created_at: "2026-07-26T00:00:01Z".into(),
                messages: vec![record("m", "other family")],
            },
        )
        .unwrap();

        let RevisionPayload::Stored(found) =
            read_revision(dir.path(), "s1", "u1", 1).unwrap().unwrap()
        else {
            panic!("the intact copy behind the fragment answers");
        };
        assert_eq!(found.messages[0].blocks[0]["text"], "intact");
    }

    #[test]
    fn remove_is_idempotent_and_clears_both_files() {
        let dir = tempdir().unwrap();
        append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x")).unwrap();
        append_revision(
            dir.path(),
            "s1",
            &RevisionRecord {
                root_user_id: "u1".into(),
                revision_index: 1,
                created_at: "2026-07-26T00:00:00Z".into(),
                messages: vec![record("m", "x")],
                turns: Default::default(),
            },
        )
        .unwrap();

        remove_session_files(dir.path(), "s1");
        assert!(!transcript_path(dir.path(), "s1").unwrap().exists());
        assert!(!revisions_path(dir.path(), "s1").unwrap().exists());
        remove_session_files(dir.path(), "s1");
    }

    /// A tool row whose block array names a provider call id.
    fn tool_record(id: &str, call_id: &str) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: "tool".into(),
            tool_name: Some("bash".into()),
            is_error: false,
            blocks: json!([{ "type": "tool_result", "callId": call_id, "text": "x" }]),
            meta: None,
            created_at: "2026-07-26T00:00:00.000Z".into(),
            announce_order: None,
            context_anchor: None,
        }
    }

    /// Byte offset of every line start, which is all `read_tool_call` needs.
    fn line_offsets(dir: &Path, session_id: &str) -> TranscriptLayout {
        let raw = fs::read(transcript_path(dir, session_id).unwrap()).unwrap();
        let mut message_offsets = Vec::new();
        let mut at = 0usize;
        for line in raw.split_inclusive(|byte| *byte == b'\n') {
            if line.starts_with(br#"{"type":"message""#) {
                message_offsets.push(at as u64);
            }
            at += line.len();
        }
        TranscriptLayout {
            message_offsets,
            file_len: raw.len() as u64,
            ..TranscriptLayout::default()
        }
    }

    /// Presence is answered from the id field, and the byte pre-filter must not
    /// hide an id that JSON writes in escaped form.
    #[test]
    fn transcript_contains_id_answers_from_the_id_field_alone() {
        let dir = tempdir().unwrap();
        let escaped = "quote\"and\\slash";
        for id in ["m1", "middle", escaped] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, "x")).unwrap();
        }
        for id in ["m1", "middle", escaped] {
            assert!(
                transcript_contains_id(dir.path(), "s1", id).unwrap(),
                "{id:?} should be present"
            );
        }
        assert!(!transcript_contains_id(dir.path(), "s1", "absent").unwrap());
        // A prefix of a stored id is not a stored id.
        assert!(!transcript_contains_id(dir.path(), "s1", "mid").unwrap());
        // A session with no transcript answers false rather than failing.
        assert!(!transcript_contains_id(dir.path(), "other", "m1").unwrap());
    }

    /// The byte pre-filter in `read_tool_call` must not hide a call id that JSON
    /// writes in escaped form.
    #[test]
    fn read_tool_call_finds_ids_that_json_escapes() {
        let dir = tempdir().unwrap();
        append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x")).unwrap();
        let call_ids = ["call-1", "quote\"and\\slash"];
        for (index, call_id) in call_ids.iter().enumerate() {
            append_message(
                dir.path(),
                "s1",
                "2026-07-26T00:00:00Z",
                &tool_record(&format!("tool-{index}"), call_id),
            )
            .unwrap();
        }
        let layout = line_offsets(dir.path(), "s1");
        for call_id in call_ids {
            assert!(
                read_tool_call(dir.path(), "s1", &layout, call_id)
                    .unwrap()
                    .is_some(),
                "{call_id:?} should be found"
            );
        }
        assert!(read_tool_call(dir.path(), "s1", &layout, "absent")
            .unwrap()
            .is_none());
    }

    #[test]
    fn indexed_message_lookup_does_not_hide_malformed_json() {
        let dir = tempdir().unwrap();
        append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x")).unwrap();
        let path = transcript_path(dir.path(), "s1").unwrap();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"type\":\"message\",\"id\":\"bad\",\"blocks\":[],\"invalid\":}\n")
            .unwrap();
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();

        assert!(find_message_position(dir.path(), "s1", &layout, "absent").is_err());
    }

    #[test]
    fn tool_call_lookup_does_not_hide_malformed_json() {
        let dir = tempdir().unwrap();
        append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x")).unwrap();
        let path = transcript_path(dir.path(), "s1").unwrap();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(
            b"{\"type\":\"message\",\"id\":\"bad\",\"role\":\"tool\",\"blocks\":[{\"callId\":\"call-bad\"}],\"invalid\":}\n",
        )
        .unwrap();
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();

        assert!(read_tool_call(dir.path(), "s1", &layout, "call-bad").is_err());
    }

    /// Concurrent appends from several sessions must not cost a line, fuse two
    /// lines, or leak across files: writes are ordered by the state lock and
    /// each append flushes its own file. Guards the append shape the durability
    /// contract rests on.
    #[test]
    fn concurrent_appends_keep_every_line_intact_and_in_its_own_session() {
        const SESSIONS: usize = 8;
        const PER_SESSION: usize = 25;
        let dir = tempdir().unwrap();
        let mut handles = Vec::new();
        for session in 0..SESSIONS {
            let root = dir.path().to_path_buf();
            handles.push(std::thread::spawn(move || {
                let id = format!("sess-{session}");
                for index in 0..PER_SESSION {
                    let record = record(&format!("msg-{:06}", session * PER_SESSION + index), "x");
                    append_message(&root, &id, "2026-07-26T00:00:00Z", &record).unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        for session in 0..SESSIONS {
            let id = format!("sess-{session}");
            let expected: Vec<String> = (session * PER_SESSION..(session + 1) * PER_SESSION)
                .map(|index| format!("msg-{index:06}"))
                .collect();
            let ids: Vec<String> = read_transcript(dir.path(), &id)
                .unwrap()
                .iter()
                .map(|record| record.id.clone())
                .collect();
            assert_eq!(
                ids, expected,
                "every line survives, in order, in its own session"
            );
        }
    }

    /// Point one session's transcript at a file that takes writes and refuses
    /// the device flush. `/dev/null` accepts the bytes and fails `fdatasync`
    /// with EINVAL, which is how a broken device behaves, on any machine.
    #[cfg(unix)]
    fn transcript_that_cannot_be_flushed(dir: &Path) -> PathBuf {
        let path = transcript_path(dir, "s1").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink("/dev/null", &path).unwrap();
        path
    }

    /// A caller that is not serving a request has nowhere to defer to, so it
    /// must not report an append whose bytes never reached the device as a
    /// success.
    #[cfg(unix)]
    #[test]
    fn an_append_outside_a_request_reports_a_failed_device_flush() {
        let dir = tempdir().unwrap();
        transcript_that_cannot_be_flushed(dir.path());
        let error = append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x"))
            .expect_err("a failed device flush is not a successful append");
        assert!(format!("{error:#}").contains("flush"), "{error:#}");
    }

    /// Transcript appends sync inline; a failed flush is returned by the append
    /// before a caller can update the derived index.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_append_in_a_request_reports_a_failed_device_flush() {
        let dir = tempdir().unwrap();
        transcript_that_cannot_be_flushed(dir.path());
        let (written, committed) = commit_writes_of(async {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x"))
        })
        .await;
        let error = written.expect_err("a failed device flush must fail the append");
        assert!(format!("{error:#}").contains("flush"), "{error:#}");
        committed.expect("an append flush is not deferred");
    }

    /// A healthy inline append succeeds inside the request durability scope.
    #[tokio::test]
    async fn an_append_in_a_request_succeeds_after_flushing_its_line() {
        let dir = tempdir().unwrap();
        let (written, committed) = commit_writes_of(async {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x"))
        })
        .await;
        written.unwrap();
        committed.expect("a synced write commits");
        let ids: Vec<String> = read_transcript(dir.path(), "s1")
            .unwrap()
            .iter()
            .map(|record| record.id.clone())
            .collect();
        assert_eq!(ids, vec!["m1".to_string()]);
    }

    /// An in-flight checkpoint for `message_id`, stamped `created_at`.
    fn inflight(session_id: &str, message_id: &str, created_at: &str) -> InflightRecord {
        let mut message = record(message_id, "partial");
        message.created_at = created_at.into();
        InflightRecord {
            schema: INFLIGHT_SCHEMA,
            session_id: session_id.into(),
            turn_id: Some("turn-1".into()),
            saved_at: created_at.into(),
            message,
        }
    }

    /// A checkpoint is part of what a request owes the device, so one that cannot
    /// reach it fails the request instead of answering success.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_request_whose_checkpoint_cannot_be_flushed_fails() {
        let dir = tempdir().unwrap();
        let path = inflight_path(dir.path(), "s1").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        // The temporary the writer creates, flushes and renames into place.
        std::os::unix::fs::symlink("/dev/null", path.with_extension("json.tmp")).unwrap();
        let record = inflight("s1", "m1", "2026-07-26T00:00:01.000Z");
        let (written, committed) =
            commit_writes_of(async { write_inflight(dir.path(), "s1", &record) }).await;
        assert!(written.is_ok(), "the write itself succeeds: {written:?}");
        let error = committed.expect_err("an unflushed checkpoint is not a saved checkpoint");
        assert!(format!("{error:#}").contains("flush"), "{error:#}");
    }

    /// Checkpoints of one file keep the order of the decisions that produced
    /// them, including when the earlier decision reaches its commit last: the
    /// state lock used to give that order and the commit no longer holds it.
    #[tokio::test]
    async fn a_checkpoint_decided_later_always_wins() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let first = inflight("s1", "m1", "2026-07-26T00:00:01.000Z");
        let second = inflight("s1", "m1", "2026-07-26T00:00:02.000Z");
        let (written, committed) = commit_writes_of(async {
            // Decided first, and it reaches its commit only after the second
            // decision has already replaced the file.
            write_inflight(&root, "s1", &first).unwrap();
            let later = {
                let (root, second) = (root.clone(), second.clone());
                // No request scope on this thread, so this one is written inline,
                // exactly as every checkpoint was before the wait moved.
                tokio::task::spawn_blocking(move || write_inflight(&root, "s1", &second))
            };
            later.await.unwrap().unwrap();
            Ok::<(), anyhow::Error>(())
        })
        .await;
        written.unwrap();
        committed.unwrap();
        let stored = read_inflight(&root, "s1").unwrap().unwrap();
        assert_eq!(
            stored.message.created_at, second.message.created_at,
            "a checkpoint decided earlier must not land on top of a later one"
        );
    }
    #[test]
    fn splice_retires_interspersed_checkpoint_and_dependents_in_one_pass() {
        let dir = tempdir().unwrap();
        let ts = "2026-07-26T00:00:00.000Z";
        let append_msg = |id: &str| {
            append_message(dir.path(), "s1", ts, &record(id, id)).unwrap();
        };
        let checkpoint = |id: &str,
                          through: &str,
                          coord: Option<i64>,
                          position: Option<CanonicalPosition>|
         -> CompactionRecord {
            CompactionRecord {
                id: id.into(),
                summary: format!("summary {id}"),
                first_kept_message_id: Some(through.into()),
                through_message_id: through.into(),
                through_coord: coord,
                through_position: position,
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
                created_at: ts.into(),
            }
        };
        append_msg("m1");
        append_msg("m2");
        // Filed before the discard range; the exact restamp a retained
        // all-legacy chain reproduces for m2 (retained coord 2).
        append_compaction(
            dir.path(),
            "s1",
            ts,
            &checkpoint(
                "cp-prior",
                "m2",
                Some(2),
                Some(CanonicalPosition {
                    anchor: 2,
                    local: 0,
                }),
            ),
        )
        .unwrap();
        append_msg("u3");
        append_msg("a3");
        append_msg("m4");
        // Interspersed before the final messages: coverage ends at m4,
        // at/after the discarded u3/a3 range, though no anchor names them.
        append_compaction(
            dir.path(),
            "s1",
            ts,
            &checkpoint("cp-cover", "m4", None, None),
        )
        .unwrap();
        // Dependent: its own coverage ends at m2, before the discard, but
        // it embeds the covered checkpoint's active tail and must fall
        // with it by poisoning.
        append_compaction(
            dir.path(),
            "s1",
            ts,
            &checkpoint("cp-dependent", "m2", None, None),
        )
        .unwrap();
        append_msg("m5");
        append_msg("m6");
        let path = transcript_path(dir.path(), "s1").unwrap();
        let original = fs::read_to_string(&path).unwrap();
        let discarded: std::collections::HashSet<String> =
            ["u3".to_string(), "a3".to_string()].into_iter().collect();
        let proof = prepare_splice_discard(
            dir.path(),
            "s1",
            &discarded,
            false,
            SpliceOverlayPolicy::Preserve,
        )
        .unwrap()
        .expect("one-pass splice applies with a covering checkpoint");
        let staged = fs::read_to_string(&proof.staged_tmp).unwrap();
        // Every earlier byte survives verbatim: the staged owner is the
        // original minus exactly the discarded rows and the retired
        // checkpoint lines, in original order.
        let expected: String = original
            .lines()
            .filter(|line| {
                !line.contains("\"u3\"")
                    && !line.contains("\"a3\"")
                    && !line.contains("cp-cover")
                    && !line.contains("cp-dependent")
            })
            .map(|line| format!("{line}\n"))
            .collect();
        assert_eq!(staged, expected);
        assert!(staged.contains("cp-prior"));
        assert!(matches!(
            commit_splice_discard(dir.path(), "s1", &proof).unwrap(),
            SpliceOutcome::Applied { .. }
        ));
        drop(proof);
        assert_eq!(fs::read_to_string(&path).unwrap(), expected);
        let leftovers: Vec<String> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp"))
            .collect();
        assert_eq!(leftovers, Vec::<String>::new(), "no staged temp survives");
    }
}

#[cfg(test)]
#[path = "transcripts_line_reader_tests.rs"]
mod line_reader_tests;

#[cfg(test)]
#[path = "transcripts_child_pack_tests.rs"]
mod child_pack_tests;
