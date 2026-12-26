//! Sessions-level lifecycle tests for packed child storage (v2 owner +
//! generation packs), exercised through the public sessions paths only:
//! full / scoped / paged reads, fork, revision activation, tail deletion,
//! and session deletion. The storage internals (frame layout, migration,
//! projection classes) are unit-tested by the transcripts owner; these
//! tests assert the observable behaviour a caller above `sessions` sees.
//! Synthetic fixtures only; no real session is read.

use super::*;
use crate::transcripts::scope::HistoryScope;
use serde_json::{json, Value};

fn test_db() -> crate::db::test_support::TestDb {
    crate::db::test_support::TestDb::new()
}

fn ui(value: Value) -> UiMessage {
    serde_json::from_value(value).unwrap()
}

fn ts(index: usize) -> String {
    format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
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
    resume: Option<&str>,
    parent: Option<&str>,
) -> UiMessage {
    let mut value = json!({
        "id": id, "role": "tool", "content": "", "createdAt": ts(index),
        "toolName": "Task", "toolCallId": call_id,
        "toolResult": {"details": {
            "delegationId": delegation_id, "status": "completed", "result": "completed",
        }},
    });
    if let Some(resume) = resume {
        value["toolArgs"] = json!({ "resume": resume });
    }
    if let Some(parent) = parent {
        value["parentToolCallId"] = json!(parent);
    }
    ui(value)
}

fn read_child_message(id: &str, index: usize, parent: &str) -> UiMessage {
    ui(json!({
        "id": id, "role": "tool", "content": "", "createdAt": ts(index),
        "toolName": "Read", "toolCallId": "read-call", "parentToolCallId": parent,
        "toolArgs": {"path": "/synthetic/file.rs"},
        "toolResult": {"content": "line one\nline two\nline three"},
    }))
}

/// The representative conversation: a root Task with assistant + Read tool
/// children, a nested Task with its own child, a resume Task continuing the
/// same delegation, and a second top-level turn. Written through
/// `replace_messages`, so child rows publish as packed refs.
fn fixture_messages() -> Vec<UiMessage> {
    vec![
        user_message("u1", "root ask", 0),
        task_message("task1", "call-1", "del-1", 1, None, None),
        child_message("child1", "child one body", 2, "call-1"),
        read_child_message("childread", 3, "call-1"),
        task_message(
            "nestedtask",
            "call-nested",
            "del-nested",
            4,
            None,
            Some("call-1"),
        ),
        child_message("nestedchild", "nested body", 5, "call-nested"),
        task_message("task2", "call-2", "del-1", 6, Some("del-1"), None),
        child_message("child2", "resumed child body", 7, "call-2"),
        user_message("u2", "second ask", 8),
        assistant_message("a2", "second answer", 9),
    ]
}

fn seeded_session(db: &Database) -> String {
    let session = create_session(db, None, None, None, None, None).unwrap();
    replace_messages(db, &session.id, &fixture_messages()).unwrap();
    session.id
}

fn ids(detail: &SessionDetail) -> Vec<&str> {
    detail.messages.iter().map(|m| m.id.as_str()).collect()
}

fn by_id<'a>(detail: &'a SessionDetail, id: &str) -> &'a UiMessage {
    detail
        .messages
        .iter()
        .find(|m| m.id == id)
        .unwrap_or_else(|| panic!("message {id} missing from {:?}", ids(detail)))
}

fn pack_gens(db: &Database, session_id: &str) -> Vec<u64> {
    transcripts::child_pack::list_gens(db.data_dir(), session_id)
}

fn pack_bytes(db: &Database, session_id: &str) -> u64 {
    pack_gens(db, session_id)
        .iter()
        .filter_map(|gen| {
            transcripts::child_pack::pack_path(db.data_dir(), session_id, *gen)
                .ok()
                .and_then(|path| std::fs::metadata(path).ok())
                .map(|m| m.len())
        })
        .sum()
}

#[test]
fn full_read_resolves_packed_children_in_physical_order() {
    let db = test_db();
    let session_id = seeded_session(&db);

    // The fixture really is in packed form: the owner carries child_ref
    // lines and a pack generation exists on disk.
    let owner =
        std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), &session_id).unwrap())
            .unwrap();
    assert!(
        owner.contains("\"child_ref\""),
        "owner not packed:\n{owner}"
    );
    assert!(!pack_gens(&db, &session_id).is_empty());
    assert!(pack_bytes(&db, &session_id) > 0);

    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        ids(&detail),
        vec![
            "u1",
            "task1",
            "child1",
            "childread",
            "nestedtask",
            "nestedchild",
            "task2",
            "child2",
            "u2",
            "a2",
        ]
    );
    // Child payloads survive resolution, losslessly, with parentage intact.
    assert_eq!(by_id(&detail, "child1").content, "child one body");
    assert_eq!(
        by_id(&detail, "child1").parent_tool_call_id.as_deref(),
        Some("call-1")
    );
    assert_eq!(by_id(&detail, "nestedchild").content, "nested body");
    assert_eq!(
        by_id(&detail, "nestedchild").parent_tool_call_id.as_deref(),
        Some("call-nested")
    );
    assert_eq!(by_id(&detail, "child2").content, "resumed child body");
    let read = by_id(&detail, "childread");
    assert_eq!(read.tool_name.as_deref(), Some("Read"));
    assert!(
        serde_json::to_string(read.tool_result.as_ref().unwrap())
            .unwrap()
            .contains("line two"),
        "read child result lost: {:?}",
        read.tool_result
    );
}

#[test]
fn scoped_and_paged_reads_resolve_packed_children() {
    let db = test_db();
    let session_id = seeded_session(&db);

    // Delegation scope over the root delegation: both the first run and the
    // resumed run's children, plus the nested branch, in physical order.
    let scoped = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions::default(),
        HistoryScope::Delegation { id: "del-1".into() },
    )
    .unwrap()
    .unwrap();
    let scoped_ids = ids(&scoped);
    for expected in ["child1", "childread", "nestedtask", "child2"] {
        assert!(
            scoped_ids.contains(&expected),
            "{expected} missing from {scoped_ids:?}"
        );
    }
    // The nested Task's own child belongs to the nested delegation's scope,
    // not the root run's — but resolves packed there.
    assert!(
        !scoped_ids.contains(&"nestedchild"),
        "nestedchild leaked into del-1 scope: {scoped_ids:?}"
    );
    let nested = get_session_scoped(
        &db,
        &session_id,
        SessionReadOptions::default(),
        HistoryScope::Delegation {
            id: "del-nested".into(),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(by_id(&nested, "nestedchild").content, "nested body");
    let context_ids: Vec<&str> = scoped
        .history_context
        .iter()
        .map(|m| m.id.as_str())
        .collect();
    assert!(
        context_ids.contains(&"task1"),
        "task1 missing from context {context_ids:?}"
    );
    assert!(
        context_ids.contains(&"task2"),
        "task2 missing from context {context_ids:?}"
    );

    // A bounded page centred on a packed child resolves it.
    let page = get_session_with_options(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(3),
            message_around: Some("child1".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(by_id(&page, "child1").content, "child one body");

    // The tail page carries the resumed child resolved.
    let tail = get_session_with_options(
        &db,
        &session_id,
        SessionReadOptions {
            message_limit: Some(4),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(by_id(&tail, "child2").content, "resumed child body");
}

#[test]
fn fork_through_a_packed_child_preserves_content_with_remapped_ids() {
    let db = test_db();
    let session_id = seeded_session(&db);

    let ForkSessionResult::Created(fork) =
        fork_session_through(&db, &session_id, None, Some("nestedchild")).unwrap()
    else {
        panic!("expected forked session");
    };
    let forked = get_session(&db, &fork.summary.id).unwrap().unwrap();
    let contents: Vec<&str> = forked.messages.iter().map(|m| m.content.as_str()).collect();
    assert!(
        contents.contains(&"child one body"),
        "fork lost child1: {contents:?}"
    );
    assert!(
        contents.contains(&"nested body"),
        "fork lost nestedchild: {contents:?}"
    );
    assert!(
        !contents.contains(&"resumed child body"),
        "fork through nestedchild must not carry later rows: {contents:?}"
    );
    // Fork remaps message ids into the new session; the copied child row is
    // found by content and still names a parent call present in the fork.
    let copied = forked
        .messages
        .iter()
        .find(|m| m.content == "nested body")
        .unwrap();
    assert_ne!(copied.id, "nestedchild", "fork kept the source id");
    // The parent link is remapped onto the fork's renumbered nested Task
    // call id, so it names a producer actually present in the fork.
    let forked_nested_call = forked
        .messages
        .iter()
        .find(|m| {
            m.tool_name.as_deref() == Some("Task")
                && m.tool_result
                    .as_ref()
                    .and_then(|result| result.get("details"))
                    .and_then(|details| details.get("delegationId"))
                    .and_then(Value::as_str)
                    == Some("del-nested")
        })
        .and_then(|m| m.tool_call_id.as_deref())
        .expect("forked nested Task call id missing");
    assert_ne!(forked_nested_call, "call-nested");
    assert_eq!(
        copied.parent_tool_call_id.as_deref(),
        Some(forked_nested_call)
    );
}

#[test]
fn revision_activation_with_a_packed_child_survives_reopen() {
    let mut db = test_db();
    let session_id = seeded_session(&db);

    let branch = vec![
        user_message("u1", "root ask", 0),
        task_message("task1", "call-1", "del-1", 1, None, None),
        child_message("child-alt", "alt child body", 2, "call-1"),
    ];
    // Save the alt branch first, then the live branch as the active one:
    // activation archives the current live branch into the active revision,
    // so activating the alt branch afterwards is the round trip that must
    // restore it (the pattern the inline revision tests use).
    save_message_revision(&db, &session_id, "u1", &branch, false).unwrap();
    save_message_revision(&db, &session_id, "u1", &fixture_messages(), true).unwrap();
    let activated = activate_message_revision(&db, &session_id, "u1", 1, &[]).unwrap();
    assert!(
        activated.iter().any(|m| m.content == "alt child body"),
        "activated branch lost its child row: {:?}",
        activated.iter().map(|m| &m.content).collect::<Vec<_>>()
    );

    // Restart: reopen the same database file; the activated branch — child
    // row packed — reads back resolved.
    let reopened = db.reopen();
    let detail = get_session(reopened, &session_id).unwrap().unwrap();
    assert!(ids(&detail).contains(&"u1"));
    let alt = detail
        .messages
        .iter()
        .find(|m| m.content == "alt child body")
        .expect("reopened session lost the alt child row");
    assert_eq!(alt.parent_tool_call_id.as_deref(), Some("call-1"));
}

#[test]
fn delete_tail_from_a_packed_child_reclaims_its_frame() {
    let db = test_db();
    let session_id = seeded_session(&db);
    let bytes_before = pack_bytes(&db, &session_id);
    assert!(bytes_before > 0);

    // Cut at the packed child: it and everything after it go, and the pack
    // frames for the dropped children must not survive as orphans.
    let result = delete_tail_from(&db, &session_id, "child1").unwrap();
    assert!(
        result.deleted_ids.iter().any(|id| id == "child1"),
        "{result:?}"
    );
    assert!(
        result.deleted_ids.iter().any(|id| id == "child2"),
        "{result:?}"
    );

    let detail = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(ids(&detail), vec!["u1", "task1"]);
    // No child rows survive, so no pack generation may remain populated:
    // every generation that held dropped frames was reclaimed.
    assert!(
        pack_bytes(&db, &session_id) < bytes_before,
        "pack did not shrink after tail cut ({bytes_before} before)"
    );
    assert!(
        pack_gens(&db, &session_id).is_empty(),
        "surviving generations after cutting every child: {:?}",
        pack_gens(&db, &session_id)
    );

    // A cut that keeps some children republishes exactly the survivors.
    let db2 = test_db();
    let session2 = seeded_session(&db2);
    let result2 = delete_tail_from(&db2, &session2, "u2").unwrap();
    assert_eq!(
        result2.deleted_ids,
        vec!["u2".to_string(), "a2".to_string()]
    );
    let kept = get_session(&db2, &session2).unwrap().unwrap();
    assert_eq!(by_id(&kept, "child1").content, "child one body");
    assert_eq!(by_id(&kept, "nestedchild").content, "nested body");
    assert_eq!(
        pack_gens(&db2, &session2).len(),
        1,
        "exactly one live generation"
    );
}

#[test]
fn append_child_after_rewrite_tail_cut_survives_restart_and_reclaims() {
    let mut db = test_db();
    let session_id = seeded_session(&db);

    // Destructive rewrite first: cut every packed child away through the
    // funnel. No child survives, so the pack must be fully reclaimed.
    let cut = delete_tail_from(&db, &session_id, "child1").unwrap();
    assert!(cut.deleted_ids.iter().any(|id| id == "child2"), "{cut:?}");
    assert!(
        pack_gens(&db, &session_id).is_empty(),
        "pack survived the childless rewrite"
    );

    // Append a fresh child to the rewritten (now childless) file. This is
    // the append-after-rewrite path: it must publish a new generation
    // against the rewritten owner without resurrecting or orphaning frames.
    append_message(
        &db,
        &session_id,
        &child_message("childnew", "appended after rewrite body", 10, "call-1"),
        None,
    )
    .unwrap();
    assert_eq!(
        pack_gens(&db, &session_id).len(),
        1,
        "exactly one live generation after append"
    );
    let pack_text = pack_gens(&db, &session_id)
        .iter()
        .map(|gen| {
            std::fs::read_to_string(
                transcripts::child_pack::pack_path(db.data_dir(), &session_id, *gen).unwrap(),
            )
            .unwrap()
        })
        .collect::<Vec<_>>()
        .join("");
    assert!(
        pack_text.contains("appended after rewrite body"),
        "new frame missing from pack"
    );
    for dropped in ["child one body", "resumed child body", "nested body"] {
        assert!(
            !pack_text.contains(dropped),
            "dropped frame {dropped:?} survived in pack"
        );
    }

    // Restart: reopen the same database file. Full and scoped reads must
    // agree on the survivors plus the appended child, resolved from pack.
    let reopened = db.reopen();
    let detail = get_session(reopened, &session_id).unwrap().unwrap();
    assert_eq!(ids(&detail), vec!["u1", "task1", "childnew"]);
    assert_eq!(
        by_id(&detail, "childnew").content,
        "appended after rewrite body"
    );
    assert_eq!(
        by_id(&detail, "childnew").parent_tool_call_id.as_deref(),
        Some("call-1")
    );

    let scoped = get_session_scoped(
        reopened,
        &session_id,
        SessionReadOptions::default(),
        HistoryScope::Delegation { id: "del-1".into() },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ids(&scoped), vec!["childnew"]);
    assert_eq!(
        by_id(&scoped, "childnew").content,
        "appended after rewrite body"
    );
}

#[test]
fn deleting_a_session_reclaims_its_pack() {
    let db = test_db();
    let session_id = seeded_session(&db);
    assert!(!pack_gens(&db, &session_id).is_empty());

    assert!(delete_session(&db, &session_id).unwrap());
    assert!(get_session(&db, &session_id).unwrap().is_none());
    assert!(
        pack_gens(&db, &session_id).is_empty(),
        "pack generations survived session deletion: {:?}",
        pack_gens(&db, &session_id)
    );
    assert!(
        !transcripts::transcript_path(db.data_dir(), &session_id)
            .unwrap()
            .exists(),
        "owner transcript survived session deletion"
    );
}

#[test]
fn delete_message_options_fast_path_sees_packed_children() {
    let db = test_db();
    let session_id = seeded_session(&db);

    transcripts::read_stats::reset();
    let fast = delete_message_options(&db, &session_id, "u1").unwrap();
    assert_eq!(
        transcripts::read_stats::full_parses(),
        0,
        "packed-child session fell back to a full parse"
    );
    assert!(
        super::delete_options::light_lines_parsed() >= 10,
        "light pass did not walk every physical row (packed children included)"
    );
    let full = delete_message_options_full(&db, &session_id, "u1").unwrap();
    assert_eq!(
        serde_json::to_value(&fast).unwrap(),
        serde_json::to_value(&full).unwrap(),
        "fast and full delete-options answers diverged on a packed-child session"
    );
    assert_eq!(fast.scopes, vec!["turn".to_string(), "after".to_string()]);
}

#[test]
fn fork_remaps_task_parent_nested_and_resume_links_and_scope_survives_reopen() {
    fn nested_child(id: &str, text: &str, index: usize, parent: &str, nested: &str) -> UiMessage {
        ui(json!({
            "id": id, "role": "assistant", "content": text, "createdAt": ts(index),
            "parentToolCallId": parent, "nestedParentToolCallId": nested,
        }))
    }
    let messages = vec![
        user_message("u1", "ask", 0),
        task_message("t-root", "call-root", "del-root", 1, None, None),
        child_message("c-root", "root child body", 2, "call-root"),
        task_message("t-n1", "call-n1", "del-n1", 3, None, Some("call-root")),
        nested_child("c-n1", "n1 body", 4, "call-n1", "call-root"),
        task_message("t-n2", "call-n2", "del-n2", 5, None, Some("call-root")),
        nested_child("c-n2", "n2 body", 6, "call-n2", "call-root"),
        task_message(
            "t-resume-del",
            "call-resume-del",
            "del-root",
            7,
            Some("del-root"),
            None,
        ),
        child_message(
            "c-resume-del",
            "resumed by delegation body",
            8,
            "call-resume-del",
        ),
        task_message(
            "t-resume-call",
            "call-resume-call",
            "del-resume-call",
            9,
            Some("call-root"),
            None,
        ),
        child_message(
            "c-resume-call",
            "resumed by call body",
            10,
            "call-resume-call",
        ),
        // Delegation id spelled exactly like another Task's call id: a resume
        // naming it resolves by delegation first in production, so it is
        // ambiguous as a call-id link and must never be rewired as one.
        task_message("t-decoy", "call-decoy", "call-n1", 11, None, None),
        child_message("c-decoy", "decoy body", 12, "call-decoy"),
        task_message("t-amb", "call-amb", "del-amb", 13, Some("call-n1"), None),
        child_message("c-amb", "amb body", 14, "call-amb"),
        child_message("c-orphan", "orphan body", 15, "call-external-unknown"),
        user_message("u2", "later ask", 16),
    ];
    let mut db = test_db();
    let session_id = create_session(&db, None, None, None, None, None)
        .unwrap()
        .id;
    replace_messages(&db, &session_id, &messages).unwrap();
    let ForkSessionResult::Created(fork) =
        fork_session_through(&db, &session_id, None, Some("u2")).unwrap()
    else {
        panic!("expected forked session");
    };
    let fork_id = fork.summary.id.clone();
    assert_ne!(fork_id, session_id);
    // Source preserved verbatim.
    let source = get_session(&db, &session_id).unwrap().unwrap();
    assert_eq!(
        by_id(&source, "t-root").tool_call_id.as_deref(),
        Some("call-root")
    );
    assert_eq!(
        by_id(&source, "c-root").parent_tool_call_id.as_deref(),
        Some("call-root")
    );

    let forked = get_session(&db, &fork_id).unwrap().unwrap();
    fn by_content<'a>(detail: &'a SessionDetail, content: &str) -> &'a UiMessage {
        detail
            .messages
            .iter()
            .find(|m| m.content == content)
            .unwrap_or_else(|| panic!("{content:?} missing from {:?}", ids(detail)))
    }
    let task_by_delegation = |detail: &SessionDetail, delegation: &str| {
        detail
            .messages
            .iter()
            .find(|m| {
                m.tool_name.as_deref() == Some("Task")
                    && m.tool_result
                        .as_ref()
                        .and_then(|r| r.get("details"))
                        .and_then(|d| d.get("delegationId"))
                        .and_then(Value::as_str)
                        == Some(delegation)
            })
            .unwrap_or_else(|| panic!("Task for delegation {delegation} missing"))
            .clone()
    };
    let task_by_resume = |detail: &SessionDetail, resume: &str| {
        detail
            .messages
            .iter()
            .find(|m| {
                m.tool_name.as_deref() == Some("Task")
                    && m.tool_args
                        .as_ref()
                        .and_then(|a| a.get("resume"))
                        .and_then(Value::as_str)
                        == Some(resume)
            })
            .unwrap_or_else(|| panic!("Task resuming {resume:?} missing"))
            .clone()
    };

    let forked_root_call = task_by_delegation(&forked, "del-root")
        .tool_call_id
        .clone()
        .unwrap();
    assert_ne!(forked_root_call, "call-root", "fork kept source call id");
    assert_eq!(
        by_content(&forked, "root child body")
            .parent_tool_call_id
            .as_deref(),
        Some(forked_root_call.as_str())
    );
    for (body, delegation) in [("n1 body", "del-n1"), ("n2 body", "del-n2")] {
        let child = by_content(&forked, body);
        let owner = task_by_delegation(&forked, delegation);
        let owner_call = owner.tool_call_id.clone().unwrap();
        assert_eq!(
            child.parent_tool_call_id.as_deref(),
            Some(owner_call.as_str()),
            "{body} parent"
        );
        assert_eq!(
            child.nested_parent_tool_call_id.as_deref(),
            Some(forked_root_call.as_str()),
            "{body} nested parent"
        );
        assert_eq!(
            owner.parent_tool_call_id.as_deref(),
            Some(forked_root_call.as_str()),
            "nested Task {delegation} parent"
        );
    }
    // Resume by delegation id stays verbatim (delegation ids are not renumbered).
    let resume_del = task_by_resume(&forked, "del-root");
    assert_eq!(
        by_content(&forked, "resumed by delegation body")
            .parent_tool_call_id
            .as_deref(),
        resume_del.tool_call_id.as_deref()
    );
    // Resume by bare call id is remapped onto the forked producer.
    let resume_call = task_by_resume(&forked, &forked_root_call);
    assert_eq!(
        by_content(&forked, "resumed by call body")
            .parent_tool_call_id
            .as_deref(),
        resume_call.tool_call_id.as_deref()
    );
    // Ambiguous and unknown links are preserved, never rewired.
    let amb = task_by_delegation(&forked, "del-amb");
    assert_eq!(
        amb.tool_args
            .as_ref()
            .and_then(|a| a.get("resume"))
            .and_then(Value::as_str),
        Some("call-n1"),
        "ambiguous resume was rewired"
    );
    assert_eq!(
        by_content(&forked, "orphan body")
            .parent_tool_call_id
            .as_deref(),
        Some("call-external-unknown")
    );

    // Production scoped query selects the forked chain after reopen; source
    // call ids select nothing in the fork.
    let reopened = db.reopen();
    let scoped = get_session_scoped(
        reopened,
        &fork_id,
        SessionReadOptions::default(),
        HistoryScope::Delegation {
            id: "del-root".into(),
        },
    )
    .unwrap()
    .unwrap_or_else(|| panic!("forked del-root scope resolved to no session"));
    let scoped_contents: Vec<&str> = scoped.messages.iter().map(|m| m.content.as_str()).collect();
    for expected in [
        "root child body",
        "resumed by delegation body",
        "resumed by call body",
    ] {
        assert!(
            scoped_contents.contains(&expected),
            "{expected} missing: {scoped_contents:?}"
        );
    }
    for excluded in [
        "n1 body",
        "n2 body",
        "decoy body",
        "amb body",
        "orphan body",
    ] {
        assert!(
            !scoped_contents.contains(&excluded),
            "{excluded} leaked: {scoped_contents:?}"
        );
    }
    assert_eq!(
        scoped.history_context.len(),
        3,
        "root + both resume Task rows"
    );

    let nested_scoped = get_session_scoped(
        reopened,
        &fork_id,
        SessionReadOptions::default(),
        HistoryScope::Delegation {
            id: "del-n1".into(),
        },
    )
    .unwrap()
    .unwrap();
    let nested_contents: Vec<&str> = nested_scoped
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect();
    assert!(
        nested_contents.contains(&"n1 body"),
        "n1 body missing: {nested_contents:?}"
    );

    if let Some(detail) = get_session_scoped(
        reopened,
        &fork_id,
        SessionReadOptions::default(),
        HistoryScope::Delegation {
            id: "call-root".into(),
        },
    )
    .unwrap()
    {
        assert!(
            detail.messages.is_empty(),
            "source call id still selects: {:?}",
            ids(&detail)
        );
    }
}
