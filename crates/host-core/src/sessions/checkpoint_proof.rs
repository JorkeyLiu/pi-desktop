//! Checkpoint proof resolution across the two prefix-proof schemes.
//!
//! A filed `CompactionSource.prefixDigest` names its scheme by tag (see
//! [`transcripts::prefix_digest`]): legacy mixed proofs (`sha256:<hex>`)
//! hash the full live line, children included, and keep that meaning
//! forever; main-only proofs (`sha256-main-v1:<hex>`) hash the parent-only
//! subsequence. Resolution dispatches per record, so a chain may mix both
//! schemes: `baseCheckpointId` must name the last *validated* record,
//! whichever scheme validated it.
//!
//! Callers that hold only the main projection ask [`needs_full_read`]
//! first. When it answers `false`, every record in the chain (and the
//! candidate, if any) decides from the main slice alone and child rows are
//! never consulted. When it answers `true`, the caller resolves against
//! the full mixed line instead — a legacy proof is never silently dropped
//! for want of a child row, and never silently re-interpreted as main-only.
//!
//! [`resolve_chain`] itself is scheme-complete on a full slice and filters
//! internally for main-only proofs, so a slice carrying extra child
//! structural rows (a runtime projection) still proves v1 records on
//! parent rows only.

use std::collections::HashSet;

use anyhow::{anyhow, Result};

use crate::db::Database;
use crate::transcripts::prefix_digest::{self, PrefixDigests, PrefixProofScheme};
use crate::transcripts::{self, CompactionRecord, CompactionSource, MessageRecord};

use super::compaction_valid_for_records;

/// Whether bytes exist past the layout's described prefix: a torn final
/// line (no terminator) is excluded by the layout but included by the
/// sequential reader, so an indexed read cannot vouch for the tail.
fn has_unaccounted_tail(db: &Database, session_id: &str) -> bool {
    let Ok(layout) = transcripts::layout::session_layout(db.data_dir(), session_id) else {
        return false;
    };
    let Ok(path) = transcripts::transcript_path(db.data_dir(), session_id) else {
        return false;
    };
    std::fs::metadata(&path).is_ok_and(|metadata| metadata.len() != layout.file_len)
}

/// One seam read's three faces: raw parent rows, the live parent rows
/// (dedupe + snapshot overlay, exactly as a full live read derives them),
/// and the filed compaction chain.
///
/// A torn/unaccounted tail takes the sequential read instead of the
/// indexed Main projection (filtered back to parent rows): the layout
/// stops before a torn final compaction line, and serving the indexed
/// chain alone would silently drop that checkpoint. A seam read that
/// fails to decode likewise falls back to the sequential reader, which
/// keeps the pre-split tolerance of skipping a malformed compaction
/// line instead of failing the whole read. These are the rare paths —
/// every terminated, layout-described, decodable file stays on the seam.
fn sequential_main(db: &Database, session_id: &str) -> Result<transcripts::TranscriptRead> {
    let mut read = transcripts::read_transcript_with_compactions(db.data_dir(), session_id)?;
    read.messages.retain(prefix_digest::is_main_row);
    Ok(read)
}
pub(crate) fn read_main(
    db: &Database,
    session_id: &str,
) -> Result<(
    Vec<MessageRecord>,
    Vec<MessageRecord>,
    Vec<CompactionRecord>,
)> {
    let read = if has_unaccounted_tail(db, session_id) {
        sequential_main(db, session_id)?
    } else {
        match transcripts::read_session_projection(
            db.data_dir(),
            session_id,
            transcripts::SessionProjection::Main,
        ) {
            Ok(read) => read,
            Err(_) => sequential_main(db, session_id)?,
        }
    };
    let mut live = super::dedupe_records(read.messages.clone());
    transcripts::snapshots::overlay(db.data_dir(), session_id, &mut live)?;
    Ok((read.messages, live, read.compactions))
}

/// Whether deciding this chain (and candidate) needs the full mixed line.
///
/// True when any source uses a non-main scheme (legacy or unknown tag), or
/// any record's through/first-kept anchor is absent from the main slice —
/// that anchor may be a child row the main projection cannot vouch for.
/// A deleted anchor also lands here; the full read then decides validity
/// exactly as it always has.
pub(crate) fn needs_full_read(
    main_records: &[MessageRecord],
    compactions: &[CompactionRecord],
    candidate: Option<&CompactionRecord>,
) -> bool {
    if let Some(source) = candidate.and_then(|record| record.source.as_ref()) {
        if prefix_digest::proof_scheme(&source.prefix_digest) != Some(PrefixProofScheme::Main) {
            return true;
        }
    }
    let main_ids: HashSet<&str> = main_records
        .iter()
        .map(|record| record.id.as_str())
        .collect();
    compactions.iter().any(|record| {
        record.source.as_ref().is_some_and(|source| {
            prefix_digest::proof_scheme(&source.prefix_digest) != Some(PrefixProofScheme::Main)
        }) || !main_ids.contains(record.through_message_id.as_str())
            || record
                .first_kept_message_id
                .as_ref()
                .is_some_and(|id| !main_ids.contains(id.as_str()))
    })
}

/// Digest passes for one resolution: at most one per scheme, each covering
/// exactly the anchors filed under that scheme (plus a caller's extra).
struct ChainProofs {
    mixed: Option<PrefixDigests>,
    main: Option<PrefixDigests>,
    /// Main-scheme tail digest, captured only when the caller also needs
    /// the capture tail from the same pass (see
    /// [`merged_resolve_and_capture_with_overlay`]). `None` on every
    /// other path.
    main_tail: Option<String>,
}

impl ChainProofs {
    fn capture(
        records: &[MessageRecord],
        compactions: &[CompactionRecord],
        extra: Option<(&str, PrefixProofScheme)>,
        want_main_tail: bool,
    ) -> Result<Self> {
        let mut mixed_anchors: Vec<&str> = Vec::new();
        let mut main_anchors: Vec<&str> = Vec::new();
        for record in compactions {
            if let Some(source) = record.source.as_ref() {
                match prefix_digest::proof_scheme(&source.prefix_digest) {
                    Some(PrefixProofScheme::Mixed) => {
                        mixed_anchors.push(source.through_message_id.as_str())
                    }
                    Some(PrefixProofScheme::Main) => {
                        main_anchors.push(source.through_message_id.as_str())
                    }
                    None => {}
                }
            }
        }
        if let Some((anchor, scheme)) = extra {
            match scheme {
                PrefixProofScheme::Mixed => mixed_anchors.push(anchor),
                PrefixProofScheme::Main => main_anchors.push(anchor),
            }
        }
        // The main pass additionally yields the tail digest when the
        // caller asked for it, so a caller that also captures a source
        // from this slice gets both from this one pass instead of
        // re-hashing the line.
        let main = if main_anchors.is_empty() && !want_main_tail {
            None
        } else {
            Some(prefix_digest::prefix_digests_main(
                records,
                &main_anchors,
                want_main_tail,
            )?)
        };
        let main_tail = if want_main_tail {
            main.as_ref()
                .and_then(|digests| digests.tail())
                .map(str::to_owned)
        } else {
            None
        };
        Ok(Self {
            mixed: if mixed_anchors.is_empty() {
                None
            } else {
                Some(prefix_digest::prefix_digests(
                    records,
                    &mixed_anchors,
                    false,
                )?)
            },
            main,
            main_tail,
        })
    }

    /// Whether the slice's digest at the source's anchor still equals the
    /// filed digest, under the source's own scheme. Unknown schemes and
    /// missing anchors never match.
    fn matches(&self, source: &CompactionSource) -> bool {
        let expected = source.prefix_digest.as_str();
        match prefix_digest::proof_scheme(expected) {
            Some(PrefixProofScheme::Mixed) => self
                .mixed
                .as_ref()
                .and_then(|digests| digests.digest_for(&source.through_message_id))
                .is_some_and(|digest| digest == expected),
            Some(PrefixProofScheme::Main) => self
                .main
                .as_ref()
                .and_then(|digests| digests.digest_for(&source.through_message_id))
                .is_some_and(|digest| digest == expected),
            None => false,
        }
    }
}

fn resolve_with_proofs_and_raw(
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    proofs: &ChainProofs,
    raw_proofs: Option<&ChainProofs>,
) -> Vec<CompactionRecord> {
    let mut resolved: Vec<CompactionRecord> = Vec::with_capacity(compactions.len());
    for record in compactions {
        // A source-less record never resolves into the effective chain:
        // it carries no proof, so it is quarantined here, and every later
        // record chained on it fails the base check below (its base no
        // longer names the last resolved record). A later independent
        // sourced record (base `null`, empty resolved prefix) still can.
        let keep = match record.source.as_ref() {
            None => false,
            Some(source) => {
                let base_matches = match &source.base_checkpoint_id {
                    None => resolved.is_empty(),
                    Some(id) => resolved.last().is_some_and(|base| &base.id == id),
                };
                base_matches
                    && source.through_message_id == record.through_message_id
                    && compaction_valid_for_records(record, records)
                    && (proofs.matches(source) || raw_proofs.is_some_and(|raw| raw.matches(source)))
            }
        };
        if keep {
            resolved.push(record.clone());
        }
    }
    resolved
}

/// The checkpoint chain the given live records validate, in filing order.
///
/// `records` is the live slice the caller decided on: the full mixed line
/// when [`needs_full_read`] fired, the main projection otherwise. Legacy
/// proofs hash `records` as-is; main-only proofs hash its parent
/// subsequence (computed inside the digest pass), so extra child rows in
/// `records` cannot move a v1 proof.
// Single-derivation entry kept for tests and callers holding no raw slice.
#[allow(dead_code)]
pub(crate) fn resolve_chain(
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    resolve_chain_with_overlay(records, None, compactions)
}

/// [`resolve_chain`] plus the snapshot-overlay derivation of the same
/// durable rows: `raw_records` is the deduped line *before* Task snapshot
/// overlay. A source proof filed while a covered Task row still read
/// `running` names that row's launch bytes; the accepted settlement
/// snapshot later replaces the row in the live slice, so the filed digest
/// can only ever match the raw derivation. Either derivation proves the
/// same durable line — tampering with a row matches neither — so a record
/// also validates when its digest matches `raw_records`, with every other
/// check (through anchor, first-kept, base chain) still judged on the
/// live slice. Callers that never overlay (or hold no raw slice) pass
/// `None` and keep the single-derivation rule.
pub(crate) fn resolve_chain_with_overlay(
    records: &[MessageRecord],
    raw_records: Option<&[MessageRecord]>,
    compactions: &[CompactionRecord],
) -> Result<Vec<CompactionRecord>> {
    let proofs = ChainProofs::capture(records, compactions, None, false)?;
    let raw_proofs = match raw_records {
        Some(raw) if !std::ptr::eq(raw, records) => {
            Some(ChainProofs::capture(raw, compactions, None, false)?)
        }
        _ => None,
    };
    Ok(resolve_with_proofs_and_raw(
        records,
        compactions,
        &proofs,
        raw_proofs.as_ref(),
    ))
}

/// Capture the boundary a new checkpoint is phrased against: the last
/// parent row of `main_records` under a main-only proof, chained onto the
/// last validated record. `None` when the line holds no parent row.
pub(crate) fn capture_source(
    main_records: &[MessageRecord],
    resolved: &[CompactionRecord],
) -> Result<Option<CompactionSource>> {
    let Some(last) = main_records.last() else {
        return Ok(None);
    };
    let digests = prefix_digest::prefix_digests_main(main_records, &[], true)?;
    Ok(Some(CompactionSource {
        through_message_id: last.id.clone(),
        prefix_digest: digests
            .tail()
            .expect("tail digest was requested above")
            .to_owned(),
        base_checkpoint_id: resolved.last().map(|base| base.id.clone()),
    }))
}

/// Capture a source at an explicit anchor row of the snapshot's parent
/// slice, for `session.getCompactionSource`'s optional anchored read.
///
/// The digest is the snapshot prefix digest at the anchor under the same
/// main-only scheme the tail capture uses (the snapshot serves parent
/// rows, so a child-row or absent anchor has no usable capture and
/// yields `None`). `base_checkpoint_id` is the caller-supplied tail
/// base — the checkpoint in force at the snapshot tail — passed through
/// unchanged even when the anchor precedes that base's boundary: the
/// anchor is a prefix position in the same snapshot, not a second
/// resolution with its own anchor-local base. Existing append
/// verification (base still last-validated, digest still matching)
/// remains the authority on whether a filing at this anchor lands.
pub(crate) fn capture_source_at(
    main_records: &[MessageRecord],
    base_checkpoint_id: Option<&str>,
    anchor: &str,
) -> Result<Option<CompactionSource>> {
    if main_records.is_empty() {
        return Ok(None);
    }
    let digests = prefix_digest::prefix_digests_main(main_records, &[anchor], false)?;
    Ok(digests.digest_for(anchor).map(|digest| CompactionSource {
        through_message_id: anchor.to_owned(),
        prefix_digest: digest.to_owned(),
        base_checkpoint_id: base_checkpoint_id.map(str::to_owned),
    }))
}

/// Resolve a filed chain and capture the next source from the *same*
/// slice in one main-scheme pass: the returned chain and source are
/// exactly what [`resolve_chain`]`(records, filed)` followed by
/// [`capture_source`]`(records, resolved)` produced, but the main
/// scheme encodes each row of the line once instead of hashing the
/// prefix through the last filed anchor and then the whole line again
/// for the tail. The legacy (mixed) pass, when the chain carries one,
/// keeps its own anchors-only walk exactly as before.
///
/// Only the main-scheme tail merges: `capture_source` over a *different*
/// slice than the resolution slice (the compaction-source finish's
/// full-read arm, whose proof slice is the full mixed line while the
/// captured source tails the parent slice) stays a separate pass, so
/// the two slices keep deciding exactly what they decided before.
///
/// `None` source exactly when the slice is empty, as before; otherwise
/// the anchor is the slice's last row and the digest its main-scheme
/// tail — callers pass the parent projection, so the anchor is the last
/// parent row. Mirroring [`capture_source`] row-for-row keeps this an
/// exact substitution on any slice, not only on parent slices.
// Test-only single-derivation entry: production callers hold (or can
// derive) the raw slice and use the `_with_overlay` form, so the bare
// form would be dead outside the differential tests below.
#[cfg(test)]
pub(crate) fn merged_resolve_and_capture(
    records: &[MessageRecord],
    filed: &[CompactionRecord],
) -> Result<(Vec<CompactionRecord>, Option<CompactionSource>)> {
    merged_resolve_and_capture_with_overlay(records, None, filed)
}

/// Resolve-and-capture as above, plus the snapshot-overlay derivation of
/// the same durable rows (see [`resolve_chain_with_overlay`]): a source
/// proof filed while a covered Task row still read `running` validates
/// against the raw slice, judged under the same one-pass main-tail
/// capture. Callers holding no raw slice pass `None`.
pub(crate) fn merged_resolve_and_capture_with_overlay(
    records: &[MessageRecord],
    raw_records: Option<&[MessageRecord]>,
    filed: &[CompactionRecord],
) -> Result<(Vec<CompactionRecord>, Option<CompactionSource>)> {
    let proofs = ChainProofs::capture(records, filed, None, true)?;
    let raw_proofs = match raw_records {
        Some(raw) if !std::ptr::eq(raw, records) => {
            Some(ChainProofs::capture(raw, filed, None, false)?)
        }
        _ => None,
    };
    let resolved = resolve_with_proofs_and_raw(records, filed, &proofs, raw_proofs.as_ref());
    let source = match records.last() {
        None => None,
        Some(last) => Some(CompactionSource {
            through_message_id: last.id.clone(),
            prefix_digest: proofs
                .main_tail
                .clone()
                .expect("main tail was requested above"),
            base_checkpoint_id: resolved.last().map(|base| base.id.clone()),
        }),
    };
    Ok((resolved, source))
}

/// The idempotent-replay / identity-conflict check for a candidate whose id
/// is already filed. `Ok(true)` when the filed record is the same
/// checkpoint (same summary, boundary, and source) and the append is a
/// no-op; a same-id record filed against anything else is a `CONFLICT`.
/// Runs before any digest work and needs no records slice.
pub(crate) fn replay_check(
    compactions: &[CompactionRecord],
    candidate: &CompactionRecord,
) -> Result<bool> {
    if let Some(existing) = compactions.iter().find(|record| record.id == candidate.id) {
        if existing.summary != candidate.summary
            || existing.through_message_id != candidate.through_message_id
            || existing.source != candidate.source
        {
            return Err(anyhow!(
                "CONFLICT: checkpoint {} is already durably filed against another boundary",
                candidate.id
            ));
        }
        return Ok(true);
    }
    Ok(false)
}

/// Verify a source-bearing candidate against the live records the caller
/// selected (full or main, per [`needs_full_read`]). Returns `true` when
/// the candidate is already filed identically (see [`replay_check`]).
///
/// `raw_records` is the deduped line *before* Task snapshot overlay —
/// the same second derivation reads accept in
/// [`resolve_chain_with_overlay`]. A proof filed while a covered Task
/// row still read `running` names the launch bytes, which only the raw
/// slice still holds after settlement; verifying writes live-only would
/// reject replays and successors that reads serve. The raw derivation
/// is therefore threaded through both the resolution (so a replay is
/// granted only when the filed record still resolves, raw-aware) and
/// the candidate digest check. Everything else — base chain, through
/// anchor, first-kept — stays judged on the live slice, exactly as on
/// reads; tampering with a row matches neither derivation.
pub(crate) fn verify_candidate(
    records: &[MessageRecord],
    raw_records: Option<&[MessageRecord]>,
    compactions: &[CompactionRecord],
    candidate: &CompactionRecord,
) -> Result<bool> {
    // A new checkpoint must carry the source it was captured from: a
    // source-less candidate is refused outright, never filed under an
    // anchor-only rule and never granted a replay of a raw-filed line.
    let Some(source) = candidate.source.as_ref() else {
        return Err(anyhow!("CONFLICT: checkpoint carries no source"));
    };
    if source.through_message_id != candidate.through_message_id {
        return Err(anyhow!(
            "CONFLICT: the checkpoint source names another boundary than the checkpoint"
        ));
    }
    // Identity first (a changed same-id candidate conflicts here), but
    // replay grants nothing by itself: an identical re-append only
    // no-ops when the already-filed record still resolves in the chain
    // under today's records. A replay whose base is now quarantined,
    // or whose proven prefix no longer matches, conflicts below instead
    // of bypassing the dependency check.
    let is_replay = replay_check(compactions, candidate)?;
    let extra = prefix_digest::proof_scheme(&source.prefix_digest)
        .map(|scheme| (source.through_message_id.as_str(), scheme));
    let proofs = ChainProofs::capture(records, compactions, extra, false)?;
    let raw_proofs = match raw_records {
        Some(raw) if !std::ptr::eq(raw, records) => {
            Some(ChainProofs::capture(raw, compactions, extra, false)?)
        }
        _ => None,
    };
    let resolved = resolve_with_proofs_and_raw(records, compactions, &proofs, raw_proofs.as_ref());
    if is_replay {
        if resolved.iter().any(|record| record.id == candidate.id) {
            return Ok(true);
        }
        return Err(anyhow!(
            "CONFLICT: the checkpoint in force at this boundary changed since it was captured"
        ));
    }
    let base_matches = match &source.base_checkpoint_id {
        None => resolved.is_empty(),
        Some(id) => resolved.last().is_some_and(|base| &base.id == id),
    };
    if !base_matches {
        return Err(anyhow!(
            "CONFLICT: the checkpoint in force at this boundary changed since it was captured"
        ));
    }
    if proofs.matches(source) || raw_proofs.as_ref().is_some_and(|raw| raw.matches(source)) {
        Ok(false)
    } else {
        Err(anyhow!(
            "CONFLICT: the transcript prefix this checkpoint covers changed since it was captured"
        ))
    }
}

/// Test fixtures shared with the sibling `checkpoint_merge_tests`
/// submodule of `sessions`: one definition for both suites. The
/// helpers carry `pub(in crate::sessions)` in `tests`; these
/// re-exports surface them at this level with that same restricted
/// visibility, which is exactly what lets the sibling module name
/// them (a `pub(super)` chain would stop at this module).
#[cfg(test)]
pub(in crate::sessions) use tests::{
    legacy_source, main_line, main_source, mixed_line, record, row,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    pub(in crate::sessions) fn row(id: &str, text: &str, child: bool) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: "user".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": text }]),
            meta: child.then(|| json!({ "parentToolCallId": "task-1" })),
            created_at: "2026-07-26T00:00:00.000Z".into(),
            announce_order: None,
            context_anchor: None,
        }
    }

    /// Parent rows with interleaved + trailing child rows.
    pub(in crate::sessions) fn mixed_line() -> Vec<MessageRecord> {
        vec![
            row("m1", "one", false),
            row("c1", "child one", true),
            row("m2", "two", false),
            row("c2", "trailing child", true),
        ]
    }

    pub(in crate::sessions) fn main_line() -> Vec<MessageRecord> {
        mixed_line()
            .into_iter()
            .filter(prefix_digest::is_main_row)
            .collect()
    }

    pub(in crate::sessions) fn legacy_source(
        records: &[MessageRecord],
        anchor: &str,
        base: Option<&str>,
    ) -> CompactionSource {
        CompactionSource {
            through_message_id: anchor.into(),
            prefix_digest: prefix_digest::prefix_digests(records, &[anchor], false)
                .unwrap()
                .digest_for(anchor)
                .unwrap()
                .to_owned(),
            base_checkpoint_id: base.map(str::to_owned),
        }
    }

    pub(in crate::sessions) fn main_source(
        records: &[MessageRecord],
        anchor: &str,
        base: Option<&str>,
    ) -> CompactionSource {
        CompactionSource {
            through_message_id: anchor.into(),
            prefix_digest: prefix_digest::prefix_digests_main(records, &[anchor], false)
                .unwrap()
                .digest_for(anchor)
                .unwrap()
                .to_owned(),
            base_checkpoint_id: base.map(str::to_owned),
        }
    }

    pub(in crate::sessions) fn record(
        id: &str,
        through: &str,
        source: Option<CompactionSource>,
    ) -> CompactionRecord {
        CompactionRecord {
            id: id.into(),
            summary: format!("summary {id}"),
            first_kept_message_id: None,
            through_message_id: through.into(),
            through_coord: None,
            through_position: None,
            logical_through_message_id: None,
            logical_through_coord: None,
            logical_through_position: None,
            tokens_before: 1,
            usage: None,
            retained_tail: None,
            details: None,
            provider_id: None,
            model_id: None,
            source,
            created_at: "2026-07-26T00:00:09Z".into(),
        }
    }

    #[test]
    fn legacy_proofs_keep_full_mixed_semantics_and_need_the_full_read() {
        let records = mixed_line();
        let legacy = record("cp-legacy", "m2", Some(legacy_source(&records, "m2", None)));
        assert_eq!(
            resolve_chain(&records, std::slice::from_ref(&legacy))
                .unwrap()
                .len(),
            1
        );
        assert!(needs_full_read(
            &main_line(),
            std::slice::from_ref(&legacy),
            None
        ));
        assert!(resolve_chain(&main_line(), std::slice::from_ref(&legacy))
            .unwrap()
            .is_empty());
        let mut tampered = records.clone();
        tampered[1] = row("c1", "CHANGED", true);
        assert!(resolve_chain(&tampered, std::slice::from_ref(&legacy))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn main_proofs_ignore_child_rows_including_trailing_and_mutated() {
        let records = mixed_line();
        let v1 = record("cp-main", "m2", Some(main_source(&records, "m2", None)));
        assert!(!needs_full_read(
            &main_line(),
            std::slice::from_ref(&v1),
            None
        ));
        assert_eq!(
            resolve_chain(&main_line(), std::slice::from_ref(&v1))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            resolve_chain(&records, std::slice::from_ref(&v1))
                .unwrap()
                .len(),
            1
        );
        let mut child_mutated = records.clone();
        child_mutated[1] = row("c1", "CHANGED", true);
        child_mutated[3] = row("c2", "CHANGED", true);
        assert_eq!(
            resolve_chain(&child_mutated, std::slice::from_ref(&v1))
                .unwrap()
                .len(),
            1
        );
        let captured = capture_source(&main_line(), &[]).unwrap().unwrap();
        assert_eq!(captured.through_message_id, "m2");
        assert!(captured.prefix_digest.starts_with("sha256-main-v1:"));
        assert_eq!(captured.base_checkpoint_id, None);
    }

    #[test]
    fn parent_mutation_is_rejected_on_read_and_on_append() {
        let records = mixed_line();
        let v1 = record("cp-main", "m2", Some(main_source(&records, "m2", None)));
        let mut tampered = main_line();
        tampered[1] = row("m2", "CHANGED", false);
        assert!(resolve_chain(&tampered, std::slice::from_ref(&v1))
            .unwrap()
            .is_empty());
        let error = verify_candidate(
            &tampered,
            None,
            &[],
            &record("cp-new", "m2", v1.source.clone()),
        )
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("transcript prefix this checkpoint covers changed"),
            "{error}"
        );
        assert!(
            !verify_candidate(&main_line(), None, &[], &record("cp-new", "m2", v1.source)).unwrap()
        );
    }

    #[test]
    fn mixed_chain_chains_across_schemes_and_falls_with_its_base() {
        let records = mixed_line();
        let legacy = record("cp-legacy", "m2", Some(legacy_source(&records, "m2", None)));
        let v1 = record(
            "cp-main",
            "m2",
            Some(main_source(&records, "m2", Some("cp-legacy"))),
        );
        let chain = vec![legacy, v1];
        assert_eq!(resolve_chain(&records, &chain).unwrap().len(), 2);
        let mut tampered = records.clone();
        tampered[1] = row("c1", "CHANGED", true);
        assert!(resolve_chain(&tampered, &chain).unwrap().is_empty());
    }

    #[test]
    fn frozen_logical_anchor_is_placement_only_not_proof() {
        let records = mixed_line();
        let mut frozen = record("cp-frozen", "m2", Some(main_source(&records, "m2", None)));
        frozen.logical_through_message_id = Some("m1".into());
        assert_eq!(
            resolve_chain(&main_line(), std::slice::from_ref(&frozen))
                .unwrap()
                .len(),
            1
        );
        let mismatched = record("cp-bad", "m2", Some(main_source(&records, "m1", None)));
        let error = verify_candidate(&records, None, &[], &mismatched).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
    }

    #[test]
    fn source_less_records_quarantine_and_dependents_cascade() {
        let records = mixed_line();
        // Source-less: never in the resolved chain, whatever its anchors.
        let plain = record("cp-plain", "m2", None);
        assert!(resolve_chain(&records, std::slice::from_ref(&plain))
            .unwrap()
            .is_empty());
        let error = verify_candidate(&records, None, &[], &plain).unwrap_err();
        assert!(
            error.to_string().starts_with("CONFLICT:"),
            "source-less candidate must conflict, got: {error}"
        );

        // A sourced dependent chained on the source-less record falls
        // with it; a later independent sourced record (base null) and a
        // legacy mixed-scheme record chained on that one survive.
        let dependent = record(
            "cp-dependent",
            "m2",
            Some(main_source(&records, "m2", Some("cp-plain"))),
        );
        let independent = record(
            "cp-independent",
            "m2",
            Some(main_source(&records, "m2", None)),
        );
        let mixed = record(
            "cp-mixed",
            "m2",
            Some(legacy_source(&records, "m2", Some("cp-independent"))),
        );
        let resolved =
            resolve_chain(&records, &[plain.clone(), dependent, independent, mixed]).unwrap();
        assert_eq!(
            resolved.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["cp-independent", "cp-mixed"],
            "dependent of a quarantined record must cascade out"
        );

        // Replay identity alone grants nothing: an already-filed record
        // whose base is quarantined has no valid verify outcome.
        let dependent = record(
            "cp-dependent",
            "m2",
            Some(main_source(&records, "m2", Some("cp-plain"))),
        );
        let error =
            verify_candidate(&records, None, &[plain, dependent.clone()], &dependent).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
    }

    #[test]
    fn replay_is_idempotent_and_same_id_conflicts() {
        let records = mixed_line();
        let filed = record("cp-1", "m2", Some(main_source(&records, "m2", None)));
        assert!(replay_check(std::slice::from_ref(&filed), &filed).unwrap());
        let mut repointed = filed.clone();
        repointed.summary = "another summary".into();
        let error = replay_check(std::slice::from_ref(&filed), &repointed).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
        assert!(!replay_check(
            std::slice::from_ref(&filed),
            &record("cp-2", "m2", filed.source.clone())
        )
        .unwrap());
    }

    #[test]
    fn unknown_tags_never_validate_and_force_the_full_read() {
        let record_unknown = record(
            "cp-unknown",
            "m2",
            Some(CompactionSource {
                through_message_id: "m2".into(),
                prefix_digest: "sha256-main-v99:abc".into(),
                base_checkpoint_id: None,
            }),
        );
        assert!(needs_full_read(
            &main_line(),
            std::slice::from_ref(&record_unknown),
            None
        ));
        assert!(
            resolve_chain(&mixed_line(), std::slice::from_ref(&record_unknown))
                .unwrap()
                .is_empty()
        );
        let error = verify_candidate(&mixed_line(), None, &[], &record_unknown).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
    }

    #[test]
    fn overlay_applied_identically_on_both_sides_validates() {
        let base = main_line();
        let mut overlaid = base.clone();
        overlaid[0] = row("m1", "one (snapshot)", false);
        let source = main_source(&overlaid, "m2", None);
        let candidate = record("cp-overlay", "m2", Some(source));
        assert!(!verify_candidate(&overlaid, None, &[], &candidate).unwrap());
        assert!(verify_candidate(&base, None, &[], &candidate)
            .unwrap_err()
            .to_string()
            .contains("changed"));
    }

    /// Write-side parity with the read-side raw derivation: a proof
    /// filed against the pre-overlay (launch) bytes verifies against
    /// the overlaid live slice when the raw slice is threaded through —
    /// for a new candidate and for an identical replay of the filed
    /// record (which must still resolve) — while a row tampered in
    /// both derivations still conflicts, and omitting the raw slice
    /// keeps the strict live-only refusal.
    #[test]
    fn raw_derivation_validates_new_and_replay_but_tamper_still_conflicts() {
        let base = main_line();
        let mut overlaid = base.clone();
        overlaid[0] = row("m1", "one (snapshot)", false);
        let launch_source = main_source(&base, "m2", None);
        let candidate = record("cp-raw-new", "m2", Some(launch_source.clone()));
        assert!(
            !verify_candidate(&overlaid, Some(&base), &[], &candidate).unwrap(),
            "new candidate proven against launch bytes must verify via raw"
        );
        assert!(
            verify_candidate(&overlaid, None, &[], &candidate)
                .unwrap_err()
                .to_string()
                .contains("changed"),
            "live-only verification without the raw slice must still refuse"
        );

        let filed = record("cp-raw", "m2", Some(launch_source.clone()));
        assert!(
            verify_candidate(&overlaid, Some(&base), std::slice::from_ref(&filed), &filed).unwrap(),
            "identical replay must no-op when the filed record resolves via raw"
        );

        let mut tampered_live = overlaid.clone();
        tampered_live[1] = row("m2", "CHANGED", false);
        let mut tampered_raw = base.clone();
        tampered_raw[1] = row("m2", "CHANGED", false);
        let error =
            verify_candidate(&tampered_live, Some(&tampered_raw), &[], &candidate).unwrap_err();
        assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
        let error = verify_candidate(
            &tampered_live,
            Some(&tampered_raw),
            std::slice::from_ref(&filed),
            &filed,
        )
        .unwrap_err();
        assert!(
            error.to_string().starts_with("CONFLICT:"),
            "replay over a tampered prefix must conflict, got: {error}"
        );
    }

    #[test]
    fn trailing_child_moves_neither_v1_capture_coords_nor_legacy_proof() {
        // `mixed_line` ends with a trailing child row (c2) after m2.
        let records = mixed_line();
        let captured = capture_source(&main_line(), &[]).unwrap().unwrap();
        assert_eq!(
            captured.through_message_id, "m2",
            "capture anchors at last parent, never the trailing child"
        );
        // Main-projection coords: same map whether c2 is present in the
        // source slice or absent entirely, and only parent ids appear.
        let with_trailing = super::super::first_position_map(&main_line());
        let without_trailing: Vec<MessageRecord> = records[..3]
            .iter()
            .filter(|record| prefix_digest::is_main_row(record))
            .cloned()
            .collect();
        let without = super::super::first_position_map(&without_trailing);
        assert_eq!(with_trailing, without);
        assert!(!with_trailing.contains_key("c2"));
        assert!(with_trailing.contains_key("m2"));
        // The old (legacy) proof at m2 is also unchanged by the trailing
        // child: its prefix ends at m2 either way, and it still validates
        // on the full mixed line via resolve_chain.
        let legacy = record("cp-legacy", "m2", Some(legacy_source(&records, "m2", None)));
        assert_eq!(
            resolve_chain(&records, std::slice::from_ref(&legacy))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            legacy_source(&records[..3], "m2", None).prefix_digest,
            legacy.source.as_ref().unwrap().prefix_digest
        );
    }
}
