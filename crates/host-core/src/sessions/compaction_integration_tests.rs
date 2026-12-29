//! Integration coverage for the shared single-pass prefix digest, the
//! layout-proven context-state skip, and the bounded-compaction memo:
//! the observable answers (served checkpoint chain, context-state
//! checkpoint, append acceptance) must match the pre-integration reads,
//! while the repeated work (whole-file parses) is spent at most once.
//! Synthetic fixtures only; no real session is read.

use super::*;
use serde_json::json;
use std::io::Write as _;

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn msg(id: &str, content: &str, ts: &str) -> UiMessage {
    let mut message: UiMessage = serde_json::from_value(json!({
        "id": id,
        "role": "user",
        "content": content,
        "createdAt": ts,
    }))
    .unwrap();
    message.role = "user".into();
    message
}

fn checkpoint(id: &str, first: &str, through: &str) -> CompactionRecord {
    CompactionRecord {
        id: id.into(),
        summary: format!("summary {id}"),
        first_kept_message_id: Some(first.into()),
        through_message_id: through.into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: None,
        retained_tail: None,
        details: Some(json!({ "strategy": "task_flow" })),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: "2026-01-01T00:00:09Z".into(),
    }
}

/// Append each row through the real message path.
fn append_rows(db: &Database, session_id: &str, rows: &[(&str, &str)]) {
    for (index, (id, content)) in rows.iter().enumerate() {
        append_message(
            db,
            session_id,
            &msg(id, content, &format!("2026-01-01T00:00:{index:02}Z")),
            None,
        )
        .unwrap();
    }
}

fn append_raw(db: &Database, session_id: &str, text: &str) {
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)
        .unwrap();
    file.write_all(text.as_bytes()).unwrap();
    file.sync_all().unwrap();
}

/// Replace one same-length byte span in the transcript file (a tampered
/// covered row: identity, order, and file length all stay put).
fn tamper_same_length(db: &Database, session_id: &str, from: &[u8], to: &[u8]) {
    assert_eq!(from.len(), to.len());
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let mut bytes = std::fs::read(&path).unwrap();
    let at = bytes
        .windows(from.len())
        .position(|window| window == from)
        .expect("tamper target present in transcript");
    bytes[at..at + to.len()].copy_from_slice(to);
    std::fs::write(&path, &bytes).unwrap();
}

fn bounded_tail(db: &Database, session_id: &str) -> SessionDetail {
    get_session_with_options(
        db,
        session_id,
        SessionReadOptions {
            message_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap()
}

fn served_ids(detail: &SessionDetail) -> Vec<&str> {
    detail
        .compactions
        .iter()
        .map(|record| record.id.as_str())
        .collect()
}

/// Seed a source-bearing checkpoint through the real capture + append path:
/// rows, a snapshot phrased at its tail, then a checkpoint filed against it,
/// then any rows that follow the boundary.
fn seeded_source_checkpoint(
    db: &Database,
    prefix: &str,
    checkpoint_id: &str,
) -> (String, Vec<CompactionRecord>) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let rows = [
        (format!("{prefix}-u1"), "alpha-one"),
        (format!("{prefix}-u2"), "bravo-two"),
    ];
    append_rows(
        db,
        &session.id,
        &rows
            .iter()
            .map(|(id, content)| (id.as_str(), *content))
            .collect::<Vec<_>>(),
    );
    let snapshot = compaction_source_snapshot(db, &session.id)
        .unwrap()
        .unwrap();
    let source = snapshot.source.expect("a populated line has a boundary");
    let mut filed = checkpoint(checkpoint_id, &rows[0].0, &rows[1].0);
    filed.source = Some(source);
    append_compaction(db, &session.id, &filed).unwrap();
    append_rows(
        db,
        &session.id,
        &[(format!("{prefix}-u3").as_str(), "charlie-three")],
    );
    (session.id, vec![filed])
}

#[test]
fn warm_bounded_window_second_read_avoids_the_full_parse() {
    let db = test_db();
    let (session_id, filed) = seeded_source_checkpoint(&db, "warm", "warm-cp");

    // Cold read: the whole chain is parsed and verified once.
    let cold = bounded_tail(&db, &session_id);
    assert_eq!(served_ids(&cold), vec![filed[0].id.as_str()]);
    assert_eq!(
        cold.compaction.as_ref().unwrap().id,
        filed[0].id,
        "the bounded tail serves the validated source checkpoint"
    );

    // Warm reopen of the same page: same answer, no second full parse.
    transcripts::read_stats::reset();
    let warm = bounded_tail(&db, &session_id);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "warm bounded read re-parsed the whole transcript"
    );
    assert_eq!(
        serde_json::to_value(&warm.compactions).unwrap(),
        serde_json::to_value(&cold.compactions).unwrap(),
        "warm and cold bounded projections diverged"
    );
}

#[test]
fn tampered_covered_row_recomputes_and_drops_the_stale_checkpoint() {
    let db = test_db();
    let (session_id, filed) = seeded_source_checkpoint(&db, "tamper", "tamper-cp");

    let cold = bounded_tail(&db, &session_id);
    assert_eq!(served_ids(&cold), vec![filed[0].id.as_str()]);

    // Same length, same ids, same order: only the digest key can tell.
    tamper_same_length(&db, &session_id, b"alpha-one", b"Alpha-one");

    transcripts::read_stats::reset();
    let after = bounded_tail(&db, &session_id);
    // Not-from-memo evidence: answering from the memo would serve the
    // pre-tamper result with zero validating reads. The recomputation
    // re-reads the parent rows through the layout index (lines parsed
    // >= 1); a sequential full parse is one way to recompute, no longer
    // the only way, so the count asserts validating work, not its shape.
    assert!(
        transcripts::read_stats::lines_parsed() >= 1 || transcripts::read_stats::full_parses() >= 1,
        "tampered file was answered from the memo instead of recomputing"
    );
    assert!(
        !served_ids(&after).contains(&filed[0].id.as_str()),
        "stale checkpoint survived a same-length covered-row tamper"
    );
}

#[test]
fn chained_source_checkpoints_resolve_and_fall_together() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("chain-u1", "alpha-one"), ("chain-u2", "bravo-two")],
    );
    let first_source = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    let mut first = checkpoint("chain-cp1", "chain-u1", "chain-u2");
    first.source = Some(first_source);
    append_compaction(&db, &session.id, &first).unwrap();

    append_rows(&db, &session.id, &[("chain-u3", "charlie-three")]);
    let second_source = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    assert_eq!(
        second_source.base_checkpoint_id.as_deref(),
        Some("chain-cp1"),
        "the tail snapshot names the checkpoint in force at its boundary"
    );
    let mut second = checkpoint("chain-cp2", "chain-u1", "chain-u3");
    second.source = Some(second_source);
    append_compaction(&db, &session.id, &second).unwrap();

    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(served_ids(&served), vec!["chain-cp1", "chain-cp2"]);

    // One tampered covered row invalidates the first prefix, and with its
    // base gone the second falls too — both were resolved in the one pass.
    tamper_same_length(&db, &session.id, b"alpha-one", b"Alpha-one");
    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert!(
        served.compactions.is_empty(),
        "tampered chain still projected: {:?}",
        served_ids(&served)
    );
    let snapshot = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.source.unwrap().base_checkpoint_id, None);
}

#[test]
fn verify_rejects_a_candidate_whose_captured_prefix_was_tampered() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("cand-u1", "alpha-one"), ("cand-u2", "bravo-two")],
    );
    let source = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    tamper_same_length(&db, &session.id, b"alpha-one", b"Alpha-one");

    let mut candidate = checkpoint("cand-cp", "cand-u1", "cand-u2");
    candidate.source = Some(source);
    let error = append_compaction(&db, &session.id, &candidate).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("transcript prefix this checkpoint covers changed"),
        "unexpected refusal: {error}"
    );
}

#[test]
fn context_state_without_compactions_skips_the_full_parse() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("ncp-u1", "one"), ("ncp-u2", "two"), ("ncp-u3", "three")],
    );

    transcripts::read_stats::reset();
    let state = session_context_state(&db, &session.id).unwrap().unwrap();
    assert!(state.checkpoint.is_none());
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "context state parsed the whole transcript to prove no checkpoint"
    );

    // A legacy source-less checkpoint is not layout-invisible: the
    // validating read still runs (indexed line reads, no whole-file full
    // parse) — the layout skip must not answer `None` merely because
    // the line sits in the chain. Its answer is quarantine: seeded raw
    // the way an old host left it, it is never the served checkpoint.
    let legacy = checkpoint("ncp-legacy", "ncp-u1", "ncp-u2");
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &legacy)
        .unwrap();
    transcripts::read_stats::reset();
    let state = session_context_state(&db, &session.id).unwrap().unwrap();
    assert!(
        state.checkpoint.is_none(),
        "source-less legacy line became the served checkpoint"
    );
    assert!(
        transcripts::read_stats::lines_parsed() >= 1,
        "legacy line answered without the validating main-projection read"
    );
}

#[test]
fn context_state_torn_or_malformed_compaction_cannot_give_false_absence() {
    let db = test_db();

    // A torn final compaction line (no newline) is excluded by the layout
    // but included by the sequential reader; the exact-length guard must
    // keep the skip from answering `None` here.
    let torn_session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &torn_session.id,
        &[("torn-u1", "one"), ("torn-u2", "two")],
    );
    let torn_line = json!({
        "type": "compaction",
        "id": "torn-cp",
        "summary": "torn summary",
        "firstKeptMessageId": "torn-u1",
        "throughMessageId": "torn-u2",
        "tokensBefore": 1,
        "details": { "strategy": "task_flow" },
        "createdAt": "2026-01-01T00:00:09Z",
    })
    .to_string();
    append_raw(&db, &torn_session.id, &torn_line);
    transcripts::read_stats::reset();
    let state = session_context_state(&db, &torn_session.id)
        .unwrap()
        .unwrap();
    // The torn line is source-less, so the validating read quarantines
    // it — but the read must still happen (full parse forced): a torn
    // tail answered from the layout skip alone would also hide a torn
    // SOURCED checkpoint behind a false absence.
    assert!(
        state.checkpoint.is_none(),
        "torn source-less tail became the served checkpoint"
    );
    assert!(transcripts::read_stats::full_parses() >= 1);
    // A complete but malformed compaction line still occupies a layout
    // compaction offset, so the skip cannot fire; the validating
    // main-projection read skips the line and the answer stays `None`.
    let bad_session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &bad_session.id,
        &[("bad-u1", "one"), ("bad-u2", "two")],
    );
    append_raw(
        &db,
        &bad_session.id,
        "{\"type\":\"compaction\",\"id\":\"bad\"}\n",
    );
    transcripts::read_stats::reset();
    let state = session_context_state(&db, &bad_session.id)
        .unwrap()
        .unwrap();
    assert!(state.checkpoint.is_none());
    assert!(
        transcripts::read_stats::lines_parsed() >= 1 || transcripts::read_stats::full_parses() >= 1,
        "malformed compaction line was answered from the layout skip"
    );
}

/// Strict source rule: a NEW source-less append is a CONFLICT with zero
/// persisted write, including an identical replay of a raw-filed legacy
/// record. The legacy line seeded by the raw layer stays on disk (reads
/// quarantine it), but the verified append path never files or re-files it.
#[test]
fn source_less_append_rejected_with_no_write_and_no_replay() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("sl-u1", "one"), ("sl-u2", "two"), ("sl-u3", "three")],
    );
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let candidate = checkpoint("sl-cp", "sl-u1", "sl-u2");

    let before = std::fs::read(&path).unwrap();
    let error = append_compaction(&db, &session.id, &candidate).unwrap_err();
    assert!(
        error.to_string().starts_with("CONFLICT:"),
        "source-less append must be CONFLICT, got: {error}"
    );
    assert_eq!(
        std::fs::read(&path).unwrap(),
        before,
        "rejected source-less append persisted a write"
    );

    // Seed the same source-less record the way an old host left it (raw
    // layer, no verified append) and replay it identically: still refused,
    // still no mutation, still exactly one raw line.
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &candidate)
        .unwrap();
    let before = std::fs::read(&path).unwrap();
    let error = append_compaction(&db, &session.id, &candidate).unwrap_err();
    assert!(
        error.to_string().starts_with("CONFLICT:"),
        "identical source-less replay must be CONFLICT, got: {error}"
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        transcripts::read_compactions(db.data_dir(), &session.id)
            .unwrap()
            .len(),
        1
    );
}

/// A raw-filed source-less record and its sourced dependent are isolated
/// from every effective read, while a later independent sourced record
/// (base `null`) and a legacy mixed-scheme (`sha256:`) sourced record
/// chained on it stay valid. Reads never rewrite or erase the raw lines,
/// and the full raw messages survive every projection.
#[test]
fn source_less_and_dependent_quarantined_independent_and_mixed_survive() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[
            ("q-u1", "one"),
            ("q-u2", "two"),
            ("q-u3", "three"),
            ("q-u4", "four"),
        ],
    );
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();

    // Legacy source-less record, raw-filed as an old host left it.
    let legacy = checkpoint("q-legacy", "q-u1", "q-u2");
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &legacy)
        .unwrap();
    // Dependent: sourced at the tail but chained on the legacy record.
    // Its base is forced to the legacy id because future captures phrase
    // against the validated chain (which will not name the legacy id).
    let mut dependent = checkpoint("q-dependent", "q-u1", "q-u4");
    let tail = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    dependent.source = Some(transcripts::CompactionSource {
        base_checkpoint_id: Some("q-legacy".into()),
        ..tail
    });
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &dependent)
        .unwrap();
    // Independent: sourced at the tail with no base, filed after the
    // invalid pair. It validates on its own (empty resolved prefix).
    let mut independent = checkpoint("q-independent", "q-u1", "q-u4");
    let tail = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    independent.source = Some(transcripts::CompactionSource {
        base_checkpoint_id: None,
        ..tail
    });
    transcripts::append_compaction(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &independent,
    )
    .unwrap();
    // Legacy mixed scheme (`sha256:` over the full live line) chained on
    // the independent record: distinct from source-less, stays valid.
    let live = TranscriptPreimage::read(&db, &session.id)
        .unwrap()
        .live_records(&db, &session.id)
        .unwrap();
    let mut mixed = checkpoint("q-mixed", "q-u1", "q-u4");
    mixed.source = Some(transcripts::CompactionSource {
        through_message_id: "q-u4".into(),
        prefix_digest: transcripts::prefix_digest::prefix_digests(&live, &["q-u4"], false)
            .unwrap()
            .digest_for("q-u4")
            .unwrap()
            .to_owned(),
        base_checkpoint_id: Some("q-independent".into()),
    });
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &mixed)
        .unwrap();

    // Raw bytes (including the quarantined lines) are untouched by reads:
    // no on-open migration, no deletion.
    let raw_before = std::fs::read(&path).unwrap();
    assert_eq!(
        transcripts::read_compactions(db.data_dir(), &session.id)
            .unwrap()
            .len(),
        4,
        "raw layer keeps every filed line until an explicit mutation"
    );

    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        served
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["q-u1", "q-u2", "q-u3", "q-u4"],
        "full raw messages survive quarantine"
    );
    assert_eq!(served_ids(&served), vec!["q-independent", "q-mixed"]);
    assert_eq!(served.compaction.as_ref().unwrap().id, "q-mixed");

    let state = session_context_state(&db, &session.id).unwrap().unwrap();
    assert_eq!(state.checkpoint.unwrap().id, "q-mixed");

    let snapshot = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        snapshot
            .compactions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec!["q-independent", "q-mixed"]
    );
    assert_eq!(
        snapshot.source.unwrap().base_checkpoint_id.as_deref(),
        Some("q-mixed"),
        "capture phrases against the validated tail, never a quarantined record"
    );

    // Bounded tail agrees with the full read (cold), and a warm memo
    // replay serves the same validated chain.
    let bounded = bounded_tail(&db, &session.id);
    assert_eq!(served_ids(&bounded), vec!["q-independent", "q-mixed"]);
    let warm = bounded_tail(&db, &session.id);
    assert_eq!(served_ids(&warm), vec!["q-independent", "q-mixed"]);

    assert_eq!(
        std::fs::read(&path).unwrap(),
        raw_before,
        "read-only opens mutated the legacy raw bytes"
    );
}

/// Bounded window over a purely quarantined chain: the requested raw
/// window is served in full, compactions are empty on cold and warm
/// reads and on the full read, and the raw lines stay on disk.
#[test]
fn bounded_quarantined_chain_serves_full_raw_window_with_empty_compactions() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("bq-u1", "one"), ("bq-u2", "two"), ("bq-u3", "three")],
    );
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let legacy = checkpoint("bq-legacy", "bq-u1", "bq-u2");
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &legacy)
        .unwrap();
    let mut dependent = checkpoint("bq-dependent", "bq-u1", "bq-u3");
    let tail = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    dependent.source = Some(transcripts::CompactionSource {
        base_checkpoint_id: Some("bq-legacy".into()),
        ..tail
    });
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &dependent)
        .unwrap();
    let raw_before = std::fs::read(&path).unwrap();

    let full = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(full.messages.len(), 3, "full raw window intact");
    assert!(
        full.compactions.is_empty(),
        "quarantined chain served: {:?}",
        served_ids(&full)
    );
    assert!(full.compaction.is_none());

    for limit in [1_i64, 100] {
        let bounded = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_limit: Some(limit),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert!(
            bounded.compactions.is_empty(),
            "bounded limit={limit} served quarantined chain: {:?}",
            served_ids(&bounded)
        );
        assert!(bounded.compaction.is_none());
    }
    // The limit-1 page requested exactly the last raw row, unclipped.
    let tail_page = bounded_tail(&db, &session.id);
    assert_eq!(
        tail_page
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["bq-u3"]
    );
    assert!(tail_page.compactions.is_empty());
    // Warm replay (memo) agrees with cold.
    let warm = bounded_tail(&db, &session.id);
    assert!(warm.compactions.is_empty());
    assert_eq!(std::fs::read(&path).unwrap(), raw_before);
    let state = session_context_state(&db, &session.id).unwrap().unwrap();
    assert!(state.checkpoint.is_none());
}

/// No replay bypass: re-appending an already-filed sourced record whose
/// base is now quarantined is a CONFLICT with zero writes, and a changed
/// same-id candidate conflicts under the lock instead of overwriting.
#[test]
fn replay_with_quarantined_base_and_changed_input_conflict_without_write() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(&db, &session.id, &[("rp-u1", "one"), ("rp-u2", "two")]);
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let legacy = checkpoint("rp-legacy", "rp-u1", "rp-u1");
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &legacy)
        .unwrap();
    let mut dependent = checkpoint("rp-dependent", "rp-u1", "rp-u2");
    let tail = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    dependent.source = Some(transcripts::CompactionSource {
        base_checkpoint_id: Some("rp-legacy".into()),
        ..tail
    });
    transcripts::append_compaction(db.data_dir(), &session.id, &session.created_at, &dependent)
        .unwrap();

    let before = std::fs::read(&path).unwrap();
    let error = append_compaction(&db, &session.id, &dependent).unwrap_err();
    assert!(
        error.to_string().starts_with("CONFLICT:"),
        "replay over a quarantined base must conflict, got: {error}"
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);

    let mut changed = dependent.clone();
    changed.summary = "changed after filing".into();
    let error = append_compaction(&db, &session.id, &changed).unwrap_err();
    assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        transcripts::read_compactions(db.data_dir(), &session.id)
            .unwrap()
            .len(),
        2
    );
}

/// Early anchor, same tail base: a checkpoint filed at m1 carrying the
/// anchored source (whose base is the tail checkpoint at m3) is accepted
/// by the existing verification — resolved-last is still that base and
/// the m1 prefix still matches — with no relaxation of either check and
/// no anchor-local base reset. It becomes the newest chain member, which
/// is the anchored-undo filing shape.
#[test]
fn early_anchor_with_tail_base_files_under_existing_verification() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_rows(
        &db,
        &session.id,
        &[("ea-u1", "one"), ("ea-u2", "two"), ("ea-u3", "three")],
    );
    let tail = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    let mut tail_cp = checkpoint("ea-tail", "ea-u1", "ea-u3");
    tail_cp.source = Some(tail);
    append_compaction(&db, &session.id, &tail_cp).unwrap();

    let capture = compaction_source_capture(&db, &session.id)
        .unwrap()
        .unwrap();
    let anchored_snapshot = compaction_source_finish_at(capture, Some("ea-u1")).unwrap();
    let anchor = anchored_snapshot
        .anchor_source
        .expect("anchor requested")
        .expect("ea-u1 usable");
    assert_eq!(anchor.base_checkpoint_id.as_deref(), Some("ea-tail"));

    let mut early = checkpoint("ea-early", "ea-u1", "ea-u1");
    early.source = Some(anchor);
    append_compaction(&db, &session.id, &early).unwrap();

    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(served_ids(&served), vec!["ea-tail", "ea-early"]);
    assert_eq!(served.compaction.as_ref().unwrap().id, "ea-early");
}

/// Task-overlay replay parity: a checkpoint proven against a still
/// `running` Task launch row keeps validating after the settlement
/// snapshot overlays that row — through the *same* raw derivation the
/// read side already accepts (`resolve_chain_with_overlay` over the
/// deduped pre-overlay line), threaded into write verification under
/// the append lock. An identical replay no-ops verbatim, a successor
/// captured on that base files, and a changed same-id candidate still
/// conflicts. No broader overlay or logical placement is granted: the
/// replay only passes because the filed record still resolves under
/// the raw derivation, exactly as reads resolve it.
#[test]
fn task_overlay_settlement_replay_and_successor_stay_valid() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let task = |status: &str, turns: i64| {
        let mut row = msg(
            "ov-task",
            "Delegation delegate-1 started.",
            "2026-01-01T00:00:01Z",
        );
        row.role = "tool".into();
        row.tool_name = Some("Task".into());
        row.tool_call_id = Some("call-ov".into());
        row.tool_args = Some(json!({ "agent": "explorer" }));
        row.tool_result = Some(json!({
            "details": {
                "delegationId": "delegate-1",
                "agent": "explorer",
                "status": status,
                "turns": turns,
            }
        }));
        row
    };
    append_message(
        &db,
        &session.id,
        &msg("ov-u1", "one", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(&db, &session.id, &task("running", 0), None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("ov-u2", "two", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();

    // File cp1 against the launch bytes, before any settlement overlay.
    let tail = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    assert_eq!(tail.through_message_id, "ov-u2");
    assert_eq!(tail.base_checkpoint_id, None);
    let mut cp1 = checkpoint("ov-cp1", "ov-u1", "ov-u2");
    cp1.source = Some(tail);
    let filed = append_compaction(&db, &session.id, &cp1).unwrap();

    // Settlement snapshot overlays the Task row in the live slice.
    transcripts::snapshots::accept(
        db.data_dir(),
        &session.id,
        &ui_to_record(&task("running", 0)).0,
        &ui_to_record(&task("completed", 2)).0,
        "2026-01-01T00:00:03Z",
    )
    .unwrap();

    // Read side already serves cp1 via the raw derivation.
    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(served_ids(&served), vec!["ov-cp1"]);

    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let before = std::fs::read(&path).unwrap();

    // Identical replay: no-op returning the filed record verbatim, no write.
    let replayed = append_compaction(&db, &session.id, &filed).unwrap();
    assert_eq!(replayed, filed);
    assert_eq!(std::fs::read(&path).unwrap(), before);

    // A changed same-id candidate still conflicts under the lock.
    let mut changed = filed.clone();
    changed.summary = "changed after filing".into();
    let error = append_compaction(&db, &session.id, &changed).unwrap_err();
    assert!(error.to_string().starts_with("CONFLICT:"), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), before);

    // Successor captured post-overlay names cp1 as base and files.
    let next = compaction_source_snapshot(&db, &session.id)
        .unwrap()
        .unwrap()
        .source
        .unwrap();
    assert_eq!(next.base_checkpoint_id.as_deref(), Some("ov-cp1"));
    let mut cp2 = checkpoint("ov-cp2", "ov-u1", "ov-u2");
    cp2.source = Some(next);
    append_compaction(&db, &session.id, &cp2).unwrap();

    let served = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(served_ids(&served), vec!["ov-cp1", "ov-cp2"]);
}
