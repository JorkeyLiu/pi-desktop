//! Differential and workload tests for the merged checkpoint resolution +
//! source capture in `checkpoint_proof`.
//!
//! The behaviour under test is the composition
//! `resolve_chain(records, filed)` followed by
//! `capture_source(records, resolved)` over the *same* slice, which the
//! compaction-source finish's Main arm used to run as two separate
//! main-scheme digest passes. The merged entry point must return exactly
//! the same chain and the same captured source (byte-identical digest
//! strings) from a single main-scheme pass that requests the tail
//! alongside the filed anchors.
//!
//! Row/anchor/record fixtures are shared with the `checkpoint_proof`
//! unit tests (re-exported at `super::checkpoint_proof` under
//! `pub(in crate::sessions)`); this file owns only
//! the merge-specific differential and workload assertions. Synthetic
//! fixtures only; no real session is read.

use super::checkpoint_proof;
use super::checkpoint_proof::{legacy_source, main_line, main_source, mixed_line, record, row};
use super::*;
use crate::transcripts::prefix_digest;
use crate::transcripts::CompactionSource;

fn parents(count: usize) -> Vec<MessageRecord> {
    (1..=count)
        .map(|i| row(&format!("m{i}"), &format!("body {i}"), false))
        .collect()
}

/// The pre-merge two-pass composition over one slice, kept as the
/// differential baseline.
fn old_resolve_and_capture(
    records: &[MessageRecord],
    filed: &[CompactionRecord],
) -> (Vec<CompactionRecord>, Option<CompactionSource>) {
    let resolved = checkpoint_proof::resolve_chain(records, filed).unwrap();
    let source = checkpoint_proof::capture_source(records, &resolved).unwrap();
    (resolved, source)
}

/// The merged composition must match the old one exactly: same chain
/// (ids and sources, in order) and byte-identical captured source.
fn assert_merged_matches_old(records: &[MessageRecord], filed: &[CompactionRecord]) {
    let (old_chain, old_source) = old_resolve_and_capture(records, filed);
    let (new_chain, new_source) =
        checkpoint_proof::merged_resolve_and_capture(records, filed).unwrap();
    let compact = |chain: &[CompactionRecord]| {
        chain
            .iter()
            .map(|r| (r.id.clone(), r.source.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(compact(&new_chain), compact(&old_chain), "resolved chain");
    assert_eq!(new_source, old_source, "captured source");
}

#[test]
fn merged_matches_old_on_main_chain_at_tail() {
    let records = main_line();
    let v1 = record("cp-main", "m2", Some(main_source(&records, "m2", None)));
    assert_merged_matches_old(&records, std::slice::from_ref(&v1));
    let (_, source) =
        checkpoint_proof::merged_resolve_and_capture(&records, std::slice::from_ref(&v1)).unwrap();
    let source = source.expect("non-empty line captures a source");
    assert_eq!(source.through_message_id, "m2");
    assert_eq!(source.base_checkpoint_id.as_deref(), Some("cp-main"));
    assert_eq!(
        source.prefix_digest,
        v1.source.as_ref().unwrap().prefix_digest
    );
}

#[test]
fn merged_matches_old_same_slice_on_mixed_line() {
    // Same-slice contract: resolution and capture both judge this slice,
    // exactly as the old composition did. (The finish's Full arm, where
    // the capture slice differs, keeps the two-step form; see the finish
    // tests below.)
    let records = mixed_line();
    let legacy = record("cp-legacy", "m2", Some(legacy_source(&records, "m2", None)));
    let v1 = record(
        "cp-main",
        "m2",
        Some(main_source(&records, "m2", Some("cp-legacy"))),
    );
    let chain = vec![legacy, v1];
    assert_merged_matches_old(&records, &chain);
    let (resolved, source) =
        checkpoint_proof::merged_resolve_and_capture(&records, &chain).unwrap();
    assert_eq!(resolved.len(), 2);
    let source = source.expect("captured source");
    // The merged anchor mirrors `capture_source` exactly: the slice's
    // last row (here a trailing child — production callers pass the
    // parent projection, where the last row is the last parent row).
    assert_eq!(source.through_message_id, "c2");
    assert!(source.prefix_digest.starts_with("sha256-main-v1:"));
    assert_eq!(source.base_checkpoint_id.as_deref(), Some("cp-main"));
}

#[test]
fn merged_rejects_tampered_and_unknown_and_child_anchors_like_old() {
    let records = mixed_line();
    let v1 = record("cp-main", "m2", Some(main_source(&records, "m2", None)));
    // Parent mutation: chain falls, capture still tails the mutated line.
    let mut tampered = records.clone();
    tampered[2] = row("m2", "CHANGED", false);
    assert_merged_matches_old(&tampered, std::slice::from_ref(&v1));
    let (resolved, _) =
        checkpoint_proof::merged_resolve_and_capture(&tampered, std::slice::from_ref(&v1)).unwrap();
    assert!(resolved.is_empty());
    // Child mutation: main proof still validates, capture unchanged.
    let mut child_mutated = records.clone();
    child_mutated[1] = row("c1", "CHANGED", true);
    child_mutated[3] = row("c2", "CHANGED", true);
    assert_merged_matches_old(&child_mutated, std::slice::from_ref(&v1));
    // Unknown tag: never validates.
    let unknown = record(
        "cp-unknown",
        "m2",
        Some(CompactionSource {
            through_message_id: "m2".into(),
            prefix_digest: "sha256-main-v99:abc".into(),
            base_checkpoint_id: None,
        }),
    );
    assert_merged_matches_old(&records, std::slice::from_ref(&unknown));
    // Child-row anchor: a main proof can never name a child row.
    let child_anchor = record(
        "cp-child",
        "c1",
        Some(CompactionSource {
            through_message_id: "c1".into(),
            prefix_digest: format!("{}:{}", "sha256-main-v1", "0".repeat(64)),
            base_checkpoint_id: None,
        }),
    );
    assert_merged_matches_old(&records, std::slice::from_ref(&child_anchor));
    let (resolved, _) =
        checkpoint_proof::merged_resolve_and_capture(&records, std::slice::from_ref(&child_anchor))
            .unwrap();
    assert!(resolved.is_empty());
}

#[test]
fn merged_handles_duplicate_ids_missing_anchor_and_empty_like_old() {
    // Duplicate parent id: the anchor digest covers only through the
    // first slot; the captured tail covers every row.
    let dup = vec![
        row("m1", "first", false),
        row("m2", "two", false),
        row("m1", "second", false),
    ];
    let at_dup = record("cp-dup", "m1", Some(main_source(&dup, "m1", None)));
    assert_merged_matches_old(&dup, std::slice::from_ref(&at_dup));
    let (resolved, source) =
        checkpoint_proof::merged_resolve_and_capture(&dup, std::slice::from_ref(&at_dup)).unwrap();
    assert_eq!(resolved.len(), 1);
    let tail_source = source.expect("source");
    assert_ne!(
        tail_source.prefix_digest,
        at_dup.source.as_ref().unwrap().prefix_digest,
        "tail hashes past the duplicate to the last row"
    );
    assert_eq!(tail_source.through_message_id, "m1");
    // Missing anchor: nothing validates, capture still tails the line.
    let missing = record(
        "cp-missing",
        "ghost",
        Some(CompactionSource {
            through_message_id: "ghost".into(),
            prefix_digest: format!("{}:{}", "sha256-main-v1", "0".repeat(64)),
            base_checkpoint_id: None,
        }),
    );
    assert_merged_matches_old(&dup, std::slice::from_ref(&missing));
    // Empty line and empty chain.
    assert_merged_matches_old(&[], &[]);
    let (resolved, source) = checkpoint_proof::merged_resolve_and_capture(&[], &[]).unwrap();
    assert!(resolved.is_empty());
    assert_eq!(source, None);
    assert_merged_matches_old(&[], std::slice::from_ref(&missing));
    // Source-less filed records never resolve in either derivation:
    // the chain is empty and the captured tail phrases against no base.
    // (The duplicate/missing/empty assertions above are unchanged.)
    let sourceless = record("cp-plain", "m2", None);
    assert_merged_matches_old(&main_line(), std::slice::from_ref(&sourceless));
    let (resolved, source) = checkpoint_proof::merged_resolve_and_capture(
        &main_line(),
        std::slice::from_ref(&sourceless),
    )
    .unwrap();
    assert!(
        resolved.is_empty(),
        "source-less record resolved into the chain"
    );
    assert_eq!(source.expect("source").base_checkpoint_id, None);
}

#[test]
fn merged_encodes_each_needed_row_once_unlike_old_two_passes() {
    // Actual workload, measured on the production encoders via the
    // test-only counter in `prefix_digest`: the old composition encoded
    // the prefix through the last filed anchor and then the whole line
    // again for the capture tail ((anchor_index + 1) + N rows); the
    // merged pass requests anchors + tail in one walk, so each row is
    // encoded exactly once (N rows) whenever a tail is needed. Fixtures
    // are built outside the measured windows.
    for (n, anchor_index) in [(64usize, 63usize), (64, 0), (64, 31), (257, 128)] {
        let records = parents(n);
        let anchor = records[anchor_index].id.clone();
        let filed = vec![record(
            "cp-w",
            &anchor,
            Some(main_source(&records, &anchor, None)),
        )];
        prefix_digest::reset_row_encode_count();
        let (old_chain, old_source) = old_resolve_and_capture(&records, &filed);
        let old_encodes = prefix_digest::take_row_encode_count();
        prefix_digest::reset_row_encode_count();
        let (new_chain, new_source) =
            checkpoint_proof::merged_resolve_and_capture(&records, &filed).unwrap();
        let new_encodes = prefix_digest::take_row_encode_count();
        assert_eq!(new_chain.len(), 1);
        assert_eq!(new_source, old_source, "same capture (n={n})");
        assert_eq!(new_chain[0].id, old_chain[0].id, "same chain (n={n})");
        assert_eq!(
            old_encodes,
            (anchor_index + 1) + n,
            "old two passes encoded prefix + tail (n={n}, anchor={anchor_index})"
        );
        assert_eq!(new_encodes, n, "merged pass encodes each row once (n={n})");
    }
    // No filed chain: both compositions are exactly the capture pass.
    let records = parents(32);
    prefix_digest::reset_row_encode_count();
    let _ = old_resolve_and_capture(&records, &[]);
    assert_eq!(prefix_digest::take_row_encode_count(), 32);
    prefix_digest::reset_row_encode_count();
    let (_, source) = checkpoint_proof::merged_resolve_and_capture(&records, &[]).unwrap();
    assert_eq!(prefix_digest::take_row_encode_count(), 32);
    assert_eq!(source.expect("source").through_message_id, "m32");
}

#[test]
fn finish_main_capture_yields_merged_source_and_chain() {
    let main_records = main_line();
    let filed = vec![record(
        "cp-main",
        "m2",
        Some(main_source(&main_records, "m2", None)),
    )];
    let snapshot = compaction_source_finish(CompactionSourceCapture::Main {
        session_id: "merged-finish-main".into(),
        raw_main: main_records.clone(),
        main_records,
        filed,
    })
    .unwrap();
    assert_eq!(snapshot.compactions.len(), 1);
    assert_eq!(snapshot.compactions[0].id, "cp-main");
    let source = snapshot.source.expect("source");
    assert_eq!(source.through_message_id, "m2");
    assert_eq!(source.base_checkpoint_id.as_deref(), Some("cp-main"));
    assert!(source.prefix_digest.starts_with("sha256-main-v1:"));
    assert_eq!(snapshot.messages.len(), 2);
}

#[test]
fn finish_full_capture_keeps_legacy_chain_and_main_tail_source() {
    let proof_records = mixed_line();
    let main_records = main_line();
    let filed = vec![record(
        "cp-legacy",
        "m2",
        Some(legacy_source(&proof_records, "m2", None)),
    )];
    // Expected source under the retained separate capture over the main slice.
    let resolved_old = checkpoint_proof::resolve_chain(&proof_records, &filed).unwrap();
    let expected = checkpoint_proof::capture_source(&main_records, &resolved_old).unwrap();
    let snapshot = compaction_source_finish(CompactionSourceCapture::Full {
        session_id: "merged-finish-full".into(),
        proof_records: proof_records.clone(),
        raw_full: proof_records,
        main_records,
        filed,
    })
    .unwrap();
    assert_eq!(snapshot.compactions.len(), 1);
    assert_eq!(snapshot.compactions[0].id, "cp-legacy");
    assert_eq!(snapshot.source, expected);
    let source = snapshot.source.expect("source");
    assert_eq!(source.through_message_id, "m2");
    assert_eq!(source.base_checkpoint_id.as_deref(), Some("cp-legacy"));
}

#[test]
fn finish_empty_main_capture_yields_no_source() {
    let snapshot = compaction_source_finish(CompactionSourceCapture::Main {
        session_id: "merged-finish-empty".into(),
        raw_main: vec![],
        main_records: vec![],
        filed: vec![],
    })
    .unwrap();
    assert!(snapshot.messages.is_empty());
    assert!(snapshot.compactions.is_empty());
    assert_eq!(snapshot.source, None);
}

/// A Task parent row in the shape the snapshot overlay and the
/// running probe both recognize: first `tool_call` block carrying
/// `result.details.status`.
fn task_row(id: &str, status: &str) -> MessageRecord {
    let mut record = row(id, "task body", false);
    record.role = "tool".into();
    record.tool_name = Some("Task".into());
    record.blocks = serde_json::json!([{
        "type": "tool_call",
        "id": "call-1",
        "result": { "details": { "status": status } },
    }]);
    record
}

#[test]
fn finish_main_without_running_row_stays_single_pass() {
    // No running row anywhere in the held raw slice: the overlay
    // cannot have changed the live slice, so the finish must not
    // derive (or hash) a second raw slice. The merged main pass
    // encodes each row exactly once, anchors + tail together.
    let n = 32usize;
    let records = parents(n);
    let filed = vec![record(
        "cp-main",
        "m32",
        Some(main_source(&records, "m32", None)),
    )];
    prefix_digest::reset_row_encode_count();
    let snapshot = compaction_source_finish(CompactionSourceCapture::Main {
        session_id: "merged-finish-single-pass".into(),
        raw_main: records.clone(),
        main_records: records,
        filed,
    })
    .unwrap();
    assert_eq!(
        prefix_digest::take_row_encode_count(),
        n,
        "no-running finish must keep the one-pass merged encoding"
    );
    assert_eq!(snapshot.compactions.len(), 1);
    assert_eq!(
        snapshot
            .source
            .expect("source")
            .base_checkpoint_id
            .as_deref(),
        Some("cp-main")
    );
}

#[test]
fn finish_main_keeps_checkpoint_filed_over_running_launch() {
    // The raw slice still reads `running`; the live slice carries
    // the settlement snapshot. A proof filed over the launch bytes
    // validates only through the raw derivation the finish derives
    // (outside the capture lock) from the held raw slice.
    let raw = vec![
        row("m1", "one", false),
        task_row("task1", "running"),
        row("m2", "two", false),
    ];
    let mut live = raw.clone();
    live[1] = task_row("task1", "completed");
    let filed = vec![record("cp-raw", "m2", Some(main_source(&raw, "m2", None)))];
    let snapshot = compaction_source_finish(CompactionSourceCapture::Main {
        session_id: "merged-finish-raw-launch".into(),
        raw_main: raw,
        main_records: live,
        filed,
    })
    .unwrap();
    assert_eq!(
        snapshot
            .compactions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec!["cp-raw"],
        "finish dropped a checkpoint filed over the running launch row"
    );
    assert_eq!(
        snapshot
            .source
            .expect("source")
            .base_checkpoint_id
            .as_deref(),
        Some("cp-raw")
    );
}

#[test]
fn finish_full_keeps_checkpoint_filed_over_running_launch() {
    // Full-arm twin: the proof slice is the full mixed line, the
    // capture slice the parent rows; a legacy proof anchors on the
    // mixed line, so the running row here is a parent Task row the
    // mixed line also carries. The raw derivation is over the full
    // held line.
    let raw_full = vec![
        row("m1", "one", false),
        task_row("task1", "running"),
        row("c1", "child one", true),
        row("m2", "two", false),
    ];
    let mut proof = raw_full.clone();
    proof[1] = task_row("task1", "completed");
    let main_records: Vec<MessageRecord> = proof
        .iter()
        .filter(|r| prefix_digest::is_main_row(r))
        .cloned()
        .collect();
    let filed = vec![record(
        "cp-legacy-raw",
        "m2",
        Some(legacy_source(&raw_full, "m2", None)),
    )];
    let snapshot = compaction_source_finish(CompactionSourceCapture::Full {
        session_id: "merged-finish-full-raw-launch".into(),
        proof_records: proof,
        raw_full,
        main_records,
        filed,
    })
    .unwrap();
    assert_eq!(
        snapshot
            .compactions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec!["cp-legacy-raw"],
        "full finish dropped a checkpoint filed over the running launch row"
    );
}

#[test]
fn finish_at_early_anchor_keeps_tail_base_and_snapshot_prefix() {
    // The anchor precedes the tail base's boundary (cp-main sits at m2,
    // the anchor is m1): anchorSource still carries the tail base and
    // the snapshot prefix digest at m1 — never an anchor-local base.
    let main_records = main_line();
    let filed = vec![record(
        "cp-main",
        "m2",
        Some(main_source(&main_records, "m2", None)),
    )];
    let snapshot = compaction_source_finish_at(
        CompactionSourceCapture::Main {
            session_id: "merged-finish-anchor-early".into(),
            raw_main: main_records.clone(),
            main_records: main_records.clone(),
            filed,
        },
        Some("m1"),
    )
    .unwrap();
    let tail = snapshot.source.expect("tail source");
    assert_eq!(tail.base_checkpoint_id.as_deref(), Some("cp-main"));
    let anchor = snapshot
        .anchor_source
        .expect("anchor was requested")
        .expect("m1 is a usable capture boundary");
    assert_eq!(anchor.through_message_id, "m1");
    assert_eq!(
        anchor.base_checkpoint_id, tail.base_checkpoint_id,
        "early anchor must keep the tail base verbatim"
    );
    assert_eq!(
        anchor.prefix_digest,
        main_source(&main_records, "m1", None).prefix_digest,
        "anchor digest is the snapshot prefix at m1"
    );

    // Absent boundary: requested, but null. Unrequested: key absent
    // (outer None), exactly the old shape.
    let missing = compaction_source_finish_at(
        CompactionSourceCapture::Main {
            session_id: "merged-finish-anchor-absent".into(),
            raw_main: main_records.clone(),
            main_records: main_records.clone(),
            filed: vec![],
        },
        Some("ghost"),
    )
    .unwrap();
    assert_eq!(missing.anchor_source, Some(None));
    let bare = compaction_source_finish(CompactionSourceCapture::Main {
        session_id: "merged-finish-anchor-bare".into(),
        raw_main: main_records,
        main_records: Vec::new(),
        filed: vec![],
    })
    .unwrap();
    assert_eq!(bare.anchor_source, None);
}

#[test]
fn finish_at_anchor_digests_the_live_snapshot_over_a_settled_task_row() {
    // Task-overlay boundary: the raw slice still reads `running`, the
    // snapshot (live) slice carries the settled Task row. anchorSource
    // names the SNAPSHOT prefix, so its digest at the Task row is over
    // the settled bytes the snapshot serves — the same bytes a later
    // append verification hashes on the live slice. Resolution keeps
    // its raw-derivation allowance unchanged (cp-raw survives); only
    // the capture is pinned to the snapshot.
    let raw = vec![
        row("m1", "one", false),
        task_row("task1", "running"),
        row("m2", "two", false),
    ];
    let mut live = raw.clone();
    live[1] = task_row("task1", "completed");
    let filed = vec![record("cp-raw", "m2", Some(main_source(&raw, "m2", None)))];
    let expected_live_digest = prefix_digest::prefix_digests_main(&live, &["task1"], false)
        .unwrap()
        .digest_for("task1")
        .unwrap()
        .to_owned();
    let raw_digest = prefix_digest::prefix_digests_main(&raw, &["task1"], false)
        .unwrap()
        .digest_for("task1")
        .unwrap()
        .to_owned();
    assert_ne!(expected_live_digest, raw_digest);
    let snapshot = compaction_source_finish_at(
        CompactionSourceCapture::Main {
            session_id: "merged-finish-anchor-task".into(),
            raw_main: raw,
            main_records: live,
            filed,
        },
        Some("task1"),
    )
    .unwrap();
    assert_eq!(
        snapshot
            .compactions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec!["cp-raw"],
        "overlay resolution semantics unchanged"
    );
    let anchor = snapshot.anchor_source.expect("requested").expect("usable");
    assert_eq!(anchor.through_message_id, "task1");
    assert_eq!(anchor.prefix_digest, expected_live_digest);
    assert_eq!(anchor.base_checkpoint_id.as_deref(), Some("cp-raw"));
}
