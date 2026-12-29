//! Scoped turn/after deletion over retained packed sub-histories: the
//! aggregate retained proof (see `transcripts::retained_proof`) must let
//! an ordinary delete skip reading retained packed frames it cannot
//! affect, while every evidence failure keeps the strict verification —
//! and the strict path keeps refusing what the proof path would never
//! have served. Synthetic fixtures only; no real session is read.

use super::*;
use serde_json::json;

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ui(value: Value) -> UiMessage {
    serde_json::from_value(value).unwrap()
}

fn ts(index: usize) -> String {
    format!(
        "2026-10-11T{:02}:{:02}:{:02}.000Z",
        (index / 3600) % 24,
        (index / 60) % 60,
        index % 60
    )
}

fn user_message(id: &str, text: &str, index: usize) -> UiMessage {
    ui(json!({
        "id": id, "role": "user", "content": text, "createdAt": ts(index),
    }))
}

fn assistant_message(id: &str, text: &str, index: usize) -> UiMessage {
    ui(json!({
        "id": id, "role": "assistant", "content": text, "createdAt": ts(index),
    }))
}

fn child_message(id: &str, text: &str, index: usize, parent: &str) -> UiMessage {
    ui(json!({
        "id": id, "role": "assistant", "content": text, "createdAt": ts(index),
        "parentToolCallId": parent,
    }))
}

fn task_message(
    id: &str,
    call_id: &str,
    delegation_id: &str,
    index: usize,
    status: &str,
) -> UiMessage {
    ui(json!({
        "id": id, "role": "tool", "content": "", "createdAt": ts(index),
        "toolName": "Task", "toolCallId": call_id,
        "toolResult": {"details": {
            "delegationId": delegation_id, "status": status, "result": "completed",
        }},
    }))
}

/// One retained packed child (turn 1), then two ordinary turns: deleting
/// turn 2 or everything after it must decide without touching the pack.
fn retained_fixture() -> Vec<UiMessage> {
    vec![
        user_message("u1", "root ask", 0),
        task_message("task1", "call-1", "del-1", 1, "completed"),
        child_message("child1", "retained child body", 2, "call-1"),
        user_message("u2", "second ask", 3),
        assistant_message("a2", "second answer", 4),
        user_message("u3", "third ask", 5),
        assistant_message("a3", "third answer", 6),
    ]
}

fn seeded(db: &Database) -> String {
    let session = create_session(db, None, None, None, None, None).unwrap();
    replace_messages(db, &session.id, &retained_fixture()).unwrap();
    session.id
}

fn detail_ids(db: &Database, session_id: &str) -> Vec<String> {
    get_session(db, session_id)
        .unwrap()
        .unwrap()
        .messages
        .iter()
        .map(|m| m.id.clone())
        .collect()
}

fn owner_and_pack(db: &Database, session_id: &str) -> (String, Vec<u8>, std::path::PathBuf) {
    let owner_path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let owner = std::fs::read_to_string(&owner_path).unwrap();
    let gens = transcripts::child_pack::list_gens(db.data_dir(), session_id);
    assert_eq!(gens.len(), 1, "fixture packs into one generation");
    let pack = transcripts::child_pack::pack_path(db.data_dir(), session_id, gens[0]).unwrap();
    let bytes = std::fs::read(&pack).unwrap();
    (owner, bytes, pack)
}

fn child1_ref(owner: &str) -> transcripts::child_pack::ChildRef {
    let line = owner
        .lines()
        .find(|l| l.contains("child1"))
        .expect("child_ref line for child1");
    transcripts::child_pack::parse_ref_line(line).unwrap()
}

#[test]
fn after_delete_skips_retained_packed_frames_and_keeps_body_readable() {
    let db = test_db();
    let session_id = seeded(&db);
    let (_, pack_before, pack) = owner_and_pack(&db, &session_id);

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("after"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "retained packed frames were read for an unrelated after-delete"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    assert_eq!(std::fs::read(&pack).unwrap(), pack_before, "pack mutated");

    // The retained sub-history is still served exactly, on a later true read.
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u2", "a2"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
    assert_eq!(result.kept_count, 5);
    assert_eq!(result.last_seq, 5);
}

#[test]
fn turn_delete_with_nonempty_running_task_snapshot_skips_packed_frames() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let session_id = session.id.clone();
    // Turn 1: a still-running Task launch (inline) with one packed child.
    // A nonempty accepted snapshot sidecar exists for its pair, but the
    // overlay is producer-shaped over the launch row only — the retained
    // packed child is completely unrelated to it.
    let mut messages = retained_fixture();
    messages[1] = task_message("task1", "call-1", "del-1", 1, "running");
    replace_messages(&db, &session_id, &messages).unwrap();

    // File the accepted snapshot through the production accept path.
    let preimage = TranscriptPreimage::read(&db, &session_id).unwrap();
    let live = preimage.live_records(&db, &session_id).unwrap();
    let launch = live.iter().find(|r| r.id == "task1").unwrap().clone();
    let mut snapshot = launch.clone();
    if let Some(block) = snapshot
        .blocks
        .as_array_mut()
        .and_then(|blocks| blocks.iter_mut().find(|b| b["type"] == "tool_call"))
    {
        block["result"]["details"]["status"] = json!("completed");
        block["result"]["text"] = json!("settled report");
    }
    transcripts::snapshots::accept(db.data_dir(), &session_id, &launch, &snapshot, &ts(99))
        .unwrap();
    let sidecar = db
        .data_dir()
        .join(format!("sessions/{session_id}.snapshots.jsonl"));
    assert!(
        std::fs::metadata(&sidecar).map(|m| m.len()).unwrap_or(0) > 0,
        "fixture sidecar must be nonempty"
    );

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "packed child frame was read despite a proven irrelevant snapshot"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
}

#[test]
fn proof_ref_tamper_falls_back_to_strict_verification_and_refuses() {
    let db = test_db();
    let session_id = seeded(&db);
    let (owner, pack_before, pack) = owner_and_pack(&db, &session_id);
    let reference = child1_ref(&owner);
    let owner_path = transcripts::transcript_path(db.data_dir(), &session_id).unwrap();
    // Re-pin the ref to a different (still well-shaped) payload hash: the
    // aggregate proof no longer matches the current refs, so the strict
    // hash verification decides — and refuses, without mutation.
    let tampered = owner.replace(&reference.pay, &"0".repeat(64));
    assert_ne!(tampered, owner);
    std::fs::write(&owner_path, &tampered).unwrap();

    transcripts::read_stats::reset();
    let outcome = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None);
    assert!(outcome.is_err(), "tampered ref was accepted: {outcome:?}");
    assert_eq!(std::fs::read(&pack).unwrap(), pack_before, "pack mutated");
    assert_eq!(
        std::fs::read_to_string(&owner_path).unwrap(),
        tampered,
        "owner mutated on refusal"
    );
}

#[test]
fn in_place_frame_corruption_with_valid_hash_falls_back_and_refuses() {
    let db = test_db();
    let session_id = seeded(&db);
    let (owner, bytes, pack) = owner_and_pack(&db, &session_id);
    let reference = child1_ref(&owner);
    let meta = reference.meta_index();
    // Same length, different body, ref hash re-pinned to the corrupted
    // body: only strict shape validation can catch this. The aggregate
    // proof must miss (the ref identity moved), and the strict path must
    // refuse exactly as before this proof existed.
    let bad_head = br#"{"type":"message","id":"child1","role":123,"blocks":[],"pad":""#;
    let bad_tail = br#"","createdAt":"2026-10-11T00:00:02.000Z"}"#;
    let pad_len = (meta.len as usize)
        .checked_sub(bad_head.len() + bad_tail.len())
        .expect("frame long enough for the malformed shape");
    let mut bad = Vec::with_capacity(meta.len as usize);
    bad.extend_from_slice(bad_head);
    bad.resize(bad_head.len() + pad_len, b'x');
    bad.extend_from_slice(bad_tail);
    assert_eq!(bad.len() as u64, meta.len);
    let mut rebuilt = Vec::new();
    rebuilt.extend_from_slice(&bytes[..meta.off as usize]);
    rebuilt.extend_from_slice(&bad);
    rebuilt.extend_from_slice(&bytes[(meta.off + meta.len) as usize..]);
    assert_eq!(
        rebuilt.len(),
        bytes.len(),
        "same-length corruption required"
    );
    std::fs::write(&pack, &rebuilt).unwrap();
    let new_pay = transcripts::child_pack::sha256_hex(&bad);
    let owner_after = owner.replace(&meta.pay, &new_pay);
    let owner_path = transcripts::transcript_path(db.data_dir(), &session_id).unwrap();
    std::fs::write(&owner_path, &owner_after).unwrap();

    let outcome = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None);
    assert!(
        outcome.is_err(),
        "hash-valid malformed retained frame was accepted: {outcome:?}"
    );
    assert_eq!(
        std::fs::read(&pack).unwrap(),
        rebuilt,
        "pack mutated on refusal"
    );
    assert_eq!(
        std::fs::read_to_string(&owner_path).unwrap(),
        owner_after,
        "owner mutated on refusal"
    );
    // And the retained row itself still fails closed on a true read.
    assert!(get_session(&db, &session_id).is_err());
}

#[test]
fn body_only_corruption_is_detected_at_true_read_after_proven_delete() {
    let db = test_db();
    let session_id = seeded(&db);
    let (owner, bytes, pack) = owner_and_pack(&db, &session_id);
    let reference = child1_ref(&owner);
    // Corrupt the body in place, same length, WITHOUT re-pinning the ref:
    // this is the accepted delayed-detection boundary — the frames the
    // delete covers are completely unrelated, so the delete proceeds on
    // the proof over the refs, and the retained row fails closed when it
    // is actually read.
    let meta = reference.meta_index();
    let mut corrupted = bytes.clone();
    let start = (meta.off as usize) + 10;
    corrupted[start] = if corrupted[start] == b'X' { b'Y' } else { b'X' };
    let mtime = std::fs::metadata(&pack).unwrap().modified().unwrap();
    std::fs::write(&pack, &corrupted).unwrap();
    // Restore the stamp: this is exactly the mtime-preserving in-place
    // edit the proof boundary names. (An edit that moves mtime misses
    // the proof and takes the strict path, as the tamper tests prove.)
    std::fs::File::options()
        .write(true)
        .open(&pack)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let _ = owner;

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "body-only corruption must not force rereading unrelated frames"
    );
    // True read of the retained row fails closed; nothing is served stale.
    assert!(
        get_session(&db, &session_id).is_err(),
        "corrupted retained body was served after the proven delete"
    );
}

#[test]
fn index_column_drift_refuses_proof_path_and_full_reseat_repairs() {
    let db = test_db();
    let session_id = seeded(&db);
    // Drift the stored index text of the retained packed row: the proof's
    // columns digest no longer matches the stored rows, so the splice
    // must refuse and the full reseat path repairs the index instead of
    // silently keeping the drift.
    db.conn()
        .execute(
            "UPDATE messages SET text = 'drifted text' WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
        )
        .unwrap();

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    let text: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(text.as_deref(), Some("retained child body"));
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
}

#[test]
fn proof_is_reused_across_consecutive_scoped_deletes() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::read_stats::reset();
    delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(transcripts::read_stats::pack_bytes_read(), 0);
    // Second consecutive scoped delete over the spliced source: the proof
    // was re-registered under the post-rename key at commit.
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "second delete re-read retained frames instead of reusing the proof"
    );
    assert_eq!(detail_ids(&db, &session_id), vec!["u1", "task1", "child1"]);
}

#[test]
fn proof_covers_more_than_22068_packed_rows() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let session_id = session.id.clone();
    // 22069 packed child rows under 40 delegations (plus Task launches):
    // past the largest known delegation scale. The aggregate bound is on
    // evidence bytes, not row count, so the proof must still apply.
    let mut messages = vec![user_message("u1", "root ask", 0)];
    let mut index = 1usize;
    for delegation in 0..40 {
        let call_id = format!("call-{delegation}");
        let delegation_id = format!("del-{delegation}");
        messages.push(task_message(
            &format!("task-{delegation}"),
            &call_id,
            &delegation_id,
            index,
            "completed",
        ));
        index += 1;
        let children = if delegation == 0 {
            22069 - 39 * 551
        } else {
            551
        };
        for child in 0..children {
            let n = delegation * 1000 + child;
            messages.push(child_message(
                &format!("child-{n}"),
                "body",
                index % 86_400,
                &call_id,
            ));
            index += 1;
        }
    }
    messages.push(user_message("u2", "second ask", index));
    messages.push(assistant_message("a2", "second answer", index + 1));
    replace_messages(&db, &session_id, &messages).unwrap();

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "aggregate proof did not cover a >22068-row retained history"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
}

#[test]
fn first_delete_after_cold_proof_verifies_strictly_then_reuses() {
    let db = test_db();
    let session_id = seeded(&db);
    // Simulate a cold process (e.g. right after a restart, before any
    // publishing write or whole-history read seeded the proof): the first
    // delete pays the strict per-frame verification, and establishes the
    // proof for the next one.
    transcripts::retained_proof::forget(db.data_dir(), &session_id);

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "cold proof must fall back to strict verification exactly once"
    );
    assert!(
        transcripts::read_stats::pack_bytes_read() > 0,
        "strict fallback must have read the retained frame"
    );

    // The owner changed under the rename and the sidecar prune path ran;
    // the proof was re-registered under the post-rename key, so the next
    // delete reuses it at zero frame reads.
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "proof was not reusable after the first splice renamed the owner"
    );
}

#[test]
fn foreign_and_garbage_sidecar_lines_do_not_block_the_shortcut() {
    let db = test_db();
    let session_id = seeded(&db);
    // A nonempty sidecar holding only garbage and a foreign session's
    // accepted-shaped line: the overlay cache accepts neither, so no
    // Task row is overlayable and the packed frames stay unread.
    let sidecar = db
        .data_dir()
        .join(format!("sessions/{session_id}.snapshots.jsonl"));
    std::fs::write(
        &sidecar,
        "not json at all\n{\"schema\":1,\"sessionId\":\"someone-else\",\"savedAt\":\"2026-10-11T00:00:00.000Z\",\"callId\":\"call-1\",\"delegationId\":\"del-1\",\"message\":{}}\n",
    )
    .unwrap();

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "foreign/garbage sidecar lines wrongly forced a frame read"
    );
}

#[test]
fn inline_only_column_drift_is_not_masked_by_packed_proof() {
    let db = test_db();
    let session_id = seeded(&db);
    // Drift ONLY an inline survivor's stored text. The packed proof must
    // not mask inline drift: the splice refuses and the full reseat
    // repairs the inline row exactly as it would without any proof.
    db.conn()
        .execute(
            "UPDATE messages SET text = 'drifted inline' WHERE session_id = ?1 AND id = 'u1'",
            params![session_id],
        )
        .unwrap();

    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    let text: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages WHERE session_id = ?1 AND id = 'u1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        text.as_deref(),
        Some("root ask"),
        "inline drift survived behind a packed proof hit"
    );
}

#[test]
fn packed_drift_refuses_proof_and_strict_recovers() {
    let db = test_db();
    let session_id = seeded(&db);
    // Drift the packed survivor's stored text: the single-pass check must
    // refuse (digest mismatch), fall back to strict+reseat, and repair.
    db.conn()
        .execute(
            "UPDATE messages SET text = 'drifted packed' WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
        )
        .unwrap();
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert!(
        transcripts::read_stats::pack_frames_read() > 0,
        "packed drift did not take the strict path"
    );
    let text: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(text.as_deref(), Some("retained child body"));
}

#[test]
fn proof_store_with_stale_captured_key_never_plants() {
    let db = test_db();
    let session_id = seeded(&db);
    let (owner, _bytes, _pack) = owner_and_pack(&db, &session_id);
    let reference = child1_ref(&owner);
    let meta = reference.meta_index();
    // Capture the key, then move the source (pack length changes). A store
    // carrying the pre-move key must refuse to cache; a store that
    // re-captures unconditionally would plant a proof for a source whose
    // frames were never verified in this state.
    let captured = transcripts::retained_proof::capture_key(db.data_dir(), &session_id)
        .expect("capturable key");
    let pack_path = transcripts::child_pack::pack_path(
        db.data_dir(),
        &session_id,
        transcripts::child_pack::list_gens(db.data_dir(), &session_id)[0],
    )
    .unwrap();
    let mut grown = std::fs::read(&pack_path).unwrap();
    grown.push(b'x');
    std::fs::write(&pack_path, &grown).unwrap();

    let columns = std::collections::HashMap::from([(
        meta.id.clone(),
        transcripts::child_pack::IndexColumns {
            role: "assistant".into(),
            tool_name: None,
            is_error: false,
            text: Some("retained child body".into()),
            created_at_ms: 0,
            streaming: 0,
        },
    )]);
    let columns_digest_value = {
        use sha2::Digest as _;
        let mut hasher = transcripts::retained_proof::columns_digest_hasher();
        for (id, cols) in &columns {
            transcripts::retained_proof::update_columns_digest(&mut hasher, id, cols);
        }
        hasher.finalize().into()
    };
    transcripts::retained_proof::store_digest_with_captured_key(
        db.data_dir(),
        &session_id,
        std::slice::from_ref(&meta),
        transcripts::retained_proof::packed_refs_digest_of(std::slice::from_ref(&meta)),
        columns_digest_value,
        &captured,
        true,
    );
    assert!(
        transcripts::retained_proof::lookup(
            db.data_dir(),
            &session_id,
            std::slice::from_ref(&meta)
        )
        .is_none(),
        "proof planted under a key captured before the source moved"
    );
}

#[test]
fn raced_source_move_during_strict_verify_plants_no_proof() {
    let db = test_db();
    let session_id = seeded(&db);
    // Cold proof: the first delete must take the strict loop, where the
    // deterministic gate pauses after the frame verifies.
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    transcripts::arm_splice_prep_gate(&session_id, entered_tx, release_rx);

    let data2 = db.data_dir().to_path_buf();
    let sid2 = session_id.clone();
    // The releaser thread moves the source stamp after the gate is
    // entered, then releases the paused preparation. (The delete itself
    // runs on this thread: `Database` is not `Send`, and the gate is
    // process-global, so the pause binds correctly either way.)
    let releaser = std::thread::spawn(move || {
        let _ = entered_rx.recv();
        let owner_path = transcripts::transcript_path(&data2, &sid2).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
        std::fs::File::options()
            .write(true)
            .open(&owner_path)
            .unwrap()
            .set_modified(later)
            .unwrap();
        let _ = release_tx.send(());
    });
    let raced = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None);
    releaser.join().expect("releaser thread panicked");
    // The stamp moved under preparation: the splice proof must miss
    // (Stale) and the caller falls back — the delete still succeeds via
    // the strict/full path, never from a stale splice nor an error.
    assert!(raced.is_ok(), "raced delete failed outright: {raced:?}");

    // The raced preparation planted nothing under its pre-move key: a
    // following delete proceeds correctly (the fallback funnel above
    // legitimately established a fresh proof from records it wrote), and
    // a tampered ref still refuses rather than being served by any
    // stale plant.
    let result = delete_messages_scoped(&db, &session_id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(detail_ids(&db, &session_id), vec!["u1", "task1", "child1"]);
}

#[test]
fn revision_delete_never_uses_or_plants_the_retained_proof() {
    let db = test_db();
    let session_id = seeded(&db);
    // Make u2 a single-variant revision family: its only variant is the
    // live branch, so the revision plan is splice-eligible (no stored
    // survivor variant to materialize) with packed child1 as a survivor.
    let mut live_root = user_message("u2", "second ask", 3);
    live_root.revision_root_id = Some("u2".to_string());
    live_root.revision_count = Some(1);
    live_root.active_revision = Some(1);
    let live_branch = vec![
        live_root.clone(),
        assistant_message("a2", "second answer", 4),
    ];
    save_message_revision(&db, &session_id, "u2", &live_branch, true).unwrap();
    // The stored live row must carry the family stamp for the plan's
    // current-revision resolution; reseat it through the funnel (which
    // also re-seeds the proof over the unchanged retained child).
    let mut rows = retained_fixture();
    rows[3] = live_root;
    replace_messages(&db, &session_id, &rows).unwrap();

    let (_, pack_before, _) = owner_and_pack(&db, &session_id);
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("revision"), Some(1)).unwrap();
    // A revision discard runs from the anchor to the end of the
    // transcript, so u3/a3 go with the u2 family.
    assert_eq!(result.deleted_ids, vec!["u2", "a2", "u3", "a3"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        pack_before.len(),
        "revision deletion must strict-verify retained packed frames, never reuse the proof"
    );

    // The revision preparation/commit must not have planted a proof
    // either: after forgetting the funnel-seeded proof and appending a
    // fresh turn, a following scoped turn delete still pays the strict
    // verification of the retained child frame.
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    append_message(&db, &session_id, &user_message("u4", "fourth ask", 7), None).unwrap();
    append_message(
        &db,
        &session_id,
        &assistant_message("a4", "fourth answer", 8),
        None,
    )
    .unwrap();
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u4", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u4", "a4"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        pack_before.len(),
        "revision preparation planted a retained proof"
    );
    assert_eq!(detail_ids(&db, &session_id), vec!["u1", "task1", "child1"]);
}

fn durable_sidecar(db: &Database, session_id: &str) -> std::path::PathBuf {
    transcripts::retained_proof::durable_path(db.data_dir(), session_id)
        .expect("durable retained-proof sidecar path")
}

#[test]
fn durable_proof_survives_restart_and_keeps_delete_context_correct() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    assert!(
        std::fs::metadata(&sidecar).map(|m| m.len()).unwrap_or(0) > 0,
        "seeded proof was not persisted to its durable sidecar"
    );

    // Simulate a restart: only the in-memory entry is gone, exactly as
    // after a process restart. The first scoped delete must reuse the
    // durable proof — zero retained frame reads — with the same
    // deletion and retained context as the in-memory hit.
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "durable proof was not reused after restart"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );

    // The splice commit re-registers the proof under the post-rename
    // key; that registration is durable too, so a second restart still
    // hits at zero frame reads.
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "post-rename durable proof was not reused after a second restart"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
}

#[test]
fn missing_durable_sidecar_falls_back_to_strict_verification() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    std::fs::remove_file(&sidecar).unwrap();
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "missing durable sidecar must fall back to strict verification"
    );
    assert!(transcripts::read_stats::pack_bytes_read() > 0);
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    // The strict pass + commit re-plant the proof durably.
    assert!(
        std::fs::metadata(&sidecar).map(|m| m.len()).unwrap_or(0) > 0,
        "strict fallback did not re-plant the durable sidecar"
    );
}

#[test]
fn corrupt_and_wrong_schema_durable_sidecar_fall_back_to_strict() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    std::fs::write(&sidecar, "{\"schema\":1,\"sessionId\":").unwrap();
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "corrupt durable sidecar must fall back to strict verification"
    );
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );

    // The strict fallback re-planted a valid sidecar; a version from
    // the future must likewise miss rather than be interpreted.
    let mut value: Value =
        serde_json::from_str(&std::fs::read_to_string(&sidecar).unwrap()).unwrap();
    value["schema"] = json!(999);
    std::fs::write(&sidecar, value.to_string()).unwrap();
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u3", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u3", "a3"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "wrong-schema durable sidecar must fall back to strict verification"
    );
    assert_eq!(detail_ids(&db, &session_id), vec!["u1", "task1", "child1"]);
}

#[test]
fn owner_stamp_only_change_after_restart_still_reuses_durable_proof() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    // Move ONLY the owner stamp without changing any bytes: the owner
    // stamp is not part of the reusable evidence (packs + ordered refs
    // are unchanged), so the durable proof must still hit at zero
    // frame reads — the splice's own full operation stamp is captured
    // fresh by the caller and fences the operation itself.
    let owner_path = transcripts::transcript_path(db.data_dir(), &session_id).unwrap();
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
    std::fs::File::options()
        .write(true)
        .open(&owner_path)
        .unwrap()
        .set_modified(later)
        .unwrap();

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "owner-stamp-only change defeated the durable proof"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
}

fn checkpoint_record(id: &str, created_at: &str) -> CompactionRecord {
    CompactionRecord {
        id: id.into(),
        summary: format!("summary {id}"),
        first_kept_message_id: Some("u1".into()),
        through_message_id: "u1".into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: None,
        retained_tail: Some(json!([{ "id": "u1", "role": "user", "content": "root ask" }])),
        details: Some(json!({ "strategy": "task_flow" })),
        provider_id: None,
        model_id: None,
        source: None,
        created_at: created_at.into(),
    }
}

#[test]
fn durable_proof_survives_three_checkpoint_appends_then_cold_memory_reset() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    assert!(sidecar.exists(), "seeded proof sidecar must exist");
    let sidecar_before = std::fs::read_to_string(&sidecar).unwrap();

    // Three owner-only `appendCompaction` writes: each moves the owner
    // stamp but touches neither the packs nor the ordered child refs,
    // so none of them may defeat the durable proof.
    for (id, created_at) in [
        ("cp-carry-1", "2026-10-11T01:00:00.000Z"),
        ("cp-carry-2", "2026-10-11T01:00:01.000Z"),
        ("cp-carry-3", "2026-10-11T01:00:02.000Z"),
    ] {
        // Sourced filings (anchored at u1, chained) exercise the same
        // owner-only appendCompaction writes the proof must survive.
        append_compaction(
            &db,
            &session_id,
            &sourced_checkpoint_for_test(&db, &session_id, checkpoint_record(id, created_at)),
        )
        .unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(&sidecar).unwrap(),
        sidecar_before,
        "checkpoint appends rewrote the durable proof sidecar"
    );

    // Cold memory reset (simulated restart), then the scoped delete
    // must reuse the durable proof at zero retained frame reads, with
    // the checkpoints (filed before the deleted range) surviving.
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "durable proof was defeated by owner-only checkpoint appends across a restart"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
    assert_eq!(
        detail
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        vec!["cp-carry-1", "cp-carry-2", "cp-carry-3"],
        "surviving checkpoints were not preserved across the proof-hit splice"
    );
}

#[test]
fn pack_stamp_change_after_restart_falls_back_to_strict() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    // Move ONLY a pack stamp: pack generations+stamps ARE part of the
    // reusable evidence, so the proof must miss even though the pack
    // bytes and refs are unchanged.
    let (_, _, pack) = owner_and_pack(&db, &session_id);
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
    std::fs::File::options()
        .write(true)
        .open(&pack)
        .unwrap()
        .set_modified(later)
        .unwrap();

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "durable proof survived a pack-stamp change"
    );
    assert!(transcripts::read_stats::pack_bytes_read() > 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
}

#[test]
fn ref_metadata_change_after_restart_falls_back_to_strict() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    // Rewrite ONLY the child ref's call-id metadata in the owner: the
    // packs and the ref identity fields are unchanged, but the ordered
    // refs no longer hash to the proven digest, so the proof must
    // miss and the strict pass must read the retained frame.
    let owner_path = transcripts::transcript_path(db.data_dir(), &session_id).unwrap();
    let owner = std::fs::read_to_string(&owner_path).unwrap();
    let mut rewritten = String::new();
    let mut changed = false;
    for line in owner.lines() {
        let mut value: Value = serde_json::from_str(line).unwrap();
        if value.get("type").and_then(Value::as_str) == Some("child_ref")
            && value.get("id").and_then(Value::as_str) == Some("child1")
        {
            value["callId"] = json!("call-bogus");
            changed = true;
            rewritten.push_str(&value.to_string());
        } else {
            rewritten.push_str(line);
        }
        rewritten.push('\n');
    }
    assert!(changed, "child_ref line for child1 not found in owner");
    std::fs::write(&owner_path, rewritten).unwrap();

    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "durable proof survived a ref metadata change"
    );
    assert!(transcripts::read_stats::pack_bytes_read() > 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
}

#[test]
fn session_removal_deletes_the_durable_sidecar_and_its_temp_files() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    assert!(sidecar.exists(), "seeded proof sidecar must exist");
    // A crashed persist leaves exactly the shape the REAL publication
    // helper generates: `unique_tmp_path` over the preferred temp name
    // (`<id>.retained-proof.tmp`, i.e. the sidecar with its extension
    // replaced by "tmp") plus its `.tmp<pid>-<counter>-<nanos>` suffix.
    // Generating the name through the real helper pins helper and
    // sweep to the same shape — a hand-built literal could drift from
    // both and pass while the publication temp leaked.
    let leftover = transcripts::child_pack::unique_tmp_path(&sidecar.with_extension("tmp"));
    assert!(
        leftover
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(&format!("{session_id}.retained-proof.tmp.tmp"))),
        "publication temp shape drifted from the sweep shape: {}",
        leftover.display()
    );
    std::fs::write(&leftover, b"{\"schema\":1,\"torn\":").unwrap();
    assert!(leftover.exists(), "planted temp leftover must exist");
    // Look-alikes the sweep must NOT touch: another session's
    // correctly-shaped temp, this session's bare preferred temp name,
    // and near-prefix variants whose suffix is not exactly
    // `.tmp<pid>-<counter>-<nanos>` in decimal.
    let sessions_dir = db.data_dir().join("sessions");
    let survivor_names: Vec<String> = vec![
        "00000000-0000-0000-0000-000000000000.retained-proof.tmp.tmp4242-0-123456789".into(),
        "retained-proof-lookalike.retained-proof.tmp.tmp4242-0-123456789".into(),
        format!("{session_id}.retained-proof.tmp"),
        format!("{session_id}.retained-proof.tmpxyz"),
        format!("{session_id}.retained-proof.tmp.tmp"),
        format!("{session_id}.retained-proof.tmp.tmp4242-0"),
        format!("{session_id}.retained-proof.tmp.tmp4242-0-123456789-extra"),
        format!("{session_id}.retained-proof.tmp.tmp4242--123456789"),
        format!("{session_id}.retained-proof.tmp.tmpabc-0-123456789"),
        format!("{session_id}.retained-proof.tmp.tmp4242-0-123456789.json"),
    ];
    let survivors: Vec<std::path::PathBuf> = survivor_names
        .iter()
        .map(|name| sessions_dir.join(name))
        .collect();
    for survivor in &survivors {
        std::fs::write(survivor, b"keep me").unwrap();
    }
    transcripts::remove_session_files(db.data_dir(), &session_id);
    assert!(!sidecar.exists(), "durable sidecar outlived its session");
    assert!(
        !leftover.exists(),
        "crashed-persist temp leftover outlived its session"
    );
    for survivor in &survivors {
        assert_eq!(
            std::fs::read(survivor).unwrap().as_slice(),
            b"keep me".as_slice(),
            "look-alike file was swept: {}",
            survivor.display()
        );
    }
}

/// Rewrite one digest field of the canonical sidecar with a different
/// but still well-formed lowercase hex digest: shape and schema stay
/// valid, only the proven value moves.
fn tamper_sidecar_digest(db: &Database, session_id: &str, field: &str) -> String {
    let sidecar = durable_sidecar(db, session_id);
    let mut value: Value =
        serde_json::from_str(&std::fs::read_to_string(&sidecar).unwrap()).unwrap();
    let original = value[field].as_str().expect("digest field").to_string();
    assert_eq!(original.len(), 64, "sidecar digest must be a sha256 hex");
    let (head, rest) = original.split_at(1);
    let replacement = format!("{}{rest}", if head == "0" { "1" } else { "0" });
    assert_ne!(replacement, original);
    value[field] = json!(replacement);
    std::fs::write(&sidecar, value.to_string()).unwrap();
    original
}

#[test]
fn tampered_packed_digest_in_durable_sidecar_falls_back_to_strict() {
    let db = test_db();
    let session_id = seeded(&db);
    tamper_sidecar_digest(&db, &session_id, "packed_digest");
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);

    // The sidecar is canonical but its packed digest no longer equals
    // the current ordered refs: durable lookup must miss, the strict
    // pass decides once, and the delete/context stay exact.
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "tampered packed_digest must fall back to strict verification"
    );
    assert!(transcripts::read_stats::pack_bytes_read() > 0);
    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
    assert_eq!(detail.messages[2].content, "retained child body");
}

#[test]
fn tampered_columns_digest_in_durable_sidecar_refuses_proof_and_recovers() {
    let db = test_db();
    let session_id = seeded(&db);
    tamper_sidecar_digest(&db, &session_id, "columns_digest");
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);

    // A durable packed hit carrying a wrong columns digest is caught
    // by the caller's stored-rows revalidation, exactly like stored
    // column drift: the splice refuses, the strict/reseat path reads
    // the retained frame and repairs to the exact surviving answer
    // instead of trusting the tampered proof at zero reads.
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert!(
        transcripts::read_stats::pack_frames_read() > 0,
        "tampered columns_digest was trusted without the strict fallback"
    );
    let text: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(text.as_deref(), Some("retained child body"));
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
}

#[test]
fn durable_body_only_corruption_after_memory_clear_keeps_delayed_detection() {
    let db = test_db();
    let session_id = seeded(&db);
    assert!(
        durable_sidecar(&db, &session_id).exists(),
        "seeded proof sidecar must exist"
    );
    let (owner, bytes, pack) = owner_and_pack(&db, &session_id);
    let reference = child1_ref(&owner);
    let meta = reference.meta_index();
    // Same length, in-place body corruption, ref not re-pinned, and
    // the pack mtime restored: owner+pack stamps are byte-identical to
    // the durable proof's key, so this is exactly the accepted
    // delayed-detection boundary — now across a simulated restart
    // (memory entry cleared, sidecar kept).
    let mut corrupted = bytes.clone();
    let start = (meta.off as usize) + 10;
    corrupted[start] = if corrupted[start] == b'X' { b'Y' } else { b'X' };
    assert_eq!(corrupted.len(), bytes.len());
    let mtime = std::fs::metadata(&pack).unwrap().modified().unwrap();
    std::fs::write(&pack, &corrupted).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&pack)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);

    // The durable proof still hits on the unchanged stamps: the
    // scoped delete proceeds WITHOUT reading the retained frame, so
    // the corruption is not discovered at splice time. This asserts
    // that delay only — nothing here claims early detection.
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_bytes_read(),
        0,
        "durable proof was not reused after memory clear"
    );
    assert_eq!(transcripts::read_stats::pack_frames_read(), 0);
    // The splice neither served nor altered the retained body.
    assert_eq!(
        std::fs::read(&pack).unwrap(),
        corrupted,
        "pack mutated by splice"
    );

    // Detection happens only at the next true read, which fails
    // closed: the corrupted child body is never served (and so never
    // fed onward as a message), exactly as in the warm-proof case.
    assert!(
        get_session(&db, &session_id).is_err(),
        "corrupted retained body was served after the durable-proof delete"
    );
}

#[test]
fn off_lock_prep_store_does_not_publish_durable_sidecar() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    let (owner, _bytes, _pack) = owner_and_pack(&db, &session_id);
    let meta = child1_ref(&owner).meta_index();
    // Cold state: neither memory nor durable proof survives.
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    assert!(!sidecar.exists(), "forget left the durable sidecar behind");

    let captured =
        transcripts::retained_proof::capture_key(db.data_dir(), &session_id).expect("capturable");
    let columns_digest_value = {
        use sha2::Digest as _;
        let mut hasher = transcripts::retained_proof::columns_digest_hasher();
        transcripts::retained_proof::update_columns_digest(
            &mut hasher,
            &meta.id,
            &transcripts::child_pack::IndexColumns {
                role: "assistant".into(),
                tool_name: None,
                is_error: false,
                text: Some("retained child body".into()),
                created_at_ms: 0,
                streaming: 0,
            },
        );
        hasher.finalize().into()
    };
    let packed = transcripts::retained_proof::packed_refs_digest_of(std::slice::from_ref(&meta));

    // Off-lock preparation semantics: the proof is kept in memory but
    // must not reach disk, so a commit that never lands cannot leave
    // a durable proof behind for a splice that did not happen.
    transcripts::retained_proof::store_digest_with_captured_key(
        db.data_dir(),
        &session_id,
        std::slice::from_ref(&meta),
        packed,
        columns_digest_value,
        &captured,
        false,
    );
    assert!(
        !sidecar.exists(),
        "off-lock prep store published the durable sidecar"
    );
    assert!(
        transcripts::retained_proof::lookup(
            db.data_dir(),
            &session_id,
            std::slice::from_ref(&meta)
        )
        .is_some(),
        "memory-only prep proof was not kept in memory"
    );
    // A restart (memory cleared) must miss: nothing was published.
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    assert!(
        transcripts::retained_proof::lookup(
            db.data_dir(),
            &session_id,
            std::slice::from_ref(&meta)
        )
        .is_none(),
        "memory-only prep proof survived a restart without durable publication"
    );

    // Locked-commit semantics (same still-valid captured key, source
    // unchanged): durable publication happens only now.
    transcripts::retained_proof::store_digest_with_captured_key(
        db.data_dir(),
        &session_id,
        std::slice::from_ref(&meta),
        packed,
        columns_digest_value,
        &captured,
        true,
    );
    assert!(sidecar.exists(), "locked-commit store did not publish");
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    assert!(
        transcripts::retained_proof::lookup(
            db.data_dir(),
            &session_id,
            std::slice::from_ref(&meta)
        )
        .is_some(),
        "durably published proof did not survive a restart"
    );
}

#[test]
fn oversize_and_non_utf8_durable_sidecar_fall_back_to_strict() {
    // Oversize: one byte past the durable bound must be refused
    // unread (bounded read), never loaded whole.
    {
        let db = test_db();
        let session_id = seeded(&db);
        let sidecar = durable_sidecar(&db, &session_id);
        let mut oversize = vec![b' '; 1024 * 1024];
        oversize.push(b' ');
        std::fs::write(&sidecar, &oversize).unwrap();
        transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
        transcripts::read_stats::reset();
        let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
        assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
        assert_eq!(
            transcripts::read_stats::pack_frames_read(),
            1,
            "oversize durable sidecar was honoured instead of strict verification"
        );
        assert_eq!(
            detail_ids(&db, &session_id),
            vec!["u1", "task1", "child1", "u3", "a3"]
        );
    }
    // Non-UTF-8: a bounded read must reject the bytes as a miss, not
    // lossy-convert them into a parseable shape.
    {
        let db = test_db();
        let session_id = seeded(&db);
        let sidecar = durable_sidecar(&db, &session_id);
        std::fs::write(&sidecar, [0xffu8, 0xfe, 0x00, 0x7b]).unwrap();
        transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
        transcripts::read_stats::reset();
        let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
        assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
        assert_eq!(
            transcripts::read_stats::pack_frames_read(),
            1,
            "non-UTF-8 durable sidecar was honoured instead of strict verification"
        );
        assert_eq!(
            detail_ids(&db, &session_id),
            vec!["u1", "task1", "child1", "u3", "a3"]
        );
    }
}

#[test]
fn non_regular_durable_sidecar_and_source_stamp_are_refused() {
    let db = test_db();
    let session_id = seeded(&db);
    let sidecar = durable_sidecar(&db, &session_id);
    // A directory where the sidecar belongs is non-regular: the
    // bounded loader must miss (strict path decides), never read it.
    std::fs::remove_file(&sidecar).unwrap();
    std::fs::create_dir(&sidecar).unwrap();
    transcripts::retained_proof::forget_in_memory_only_for_test(db.data_dir(), &session_id);
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        1,
        "directory sidecar replaced the strict verification"
    );
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );

    // Source stamps likewise require a regular file: with the owner
    // replaced by a directory no proof key can be captured at all.
    let owner_path = transcripts::transcript_path(db.data_dir(), &session_id).unwrap();
    let parked = owner_path.with_extension("parked-for-stamp-test");
    std::fs::rename(&owner_path, &parked).unwrap();
    std::fs::create_dir(&owner_path).unwrap();
    assert!(
        transcripts::retained_proof::capture_key(db.data_dir(), &session_id).is_none(),
        "a directory owner produced a usable proof source stamp"
    );
    std::fs::remove_dir(&owner_path).unwrap();
    std::fs::rename(&parked, &owner_path).unwrap();
}

/// Memory-work regression: an eligible cold strict preparation folds
/// both aggregate digests during its sole verification pass, so the
/// returned proof must carry those digests WITHOUT the full packed
/// columns map (every retained frame's projected text) — retaining
/// it kept hundreds of MB resident for a digest the same pass had
/// already computed. The retained set is still described by its
/// metas and digests, and no pre-existing proof is claimed.
#[test]
fn cold_strict_preparation_retains_no_packed_columns_but_keeps_digests() {
    let db = test_db();
    let session_id = seeded(&db);
    // Cold: neither a memory nor a durable proof may hit.
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    let discarded: std::collections::HashSet<String> =
        ["u2".to_string(), "a2".to_string()].into_iter().collect();
    let proof = transcripts::prepare_splice_discard(
        db.data_dir(),
        &session_id,
        &discarded,
        true,
        transcripts::SpliceOverlayPolicy::Preserve,
    )
    .unwrap()
    .expect("eligible cold strict preparation applies");
    assert!(
        proof.retained_proof.is_none(),
        "cold preparation claimed a proof hit"
    );
    assert!(
        proof.retained_digests.is_some(),
        "strict pass did not fold digests"
    );
    assert_eq!(
        proof.retained_metas.len(),
        1,
        "fixture retains one packed child"
    );
    assert_eq!(proof.retained_metas[0].id, "child1");
    assert!(
        proof.retained_columns.is_empty(),
        "eligible strict miss retained the full packed columns map: {} entr(ies)",
        proof.retained_columns.len()
    );
}

/// The ineligible strict paths (tail/revision-style preparations,
/// over-bound evidence, empty retained sets) keep their exact
/// pre-existing shape: no digests are folded and the per-row packed
/// columns ride the proof for the caller's strict comparison.
#[test]
fn ineligible_strict_preparation_still_retains_columns_without_digests() {
    let db = test_db();
    let session_id = seeded(&db);
    // No snapshot sidecar on disk: the Fold overlay gate then keeps
    // this preparation on the strict path deterministically.
    let snapshot_path = transcripts::transcript_path(db.data_dir(), &session_id)
        .unwrap()
        .with_extension("snapshots.jsonl");
    let _ = std::fs::remove_file(snapshot_path);
    let discarded: std::collections::HashSet<String> =
        ["u2".to_string(), "a2".to_string()].into_iter().collect();
    let proof = transcripts::prepare_splice_discard(
        db.data_dir(),
        &session_id,
        &discarded,
        false,
        transcripts::SpliceOverlayPolicy::Fold,
    )
    .unwrap()
    .expect("ineligible strict preparation still applies");
    assert!(proof.retained_proof.is_none());
    assert!(
        proof.retained_digests.is_none(),
        "ineligible preparation folded digests"
    );
    let columns = proof
        .retained_columns
        .get("child1")
        .expect("ineligible preparation dropped the packed columns");
    assert_eq!(columns.text.as_deref(), Some("retained child body"));
}

/// User-path equivalence on the cold strict path: a drifted packed
/// survivor's stored text must refuse the splice with the same
/// fallback and repair as the per-row comparison did — the digest
/// check is against this pass's frame-derived digest, never a
/// DB-supplied value, so DB drift cannot self-certify.
#[test]
fn cold_strict_packed_drift_refuses_digest_path_and_reseat_repairs() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    db.conn()
        .execute(
            "UPDATE messages SET text = 'drifted packed' WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
        )
        .unwrap();
    transcripts::read_stats::reset();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert!(
        transcripts::read_stats::pack_frames_read() > 0,
        "cold strict path did not verify the retained frame"
    );
    let text: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        text.as_deref(),
        Some("retained child body"),
        "packed drift was not repaired by the fallback reseat"
    );
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
}

/// Inline survivors are still compared row by row on the cold
/// strict digest path: packed-digest checking must not mask
/// inline drift behind a frame-derived aggregate.
#[test]
fn cold_strict_inline_drift_is_not_masked_by_packed_digest() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    db.conn()
        .execute(
            "UPDATE messages SET text = 'drifted inline' WHERE session_id = ?1 AND id = 'u1'",
            params![session_id],
        )
        .unwrap();
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    let text: Option<String> = db
        .conn()
        .query_row(
            "SELECT text FROM messages WHERE session_id = ?1 AND id = 'u1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        text.as_deref(),
        Some("root ask"),
        "inline drift survived behind the packed digest"
    );
}

/// False-positive regression for the packed `is_error` coercion:
/// the schema has no CHECK, so a stored value of 2 must never
/// digest as `true`. Craft the frame-derived digest with
/// `is_error = true` (every other packed field read back from the
/// stored row): stored 1 matches, stored 0 refuses, and stored 2
/// must refuse too — folding `!= 0` would have accepted 2 as true
/// on every digest path.
#[test]
fn digest_match_rejects_non_boolean_packed_is_error() {
    use sha2::Digest as _;
    let db = test_db();
    let session_id = seeded(&db);
    let (owner, _bytes, _pack) = owner_and_pack(&db, &session_id);
    let meta = child1_ref(&owner).meta_index();
    let plan = try_splice_scoped_plan(&db, &session_id, "u2", "turn", None)
        .expect("scoped plan applies")
        .unwrap();
    let discarded: std::collections::HashSet<String> = plan.discarded_ids.iter().cloned().collect();
    let (role, tool_name, text, created_at, streaming): (
        String,
        Option<String>,
        Option<String>,
        i64,
        Option<i64>,
    ) = db
        .conn()
        .query_row(
            "SELECT role, tool_name, text, created_at, streaming FROM messages
             WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    let columns_digest = {
        let mut hasher = transcripts::retained_proof::columns_digest_hasher();
        transcripts::retained_proof::update_columns_digest_borrowed(
            &mut hasher,
            "child1",
            &role,
            tool_name.as_deref(),
            true,
            text.as_deref(),
            created_at,
            streaming.expect("packed survivor streaming"),
        );
        hasher.finalize().into()
    };
    let digests = transcripts::retained_proof::RetainedProof {
        packed_digest: transcripts::retained_proof::packed_refs_digest_of(std::slice::from_ref(
            &meta,
        )),
        columns_digest,
    };
    let matches = |db: &Database| {
        survivor_inline_and_digest_match(
            db,
            &session_id,
            &plan.physical_ids,
            &discarded,
            &plan.index_columns,
            std::slice::from_ref(&meta),
            digests,
        )
    };
    for (stored, expected) in [(1i64, true), (0, false), (2, false), (-1, false)] {
        db.conn()
            .execute(
                "UPDATE messages SET is_error = ?1 WHERE session_id = ?2 AND id = 'child1'",
                params![stored, session_id],
            )
            .unwrap();
        assert_eq!(matches(&db), expected, "stored is_error {stored} verdict");
    }
}

/// A BLOB-typed stored `text` is drift on every survivor path:
/// the borrowed decode refuses it (the former owned String read
/// errored identically), the cold strict splice falls back, and
/// the reseat repairs the column to TEXT with the frame's bytes —
/// even when the BLOB bytes equal the expected text exactly.
#[test]
fn cold_strict_blob_text_is_refused_and_reseat_repairs_to_text() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    db.conn()
        .execute(
            "UPDATE messages SET text = CAST('retained child body' AS BLOB)
             WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
        )
        .unwrap();
    let typeof_before: String = db
        .conn()
        .query_row(
            "SELECT typeof(text) FROM messages WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(typeof_before, "blob", "fixture did not store a BLOB");
    let result = delete_messages_scoped(&db, &session_id, "u2", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    let (text, typeof_after): (Option<String>, String) = db
        .conn()
        .query_row(
            "SELECT text, typeof(text) FROM messages WHERE session_id = ?1 AND id = 'child1'",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(text.as_deref(), Some("retained child body"));
    assert_eq!(
        typeof_after, "text",
        "BLOB survivor was not repaired to TEXT"
    );
}

/// The off-lock prepared path on a cold strict miss: preparation
/// verifies strictly once and folds digests, and the prepared
/// commit's digest revalidation applies the splice directly —
/// no Fallback, no Retry, and no frame reads at commit.
#[test]
fn cold_prepared_splice_applies_on_digest_revalidation() {
    let db = test_db();
    let session_id = seeded(&db);
    transcripts::retained_proof::forget(db.data_dir(), &session_id);
    let capture = capture_scoped_splice(&db, &session_id).unwrap();
    let prepared = prepare_scoped_splice(&db, db.data_dir(), &session_id, "u2", "turn", &capture)
        .unwrap()
        .unwrap();
    assert!(
        prepared.proof.retained_proof.is_none(),
        "cold prep claimed a hit"
    );
    assert!(
        prepared.proof.retained_digests.is_some(),
        "cold prep folded no digests"
    );
    assert!(
        prepared.proof.retained_columns.is_empty(),
        "cold prepared proof retained the packed columns map"
    );
    transcripts::read_stats::reset();
    let outcome = commit_prepared_scoped_splice(&db, &session_id, prepared).unwrap();
    let result = match outcome {
        PreparedCommit::Applied(result) => result,
        PreparedCommit::Retry => panic!("cold prepared splice retried instead of applying"),
        PreparedCommit::Fallback => panic!("cold prepared splice fell back instead of applying"),
    };
    assert_eq!(result.deleted_ids, vec!["u2", "a2"]);
    assert_eq!(
        transcripts::read_stats::pack_frames_read(),
        0,
        "prepared commit re-read retained frames during digest revalidation"
    );
    assert_eq!(
        detail_ids(&db, &session_id),
        vec!["u1", "task1", "child1", "u3", "a3"]
    );
}
