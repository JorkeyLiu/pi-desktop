//! Transient durable intent for one scoped transcript deletion.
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
use std::io::Write as _;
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
        }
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
        }
    }
}

impl Loaded {
    /// Structural consistency: unique discarded ids at unique
    /// in-range positions, counts that add up, non-empty digests.
    pub(crate) fn well_formed(&self) -> bool {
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
    hex::encode(hasher.finalize())
}

fn within_bounds(discarded: &[(String, u64)], retired_roots: &[String]) -> bool {
    discarded.len() <= MAX_DISCARDED && retired_roots.len() <= MAX_RETIRED_ROOTS
}

/// Write the intent: temp file, `sync_all`, rename over the intent
/// path, then a checked directory sync where the platform supports
/// one (best-effort directory sync otherwise — see the module header
/// for the unresolved Windows fork). A checked-sync failure
/// propagates (the caller must not rename yet). An over-bound
/// payload is an explicit error before anything is published —
/// never a silent legacy publish without crash coverage.
pub(crate) fn write_intent(
    data_dir: &Path,
    session_id: &str,
    payload: &Payload,
) -> Result<Disposition> {
    if !within_bounds(&payload.discarded, &payload.retired_roots)
        || payload.pre_count > MAX_SEQUENCE
        || payload.post_count > MAX_SEQUENCE
    {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} exceeds its payload bound; \
             refusing to publish without crash coverage"
        ));
    }
    let Some(path) = intent_path(data_dir, session_id) else {
        return Err(anyhow!(
            "scoped-delete intent path unavailable for {session_id}; \
             refusing to publish without crash coverage"
        ));
    };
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
    };
    if !within_bounds(&file.discarded, &file.retired_roots) || !loaded.well_formed() {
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
    );
    if expected != file.self_check {
        return Err(anyhow!(
            "scoped-delete intent for {session_id} fails its self-check"
        ));
    }
    Ok(Some(loaded))
}

/// Remove the intent file (missing is fine). The unlink itself is
/// not the durability gate — callers clear only after the database
/// commit is durable, and a lost unlink is covered by idempotent
/// replay — but the directory sync is still attempted checked on
/// supported platforms.
pub(crate) fn clear_intent(data_dir: &Path, session_id: &str) -> Result<()> {
    let Some(path) = intent_path(data_dir, session_id) else {
        return Ok(());
    };
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(error).with_context(|| format!("remove {}", path.display()));
        }
    }
    if let Some(parent) = path.parent() {
        if child_pack::dir_sync_checked_supported() {
            // Best-effort: replay is idempotent if this unlink is lost.
            let _ = child_pack::fsync_dir_checked(parent);
        } else {
            child_pack::fsync_dir(parent);
        }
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
        if name.contains(SUFFIX) && name.contains(".tmp") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}
