//! Bounded aggregate proof for retained packed-child frames, letting a
//! scoped turn/after (or tail) splice skip re-reading frames that an
//! independent, complete verification already proved.
//!
//! A proof is created only at moments where every packed frame was fully
//! verified or freshly written by this process:
//!
//! * the rewrite funnel ([`super::write_transcript_with_compactions`]),
//!   where each frame body is serialized from the record being published
//!   and its index columns are projected from that same record; and
//! * a splice preparation that ran the strict per-frame hash+shape
//!   verification ([`super::child_pack::PackReader::verify_retained_frame_with_columns`]),
//!   after which the verified columns are registered here.
//!
//! The proof itself is one bounded aggregate per session: a key pinning
//! the exact source files (owner identity/length/mtime plus every pack
//! generation's, mirroring `transcript_source_stamp`), a digest over the
//! ordered packed-ref identities `(id, gen, off, len, pay)`, and a digest
//! over the ordered index columns derived at proof time. No frame bodies
//! and no copies of child history are retained. A lookup recomputes the
//! key and the packed-ref digest from the *current* files and layout
//! metas and compares; any append, repack, in-place edit, or ref tamper
//! moves the key or the digest and the proof misses, sending the caller
//! down the existing strict verification. The database is never the
//! proof's source: the columns digest is compared against digests of the
//! stored rows only as a drift check, exactly as the strict path compares
//! stored rows against frame-derived columns.
//!
//! This is a process-local derived cache in the same family as the layout
//! and snapshot caches: it is never persisted, never trusted across a
//! stamp change, and a miss always runs the strict verification whose
//! verdict is unchanged. Frames the proof covers are still hash/shape
//! verified at the moment the proof is created; afterwards, a frame
//! whose body alone is corrupted in place (same length, same ref) is
//! detected when the row is next truly read, which fails closed there —
//! the splice neither serves nor alters the retained body, and the user
//! explicitly accepted that delayed detection for completely unrelated
//! retained sub-histories.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

use sha2::{Digest, Sha256};

use super::{
    child_pack::{self, ChildRefMeta, IndexColumns},
    layout::{self, FileIdentity, TranscriptLayout},
};

/// Domain seed for the packed-ref identity digest.
const PACKED_REFS_DOMAIN: &[u8] = b"pi-desktop:retained-proof:packed-refs:v1\n";
/// Domain seed for the derived index-columns digest.
const COLUMNS_DOMAIN: &[u8] = b"pi-desktop:retained-proof:index-columns:v1\n";

/// Process-wide entry bound: one aggregate per recently spliced/republished
/// session is enough for the delete-after-delete sequences this accelerates.
const MAX_ENTRIES: usize = 64;
/// Per-entry bound on the aggregate evidence itself: the summed byte
/// length of the packed identities the digest covers (`id` + `pay` +
/// fixed-width fields per row). The proof retains only digests, so its
/// resident size is constant per session at any row count; this bound
/// caps the hashing work one lookup/store may do, sized from the
/// evidence actually hashed rather than the number of rows. 32 MiB of
/// identities is on the order of 300k packed rows — far past the largest
/// known delegations (22068 child rows) — and a source past it simply
/// takes the strict verification path, unchanged.
const MAX_AGGREGATE_EVIDENCE_BYTES: u64 = 32 * 1024 * 1024;

/// One frame identity file stamp: length, modification time, and stable
/// file identity — the same triple `transcript_source_stamp` fences on.
type FileStamp = (u64, SystemTime, FileIdentity);

/// The exact source a proof was created against. Capture it BEFORE the
/// verification it will vouch for, and store only when a re-capture after
/// verification still equals it — a source that moved during the work
/// is never planted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProofKey {
    data_dir: String,
    session_id: String,
    owner: FileStamp,
    packs: Vec<(u64, FileStamp)>,
}

/// One aggregate proof: digests only, never bodies or columns.
#[derive(Debug, Clone)]
struct ProofEntry {
    key: ProofKey,
    packed_digest: [u8; 32],
    columns_digest: [u8; 32],
    last_used: u64,
}

#[derive(Default)]
struct ProofState {
    entries: Vec<ProofEntry>,
    tick: u64,
}

fn proof_state() -> &'static Mutex<ProofState> {
    static STATE: OnceLock<Mutex<ProofState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(ProofState::default()))
}

/// A verified aggregate: the digests a splice may reuse instead of
/// re-reading every retained frame. Produced by [`lookup`] only when the
/// current source still matches the proof key and the current ordered
/// packed refs still hash to the proven digest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RetainedProof {
    pub(crate) packed_digest: [u8; 32],
    pub(crate) columns_digest: [u8; 32],
}

fn stamp_one(path: &Path) -> Option<FileStamp> {
    let metadata = std::fs::metadata(path).ok()?;
    let identity = layout::file_identity(path, &metadata);
    if !identity.is_available() {
        return None;
    }
    Some((metadata.len(), metadata.modified().ok()?, identity))
}

/// Capture the current proof key for one session. Callers capture
/// before verifying and re-capture after: equality is the planting
/// condition, and a failed or unequal re-capture stores nothing.
pub(crate) fn capture_key(data_dir: &Path, session_id: &str) -> Option<ProofKey> {
    proof_key(data_dir, session_id)
}

/// The current proof key for one session, or `None` when any component
/// lacks a usable identity (the proof is then unavailable, never guessed).
fn proof_key(data_dir: &Path, session_id: &str) -> Option<ProofKey> {
    let owner_path = super::transcript_path(data_dir, session_id).ok()?;
    let owner = stamp_one(&owner_path)?;
    let mut packs = Vec::new();
    for gen in child_pack::list_gens(data_dir, session_id) {
        let path = child_pack::pack_path(data_dir, session_id, gen).ok()?;
        packs.push((gen, stamp_one(&path)?));
    }
    Some(ProofKey {
        data_dir: data_dir.to_string_lossy().into_owned(),
        session_id: session_id.to_string(),
        owner,
        packs,
    })
}

/// The aggregate-evidence size of `metas`: every identity byte the
/// packed-refs digest hashes, summed. This is the quantity the proof
/// bound limits — a session with more, smaller rows is not penalized
/// for row count alone.
fn aggregate_evidence_bytes(metas: &[ChildRefMeta]) -> u64 {
    metas.iter().fold(0u64, |total, meta| {
        total.saturating_add((meta.id.len() + meta.pay.len() + 24) as u64)
    })
}

fn within_evidence_bound(metas: &[ChildRefMeta]) -> bool {
    !metas.is_empty() && aggregate_evidence_bytes(metas) <= MAX_AGGREGATE_EVIDENCE_BYTES
}

fn digest_part(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn digest_u64(hasher: &mut Sha256, value: u64) {
    hasher.update(value.to_le_bytes());
}

fn digest_i64(hasher: &mut Sha256, value: i64) {
    hasher.update(value.to_le_bytes());
}

fn digest_opt_str(hasher: &mut Sha256, value: Option<&str>) {
    match value {
        Some(text) => {
            hasher.update([1u8]);
            digest_part(hasher, text.as_bytes());
        }
        None => hasher.update([0u8]),
    }
}

/// Feed one packed-ref identity into a packed-refs digest hasher, in the
/// caller's (physical) order.
fn update_packed_refs_digest(hasher: &mut Sha256, meta: &ChildRefMeta) {
    digest_part(hasher, meta.id.as_bytes());
    digest_u64(hasher, meta.gen);
    digest_u64(hasher, meta.off);
    digest_u64(hasher, meta.len);
    digest_part(hasher, meta.pay.as_bytes());
}

/// Fold one row's projected index columns into a columns-digest hasher.
/// Shared by proof creation (columns derived from verified frames or
/// freshly written records) and by the splice's stored-row drift check
/// (columns read back from the `messages` table), so both sides hash the
/// identical encoding.
pub(crate) fn update_columns_digest(hasher: &mut Sha256, id: &str, columns: &IndexColumns) {
    digest_part(hasher, id.as_bytes());
    digest_part(hasher, columns.role.as_bytes());
    digest_opt_str(hasher, columns.tool_name.as_deref());
    hasher.update([u8::from(columns.is_error)]);
    digest_opt_str(hasher, columns.text.as_deref());
    digest_i64(hasher, columns.created_at_ms);
    digest_i64(hasher, columns.streaming);
}

pub(crate) fn columns_digest_hasher() -> Sha256 {
    let mut hasher = Sha256::new();
    hasher.update(COLUMNS_DOMAIN);
    hasher
}

/// Digest over the ordered packed-ref identities `metas` (physical order).
fn packed_refs_digest(metas: &[ChildRefMeta]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(PACKED_REFS_DOMAIN);
    for meta in metas {
        update_packed_refs_digest(&mut hasher, meta);
    }
    hasher.finalize().into()
}

/// Digest over the ordered index columns of `metas`, taking each row's
/// columns from `columns`. Returns `None` when any meta has no columns —
/// a partial map proves nothing.
pub(crate) fn columns_digest(
    metas: &[ChildRefMeta],
    columns: &HashMap<String, IndexColumns>,
) -> Option<[u8; 32]> {
    let mut hasher = columns_digest_hasher();
    for meta in metas {
        update_columns_digest(&mut hasher, &meta.id, columns.get(&meta.id)?);
    }
    Some(hasher.finalize().into())
}

/// Look up a proof for the current source and the ordered packed refs
/// `metas`: the current file stamps must equal the proven key and the
/// current refs must hash to the proven packed digest. Any miss is a
/// plain `None` — the caller runs the strict per-frame verification.
pub(crate) fn lookup(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
) -> Option<RetainedProof> {
    if !within_evidence_bound(metas) {
        return None;
    }
    let key = proof_key(data_dir, session_id)?;
    let packed_digest = packed_refs_digest(metas);
    let Ok(mut state) = proof_state().lock() else {
        return None;
    };
    let position = state
        .entries
        .iter()
        .position(|entry| entry.key == key && entry.packed_digest == packed_digest)?;
    state.tick = state.tick.wrapping_add(1);
    let tick = state.tick;
    let entry = &mut state.entries[position];
    entry.last_used = tick;
    Some(RetainedProof {
        packed_digest: entry.packed_digest,
        columns_digest: entry.columns_digest,
    })
}

fn insert_entry(key: ProofKey, packed_digest: [u8; 32], columns_digest: [u8; 32]) {
    let Ok(mut state) = proof_state().lock() else {
        return;
    };
    state.tick = state.tick.wrapping_add(1);
    let tick = state.tick;
    if let Some(entry) = state
        .entries
        .iter_mut()
        .find(|entry| entry.key.session_id == key.session_id && entry.key.data_dir == key.data_dir)
    {
        *entry = ProofEntry {
            key,
            packed_digest,
            columns_digest,
            last_used: tick,
        };
        return;
    }
    if state.entries.len() >= MAX_ENTRIES {
        if let Some(oldest) = state
            .entries
            .iter()
            .enumerate()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(index, _)| index)
        {
            state.entries.remove(oldest);
        }
    }
    state.entries.push(ProofEntry {
        key,
        packed_digest,
        columns_digest,
        last_used: tick,
    });
}

/// Register a proof from columns that were just independently derived for
/// exactly `metas` (freshly written records, or frames the strict
/// verification just hash/shape-verified). A columns map that does not
/// cover every meta registers nothing.
pub(crate) fn store(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
    columns: &HashMap<String, IndexColumns>,
) {
    if !within_evidence_bound(metas) {
        return;
    }
    let Some(columns_digest) = columns_digest(metas, columns) else {
        return;
    };
    store_with_digests(data_dir, session_id, metas, columns_digest);
}

/// Register a proof from columns derived for exactly `metas`, but ONLY
/// under a key the caller captured before deriving them and that still
/// matches the source now. A moved source (or a failed re-capture)
/// stores nothing — the proof is never re-keyed unconditionally to
/// whatever the files happen to be at store time.
pub(crate) fn store_with_captured_key(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
    columns: &HashMap<String, IndexColumns>,
    captured: &ProofKey,
) {
    if !within_evidence_bound(metas) {
        return;
    }
    if proof_key(data_dir, session_id).as_ref() != Some(captured) {
        return;
    }
    let Some(columns_digest) = columns_digest(metas, columns) else {
        return;
    };
    insert_entry(captured.clone(), packed_refs_digest(metas), columns_digest);
}

/// Register a proof from a digest already established for exactly
/// `metas`, but ONLY under a key captured immediately before the call
/// and re-verified equal at insert time. A source that moved between
/// capture and insert plants nothing — the key is never simply re-taken.
pub(crate) fn store_digest_with_captured_key(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
    columns_digest_value: [u8; 32],
    captured: &ProofKey,
) {
    if !within_evidence_bound(metas) {
        return;
    }
    if proof_key(data_dir, session_id).as_ref() != Some(captured) {
        return;
    }
    insert_entry(
        captured.clone(),
        packed_refs_digest(metas),
        columns_digest_value,
    );
}

/// Register a proof from digests already established for exactly `metas`
/// (the splice-commit path, where the retained set and its columns are
/// unchanged by the rename and only the file-stamp key moves).
pub(crate) fn store_with_digests(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
    columns_digest: [u8; 32],
) {
    if !within_evidence_bound(metas) {
        return;
    }
    let Some(key) = proof_key(data_dir, session_id) else {
        return;
    };
    insert_entry(key, packed_refs_digest(metas), columns_digest);
}

/// Drop a session's proof (session deletion / full removal).
pub(crate) fn forget(data_dir: &Path, session_id: &str) {
    let data_dir = data_dir.to_string_lossy();
    if let Ok(mut state) = proof_state().lock() {
        state
            .entries
            .retain(|entry| entry.key.session_id != session_id || entry.key.data_dir != data_dir);
    }
}

pub(crate) fn task_indices_without_accepted_overlay(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
) -> Option<HashSet<usize>> {
    let tasks = &layout.task_calls;
    if tasks.is_empty() {
        return Some(HashSet::new());
    }
    // Only rows that carry BOTH identities can be overlay candidates;
    // a candidate missing either one cannot be decided from layout
    // facts and blocks the whole shortcut (the caller then reads the
    // Task rows and lets the overlay itself decide, as before).
    let mut candidates: Vec<(String, String)> = Vec::with_capacity(tasks.len());
    for task in tasks {
        let delegation_id = task.delegation_id.as_deref()?;
        candidates.push((task.call_id.clone(), delegation_id.to_string()));
    }
    // The snapshots cache is the single acceptance authority: it holds
    // no entry for a pair with no accepted sidecar line (garbage,
    // foreign-session, newer-schema, and torn-tail lines never enter
    // it), so an absent pair is proven unoverlayable. Any cache error
    // makes every pair present — the shortcut then does not fire.
    let present =
        super::snapshots::overlay_candidates_present(data_dir, session_id, &candidates).ok()?;
    if present.len() != candidates.len() {
        return None;
    }
    let mut irrelevant = HashSet::new();
    for (task, is_present) in tasks.iter().zip(present.iter()) {
        if !is_present {
            irrelevant.insert(task.message_index);
        }
    }
    Some(irrelevant)
}
