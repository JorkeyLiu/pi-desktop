//! Snapshot-overlay prefilter tests for the `delete_message_options` light
//! projection.
//!
//! When a Task snapshot sidecar exists, the light path used to resolve
//! every packed-child frame in the relevant window before it could prove
//! the overlay changes no light field. These tests pin the converged
//! rule: packed Task rows are never prefiltered (their pair has no
//! owner-file-independent derivation), so their frames are always read;
//! only a packed row proven non-Task by every source (ref, layout task
//! index, and the batch-loaded indexed `messages` row) is skipped. The
//! fixture's packed rows are one nested Task plus two assistant
//! children, so exactly the two children may be skipped. Every case is
//! compared against the full-hydration oracle
//! (`delete_message_options_full`), and the packed-frame counters prove
//! which frames the fast path actually read or skipped. Synthetic
//! fixtures only; no real session is read.

use super::super::{
    create_session, delete_message_options, delete_message_options_full, replace_messages,
    DeleteMessageOptionsResult, UiMessage,
};
use crate::db::Database;
use crate::transcripts;
use anyhow::Result;
use serde_json::{json, Value};

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ts(index: usize) -> String {
    format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
}

fn ui(value: Value) -> UiMessage {
    serde_json::from_value(value).unwrap()
}

/// The public (fast) answer must equal the full-hydration oracle exactly.
fn assert_parity(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> std::result::Result<DeleteMessageOptionsResult, String> {
    let fast = delete_message_options(db, session_id, message_id);
    let full = delete_message_options_full(db, session_id, message_id);
    match (fast, full) {
        (Ok(fast), Ok(full)) => {
            assert_eq!(
                serde_json::to_value(&fast).unwrap(),
                serde_json::to_value(&full).unwrap(),
                "public/fast and full-hydration answers diverged for {message_id}"
            );
            Ok(fast)
        }
        (Err(fast), Err(full)) => {
            assert_eq!(
                fast.to_string(),
                full.to_string(),
                "error strings diverged for {message_id}"
            );
            Err(fast.to_string())
        }
        (fast, full) => {
            panic!("fast/full outcome kinds diverged for {message_id}: fast={fast:?} full={full:?}")
        }
    }
}

struct Seed {
    session_id: String,
    anchor: String,
    nested_task_id: String,
    nested_call: String,
    nested_del: String,
    packed_count: usize,
}

fn task_ui(
    id: &str,
    call_id: Option<&str>,
    delegation_id: Option<&str>,
    status: &str,
    index: usize,
    parent: Option<&str>,
) -> UiMessage {
    let mut details = json!({ "status": status, "result": status });
    if let Some(delegation_id) = delegation_id {
        details["delegationId"] = json!(delegation_id);
    }
    let mut value = json!({
        "id": id, "role": "tool", "content": "", "createdAt": ts(index),
        "toolName": "Task",
        "toolResult": { "details": details },
    });
    if let Some(call_id) = call_id {
        value["toolCallId"] = json!(call_id);
    }
    if let Some(parent) = parent {
        value["parentToolCallId"] = json!(parent);
    }
    ui(value)
}

/// Anchor user, an inline top-level Task, a packed nested Task child, and
/// two packed assistant children of that nested Task. Written through
/// `replace_messages`, so the nested Task and both children publish as
/// packed `child_ref` rows.
fn seed(
    db: &Database,
    prefix: &str,
    nested_status: &str,
    has_call: bool,
    has_delegation: bool,
) -> Seed {
    let anchor = format!("{prefix}-u1");
    let top_task = format!("{prefix}-toptask");
    let top_call = format!("{prefix}-topcall");
    let nested_task_id = format!("{prefix}-nesttask");
    let nested_call = format!("{prefix}-call");
    let nested_del = format!("{prefix}-del");
    let messages = vec![
        ui(json!({
            "id": anchor, "role": "user", "content": "root ask", "createdAt": ts(0),
        })),
        task_ui(
            &top_task,
            Some(&top_call),
            Some(&format!("{prefix}-topdel")),
            "completed",
            1,
            None,
        ),
        task_ui(
            &nested_task_id,
            has_call.then_some(nested_call.as_str()),
            has_delegation.then_some(nested_del.as_str()),
            nested_status,
            2,
            Some(&top_call),
        ),
        ui(json!({
            "id": format!("{prefix}-child1"), "role": "assistant",
            "content": "child one body", "createdAt": ts(3),
            "parentToolCallId": nested_call,
        })),
        ui(json!({
            "id": format!("{prefix}-child2"), "role": "assistant",
            "content": "child two body", "createdAt": ts(4),
            "parentToolCallId": nested_call,
        })),
    ];
    let session = create_session(db, None, None, None, None, None).unwrap();
    replace_messages(db, &session.id, &messages).unwrap();
    let owner =
        std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), &session.id).unwrap())
            .unwrap();
    assert!(
        owner.contains("\"child_ref\""),
        "fixture must really be packed:\n{owner}"
    );
    Seed {
        session_id: session.id,
        anchor,
        nested_task_id,
        nested_call,
        nested_del,
        packed_count: 3,
    }
}

fn task_message_value(id: &str, call_id: &str, delegation_id: &str, status: &str) -> Value {
    json!({
        "id": id,
        "role": "tool",
        "toolName": "Task",
        "blocks": [{
            "type": "tool_call",
            "callId": call_id,
            "name": "Task",
            "args": { "prompt": "delegate" },
            "result": {
                "details": { "delegationId": delegation_id, "status": status, "result": status },
                "content": status,
            },
            "status": status,
            "text": status,
        }],
        "createdAt": "2026-10-11T00:00:09.000Z",
    })
}

fn user_message_value(id: &str) -> Value {
    json!({
        "id": id,
        "role": "user",
        "blocks": [{ "type": "text", "text": "now a user row" }],
        "createdAt": "2026-10-11T00:00:09.000Z",
    })
}

fn snapshot_line(
    session_id: &str,
    schema: i64,
    call_id: &str,
    delegation_id: &str,
    message: Value,
) -> String {
    json!({
        "type": "snapshot",
        "schema": schema,
        "sessionId": session_id,
        "savedAt": "2026-10-11T00:00:10.000Z",
        "callId": call_id,
        "delegationId": delegation_id,
        "message": message,
    })
    .to_string()
}

fn write_sidecar(db: &Database, session_id: &str, lines: &[String]) {
    let path = transcripts::transcript_path(db.data_dir(), session_id)
        .unwrap()
        .with_extension("snapshots.jsonl");
    let text = lines
        .iter()
        .map(|line| format!("{line}\n"))
        .collect::<String>();
    std::fs::write(&path, text).unwrap();
}

/// Run the fast answer only, returning it plus the packed-frame counters
/// it spent. Callers compare against the oracle afterwards via
/// `assert_parity` so the counters are not polluted by the oracle.
fn fast_with_counts(
    db: &Database,
    session_id: &str,
    message_id: &str,
) -> (Result<DeleteMessageOptionsResult>, usize, usize) {
    transcripts::read_stats::reset();
    let got = delete_message_options(db, session_id, message_id);
    (
        got,
        super::packed_frames_read(),
        super::packed_frames_skipped(),
    )
}

#[test]
fn unrelated_snapshot_keys_skip_only_proven_non_task_children() {
    let db = test_db();
    let seed = seed(&db, "unrel", "running", true, true);
    // The sidecar is non-empty but names a different delegation entirely.
    // The packed nested Task frame is still read (Task rows are never
    // prefiltered); only its two proven-non-Task assistant children skip.
    let other_task = format!("{}-othertask", "unrel");
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            "call-other",
            "del-other",
            task_message_value(&other_task, "call-other", "del-other", "running"),
        )],
    );

    let (got, frames_read, frames_skipped) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    let got = got.unwrap();
    assert_eq!(got.scopes, vec!["turn".to_string()]);
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "the unrelated-sidecar case must stay on the light path"
    );
    assert_eq!(
        frames_read, 1,
        "the packed Task frame is always read; only proven non-Task children skip"
    );
    assert_eq!(
        frames_skipped,
        seed.packed_count - 1,
        "both packed assistant children must be counted as skipped"
    );
    assert_eq!(super::light_lines_parsed(), 5);
    assert_eq!(
        serde_json::to_value(assert_parity(&db, &seed.session_id, &seed.anchor).unwrap()).unwrap(),
        serde_json::to_value(got).unwrap()
    );
}

#[test]
fn related_snapshot_key_for_running_packed_task_reads_the_frame() {
    let db = test_db();
    let seed = seed(&db, "rel", "running", true, true);
    // A sidecar line naming the packed nested Task's exact identity whose
    // message claims to be a top-level user row: the full reader overlays
    // it into the boundary after the anchor. The prefilter must not skip
    // this frame; overlay validation then diverges and falls back.
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            &seed.nested_call,
            &seed.nested_del,
            user_message_value(&seed.nested_task_id),
        )],
    );

    let (got, frames_read, _) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    let got = got.unwrap();
    assert_eq!(got.scopes, vec!["turn".to_string(), "after".to_string()]);
    assert!(
        frames_read >= 1,
        "the related packed Task frame must be read, got {frames_read}"
    );
    assert_eq!(
        serde_json::to_value(assert_parity(&db, &seed.session_id, &seed.anchor).unwrap()).unwrap(),
        serde_json::to_value(got).unwrap()
    );
}

#[test]
fn missing_delegation_identity_reads_the_frame() {
    let db = test_db();
    let seed = seed(&db, "nodel", "running", true, false);
    // The sidecar names (call, del), but the packed Task record carries
    // no delegation id, so its snapshot key is incomplete: identity is
    // not proven, the frame must be read, and the overlay stays a no-op
    // exactly as the oracle applies it.
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            &seed.nested_call,
            &seed.nested_del,
            user_message_value(&seed.nested_task_id),
        )],
    );

    let (got, frames_read, _) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    assert_eq!(got.unwrap().scopes, vec!["turn".to_string()]);
    assert!(
        frames_read >= 1,
        "an incomplete delegation identity must never be skipped, got {frames_read}"
    );
    assert_eq!(
        assert_parity(&db, &seed.session_id, &seed.anchor)
            .unwrap()
            .scopes,
        vec!["turn".to_string()]
    );
}

#[test]
fn missing_call_identity_reads_the_frame() {
    let db = test_db();
    let seed = seed(&db, "nocall", "running", false, true);
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            "call-other",
            "del-other",
            task_message_value("nocall-othertask", "call-other", "del-other", "running"),
        )],
    );

    let (got, frames_read, _) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    assert_eq!(got.unwrap().scopes, vec!["turn".to_string()]);
    assert!(
        frames_read >= 1,
        "an incomplete call identity must never be skipped, got {frames_read}"
    );
    assert_eq!(
        assert_parity(&db, &seed.session_id, &seed.anchor)
            .unwrap()
            .scopes,
        vec!["turn".to_string()]
    );
}

#[test]
fn invalid_snapshot_lines_create_no_overlay_keys() {
    let db = test_db();
    let seed = seed(&db, "inv", "running", true, true);
    // Garbage, a newer-schema line, and a foreign-session line are all
    // lines the overlay cache never accepts, for the nested Task's own
    // identity included. They must not block the prefilter, and the
    // oracle must agree that nothing overlays.
    write_sidecar(
        &db,
        &seed.session_id,
        &[
            "not json at all".to_string(),
            snapshot_line(
                &seed.session_id,
                2,
                &seed.nested_call,
                &seed.nested_del,
                user_message_value(&seed.nested_task_id),
            ),
            snapshot_line(
                "some-other-session",
                1,
                &seed.nested_call,
                &seed.nested_del,
                user_message_value(&seed.nested_task_id),
            ),
        ],
    );

    let (got, frames_read, frames_skipped) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    let got = got.unwrap();
    assert_eq!(got.scopes, vec!["turn".to_string()]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_eq!(frames_read, 1);
    assert_eq!(frames_skipped, seed.packed_count - 1);
    assert_eq!(
        serde_json::to_value(assert_parity(&db, &seed.session_id, &seed.anchor).unwrap()).unwrap(),
        serde_json::to_value(got).unwrap()
    );
}

#[test]
fn tampered_ref_tool_name_falls_back_to_the_oracle() {
    let db = test_db();
    let seed = seed(&db, "tamp", "running", true, true);
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            &seed.nested_call,
            &seed.nested_del,
            user_message_value(&seed.nested_task_id),
        )],
    );
    // Rewrite the nested Task's owner ref in place (same length, same
    // inode) so the layout snapshot is stale for that row: the ref's
    // delegation id now disagrees with the layout task index. The light
    // stream must not trust either identity — it reads the frame, the
    // overlay diverges, and it falls back; the oracle resolves the
    // frame (whose record still carries the accepted identity) and
    // sees the overlaid boundary.
    let path = transcripts::transcript_path(db.data_dir(), &seed.session_id).unwrap();
    let owner = std::fs::read_to_string(&path).unwrap();
    let mut tampered = String::with_capacity(owner.len());
    let mut changed = false;
    for line in owner.lines() {
        if !changed && line.contains("\"child_ref\"") && line.contains(&seed.nested_task_id) {
            let replaced = line.replace(
                &format!("\"delegationId\":\"{}\"", seed.nested_del),
                &format!(
                    "\"delegationId\":\"{}X\"",
                    &seed.nested_del[..seed.nested_del.len() - 1]
                ),
            );
            assert_ne!(
                replaced, line,
                "tamper target not found in ref line: {line}"
            );
            assert_eq!(replaced.len(), line.len(), "same-length tamper");
            tampered.push_str(&replaced);
            changed = true;
        } else {
            tampered.push_str(line);
        }
        tampered.push('\n');
    }
    assert!(
        changed,
        "no child_ref line for the nested Task was tampered:\n{owner}"
    );
    std::fs::write(&path, &tampered).unwrap();

    let (got, frames_read, _) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    let got = got.unwrap();
    assert_eq!(got.scopes, vec!["turn".to_string(), "after".to_string()]);
    assert!(
        frames_read >= 1,
        "the tampered row must be resolved through its frame, got {frames_read}"
    );
    assert_eq!(
        serde_json::to_value(assert_parity(&db, &seed.session_id, &seed.anchor).unwrap()).unwrap(),
        serde_json::to_value(got).unwrap()
    );
}

#[test]
fn packed_child_anchor_skips_frame_and_keeps_the_refusal() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages = vec![
        ui(json!({
            "id": "pk-u1", "role": "user", "content": "root ask", "createdAt": ts(0),
        })),
        task_ui(
            "pk-toptask",
            Some("pk-topcall"),
            Some("pk-topdel"),
            "completed",
            1,
            None,
        ),
        ui(json!({
            "id": "pk-childuser", "role": "user", "content": "nested ask",
            "createdAt": ts(2), "parentToolCallId": "pk-topcall",
        })),
    ];
    replace_messages(&db, &session.id, &messages).unwrap();
    write_sidecar(
        &db,
        &session.id,
        &[snapshot_line(
            &session.id,
            1,
            "call-other",
            "del-other",
            task_message_value("pk-othertask", "call-other", "del-other", "running"),
        )],
    );

    // The anchor itself is the packed child: its refusal comes from the
    // ref's parentage, and the unrelated sidecar must not force its
    // frame body to be read.
    let (got, frames_read, frames_skipped) = fast_with_counts(&db, &session.id, "pk-childuser");
    assert_eq!(
        got.unwrap_err().to_string(),
        "INVALID_PARAMS: messageId must reference a top-level user message"
    );
    assert_eq!(frames_read, 0);
    assert_eq!(frames_skipped, 1);
    assert_eq!(
        assert_parity(&db, &session.id, "pk-childuser").unwrap_err(),
        "INVALID_PARAMS: messageId must reference a top-level user message"
    );
}

#[test]
fn warm_snapshot_cache_is_reused_across_menu_calls() {
    let db = test_db();
    let _cache = transcripts::snapshots::ScopedTestOverlayCache::install();
    let seed = seed(&db, "warm", "running", true, true);
    let other_task = format!("{}-othertask", "warm");
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            "call-other",
            "del-other",
            task_message_value(&other_task, "call-other", "del-other", "running"),
        )],
    );

    let (first, frames_read, frames_skipped) =
        fast_with_counts(&db, &seed.session_id, &seed.anchor);
    assert_eq!(first.unwrap().scopes, vec!["turn".to_string()]);
    assert_eq!(frames_read, 1);
    assert_eq!(frames_skipped, seed.packed_count - 1);
    let scans_after_first =
        transcripts::snapshots::overlay_full_scans_for_tests(db.data_dir(), &seed.session_id);
    assert_eq!(
        scans_after_first, 1,
        "cold overlay validation must parse the sidecar once"
    );

    // Second menu call: the overlay validation must come from the warm
    // cache (stat + appended tail only), never a fresh whole-sidecar scan.
    let (second, frames_read, frames_skipped) =
        fast_with_counts(&db, &seed.session_id, &seed.anchor);
    assert_eq!(second.unwrap().scopes, vec!["turn".to_string()]);
    assert_eq!(frames_read, 1);
    assert_eq!(frames_skipped, seed.packed_count - 1);
    assert_eq!(
        transcripts::snapshots::overlay_full_scans_for_tests(db.data_dir(), &seed.session_id),
        scans_after_first,
        "warm validation must not reparse the whole sidecar"
    );
    assert_eq!(
        assert_parity(&db, &seed.session_id, &seed.anchor)
            .unwrap()
            .scopes,
        vec!["turn".to_string()]
    );
}

#[test]
fn indexed_row_disagreeing_with_a_non_task_ref_reads_the_frame() {
    let db = test_db();
    let seed = seed(&db, "dbgate", "running", true, true);
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            "call-other",
            "del-other",
            task_message_value("dbgate-othertask", "call-other", "del-other", "running"),
        )],
    );
    // The indexed row is the one source owner-file tampering cannot
    // rewrite: flip one packed assistant child's tool name there while
    // its ref still claims the original (non-Task) identity. That child
    // is no longer proven non-Task by every source, so its frame must
    // be read even though the sidecar names an unrelated pair.
    db.conn()
        .execute(
            "UPDATE messages SET tool_name = 'Other' WHERE session_id = ?1 AND id = ?2",
            rusqlite::params![seed.session_id, format!("{}-child1", "dbgate")],
        )
        .unwrap();

    let (got, frames_read, _) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    assert_eq!(got.unwrap().scopes, vec!["turn".to_string()]);
    assert!(
        frames_read >= 2,
        "the contradicted child and the Task frame must both be read, got {frames_read}"
    );
    assert_eq!(
        assert_parity(&db, &seed.session_id, &seed.anchor)
            .unwrap()
            .scopes,
        vec!["turn".to_string()]
    );
}

/// Seed a top-level Task with one packed assistant child before a late
/// inline anchor turn. Returns (session_id, anchor_id).
fn seed_packed_prefix_then_inline_anchor(db: &Database, prefix: &str) -> (String, String) {
    let top_call = format!("{prefix}-topcall");
    let anchor = format!("{prefix}-late-u1");
    let messages = vec![
        task_ui(
            &format!("{prefix}-toptask"),
            Some(&top_call),
            Some(&format!("{prefix}-topdel")),
            "completed",
            0,
            None,
        ),
        ui(json!({
            "id": format!("{prefix}-child1"), "role": "assistant",
            "content": "packed child body", "createdAt": ts(1),
            "parentToolCallId": top_call,
        })),
        ui(json!({
            "id": anchor, "role": "user", "content": "late ask", "createdAt": ts(2),
        })),
        ui(json!({
            "id": format!("{prefix}-a1"), "role": "assistant",
            "content": "late answer", "createdAt": ts(3),
        })),
    ];
    let session = create_session(db, None, None, None, None, None).unwrap();
    replace_messages(db, &session.id, &messages).unwrap();
    let owner =
        std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), &session.id).unwrap())
            .unwrap();
    assert!(
        owner.contains("\"child_ref\""),
        "fixture must really be packed:\n{owner}"
    );
    (session.id, anchor)
}

#[test]
fn packed_children_before_the_anchor_do_not_load_db_identities() {
    let db = test_db();
    let (session_id, anchor) = seed_packed_prefix_then_inline_anchor(&db, "preanchor");
    // No snapshot sidecar exists (seed_packed... writes none), so the
    // overlay is a no-op and no packed frame in the relevant window is
    // retained. The pre-anchor packed child is outside that window
    // entirely: the whole-session identities batch — the ~23k-row scan
    // that dominated the delete menu on the reported transcript — must
    // never run for this call.
    let (got, frames_read, _) = fast_with_counts(&db, &session_id, &anchor);
    assert_eq!(got.unwrap().scopes, vec!["turn".to_string()]);
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_eq!(frames_read, 0, "no relevant packed frame may be read");
    assert_eq!(
        super::db_identity_loads(),
        0,
        "pre-anchor packed children must not trigger the whole-session identities scan"
    );
    assert_eq!(
        assert_parity(&db, &session_id, &anchor).unwrap().scopes,
        vec!["turn".to_string()]
    );
}

#[test]
fn packed_children_after_the_boundary_do_not_load_db_identities() {
    let db = test_db();
    // Anchor turn first (inline), then a second top-level user turn
    // (the boundary), then a packed Task+child run after that boundary.
    // Everything packed sits past the relevant window.
    let top_call = "postbnd-topcall".to_string();
    let messages = vec![
        ui(json!({
            "id": "postbnd-u1", "role": "user", "content": "first ask", "createdAt": ts(0),
        })),
        ui(json!({
            "id": "postbnd-a1", "role": "assistant",
            "content": "first answer", "createdAt": ts(1),
        })),
        ui(json!({
            "id": "postbnd-u2", "role": "user", "content": "second ask", "createdAt": ts(2),
        })),
        ui(json!({
            "id": "postbnd-a2", "role": "assistant",
            "content": "second answer", "createdAt": ts(3),
        })),
        task_ui(
            "postbnd-toptask",
            Some(&top_call),
            Some("postbnd-topdel"),
            "completed",
            4,
            None,
        ),
        ui(json!({
            "id": "postbnd-child1", "role": "assistant",
            "content": "packed child body", "createdAt": ts(5),
            "parentToolCallId": top_call,
        })),
    ];
    let session = create_session(&db, None, None, None, None, None).unwrap();
    replace_messages(&db, &session.id, &messages).unwrap();
    let owner =
        std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), &session.id).unwrap())
            .unwrap();
    assert!(
        owner.contains("\"child_ref\""),
        "fixture must really be packed:\n{owner}"
    );
    let (got, frames_read, _) = fast_with_counts(&db, &session.id, "postbnd-u1");
    assert_eq!(
        got.unwrap().scopes,
        vec!["turn".to_string(), "after".to_string()]
    );
    assert_eq!(transcripts::read_stats::full_parses(), 0);
    assert_eq!(frames_read, 0, "no relevant packed frame may be read");
    assert_eq!(
        super::db_identity_loads(),
        0,
        "packed children past the boundary must not trigger the whole-session identities scan"
    );
    assert_eq!(
        assert_parity(&db, &session.id, "postbnd-u1")
            .unwrap()
            .scopes,
        vec!["turn".to_string(), "after".to_string()]
    );
}

#[test]
fn packed_non_task_in_window_still_loads_identities_lazily_once() {
    let db = test_db();
    let seed = seed(&db, "lazywin", "running", true, true);
    write_sidecar(
        &db,
        &seed.session_id,
        &[snapshot_line(
            &seed.session_id,
            1,
            "call-other",
            "del-other",
            task_message_value("lazywin-othertask", "call-other", "del-other", "running"),
        )],
    );
    let (got, frames_read, frames_skipped) = fast_with_counts(&db, &seed.session_id, &seed.anchor);
    assert_eq!(got.unwrap().scopes, vec!["turn".to_string()]);
    assert_eq!(frames_read, 1);
    assert_eq!(frames_skipped, seed.packed_count - 1);
    assert_eq!(
        super::db_identity_loads(),
        1,
        "a genuinely relevant packed child must still load identities exactly once"
    );
    assert_eq!(
        assert_parity(&db, &seed.session_id, &seed.anchor)
            .unwrap()
            .scopes,
        vec!["turn".to_string()]
    );
}
