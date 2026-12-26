//! Refreshing a layout against the file on disk: identity/length gating,
//! disk-cache reuse, the copy-on-write demotion of a solely-held snapshot
//! for in-place tail scan, and (under test) the owned refresh forms.

use std::{fs, path::Path, sync::Arc};

use anyhow::{Context, Result};

use super::super::transcript_path;
use super::{
    disk_cache::{load_layout_cache, store_layout_cache, LAYOUT_CACHE_MAX_LAG},
    identity::{file_identity, FileIdentity},
    resident::{layout_cache, layout_key, publish_layout, AppendEstimateBase, PublishExpectation},
    scan::scan_layout,
    TranscriptLayout,
};

pub(super) fn cache_rebuilt_layout(
    data_dir: &Path,
    session_id: &str,
    expected: PublishExpectation,
    layout: &Arc<TranscriptLayout>,
) {
    publish_layout(&layout_key(data_dir, session_id), expected, layout);
    if let Err(error) = store_layout_cache(data_dir, session_id, layout) {
        tracing::warn!(%error, "failed to persist rebuilt transcript layout cache");
    }
}

/// Refresh the supplied layout only after validating its file identity.
/// Production reads go through `session_layout`'s shared snapshot; this
/// owned form remains for tests.
#[cfg(test)]
pub fn refresh_layout(
    data_dir: &Path,
    session_id: &str,
    base: TranscriptLayout,
) -> Result<TranscriptLayout> {
    let shared = refresh_layout_shared(data_dir, session_id, Arc::new(base))?;
    Ok(Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone()))
}

pub(super) fn refresh_layout_shared(
    data_dir: &Path,
    session_id: &str,
    base: Arc<TranscriptLayout>,
) -> Result<Arc<TranscriptLayout>> {
    let path = transcript_path(data_dir, session_id)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Arc::new(TranscriptLayout::default()))
        }
        Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
    };
    refresh_with_identity_shared(
        data_dir,
        session_id,
        base,
        metadata.len(),
        file_identity(&path, &metadata),
    )
}

#[cfg(test)]
pub(super) fn refresh_with_identity(
    data_dir: &Path,
    session_id: &str,
    base: TranscriptLayout,
    length: u64,
    identity: FileIdentity,
) -> Result<TranscriptLayout> {
    let shared =
        refresh_with_identity_shared(data_dir, session_id, Arc::new(base), length, identity)?;
    Ok(Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone()))
}

fn refresh_with_identity_shared(
    data_dir: &Path,
    session_id: &str,
    base: Arc<TranscriptLayout>,
    length: u64,
    identity: FileIdentity,
) -> Result<Arc<TranscriptLayout>> {
    let path = transcript_path(data_dir, session_id)?;
    let mut shared =
        if identity.is_available() && base.identity == identity && base.file_len <= length {
            base
        } else {
            Arc::new(TranscriptLayout::empty(identity.clone()))
        };

    if !identity.is_available() {
        // Without a reliable identity, no existing offsets can be trusted.
        shared = Arc::new(TranscriptLayout::empty(identity));
    } else if shared.file_len == 0 {
        shared = Arc::new(
            load_layout_cache(data_dir, session_id, &identity, length)?
                .unwrap_or_else(|| TranscriptLayout::empty(identity.clone())),
        );
    }

    if length == shared.file_len {
        return Ok(shared);
    }
    let base_len = shared.file_len;
    // Copy-on-write: a uniquely owned Arc is mutated in place; a shared
    // snapshot held by old readers is cloned once so it stays stable.
    // The cache's own reference does not count as a reader: on this
    // mutation path only, take the cached snapshot out of its slot --
    // leaving a placeholder that retains the slot token -- so a
    // reader-free append can reuse the allocation, while publishers that
    // observed the slot in either state can still claim it on publish.
    // The lock is released before any scan I/O below.
    let demoted = {
        let key = layout_key(data_dir, session_id);
        layout_cache().lock().ok().and_then(|mut state| {
            let charged = match state.slots.get(&key) {
                Some(slot)
                    if slot
                        .layout
                        .as_ref()
                        .is_some_and(|entry| Arc::ptr_eq(entry, &shared)) =>
                {
                    Some(slot.estimated_bytes)
                }
                _ => None,
            }?;
            // The placeholder charges nothing while the append scan
            // runs; the refreshed snapshot is charged again on publish.
            state.resident_bytes = state.resident_bytes.saturating_sub(charged);
            match state.slots.get_mut(&key) {
                Some(slot) => {
                    // Capture O(1) accounting metadata from the
                    // snapshot being taken *before* the take, while
                    // its recorded charge is still on the slot: the
                    // placeholder carries it (charged at 0 meanwhile)
                    // so the append's publish can delta-charge
                    // without an `Arc` clone or a full re-walk.
                    let base = slot
                        .layout
                        .as_ref()
                        .map(|entry| AppendEstimateBase::capture(entry, charged));
                    slot.append_base = base;
                    slot.estimated_bytes = 0;
                    slot.layout.take().map(|entry| (slot.token, entry))
                }
                _ => None,
            }
        })
    };
    let mut placeholder_token = None;
    let owned = match demoted {
        Some((token, entry)) => {
            placeholder_token = Some(token);
            drop(shared);
            Arc::try_unwrap(entry).unwrap_or_else(|entry| (*entry).clone())
        }
        None => Arc::try_unwrap(shared).unwrap_or_else(|shared| (*shared).clone()),
    };
    let layout = match scan_layout(&path, owned) {
        Ok(layout) => layout,
        Err(error) => {
            // Do not leave the placeholder behind: the next read starts
            // cold instead of publishing over a slot nobody is refreshing.
            if let Some(token) = placeholder_token {
                let key = layout_key(data_dir, session_id);
                if let Ok(mut state) = layout_cache().lock() {
                    if matches!(
                        state.slots.get(&key),
                        Some(slot) if slot.layout.is_none() && slot.token == token
                    ) {
                        state.slots.remove(&key);
                    }
                }
            }
            return Err(error);
        }
    };
    if base_len == 0 || layout.file_len.saturating_sub(base_len) >= LAYOUT_CACHE_MAX_LAG {
        if let Err(error) = store_layout_cache(data_dir, session_id, &layout) {
            tracing::warn!(%error, "failed to persist transcript layout cache");
        }
    }
    Ok(Arc::new(layout))
}
