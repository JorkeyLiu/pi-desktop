//! Bounded aggregate proof for retained packed-child frames, letting a
//! scoped turn/after splice skip re-reading frames that an
//! independent, complete verification already proved.
//!
//! A proof is created only at moments where every packed frame was fully
//! verified or freshly written by this process:
//!
//! * the rewrite funnel ([`super::write_transcript_with_compactions`]),
//!   where each frame body is serialized from the record being published
//!   and its index columns are projected from that same record; and
//! * an explicit scoped turn/after splice preparation that ran the
//!   strict per-frame hash+shape verification
//!   ([`super::child_pack::PackReader::verify_retained_frame_with_columns`]),
//!   planted only after that preparation's end-stamp recheck still
//!   matches under a key captured before the verification, and
//!   re-registered by such a splice's commit under the post-rename key.
//!
//! There is no whole-history-read seeding: ordinary reads never plant
//! a proof. Tail, legacy, and revision splices never use or plant one;
//! they always run the strict per-frame verification in preparation.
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
//! The proof is a derived cache in the same family as the layout and
//! snapshot caches, and it is also persisted — as a versioned sidecar
//! (`<session_id>.retained-proof.json` beside the transcript) holding
//! only the proof key stamps and the two digests above — so a verified
//! proof survives a restart and the first scoped delete after it can
//! reuse it at zero frame reads. The sidecar is never a message fact
//! and never a proof source on its own: a durable hit is accepted only
//! through the same [`lookup`] fence as a memory hit (exact current
//! key equality plus the current ordered packed refs hashing to the
//! proven digest), is re-seeded into memory, and remains subject to
//! the caller's stored-columns revalidation. A missing, corrupt,
//! wrong-schema, or stamp-mismatched sidecar is a plain miss and runs
//! the strict verification whose verdict is unchanged. Frames the
//! proof covers are still hash/shape verified at the moment the proof
//! is created; afterwards, a frame whose body alone is corrupted in
//! place (same length, same ref) is detected when the row is next
//! truly read, which fails closed there — the splice neither serves
//! nor alters the retained body, and the user explicitly accepted
//! that delayed detection for completely unrelated retained
//! sub-histories. Deleting a session removes its sidecar with the
//! transcript (see `super::remove_session_files` via [`forget`]).

use std::{
    collections::HashSet,
    io::Write as _,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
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

/// Durable sidecar schema. Bump on any incompatible shape change; a
/// reader that meets any other schema misses and runs strict
/// verification (the next successful plant rewrites the sidecar).
const DURABLE_SCHEMA: u64 = 1;
/// A durable sidecar is one stamp set plus two digests — a few hundred
/// bytes for any realistic pack-generation count. Anything larger is
/// not a sidecar this code wrote and is refused unread.
const MAX_DURABLE_BYTES: u64 = 1024 * 1024;
const MAX_DURABLE_PACKS: usize = 4096;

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

/// One persisted file stamp. Modification time is split into
/// seconds/nanoseconds since the Unix epoch so the restored
/// `SystemTime` compares exactly equal to a freshly captured one;
/// a pre-epoch mtime cannot be represented and simply never persists
/// (its proof stays memory-only / strict-verified).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DurableStamp {
    len: u64,
    modified_secs: u64,
    modified_nanos: u32,
    platform: String,
    volume_id: u64,
    file_id: String,
}

/// The on-disk sidecar: stamps and digests only — no frame bodies, no
/// message rows, nothing a transcript reader may treat as a message
/// fact. Unknown fields or a schema other than [`DURABLE_SCHEMA`]
/// refuse the whole file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DurableProofFile {
    schema: u64,
    session_id: String,
    owner: DurableStamp,
    packs: Vec<(u64, DurableStamp)>,
    packed_digest: String,
    columns_digest: String,
}

/// `<session_id>.retained-proof.json` beside the transcript, under the
/// same traversal-safe session-id rule as every other session file.
pub(crate) fn durable_path(data_dir: &Path, session_id: &str) -> Option<PathBuf> {
    super::path_for(data_dir, session_id, ".retained-proof.json").ok()
}

fn stamp_to_durable(stamp: &FileStamp) -> Option<DurableStamp> {
    let (len, modified, identity) = stamp;
    let FileIdentity::Available {
        platform,
        volume_id,
        file_id,
    } = identity
    else {
        return None;
    };
    let since_epoch = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(DurableStamp {
        len: *len,
        modified_secs: since_epoch.as_secs(),
        modified_nanos: since_epoch.subsec_nanos(),
        platform: (*platform).to_string(),
        volume_id: *volume_id,
        file_id: hex::encode(file_id),
    })
}

fn stamp_from_durable(stamp: &DurableStamp) -> Option<FileStamp> {
    if stamp.modified_nanos >= 1_000_000_000 {
        return None;
    }
    let modified =
        UNIX_EPOCH.checked_add(Duration::new(stamp.modified_secs, stamp.modified_nanos))?;
    let identity = FileIdentity::from_tokens(
        &stamp.platform,
        &format!("{:x}", stamp.volume_id),
        &stamp.file_id,
    )?;
    Some((stamp.len, modified, identity))
}

fn key_to_durable(
    key: &ProofKey,
    packed_digest: [u8; 32],
    columns_digest: [u8; 32],
) -> Option<DurableProofFile> {
    if key.packs.len() > MAX_DURABLE_PACKS {
        return None;
    }
    let mut packs = Vec::with_capacity(key.packs.len());
    for (gen, stamp) in &key.packs {
        packs.push((*gen, stamp_to_durable(stamp)?));
    }
    Some(DurableProofFile {
        schema: DURABLE_SCHEMA,
        session_id: key.session_id.clone(),
        owner: stamp_to_durable(&key.owner)?,
        packs,
        packed_digest: hex::encode(packed_digest),
        columns_digest: hex::encode(columns_digest),
    })
}

fn decode_digest(text: &str) -> Option<[u8; 32]> {
    let bytes = hex::decode(text).ok()?;
    let digest: [u8; 32] = bytes.try_into().ok()?;
    // Canonical lowercase only: anything else was not written by
    // `key_to_durable` and is treated as corruption, not a variant.
    if hex::encode(digest) != text {
        return None;
    }
    Some(digest)
}

/// Persist a proof that has already passed every planting fence in
/// the `store_*` callers. Best-effort derived state: any failure
/// (unrepresentable stamp, IO error) leaves the memory entry in place
/// and the next plant/strict pass overwrites or ignores the sidecar —
/// persistence failure never fails the splice/rewrite that proved it.
fn persist_durable(key: &ProofKey, packed_digest: [u8; 32], columns_digest: [u8; 32]) {
    let Some(file) = key_to_durable(key, packed_digest, columns_digest) else {
        return;
    };
    let Ok(raw) = serde_json::to_string(&file) else {
        return;
    };
    if raw.len() as u64 > MAX_DURABLE_BYTES {
        return;
    }
    let Some(path) = durable_path(Path::new(&key.data_dir), &key.session_id) else {
        return;
    };
    let persisted = (|| -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = child_pack::unique_tmp_path(&path.with_extension("retained-proof.tmp"));
        let written = (|| -> std::io::Result<()> {
            let mut writer = child_pack::create_new_file(&tmp).map_err(std::io::Error::other)?;
            writer.write_all(raw.as_bytes())?;
            writer.sync_data()?;
            Ok(())
        })();
        if let Err(error) = written {
            let _ = std::fs::remove_file(&tmp);
            return Err(error);
        }
        // Atomic replace of the whole sidecar: a crash leaves either
        // the previous complete proof or the new complete proof,
        // never a torn mix (and a torn file would miss anyway).
        if let Err(error) = super::swap_into_place(&tmp, &path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(std::io::Error::other(error));
        }
        if let Some(parent) = path.parent() {
            child_pack::fsync_dir(parent);
        }
        Ok(())
    })();
    if let Err(error) = persisted {
        tracing::warn!(%error, session_id = %key.session_id, "failed to persist retained proof sidecar");
    }
}

/// Load and strictly validate the durable sidecar against the CURRENT
/// key and packed digest. Any deviation — missing/unreadable/oversized
/// file, undecodable JSON, wrong schema, wrong session, non-canonical
/// digest, or any stamp byte differing from the current source — is a
/// plain miss. This is the sole durable entry point and it grants
/// nothing the in-memory [`lookup`] fence would not grant.
fn load_durable(
    data_dir: &Path,
    session_id: &str,
    current_key: &ProofKey,
    packed_digest: [u8; 32],
) -> Option<RetainedProof> {
    let path = durable_path(data_dir, session_id)?;
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_DURABLE_BYTES {
        return None;
    }
    let raw = std::fs::read_to_string(&path).ok()?;
    let file: DurableProofFile = serde_json::from_str(&raw).ok()?;
    if file.schema != DURABLE_SCHEMA
        || file.session_id != session_id
        || file.packs.len() > MAX_DURABLE_PACKS
    {
        return None;
    }
    let columns_digest = decode_digest(&file.columns_digest)?;
    if decode_digest(&file.packed_digest)? != packed_digest {
        return None;
    }
    let mut packs = Vec::with_capacity(file.packs.len());
    for (gen, stamp) in &file.packs {
        packs.push((*gen, stamp_from_durable(stamp)?));
    }
    let restored_key = ProofKey {
        data_dir: data_dir.to_string_lossy().into_owned(),
        session_id: session_id.to_string(),
        owner: stamp_from_durable(&file.owner)?,
        packs,
    };
    if restored_key != *current_key {
        return None;
    }
    Some(RetainedProof {
        packed_digest,
        columns_digest,
    })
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

pub(crate) fn within_evidence_bound(metas: &[ChildRefMeta]) -> bool {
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
#[cfg(test)]
pub(crate) fn packed_refs_digest_of(metas: &[ChildRefMeta]) -> [u8; 32] {
    packed_refs_digest(metas)
}

pub(crate) fn packed_refs_digest_hasher() -> Sha256 {
    let mut hasher = Sha256::new();
    hasher.update(PACKED_REFS_DOMAIN);
    hasher
}

pub(crate) fn update_packed_ref_digest(hasher: &mut Sha256, meta: &ChildRefMeta) {
    update_packed_refs_digest(hasher, meta);
}

fn packed_refs_digest(metas: &[ChildRefMeta]) -> [u8; 32] {
    let mut hasher = packed_refs_digest_hasher();
    for meta in metas {
        update_packed_refs_digest(&mut hasher, meta);
    }
    hasher.finalize().into()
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
    if let Ok(mut state) = proof_state().lock() {
        if let Some(position) = state
            .entries
            .iter()
            .position(|entry| entry.key == key && entry.packed_digest == packed_digest)
        {
            state.tick = state.tick.wrapping_add(1);
            let tick = state.tick;
            let entry = &mut state.entries[position];
            entry.last_used = tick;
            return Some(RetainedProof {
                packed_digest: entry.packed_digest,
                columns_digest: entry.columns_digest,
            });
        }
    }
    // Memory miss (cold process / evicted entry): the durable sidecar
    // may still hold a proof planted by a previous process. It is
    // admitted only through the identical fence above — restored key
    // exactly equal to the current key, packed digest exactly the
    // current refs' digest — and then re-seeded into memory so repeats
    // stay memory hits. Any sidecar deviation is a plain miss here.
    let proof = load_durable(data_dir, session_id, &key, packed_digest)?;
    insert_entry(key, proof.packed_digest, proof.columns_digest);
    Some(proof)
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

/// Register a proof from digests already folded for exactly `metas`
/// (the strict splice preparation folds both digests during its single
/// per-frame verification pass; a splice commit reuses the digests its
/// preparation confirmed), but ONLY under a key the caller
/// captured before deriving them and that still matches the source
/// now. A moved source (or a failed re-capture) stores nothing — the
/// proof is never re-keyed unconditionally to whatever the files
/// happen to be at store time. `metas` is used only for the evidence
/// bound; both digests arrive precomputed so no frame text is hashed
/// a second time here.
pub(crate) fn store_digest_with_captured_key(
    data_dir: &Path,
    session_id: &str,
    metas: &[ChildRefMeta],
    packed_digest: [u8; 32],
    columns_digest_value: [u8; 32],
    captured: &ProofKey,
) {
    if !within_evidence_bound(metas) {
        return;
    }
    if proof_key(data_dir, session_id).as_ref() != Some(captured) {
        return;
    }
    insert_entry(captured.clone(), packed_digest, columns_digest_value);
    persist_durable(captured, packed_digest, columns_digest_value);
}

/// Register a proof from digests already established for exactly `metas`:
/// the rewrite funnel (each packed row's columns folded into the digest
/// as its frame was written, under the write lock on just-published
/// files) and the splice-commit path (where the retained set and its
/// columns are unchanged by the rename and only the file-stamp key
/// moves; that caller re-verifies its captured key at insert).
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
    let packed_digest = packed_refs_digest(metas);
    insert_entry(key.clone(), packed_digest, columns_digest);
    persist_durable(&key, packed_digest, columns_digest);
}

fn clear_memory(data_dir: &Path, session_id: &str) {
    let data_dir = data_dir.to_string_lossy();
    if let Ok(mut state) = proof_state().lock() {
        state
            .entries
            .retain(|entry| entry.key.session_id != session_id || entry.key.data_dir != data_dir);
    }
}

fn remove_durable_file(path: &Path) {
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(path = %path.display(), %error, "retained proof cleanup failed");
        }
    }
}
/// Whether `name` has exactly the shape [`super::child_pack::unique_tmp_path`]
/// generates for this session's sidecar publication temp:
/// `<session_id>.retained-proof.tmp` followed by
/// `.tmp<pid>-<counter>-<nanos>`, three non-empty decimal fields. A
/// bare preferred name, a partial or extended suffix, a non-decimal
/// field, or any other session's temp therefore never matches and is
/// never swept — only temps this code's own publication path could
/// have produced are removed.
fn is_durable_tmp_name(name: &str, session_id: &str) -> bool {
    let Some(rest) = name.strip_prefix(&format!("{session_id}.retained-proof.tmp.tmp")) else {
        return false;
    };
    let mut fields = rest.split('-');
    matches!(
        (fields.next(), fields.next(), fields.next(), fields.next()),
        (Some(pid), Some(counter), Some(nanos), None)
            if !pid.is_empty()
                && !counter.is_empty()
                && !nanos.is_empty()
                && pid.bytes().all(|byte| byte.is_ascii_digit())
                && counter.bytes().all(|byte| byte.is_ascii_digit())
                && nanos.bytes().all(|byte| byte.is_ascii_digit())
    )
}

/// Remove the durable sidecar plus every publication temp a crashed
/// [`persist_durable`] may have left for this session. Only names
/// matching [`is_durable_tmp_name`] exactly are swept. Best-effort:
/// failures are logged (above) and never change the outcome of the
/// deletion that triggered the sweep.
fn remove_durable_files(data_dir: &Path, session_id: &str) {
    let Some(path) = durable_path(data_dir, session_id) else {
        return;
    };
    remove_durable_file(&path);
    let Some(parent) = path.parent() else {
        return;
    };
    let entries = match std::fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            tracing::warn!(path = %parent.display(), %error, "retained proof temp sweep failed");
            return;
        }
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|name| is_durable_tmp_name(name, session_id))
        {
            remove_durable_file(&entry.path());
        }
    }
}

/// Drop a session's proof, memory and durable sidecar alike (session
/// deletion / full removal), including any crashed-persist temp
/// leftovers. Removal is best-effort: a leftover file can only ever
/// miss (its session's files are gone, so no key can reconstruct),
/// never grant a proof, and a cleanup failure never alters the
/// deletion's semantics — it only leaves a diagnosable warning.
pub(crate) fn forget(data_dir: &Path, session_id: &str) {
    clear_memory(data_dir, session_id);
    remove_durable_files(data_dir, session_id);
}

/// Test-only cold-process simulation: drop the in-memory entry but
/// keep the durable sidecar, exactly as a restart would.
#[cfg(test)]
pub(crate) fn forget_in_memory_only_for_test(data_dir: &Path, session_id: &str) {
    clear_memory(data_dir, session_id);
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
