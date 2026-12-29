//! Transient durable intent for one scoped transcript publication: a
//! scoped delete, a revision activation, or a truncation.
//!
//! A scoped delete publishes the new transcript file first and commits
//! its database index transaction second (the file is the authority).
//! Death — or an in-process commit failure — between the rename and
//! the commit would otherwise strand stale index rows behind a file
//! that no longer contains them. This intent closes that window: it
//! is written durably (temp file synced, renamed, directory synced
//! with a checked sync where the platform supports one) inside the
//! session write lock *before* the transcript rename, records the
//! pre/post source stamps plus constant ordered-identity digests and
//! counts for the pre/post physical sequences (never a whole
//! survivor id list, so near-tail deletions stay small), the exact
//! discarded ids with their pre positions, and the exact retired
//! roots. It is unlinked only after the database transaction has
//! committed durably (scoped synchronous=FULL commit, see the
//! sessions-side clear helper; no global WAL checkpoint runs). It is never a message fact, never a schema object,
//! and carries no per-message shadow state beyond the one operation's
//! discarded ids and retired roots, bounded below.
//!
//! Recovery (sessions-side) recomputes the ordered-identity digests
//! of the transient live file/database id sequences, compares them
//! to the stored pre/post digests (full sequences or exact prefixes
//! when a newer-append suffix is present on both sides), and only
//! then deletes by the stored discarded ids. Anything else strictly
//! reconciles against the live file or fences fail-closed; a stale
//! plan is never applied to drifted state and no sequence-range
//! delete can erase newer rows.
//!
//! Schema 2 carries one additive sibling, `operation` (absent on
//! schema-2 files written before revision/truncate coverage, read
//! back as a delete): a revision activation or a truncation records
//! an explicit replay plan instead of the delete algebra. The plan
//! binds the *content* of both sides — a chained digest over each
//! row's id plus its full record serialization (blocks, meta, tool
//! arguments/results, announce order, context anchor — everything
//! the `messages` index projection collapses away), over the
//! effective record sequences reads present, plus a parallel digest
//! of the compaction chains — so identical ids with different
//! payloads, and equal counts with equal metadata, can never
//! certify the wrong side. It also carries the exact
//! turn-ownership map (the payload cannot derive turn ids), the
//! archived-branch payloads the publication must store (appended to
//! the revisions file only *after* the publish, so a pre-publication
//! failure cannot overwrite the last-record-wins revision line the
//! old served state still reads), the running turn a truncate
//! aborts, and the post-publication revision-family rows. Replay
//! forwards to the published file only on an exact post-chain match
//! (appending the archived payloads, reseating under one FULL
//! transaction that revalidates inside the lock, flipping
//! `is_active`, retiring roots, applying the deferred abort, and
//! only then unlinking); an exact pre-chain match clears; anything
//! else fences fail-closed — there is no blind delete-style reseat
//! fallback for a plan, and a plan pending without durable evidence
//! fences the same way. The durable form is bounded (16 MiB):
//! a plan that cannot fit refuses *before* publication rather than
//! publishing without crash coverage. Older hosts reading a plan
//! file reject its self-check and fence the session — they never
//! serve it as a delete.
//!
//! Platform durability (caller fork still open — see the phase
//! report): on Unix the intent is directory-synced with a checked
//! sync, so the rename itself is power-loss durable. On Windows
//! there is no in-tree verified portable directory flush, so the
//! intent is written with the temp file `sync_all` + same-volume
//! rename + best-effort directory sync: that gives process/host
//! crash safety while the OS keeps running (the same app-crash
//! contract the SQLite WAL `NORMAL` commit mode provides), but it
//! does NOT claim power-loss namespace durability. No deletion is
//! refused for platform reasons and no stronger claim is made.

use std::fs::OpenOptions;
use std::io::{Read as _, Seek as _, Write as _};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::child_pack;

const SCHEMA: u64 = 2;
const DOMAIN: &[u8] = b"pi-desktop:scoped-delete-intent:v2\n";
const SEQ_DOMAIN: &[u8] = b"pi-desktop:scoped-delete-intent-seq:v2\n";
/// Hard payload bound: an intent past it is an explicit
/// pre-publication error on every platform (never a silent legacy
/// publish without crash coverage), rather than growing unbounded
/// with session size. With digests instead of a survivor id list,
/// only genuinely huge discard/root sets can reach it.
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_DISCARDED: usize = 1_000_000;
const MAX_RETIRED_ROOTS: usize = 100_000;
const MAX_ARCHIVED_BRANCHES: usize = 64;
const MAX_ARCHIVED_MESSAGES: usize = 200_000;
const MAX_TURN_MAP: usize = 1_000_000;
const MAX_FAMILY_ROWS: usize = 100_000;
const MAX_SEQUENCE: u64 = 4_000_000;
const SUFFIX: &str = ".scoped-delete-intent.json";

/// Ordered-identity digest of one physical id sequence: domain
/// framing, the count, then each id length-prefixed. Constant size
/// regardless of sequence length. Recovery recomputes this over
/// transient live sequences (full, or an exact prefix when a
/// newer-append suffix follows) and compares to the stored value.
pub(crate) fn seq_digest(ids: &[String]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(SEQ_DOMAIN);
    hasher.update((ids.len() as u64).to_le_bytes());
    for id in ids {
        hasher.update((id.len() as u64).to_le_bytes());
        hasher.update(id.as_bytes());
    }
    hasher.finalize().into()
}

fn seq_digest_hex(ids: &[String]) -> String {
    hex::encode(seq_digest(ids))
}

const CHAIN_DOMAIN: &[u8] = b"pi-desktop:scoped-publication-chain:v1\n";

/// One row's full canonical record, hashed into the content chain.
///
/// The chain binds the *entire* `MessageRecord` serialization — blocks
/// (text/thinking/tool_call/attachment/hosted-search), meta (status,
/// usage, model/provider, error, revision stamps, tool-call ids,
/// provenance), announce order and context anchor — not merely the
/// projected `messages` index columns. Distinct semantic payloads
/// that collapse under the index projection (e.g. different thinking,
/// attachments, tool arguments/results, announce/anchor) must digest
/// differently, or replay could certify the wrong side. serde_json
/// here has no `preserve_order`, so object keys serialize sorted and
/// the bytes are deterministic for a given record value; records are
/// built by `ui_to_record` / read back through the same structs on
/// both sides.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ChainRow {
    pub(crate) id: String,
    /// Deterministic serialization of the full `MessageRecord`.
    pub(crate) record_json: Vec<u8>,
}

impl ChainRow {
    pub(crate) fn of(record: &super::MessageRecord) -> Self {
        Self {
            id: record.id.clone(),
            record_json: serde_json::to_vec(record).unwrap_or_default(),
        }
    }
}

/// Chained content digest of one physical row sequence: domain
/// framing, the row count, then per row the id and full record bytes
/// length-prefixed. Unlike the identity digest, equal ids with
/// different payloads digest differently — this is what lets replay
/// tell an activation whose rows share ids with the previous branch
/// from the branch it replaced. Streaming: rows are folded one at a
/// time, so neither side materializes a shadow copy.
pub(crate) struct ChainDigest {
    hasher: Sha256,
    count: u64,
}

impl ChainDigest {
    pub(crate) fn new() -> Self {
        let mut hasher = Sha256::new();
        hasher.update(CHAIN_DOMAIN);
        Self { hasher, count: 0 }
    }

    pub(crate) fn push(&mut self, row: &ChainRow) {
        let part = |hasher: &mut Sha256, bytes: &[u8]| {
            hasher.update((bytes.len() as u64).to_le_bytes());
            hasher.update(bytes);
        };
        part(&mut self.hasher, row.id.as_bytes());
        part(&mut self.hasher, &row.record_json);
        self.count += 1;
    }

    pub(crate) fn finish(self) -> String {
        // Clone the running state so the row count is bound into the
        // sealed digest alongside the chained rows.
        let mut hasher = self.hasher.clone();
        hasher.update(self.count.to_le_bytes());
        hex::encode(hasher.finalize())
    }
}

/// Content-chain digest of a whole row sequence, in order.
pub(crate) fn chain_digest_hex(rows: &[ChainRow]) -> String {
    let mut chain = ChainDigest::new();
    for row in rows {
        chain.push(row);
    }
    chain.finish()
}

/// Content-chain digest of a compaction (checkpoint) chain: each
/// record's full serialization length-prefixed. Transcripts with the
/// same messages but different filed checkpoints must classify
/// differently — a truncate that drops a checkpoint anchored in the
/// discarded tail is a different publication than one that keeps it.
pub(crate) fn compaction_chain_digest_hex(compactions: &[super::CompactionRecord]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"pi-desktop:scoped-publication-compactions:v1\n");
    hasher.update((compactions.len() as u64).to_le_bytes());
    for record in compactions {
        let bytes = serde_json::to_vec(record).unwrap_or_default();
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    hex::encode(hasher.finalize())
}

/// How one archived-branch payload lands at forward completion: a
/// refresh overwrites the family's stored copy for an existing
/// `(root, index)` (last record wins, count updated), a mint inserts
/// the next index row (active only if the switch activates it).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum ArchiveMode {
    #[serde(rename = "refresh")]
    Refresh,
    #[serde(rename = "mint")]
    Mint,
}

/// One archived branch the publication stores after publishing: the
/// full payload rides in the journal so recovery can append it
/// verbatim. Appending before publication would overwrite the
/// last-record-wins revision line the still-served old state reads;
/// appending after is the only ordering that never leaks.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ArchivedBranch {
    pub(crate) root_user_id: String,
    pub(crate) revision_index: i64,
    pub(crate) created_at: String,
    pub(crate) mode: ArchiveMode,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) messages: Vec<super::MessageRecord>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub(crate) turns: std::collections::BTreeMap<String, String>,
    /// Durable staged segment binding this branch's payload when the
    /// payload rides in the publication stage file instead of the
    /// journal (see `stage_publication_plan`). When present,
    /// `messages`/`turns` above are empty in the journal form; the
    /// segment bytes are the exact revision line apply appends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) stage: Option<StageRef>,
}

/// One immutable segment of a publication stage file: byte offset
/// and length plus the sha256 of the segment bytes. The journal
/// carries only these digests/offsets — never a path — so a staged
/// payload can be verified byte-for-byte before any logical write,
/// and absence/corruption fences instead of guessing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StageRef {
    pub(crate) digest: String,
    pub(crate) offset: u64,
    pub(crate) len: u64,
}

impl StageRef {
    fn well_formed(&self) -> bool {
        self.len > 0
            && self.digest.len() == 64
            && self
                .digest
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    }
}

fn stage_file_well_formed(hex: &str) -> bool {
    hex.len() == 64
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

/// Publication turns as the journal must bind them: unique non-empty
/// ids and turn ids. Checked inline at plan time and again on the
/// materialized staged map at replay.
pub(crate) fn turn_map_well_formed(turn_map: &[(String, String)]) -> bool {
    let mut seen: std::collections::HashSet<&str> =
        std::collections::HashSet::with_capacity(turn_map.len());
    turn_map
        .iter()
        .all(|(id, turn)| !id.is_empty() && !turn.is_empty() && seen.insert(id.as_str()))
}

/// One `message_revisions` row. In `family_rows` it is the row as it
/// must stand after the publication, with a **stable** id: the
/// existing row id for preserved rows, or a UUID minted once at plan
/// time for new rows — replay reuses it verbatim, never a fresh
/// random per retry, so a post-commit crash replays to the identical
/// row. In `pre_family_rows` the id is informational only (commits
/// preserve row ids by index); classification compares the
/// `(index, is_active, count, created)` tuple.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FamilyRowPlan {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) root_user_id: String,
    pub(crate) revision_index: i64,
    pub(crate) is_active: bool,
    pub(crate) message_count: i64,
    pub(crate) created_at_ms: i64,
}

/// The explicit replay plan of a revision activation or a truncation
/// (schema-2 `operation` sibling). Binds both sides by content chain,
/// carries the exact turn-ownership map, the archived payloads, the
/// deferred running-turn abort, and the post-publication family rows
/// for the touched root(s). `#[serde(default)]` on the sibling keeps
/// pre-plan schema-2 files loading as deletions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PublicationPlan {
    pub(crate) kind: String,
    pub(crate) pre_chain: String,
    pub(crate) post_chain: String,
    pub(crate) pre_ids_digest: String,
    pub(crate) post_ids_digest: String,
    #[serde(default)]
    pub(crate) pre_compactions_chain: String,
    #[serde(default)]
    pub(crate) post_compactions_chain: String,
    #[serde(default)]
    pub(crate) turn_map: Vec<(String, String)>,
    /// Staged binding for `turn_map` when it rides in the stage file
    /// (large histories): `turn_map` is then empty in the journal
    /// form and the map materializes from the verified segment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) turn_stage: Option<StageRef>,
    #[serde(default)]
    pub(crate) archived: Vec<ArchivedBranch>,
    /// Whole-file sha256 naming the content-addressed stage blob
    /// (`<session>.pubstage-<hex>.bin`). Present exactly when any
    /// branch `stage` or `turn_stage` ref is present. The journal
    /// never carries a path; the blob location is derived from the
    /// data dir, the validated session id, and this digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) stage_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) abort_turn_id: Option<String>,
    #[serde(default)]
    pub(crate) touched_root: String,
    #[serde(default)]
    pub(crate) family_rows: Vec<FamilyRowPlan>,
    /// The touched family's rows as they stood before publication, so
    /// replay can prove the DB side is exactly pre- or post-switch
    /// (ids excluded: commits preserve row ids by index).
    #[serde(default)]
    pub(crate) pre_touched_family_rows: Vec<FamilyRowPlan>,
    /// Other families the publication archives in passing (dropped
    /// live branches): their rows before publication. Each row
    /// carries its own `root_user_id`.
    #[serde(default)]
    pub(crate) other_family_pre: Vec<FamilyRowPlan>,
    /// Those families' rows after publication (refresh = count only;
    /// mint = siblings deactivated, new row active — exactly what
    /// `archive_live_branch` left behind). Minted ids are minted once
    /// at plan time and reused verbatim by replay.
    #[serde(default)]
    pub(crate) other_family_post: Vec<FamilyRowPlan>,
    #[serde(default)]
    pub(crate) pre_family_rows: Vec<FamilyRowPlan>,
    /// Plain retired roots carried for symmetry with the delete
    /// algebra; plans retire nothing by root alone (dropped families
    /// keep their rows, archived in full).
    #[serde(default)]
    pub(crate) retire_roots: Vec<String>,
}

impl PartialEq for ArchivedBranch {
    fn eq(&self, other: &Self) -> bool {
        self.root_user_id == other.root_user_id
            && self.revision_index == other.revision_index
            && self.created_at == other.created_at
            && self.mode == other.mode
            && serde_json::to_vec(&self.messages).ok() == serde_json::to_vec(&other.messages).ok()
            && self.turns == other.turns
            && self.stage == other.stage
    }
}
impl PartialEq for PublicationPlan {
    fn eq(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.pre_chain == other.pre_chain
            && self.post_chain == other.post_chain
            && self.pre_ids_digest == other.pre_ids_digest
            && self.post_ids_digest == other.post_ids_digest
            && self.pre_compactions_chain == other.pre_compactions_chain
            && self.post_compactions_chain == other.post_compactions_chain
            && self.turn_map == other.turn_map
            && self.turn_stage == other.turn_stage
            && self.stage_file == other.stage_file
            && self.archived == other.archived
            && self.abort_turn_id == other.abort_turn_id
            && self.touched_root == other.touched_root
            && self.family_rows == other.family_rows
            && self.pre_family_rows == other.pre_family_rows
            && self.pre_touched_family_rows == other.pre_touched_family_rows
            && self.other_family_pre == other.other_family_pre
            && self.other_family_post == other.other_family_post
            && self.retire_roots == other.retire_roots
    }
}

impl PublicationPlan {
    pub(crate) fn well_formed(&self) -> bool {
        if self.pre_chain.is_empty()
            || self.post_chain.is_empty()
            || self.pre_ids_digest.is_empty()
            || self.post_ids_digest.is_empty()
            || self.pre_compactions_chain.is_empty()
            || self.post_compactions_chain.is_empty()
            || self.family_rows.len() > MAX_FAMILY_ROWS
            || self.pre_family_rows.len() > MAX_FAMILY_ROWS
            || self.pre_touched_family_rows.len() > MAX_FAMILY_ROWS
            || self.other_family_pre.len() > MAX_FAMILY_ROWS
            || self.other_family_post.len() > MAX_FAMILY_ROWS
        {
            return false;
        }
        // Staged form consistency: the stage file is named exactly
        // when at least one segment ref is present, and staged
        // branches/maps carry no inline payload beside their ref.
        let any_stage =
            self.turn_stage.is_some() || self.archived.iter().any(|branch| branch.stage.is_some());
        match &self.stage_file {
            Some(hex) if any_stage => {
                if !stage_file_well_formed(hex) {
                    return false;
                }
            }
            Some(_) => return false,
            None if any_stage => return false,
            None => {}
        }
        if let Some(stage) = &self.turn_stage {
            if !stage.well_formed() || !self.turn_map.is_empty() {
                return false;
            }
        } else {
            if self.turn_map.len() > MAX_TURN_MAP || !turn_map_well_formed(&self.turn_map) {
                return false;
            }
        }
        // Inline branches keep the interim payload bounds (only
        // legacy/interim writers produce them); staged branches are
        // bounded by the stage segment digest, not by count caps —
        // a history that worked before journaling must not gain a
        let mut inline_branches = 0usize;
        let mut archived_messages = 0usize;
        for branch in &self.archived {
            if branch.root_user_id.is_empty() {
                return false;
            }
            match &branch.stage {
                Some(stage) => {
                    if !stage.well_formed()
                        || !branch.messages.is_empty()
                        || !branch.turns.is_empty()
                    {
                        return false;
                    }
                }
                None => {
                    if branch.messages.is_empty() {
                        return false;
                    }
                    archived_messages += branch.messages.len();
                    inline_branches += 1;
                    if inline_branches > MAX_ARCHIVED_BRANCHES
                        || archived_messages > MAX_ARCHIVED_MESSAGES
                    {
                        return false;
                    }
                }
            }
        }
        true
    }
}

/// The operation payload a rename seam attaches to its publish. The
/// discarded list carries each id with its index in the pre-delete
/// physical sequence. `Payload::new` folds the caller's post id list
/// into a constant digest and drops the list — the durable form
/// never duplicates every survivor id.
#[derive(Debug, Clone)]
pub(crate) struct Payload {
    pub(crate) pre_stamp: String,
    pub(crate) post_stamp: String,
    pub(crate) discarded: Vec<(String, u64)>,
    pub(crate) pre_digest: String,
    pub(crate) post_digest: String,
    pub(crate) pre_count: u64,
    pub(crate) post_count: u64,
    pub(crate) retired_roots: Vec<String>,
    /// Explicit replay plan for revision activations and truncations;
    /// `None` is the original scoped-delete algebra.
    pub(crate) plan: Option<PublicationPlan>,
}

impl Payload {
    pub(crate) fn new(
        pre_stamp: String,
        discarded: Vec<(String, u64)>,
        post_ids: Vec<String>,
        retired_roots: Vec<String>,
    ) -> Self {
        let post_count = post_ids.len() as u64;
        let pre_count = post_count + discarded.len() as u64;
        // Fold discarded ids into the pre sequence at their recorded
        // positions, streaming the digest without materializing it.
        let mut by_position: Vec<&(String, u64)> = discarded.iter().collect();
        by_position.sort_by_key(|(_, position)| *position);
        let mut pre_hasher = Sha256::new();
        pre_hasher.update(SEQ_DOMAIN);
        pre_hasher.update(pre_count.to_le_bytes());
        let mut discarded_iter = by_position.into_iter().peekable();
        let mut post_iter = post_ids.iter();
        let mut well_formed = true;
        for position in 0..pre_count {
            let id: &str = match discarded_iter.peek() {
                Some((discarded_id, discarded_position)) if *discarded_position == position => {
                    discarded_iter.next();
                    discarded_id.as_str()
                }
                _ => match post_iter.next() {
                    Some(id) => id.as_str(),
                    None => {
                        well_formed = false;
                        ""
                    }
                },
            };
            pre_hasher.update((id.len() as u64).to_le_bytes());
            pre_hasher.update(id.as_bytes());
        }
        if discarded_iter.next().is_some() || post_iter.next().is_some() {
            well_formed = false;
        }
        // A malformed position set cannot produce a trustworthy pre
        // digest; store the empty digest so load-time validation and
        // recovery classification refuse it (fail-closed) instead of
        // trusting a partial fold. Callers build positions from the
        // exact pre sequence, so this is unreachable in practice.
        let pre_digest = if well_formed {
            hex::encode(pre_hasher.finalize())
        } else {
            String::new()
        };
        Self {
            pre_stamp,
            post_stamp: String::new(),
            discarded,
            pre_digest,
            post_digest: seq_digest_hex(&post_ids),
            pre_count,
            post_count,
            retired_roots,
            plan: None,
        }
    }

    /// A publication-plan payload: the delete algebra carries the
    /// pre/post stamps and id digests (kept for the stamp guard and
    /// the suffix-prefix read), while `plan` binds content chains,
    /// turn ownership, archived payloads, and the deferred abort.
    pub(crate) fn publication(
        pre_stamp: String,
        pre_rows: &[ChainRow],
        post_rows: &[ChainRow],
        plan: PublicationPlan,
    ) -> Self {
        let pre_ids: Vec<String> = pre_rows.iter().map(|row| row.id.clone()).collect();
        let post_ids: Vec<String> = post_rows.iter().map(|row| row.id.clone()).collect();
        let mut payload = Self::new(pre_stamp, Vec::new(), post_ids, Vec::new());
        payload.pre_digest = seq_digest_hex(&pre_ids);
        payload.pre_count = pre_rows.len() as u64;
        payload.plan = Some(plan);
        payload
    }
}

/// A loaded, self-checked intent.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Loaded {
    pub(crate) session_id: String,
    pub(crate) pre_stamp: String,
    pub(crate) post_stamp: String,
    pub(crate) discarded: Vec<(String, u64)>,
    pub(crate) pre_digest: String,
    pub(crate) post_digest: String,
    pub(crate) pre_count: u64,
    pub(crate) post_count: u64,
    pub(crate) retired_roots: Vec<String>,
    pub(crate) plan: Option<PublicationPlan>,
}

impl Payload {
    /// The in-memory pending-evidence form of this payload: the same
    /// transient metadata the durable intent carries, keyed to its
    /// session. Held only until the operation resolves (success or
    /// replay), so a lost/unavailable intent file can still be
    /// replayed by exact digests — never a per-message shadow state.
    pub(crate) fn into_loaded(self, session_id: &str) -> Loaded {
        Loaded {
            session_id: session_id.to_string(),
            pre_stamp: self.pre_stamp,
            post_stamp: self.post_stamp,
            discarded: self.discarded,
            pre_digest: self.pre_digest,
            post_digest: self.post_digest,
            pre_count: self.pre_count,
            post_count: self.post_count,
            retired_roots: self.retired_roots,
            plan: self.plan,
        }
    }
}

impl Loaded {
    /// Structural consistency: unique discarded ids at unique
    /// in-range positions, counts that add up, non-empty digests.
    pub(crate) fn well_formed(&self) -> bool {
        if let Some(plan) = &self.plan {
            return plan.well_formed()
                && plan.pre_ids_digest == self.pre_digest
                && plan.post_ids_digest == self.post_digest
                && (plan.kind == "activate" || plan.kind == "truncate")
                && self.discarded.is_empty();
        }
        if self.pre_digest.is_empty()
            || self.post_digest.is_empty()
            || self.pre_count > MAX_SEQUENCE
            || self.post_count + self.discarded.len() as u64 != self.pre_count
        {
            return false;
        }
        let mut seen_ids: std::collections::HashSet<&str> =
            std::collections::HashSet::with_capacity(self.discarded.len());
        let mut seen_positions: std::collections::HashSet<u64> =
            std::collections::HashSet::with_capacity(self.discarded.len());
        for (id, position) in &self.discarded {
            if *position >= self.pre_count
                || !seen_ids.insert(id.as_str())
                || !seen_positions.insert(*position)
            {
                return false;
            }
        }
        true
    }
}

/// Outcome of an intent write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Disposition {
    /// On disk: temp synced, renamed, and (where supported) the
    /// directory checked-synced. See the module header for the
    /// per-platform durability claim.
    Durable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct IntentFile {
    schema: u64,
    session_id: String,
    pre_stamp: String,
    post_stamp: String,
    discarded: Vec<(String, u64)>,
    pre_digest: String,
    post_digest: String,
    pre_count: u64,
    post_count: u64,
    retired_roots: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    operation: Option<PublicationPlan>,
    self_check: String,
}

pub(crate) fn intent_path(data_dir: &Path, session_id: &str) -> Option<PathBuf> {
    super::transcript_path(data_dir, session_id)
        .ok()
        .map(|path| path.with_extension("scoped-delete-intent.json"))
}

fn digest_part(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

#[allow(clippy::too_many_arguments)]
fn self_check(
    schema: u64,
    session_id: &str,
    pre_stamp: &str,
    post_stamp: &str,
    discarded: &[(String, u64)],
    pre_digest: &str,
    post_digest: &str,
    pre_count: u64,
    post_count: u64,
    retired_roots: &[String],
    operation: Option<&PublicationPlan>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(DOMAIN);
    hasher.update(schema.to_le_bytes());
    digest_part(&mut hasher, session_id.as_bytes());
    digest_part(&mut hasher, pre_stamp.as_bytes());
    digest_part(&mut hasher, post_stamp.as_bytes());
    digest_part(&mut hasher, pre_digest.as_bytes());
    digest_part(&mut hasher, post_digest.as_bytes());
    hasher.update(pre_count.to_le_bytes());
    hasher.update(post_count.to_le_bytes());
    hasher.update((discarded.len() as u64).to_le_bytes());
    for (id, position) in discarded {
        digest_part(&mut hasher, id.as_bytes());
        hasher.update(position.to_le_bytes());
    }
    hasher.update((retired_roots.len() as u64).to_le_bytes());
    for root in retired_roots {
        digest_part(&mut hasher, root.as_bytes());
    }
    match operation {
        None => hasher.update([0u8]),
        Some(plan) => {
            hasher.update([1u8]);
            digest_part(&mut hasher, plan.kind.as_bytes());
            digest_part(&mut hasher, plan.pre_chain.as_bytes());
            digest_part(&mut hasher, plan.post_chain.as_bytes());
            digest_part(&mut hasher, plan.pre_ids_digest.as_bytes());
            digest_part(&mut hasher, plan.post_ids_digest.as_bytes());
            digest_part(&mut hasher, plan.pre_compactions_chain.as_bytes());
            digest_part(&mut hasher, plan.post_compactions_chain.as_bytes());
            digest_part(&mut hasher, plan.touched_root.as_bytes());
            match &plan.abort_turn_id {
                Some(turn) => {
                    hasher.update([1u8]);
                    digest_part(&mut hasher, turn.as_bytes());
                }
                None => hasher.update([0u8]),
            }
            hasher.update((plan.turn_map.len() as u64).to_le_bytes());
            for (id, turn) in &plan.turn_map {
                digest_part(&mut hasher, id.as_bytes());
                digest_part(&mut hasher, turn.as_bytes());
            }
            hasher.update((plan.archived.len() as u64).to_le_bytes());
            for branch in &plan.archived {
                digest_part(&mut hasher, branch.root_user_id.as_bytes());
                hasher.update(branch.revision_index.to_le_bytes());
                digest_part(&mut hasher, branch.created_at.as_bytes());
                hasher.update([match branch.mode {
                    ArchiveMode::Refresh => 0u8,
                    ArchiveMode::Mint => 1u8,
                }]);
                match &branch.stage {
                    // Staged branch: bind the segment ref instead of
                    // the payload. The u64::MAX marker keeps this
                    // form disjoint from every inline form's message
                    // count, so legacy inline hashing is unchanged.
                    Some(stage) => {
                        hasher.update(u64::MAX.to_le_bytes());
                        digest_part(&mut hasher, stage.digest.as_bytes());
                        hasher.update(stage.offset.to_le_bytes());
                        hasher.update(stage.len.to_le_bytes());
                    }
                    None => {
                        hasher.update((branch.messages.len() as u64).to_le_bytes());
                        for message in &branch.messages {
                            digest_part(
                                &mut hasher,
                                serde_json::to_vec(message).unwrap_or_default().as_slice(),
                            );
                        }
                        hasher.update((branch.turns.len() as u64).to_le_bytes());
                        let mut turns: Vec<(&String, &String)> = branch.turns.iter().collect();
                        turns.sort();
                        for (id, turn) in turns {
                            digest_part(&mut hasher, id.as_bytes());
                            digest_part(&mut hasher, turn.as_bytes());
                        }
                    }
                }
            }
            hasher.update((plan.family_rows.len() as u64).to_le_bytes());
            for row in &plan.family_rows {
                digest_part(&mut hasher, row.id.as_bytes());
                hasher.update(row.revision_index.to_le_bytes());
                hasher.update([u8::from(row.is_active)]);
                hasher.update(row.message_count.to_le_bytes());
                hasher.update(row.created_at_ms.to_le_bytes());
            }
            hasher.update((plan.pre_family_rows.len() as u64).to_le_bytes());
            for row in &plan.pre_family_rows {
                digest_part(&mut hasher, row.id.as_bytes());
                hasher.update(row.revision_index.to_le_bytes());
                hasher.update([u8::from(row.is_active)]);
                hasher.update(row.message_count.to_le_bytes());
                hasher.update(row.created_at_ms.to_le_bytes());
            }
            hasher.update((plan.retire_roots.len() as u64).to_le_bytes());
            for root in &plan.retire_roots {
                digest_part(&mut hasher, root.as_bytes());
            }
            let mut hash_family = |list: &[FamilyRowPlan]| {
                hasher.update((list.len() as u64).to_le_bytes());
                for row in list {
                    digest_part(&mut hasher, row.id.as_bytes());
                    digest_part(&mut hasher, row.root_user_id.as_bytes());
                    hasher.update(row.revision_index.to_le_bytes());
                    hasher.update([u8::from(row.is_active)]);
                    hasher.update(row.message_count.to_le_bytes());
                    hasher.update(row.created_at_ms.to_le_bytes());
                }
            };
            hash_family(&plan.pre_touched_family_rows);
            hash_family(&plan.other_family_pre);
            hash_family(&plan.other_family_post);
            // Staged bindings are hashed only when present, so plans
            // written before staging hash byte-identically to before.
            if let Some(stage) = &plan.turn_stage {
                hasher.update([1u8]);
                digest_part(&mut hasher, stage.digest.as_bytes());
                hasher.update(stage.offset.to_le_bytes());
                hasher.update(stage.len.to_le_bytes());
            }
            if let Some(stage_file) = &plan.stage_file {
                hasher.update([2u8]);
                digest_part(&mut hasher, stage_file.as_bytes());
            }
        }
    }
    hex::encode(hasher.finalize())
}

fn within_bounds(discarded: &[(String, u64)], retired_roots: &[String]) -> bool {
    discarded.len() <= MAX_DISCARDED && retired_roots.len() <= MAX_RETIRED_ROOTS
}

fn plan_within_bounds(plan: &PublicationPlan) -> bool {
    plan.well_formed()
}

/// Write the intent: temp file, `sync_all`, rename over the intent
/// path, then a checked directory sync where the platform supports
/// one (best-effort directory sync otherwise — see the module header
/// for the unresolved Windows fork). A checked-sync failure
/// propagates (the caller must not rename yet). An over-bound
/// payload is an explicit error before anything is published —
/// never a silent legacy publish without crash coverage.
fn intent_file_bytes(session_id: &str, payload: &Payload) -> Result<Vec<u8>> {
    if !within_bounds(&payload.discarded, &payload.retired_roots)
        || payload
            .plan
            .as_ref()
            .is_some_and(|plan| !plan_within_bounds(plan))
        || payload.pre_count > MAX_SEQUENCE
        || payload.post_count > MAX_SEQUENCE
    {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} exceeds its payload bound; \
             refusing to publish without crash coverage"
        ));
    }
    let file = IntentFile {
        schema: SCHEMA,
        session_id: session_id.to_string(),
        pre_stamp: payload.pre_stamp.clone(),
        post_stamp: payload.post_stamp.clone(),
        discarded: payload.discarded.clone(),
        pre_digest: payload.pre_digest.clone(),
        post_digest: payload.post_digest.clone(),
        pre_count: payload.pre_count,
        post_count: payload.post_count,
        retired_roots: payload.retired_roots.clone(),
        operation: payload.plan.clone(),
        self_check: String::new(),
    };
    let file = IntentFile {
        self_check: self_check(
            file.schema,
            &file.session_id,
            &file.pre_stamp,
            &file.post_stamp,
            &file.discarded,
            &file.pre_digest,
            &file.post_digest,
            file.pre_count,
            file.post_count,
            &file.retired_roots,
            file.operation.as_ref(),
        ),
        ..file
    };
    let bytes = serde_json::to_vec(&file)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} exceeds its byte bound; \
             refusing to publish without crash coverage"
        ));
    }
    Ok(bytes)
}

/// The exact payload bounds `write_intent` enforces, checked
/// before the caller takes pending ownership: a refusal here must
/// leave no mark behind for a journal that was never written.
pub(crate) fn check_intent_bounds(session_id: &str, payload: &Payload) -> Result<()> {
    intent_file_bytes(session_id, payload).map(|_| ())
}

pub(crate) fn write_intent(
    data_dir: &Path,
    session_id: &str,
    payload: &Payload,
) -> Result<Disposition> {
    let Some(path) = intent_path(data_dir, session_id) else {
        return Err(anyhow!(
            "scoped-delete intent path unavailable for {session_id}; \
             refusing to publish without crash coverage"
        ));
    };
    let bytes = intent_file_bytes(session_id, payload)?;
    let parent = path.parent().context("intent path has no parent")?;
    std::fs::create_dir_all(parent)?;
    let tmp = child_pack::unique_tmp_path(&path);
    let written = (|| -> Result<()> {
        let mut handle = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .with_context(|| format!("create intent temp {}", tmp.display()))?;
        handle.write_all(&bytes)?;
        handle.sync_all()?;
        drop(handle);
        std::fs::rename(&tmp, &path)
            .with_context(|| format!("publish intent {}", path.display()))?;
        if child_pack::dir_sync_checked_supported() {
            child_pack::fsync_dir_checked(parent)
        } else {
            // No verified portable directory flush on this platform
            // (Windows fork pending caller disposition): the synced
            // temp + rename still journal the operation for
            // process/host-crash replay while the OS runs; only the
            // power-loss namespace claim is absent.
            child_pack::fsync_dir(parent);
            Ok(())
        }
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written?;
    Ok(Disposition::Durable)
}

/// Load and self-check one session's intent. Missing is `Ok(None)`;
/// corrupt, wrong-schema, over-bound, or self-check-failing content
/// is an error (fail-closed: the caller fences, never guesses).
pub(crate) fn load_intent(data_dir: &Path, session_id: &str) -> Result<Option<Loaded>> {
    let Some(path) = intent_path(data_dir, session_id) else {
        return Ok(None);
    };
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    if metadata.len() > MAX_BYTES {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} exceeds its byte bound"
        ));
    }
    let bytes = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    let file: IntentFile =
        serde_json::from_slice(&bytes).with_context(|| "parse scoped-delete intent")?;
    if file.schema != SCHEMA || file.session_id != session_id {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} has wrong schema or session"
        ));
    }
    let loaded = Loaded {
        session_id: file.session_id.clone(),
        pre_stamp: file.pre_stamp.clone(),
        post_stamp: file.post_stamp.clone(),
        discarded: file.discarded.clone(),
        pre_digest: file.pre_digest.clone(),
        post_digest: file.post_digest.clone(),
        pre_count: file.pre_count,
        post_count: file.post_count,
        retired_roots: file.retired_roots.clone(),
        plan: file.operation.clone(),
    };
    if !within_bounds(&file.discarded, &file.retired_roots)
        || file
            .operation
            .as_ref()
            .is_some_and(|plan| !plan_within_bounds(plan))
        || !loaded.well_formed()
    {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} exceeds its payload bound or is malformed"
        ));
    }
    let expected = self_check(
        file.schema,
        &file.session_id,
        &file.pre_stamp,
        &file.post_stamp,
        &file.discarded,
        &file.pre_digest,
        &file.post_digest,
        file.pre_count,
        file.post_count,
        &file.retired_roots,
        file.operation.as_ref(),
    );
    if expected != file.self_check {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} fails its self-check"
        ));
    }
    Ok(Some(loaded))
}

/// Directory-sync barrier after an intent unlink. On checked-sync
/// platforms the sync error propagates: until it lands the unlink
/// is not durable and a power loss could resurrect the journal, so
/// callers must not drop the evidence the journal references (a
/// publication stage blob) on the strength of an unsynced unlink.
/// On platforms without a checked directory sync there is no error
/// to propagate and the legacy best-effort sync stands.
fn sync_dir_after_intent_unlink(parent: &Path) -> Result<()> {
    if child_pack::dir_sync_checked_supported() {
        child_pack::fsync_dir_checked(parent)
            .with_context(|| format!("sync intent unlink in {}", parent.display()))
    } else {
        child_pack::fsync_dir(parent);
        Ok(())
    }
}

/// Remove the intent file (missing is fine) and durably sync the
/// unlink where the platform supports a checked directory sync.
/// A sync failure returns `Err` with the unlink possibly already
/// landed in the live namespace: callers retain the journal's
/// referenced evidence (stage blobs) and retry — a retry re-syncs
/// even when the file is already gone, so the barrier is never
/// skipped. Callers clear only after the database commit is
/// durable, and a lost unlink is covered by idempotent replay.
pub(crate) fn clear_intent(data_dir: &Path, session_id: &str) -> Result<()> {
    let Some(path) = intent_path(data_dir, session_id) else {
        return Ok(());
    };
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error).with_context(|| format!("remove {}", path.display()));
        }
    }
    if let Some(parent) = path.parent() {
        sync_dir_after_intent_unlink(parent)?;
    }
    Ok(())
}

/// Session ids with an intent file on disk, discovered by filename
/// (including sessions whose row the recovery may need to fence).
pub(crate) fn list_intent_sessions(data_dir: &Path) -> Vec<String> {
    let dir = super::base_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(sid) = name.strip_suffix(SUFFIX) {
            if !sid.is_empty() {
                out.push(sid.to_string());
            }
        }
    }
    out.sort();
    out
}

/// Remove leftover intent temp files from interrupted intent writes.
pub(crate) fn cleanup_stale_temps(data_dir: &Path) {
    let dir = super::base_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if (name.contains(SUFFIX) && name.contains(".tmp"))
            || (name.contains(".pubstage-") && name.contains(".tmp"))
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
static STAGE_MAX_WRITE_CHUNK: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static STAGE_MAX_READ_CHUNK: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[cfg(test)]
fn record_stage_write_chunk(len: usize) {
    STAGE_MAX_WRITE_CHUNK.fetch_max(len, std::sync::atomic::Ordering::Relaxed);
}

#[cfg(test)]
fn record_stage_read_chunk(len: usize) {
    STAGE_MAX_READ_CHUNK.fetch_max(len, std::sync::atomic::Ordering::Relaxed);
}

/// Bounded-auxiliary-memory evidence for tests: the largest single
/// read/write request the staging write and stage load paths have
/// presented since the last reset. Streaming implementations keep
/// both at the chunk bound regardless of blob size.
#[cfg(test)]
pub(crate) fn stage_io_chunk_stats_for_test() -> (usize, usize) {
    (
        STAGE_MAX_READ_CHUNK.load(std::sync::atomic::Ordering::Relaxed),
        STAGE_MAX_WRITE_CHUNK.load(std::sync::atomic::Ordering::Relaxed),
    )
}

#[cfg(test)]
pub(crate) fn reset_stage_io_chunk_stats_for_test() {
    STAGE_MAX_READ_CHUNK.store(0, std::sync::atomic::Ordering::Relaxed);
    STAGE_MAX_WRITE_CHUNK.store(0, std::sync::atomic::Ordering::Relaxed);
}

/// The content-addressed stage blob for one staged plan:
/// `<session>.pubstage-<whole-file-sha256>.bin` in the sessions base
/// dir. The journal carries only the digest; the path is always
/// derived here from the data dir and a validated session id, never
/// taken from journal content.
pub(crate) fn stage_path(data_dir: &Path, session_id: &str, stage_file: &str) -> Result<PathBuf> {
    if !stage_file_well_formed(stage_file) {
        return Err(anyhow!(
            "publication stage file name for {session_id} is malformed"
        ));
    }
    Ok(super::transcript_path(data_dir, session_id)?
        .with_extension(format!("pubstage-{stage_file}.bin")))
}

fn branch_record(branch: &ArchivedBranch) -> super::RevisionRecord {
    super::RevisionRecord {
        root_user_id: branch.root_user_id.clone(),
        revision_index: branch.revision_index,
        created_at: branch.created_at.clone(),
        messages: branch.messages.clone(),
        turns: branch
            .turns
            .iter()
            .map(|(id, turn)| (id.clone(), turn.clone()))
            .collect(),
    }
}

fn branch_line_bytes(record: &super::RevisionRecord) -> Result<Vec<u8>> {
    let mut line = super::tagged("revision", record)?.into_bytes();
    line.push(b'\n');
    Ok(line)
}

/// Chunk bound for every stage read/write request: auxiliary IO
/// memory stays at this size however large the staged history is.
/// Segment/record payloads themselves are the data being staged or
/// applied (already resident as records); they are never multiplied
/// into whole-blob buffers.
const STAGE_CHUNK: usize = 64 * 1024;

/// Discarding counter so payload sizes are measured by streaming
/// serialization instead of materializing a whole-payload `Vec`.
struct CountingWriter {
    count: u64,
}

impl std::io::Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.count += buf.len() as u64;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Write-through hasher: every staged byte updates the whole-file
/// digest and the current segment digest exactly once, as it is
/// written, so no whole-blob buffer ever exists.
struct HashingWriter<W: std::io::Write> {
    inner: W,
    whole: Sha256,
    segment: Sha256,
    segment_len: u64,
    offset: u64,
}

impl<W: std::io::Write> HashingWriter<W> {
    fn begin_segment(&mut self) {
        self.segment = Sha256::new();
        self.segment_len = 0;
    }

    fn end_segment(&mut self, offset: u64) -> StageRef {
        let reference = StageRef {
            digest: hex::encode(self.segment.clone().finalize()),
            offset,
            len: self.segment_len,
        };
        self.segment_len = 0;
        reference
    }
}

impl<W: std::io::Write> std::io::Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        // Forward in bounded pieces regardless of the caller's chunk
        // size (e.g. serde_json streaming a large string), so no
        // whole-segment write ever reaches the file.
        for chunk in buf.chunks(STAGE_CHUNK.max(1)) {
            #[cfg(test)]
            record_stage_write_chunk(chunk.len());
            self.whole.update(chunk);
            self.segment.update(chunk);
            self.inner.write_all(chunk)?;
            self.segment_len += chunk.len() as u64;
            self.offset += chunk.len() as u64;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

fn write_chunked<W: std::io::Write>(writer: &mut W, bytes: &[u8]) -> Result<()> {
    for chunk in bytes.chunks(STAGE_CHUNK) {
        writer.write_all(chunk)?;
    }
    Ok(())
}

/// Stream-hash an existing stage blob without loading it.
fn stream_file_sha256(path: &Path) -> Result<String> {
    let mut file = std::fs::File::open(path)
        .with_context(|| format!("read publication stage {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; STAGE_CHUNK];
    loop {
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        #[cfg(test)]
        record_stage_read_chunk(read);
        hasher.update(&chunk[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Stage a publication plan's oversize payloads into the durable
/// content-addressed blob BEFORE any pending mark or journal write,
/// when the inline journal form would exceed its bounds (byte bound
/// or the interim inline caps). Small plans stay inline, preserving
/// the interim journal readability. The blob is streamed to a temp
/// file in bounded chunks (hashing as it writes — segment bytes and
/// the whole-blob buffer never coexist), synced, renamed, and
/// directory-synced (checked where supported) before the plan is
/// mutated to reference it, so a failure here — including an
/// injected directory-sync failure — leaves the plan and the
/// session exactly as they stood. `force_turn_stage` stages the
/// turn map even when only the journal byte bound failed.
/// Returns whether anything was staged.
pub(crate) fn stage_publication_plan(
    data_dir: &Path,
    session_id: &str,
    plan: &mut PublicationPlan,
    force_turn_stage: bool,
) -> Result<bool> {
    if plan.stage_file.is_some() {
        return Ok(false);
    }
    let mut archived_bytes: u64 = 0;
    for branch in &plan.archived {
        archived_bytes += branch_line_bytes(&branch_record(branch))?.len() as u64;
    }
    let mut counter = CountingWriter { count: 0 };
    serde_json::to_writer(&mut counter, &plan.turn_map)?;
    let turn_bytes = counter.count;
    let caps_exceeded = plan.archived.len() > MAX_ARCHIVED_BRANCHES
        || plan
            .archived
            .iter()
            .map(|branch| branch.messages.len())
            .sum::<usize>()
            > MAX_ARCHIVED_MESSAGES
        || plan.turn_map.len() > MAX_TURN_MAP;
    if !caps_exceeded && !force_turn_stage && archived_bytes + turn_bytes <= MAX_BYTES / 2 {
        return Ok(false);
    }
    let stage_turns = !plan.turn_map.is_empty()
        && (force_turn_stage || plan.turn_map.len() > MAX_TURN_MAP || turn_bytes > 1024 * 1024);
    if plan.archived.is_empty() && !stage_turns {
        return Ok(false);
    }
    // Stream the blob to a temp file first; nothing is mutated
    // until the blob is durable under its content address.
    let parent = super::base_dir(data_dir);
    std::fs::create_dir_all(&parent)?;
    let preferred =
        super::transcript_path(data_dir, session_id)?.with_extension("pubstage-inflight.bin");
    let tmp = child_pack::unique_tmp_path(&preferred);
    let streamed = (|| -> Result<(String, Vec<StageRef>, Option<StageRef>)> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .with_context(|| format!("create stage temp {}", tmp.display()))?;
        let mut writer = HashingWriter {
            inner: std::io::BufWriter::with_capacity(STAGE_CHUNK, file),
            whole: Sha256::new(),
            segment: Sha256::new(),
            segment_len: 0,
            offset: 0,
        };
        let mut refs = Vec::with_capacity(plan.archived.len());
        for branch in &plan.archived {
            writer.begin_segment();
            let offset = writer.offset;
            let line = branch_line_bytes(&branch_record(branch))?;
            write_chunked(&mut writer, &line)?;
            refs.push(writer.end_segment(offset));
        }
        let turn_ref = if stage_turns {
            writer.begin_segment();
            let offset = writer.offset;
            serde_json::to_writer(&mut writer, &plan.turn_map)?;
            Some(writer.end_segment(offset))
        } else {
            None
        };
        writer.flush()?;
        writer.inner.get_ref().sync_all()?;
        let whole = hex::encode(writer.whole.clone().finalize());
        Ok((whole, refs, turn_ref))
    })();
    let (whole, refs, turn_ref) = match streamed {
        Ok(parts) => parts,
        Err(error) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(error)
                .with_context(|| format!("stage publication payload for {session_id}"));
        }
    };
    let dest = stage_path(data_dir, session_id, &whole)?;
    let already_staged = if dest.exists() {
        match stream_file_sha256(&dest) {
            Ok(existing) => existing == whole,
            Err(error) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(error);
            }
        }
    } else {
        false
    };
    if already_staged {
        let _ = std::fs::remove_file(&tmp);
    } else {
        let published = (|| -> Result<()> {
            if dest.exists() {
                // Same name, different bytes cannot happen for a
                // content address unless tampered with; replace it.
                std::fs::remove_file(&dest)
                    .with_context(|| format!("replace stage {}", dest.display()))?;
            }
            std::fs::rename(&tmp, &dest)
                .with_context(|| format!("publish stage {}", dest.display()))?;
            if child_pack::dir_sync_checked_supported() {
                child_pack::fsync_dir_checked(&parent)
            } else {
                child_pack::fsync_dir(&parent);
                Ok(())
            }
        })();
        if published.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        published.with_context(|| format!("stage publication payload for {session_id}"))?;
    }
    // The blob is durable; only now bind the plan to it.
    for (branch, reference) in plan.archived.iter_mut().zip(refs) {
        branch.messages.clear();
        branch.turns.clear();
        branch.stage = Some(reference);
    }
    if stage_turns {
        plan.turn_map.clear();
        plan.turn_stage = turn_ref;
    }
    plan.stage_file = Some(whole);
    Ok(true)
}

/// One archived branch materialized from a verified plan segment (or
/// its inline payload): the exact record apply appends, plus the
/// exact revision line bytes for staged branches.
pub(crate) struct StagedBranch {
    pub(crate) record: super::RevisionRecord,
    pub(crate) line: Vec<u8>,
    pub(crate) staged: bool,
}

/// A plan with every staged payload verified and materialized:
/// whole-file digest, per-segment digest/offset bounds, parsed
/// records bound to their branch headers, and a well-formed turn
/// map. Verification completes before the caller writes anything,
/// so corrupt/missing stage evidence fences with no archive append.
pub(crate) struct StagedPlan {
    pub(crate) turn_map: Vec<(String, String)>,
    pub(crate) branches: Vec<StagedBranch>,
}

/// Validate one segment range against the stage file's metadata
/// length BEFORE any bytes are read: a journal claiming a range
/// past EOF (or a zero/overflowing length) fails here, and no
/// allocation is ever sized by the claimed length.
fn validate_stage_range(reference: &StageRef, file_len: u64, what: &str) -> Result<()> {
    if reference.len == 0 {
        return Err(anyhow!("publication stage {what} length is zero"));
    }
    let end = reference
        .offset
        .checked_add(reference.len)
        .ok_or_else(|| anyhow!("publication stage {what} range overflows"))?;
    if end > file_len {
        return Err(anyhow!(
            "publication stage {what} range outside the stage file"
        ));
    }
    Ok(())
}

/// Read one verified segment in bounded chunks, hashing as it
/// reads. The returned bytes are the exact segment (retained for
/// the byte-identical archive append); allocation grows only with
/// bytes actually present in the file, never with claimed lengths.
fn read_stage_segment(
    file: &mut std::fs::File,
    reference: &StageRef,
    what: &str,
) -> Result<Vec<u8>> {
    file.seek(std::io::SeekFrom::Start(reference.offset))?;
    let mut hasher = Sha256::new();
    let mut bytes: Vec<u8> = Vec::new();
    let mut chunk = [0u8; STAGE_CHUNK];
    let mut remaining = reference.len;
    while remaining > 0 {
        let want = remaining.min(STAGE_CHUNK as u64) as usize;
        let read = file.read(&mut chunk[..want])?;
        if read == 0 {
            return Err(anyhow!(
                "publication stage {what} range outside the stage file"
            ));
        }
        #[cfg(test)]
        record_stage_read_chunk(read);
        hasher.update(&chunk[..read]);
        bytes.extend_from_slice(&chunk[..read]);
        remaining -= read as u64;
    }
    if hex::encode(hasher.finalize()) != reference.digest {
        return Err(anyhow!("publication stage {what} digest mismatch"));
    }
    Ok(bytes)
}

pub(crate) fn load_staged_plan(
    data_dir: &Path,
    session_id: &str,
    plan: &PublicationPlan,
) -> Result<StagedPlan> {
    let mut branches = Vec::with_capacity(plan.archived.len());
    let mut turn_map: Vec<(String, String)> = plan.turn_map.clone();
    match &plan.stage_file {
        None => {
            for branch in &plan.archived {
                if branch.stage.is_some() {
                    return Err(anyhow!(
                        "publication plan for {session_id} references a stage segment without a stage file"
                    ));
                }
                let record = branch_record(branch);
                let line = branch_line_bytes(&record)?;
                branches.push(StagedBranch {
                    record,
                    line,
                    staged: false,
                });
            }
        }
        Some(stage_file) => {
            let path = stage_path(data_dir, session_id, stage_file)?;
            let mut file = std::fs::File::open(&path)
                .with_context(|| format!("read publication stage {}", path.display()))?;
            let file_len = file.metadata()?.len();
            // Metadata first: every claimed range must fit the
            // actual file before a single segment byte is read.
            for branch in &plan.archived {
                if let Some(reference) = &branch.stage {
                    validate_stage_range(reference, file_len, "branch")?;
                }
            }
            if let Some(reference) = &plan.turn_stage {
                validate_stage_range(reference, file_len, "turn map")?;
            }
            // Whole-file digest streamed in bounded chunks.
            let mut hasher = Sha256::new();
            let mut chunk = [0u8; STAGE_CHUNK];
            file.seek(std::io::SeekFrom::Start(0))?;
            loop {
                let read = file.read(&mut chunk)?;
                if read == 0 {
                    break;
                }
                #[cfg(test)]
                record_stage_read_chunk(read);
                hasher.update(&chunk[..read]);
            }
            if hex::encode(hasher.finalize()) != *stage_file {
                return Err(anyhow!(
                    "publication stage file for {session_id} fails its whole-file digest"
                ));
            }
            for branch in &plan.archived {
                match &branch.stage {
                    Some(reference) => {
                        let segment = read_stage_segment(&mut file, reference, "branch")?;
                        let record: super::RevisionRecord = serde_json::from_slice(&segment)
                            .context("parse staged publication branch")?;
                        if record.root_user_id != branch.root_user_id
                            || record.revision_index != branch.revision_index
                            || record.created_at != branch.created_at
                        {
                            return Err(anyhow!(
                                "staged publication branch header mismatch for {session_id}"
                            ));
                        }
                        branches.push(StagedBranch {
                            record,
                            line: segment,
                            staged: true,
                        });
                    }
                    None => {
                        let record = branch_record(branch);
                        let line = branch_line_bytes(&record)?;
                        branches.push(StagedBranch {
                            record,
                            line,
                            staged: false,
                        });
                    }
                }
            }
            if let Some(reference) = &plan.turn_stage {
                let segment = read_stage_segment(&mut file, reference, "turn map")?;
                turn_map = serde_json::from_slice(&segment).context("parse staged turn map")?;
            }
        }
    }
    if !turn_map_well_formed(&turn_map) {
        return Err(anyhow!(
            "publication turn map for {session_id} is malformed"
        ));
    }
    Ok(StagedPlan { turn_map, branches })
}

/// Best-effort removal of one content-addressed stage blob. Callers
/// invoke this only after the referencing journal is durably gone
/// (intent unlink first), so a lost unlink keeps replay possible
/// and a removed blob can never strand a live intent. Only the
/// exact derived path for the given digest is touched.
pub(crate) fn remove_stage_file(data_dir: &Path, session_id: &str, stage_file: &str) {
    if !stage_file_well_formed(stage_file) {
        return;
    }
    let Ok(path) = stage_path(data_dir, session_id, stage_file) else {
        return;
    };
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            tracing::warn!(%error, path = %path.display(), "publication stage cleanup failed");
            return;
        }
    }
    if let Some(parent) = path.parent() {
        if child_pack::dir_sync_checked_supported() {
            let _ = child_pack::fsync_dir_checked(parent);
        } else {
            child_pack::fsync_dir(parent);
        }
    }
}

/// The stage digest named by one exact stage-blob filename for
/// `session_id` (`<session>.pubstage-<64-hex>.bin`), or `None` for
/// any other name. Reclaim matches this pattern exactly: temp
/// files, non-digest names, and other sessions' blobs never match,
/// so a shared digest across sessions can never cross-delete.
pub(crate) fn stage_blob_digest(file_name: &str, session_id: &str) -> Option<String> {
    let rest = file_name.strip_prefix(&format!("{session_id}.pubstage-"))?;
    let digest = rest.strip_suffix(".bin")?;
    stage_file_well_formed(digest).then(|| digest.to_string())
}

/// Test-only count of sessions-base-dir enumerations performed by
/// the stage-discovery helpers, keyed by data dir so parallel
/// tests on other temp dirs never pollute each other's counts.
#[cfg(test)]
static STAGE_DIR_SCANS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, usize>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
fn record_stage_dir_scan(data_dir: &Path) {
    let scans = STAGE_DIR_SCANS.get_or_init(|| std::sync::Mutex::new(Default::default()));
    let mut guard = scans
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard.entry(data_dir.display().to_string()).or_insert(0) += 1;
}

#[cfg(test)]
pub(crate) fn reset_stage_dir_scans_for_test(data_dir: &Path) {
    let scans = STAGE_DIR_SCANS.get_or_init(|| std::sync::Mutex::new(Default::default()));
    let mut guard = scans
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(data_dir.display().to_string(), 0);
}

#[cfg(test)]
pub(crate) fn stage_dir_scans_for_test(data_dir: &Path) -> usize {
    let scans = STAGE_DIR_SCANS.get_or_init(|| std::sync::Mutex::new(Default::default()));
    let guard = scans
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .get(&data_dir.display().to_string())
        .copied()
        .unwrap_or(0)
}

/// Exact-pattern stage blobs grouped by owning session id,
/// discovered in ONE enumeration of the sessions base dir
/// (open-time reclaim discovery, beside the intent scan). Ids are
/// returned unvalidated as filename prefixes; callers must
/// re-derive session paths through the validated session id and
/// re-match every path against that id before touching it.
pub(crate) fn stage_blob_groups(data_dir: &Path) -> Vec<(String, Vec<PathBuf>)> {
    #[cfg(test)]
    record_stage_dir_scan(data_dir);
    let dir = super::base_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut groups: std::collections::BTreeMap<String, Vec<PathBuf>> =
        std::collections::BTreeMap::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((sid, rest)) = name.split_once(".pubstage-") else {
            continue;
        };
        if sid.is_empty() {
            continue;
        }
        let Some(digest) = rest.strip_suffix(".bin") else {
            continue;
        };
        if !stage_file_well_formed(digest) {
            continue;
        }
        groups
            .entry(sid.to_string())
            .or_default()
            .push(entry.path());
    }
    for paths in groups.values_mut() {
        paths.sort();
    }
    groups.into_iter().collect()
}

/// Exact-pattern stage blob paths for one session, for reclaim.
/// Only `<session>.pubstage-<64-hex>.bin` names in the sessions
/// base dir match; the session prefix is this session's alone.
pub(crate) fn stage_blob_paths(data_dir: &Path, session_id: &str) -> Vec<PathBuf> {
    #[cfg(test)]
    record_stage_dir_scan(data_dir);
    let dir = super::base_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if stage_blob_digest(&name, session_id).is_some() {
            out.push(entry.path());
        }
    }
    out.sort();
    out
}
