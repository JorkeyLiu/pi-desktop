use super::*;
use serde_json::json;

fn test_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-delete-scope-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn msg(id: &str, role: &str, ts: &str) -> UiMessage {
    let mut message: UiMessage = serde_json::from_value(json!({
        "id": id,
        "role": role,
        "content": id,
        "createdAt": ts,
    }))
    .unwrap();
    message.role = role.into();
    message
}

fn ids(db: &Database, session_id: &str) -> Vec<String> {
    get_session(db, session_id)
        .unwrap()
        .unwrap()
        .messages
        .iter()
        .map(|message| message.id.clone())
        .collect()
}

fn branch(id: &str, answer_id: &str, answer: &str, ts: &str) -> Vec<UiMessage> {
    let mut root = msg(id, "user", ts);
    root.content = "redo it".into();
    root.revision_root_id = Some(id.into());
    let mut reply = msg(answer_id, "assistant", ts);
    reply.content = answer.into();
    vec![root, reply]
}

#[test]
fn turn_scope_skips_child_and_steering_users() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut child = msg("child-user", "user", "2026-01-01T00:00:03Z");
    child.parent_tool_call_id = Some("task-1".into());
    let mut nested = msg("nested-user", "user", "2026-01-01T00:00:04Z");
    nested.nested_parent_tool_call_id = Some("task-1".into());
    let mut steering = msg("steer-1", "user", "2026-01-01T00:00:05Z");
    steering.steering = Some(true);
    for message in [
        msg("u1", "user", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "2026-01-01T00:00:01Z"),
        msg("u2", "user", "2026-01-01T00:00:02Z"),
        msg("a2", "assistant", "2026-01-01T00:00:06Z"),
        child,
        nested,
        steering,
        msg("a2b", "assistant", "2026-01-01T00:00:07Z"),
        msg("u3", "user", "2026-01-01T00:00:08Z"),
        msg("a3", "assistant", "2026-01-01T00:00:09Z"),
    ] {
        append_message(&db, &session.id, &message, None).unwrap();
    }
    let result = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(
        result.deleted_ids,
        vec!["u2", "a2", "child-user", "nested-user", "steer-1", "a2b"]
    );
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1", "u3", "a3"]);

    let mut child2 = msg("child-2", "user", "2026-01-01T00:00:10Z");
    child2.parent_tool_call_id = Some("task-9".into());
    append_message(&db, &session.id, &child2, None).unwrap();
    for scope in ["turn", "after", "revision"] {
        let error =
            delete_messages_scoped(&db, &session.id, "child-2", Some(scope), None).unwrap_err();
        assert!(
            error.to_string().contains("INVALID_PARAMS"),
            "{scope}: {error}"
        );
    }
    let error = delete_messages_scoped(&db, &session.id, "a3", Some("turn"), None).unwrap_err();
    assert!(error.to_string().contains("INVALID_PARAMS"));
}

#[test]
fn after_scope_uses_turn_ownership_for_stranded_steering() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let retained = begin_turn(&db, &session.id, None, None).unwrap();
    for message in [
        msg("u1", "user", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "2026-01-01T00:00:01Z"),
        msg("u2", "user", "2026-01-01T00:00:02Z"),
        msg("a2", "assistant", "2026-01-01T00:00:03Z"),
    ] {
        append_message(&db, &session.id, &message, Some(&retained)).unwrap();
    }
    end_turn(&db, &retained, "completed", None, None, false).unwrap();
    let aborted = begin_turn(&db, &session.id, None, None).unwrap();
    for (id, ts) in [
        ("steer-1", "2026-01-01T00:00:04Z"),
        ("steer-2", "2026-01-01T00:00:05Z"),
        ("steer-3", "2026-01-01T00:00:06Z"),
    ] {
        let mut message = msg(id, "user", ts);
        message.steering = Some(true);
        append_message(&db, &session.id, &message, Some(&aborted)).unwrap();
    }
    append_message(
        &db,
        &session.id,
        &msg("a-next", "assistant", "2026-01-01T00:00:07Z"),
        Some(&aborted),
    )
    .unwrap();
    end_turn(&db, &aborted, "aborted", Some("TURN_ABORTED"), None, false).unwrap();

    let result = delete_messages_scoped(&db, &session.id, "u2", Some("after"), None).unwrap();
    assert_eq!(
        result.deleted_ids,
        vec!["steer-1", "steer-2", "steer-3", "a-next"]
    );
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1", "u2", "a2"]);
}

#[test]
fn mixed_scopes_and_ordinary_later_turns() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for message in [
        msg("u1", "user", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "2026-01-01T00:00:01Z"),
        msg("u2", "user", "2026-01-01T00:00:02Z"),
        msg("a2", "assistant", "2026-01-01T00:00:03Z"),
        msg("u3", "user", "2026-01-01T00:00:04Z"),
        msg("a3", "assistant", "2026-01-01T00:00:05Z"),
        msg("u4", "user", "2026-01-01T00:00:06Z"),
        msg("a4", "assistant", "2026-01-01T00:00:07Z"),
    ] {
        append_message(&db, &session.id, &message, None).unwrap();
    }
    let turned = delete_messages_scoped(&db, &session.id, "u2", Some("turn"), None).unwrap();
    assert_eq!(turned.deleted_ids, vec!["u2", "a2"]);
    let after = delete_messages_scoped(&db, &session.id, "u1", Some("after"), None).unwrap();
    assert_eq!(after.deleted_ids, vec!["u3", "a3", "u4", "a4"]);
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1"]);
    let error = delete_messages_scoped(&db, &session.id, "u1", Some("sideways"), None).unwrap_err();
    assert!(error.to_string().contains("INVALID_PARAMS"));
}

#[test]
fn scoped_delete_rejects_protected_rows_in_the_discarded_range() {
    let db = test_db();
    let source = create_session(&db, None, None, None, None, None).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let sent = crate::session_collaboration::handle(
        &db,
        "session.collaboration.send",
        &json!({
            "sourceSessionId": source.id,
            "sessionId": session.id,
            "pluginId": "pi.session-orchestrator",
            "content": "Review the change",
            "idempotencyKey": "scoped-delete-guard-1",
        }),
    )
    .unwrap();
    let delivery_id = sent["message"]["id"].as_str().unwrap().to_string();
    let delivery_content = sent["message"]["content"].as_str().unwrap().to_string();
    append_message(
        &db,
        &session.id,
        &msg("u0", "user", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let turn = crate::session_collaboration::begin_turn(&db, &session.id, &delivery_id, None, None)
        .unwrap();
    let mut delegated = msg("agent-1", "user", "2026-01-01T00:00:01Z");
    delegated.content = delivery_content;
    delegated.session_message = Some(
        crate::session_collaboration::prepare_append(&db, &session.id, &delegated, Some(&turn))
            .unwrap()
            .session_message
            .unwrap(),
    );
    append_message(&db, &session.id, &delegated, Some(&turn)).unwrap();

    // 'after' u0 discards the protected row even though it sits in a later turn.
    let error = delete_messages_scoped(&db, &session.id, "u0", Some("after"), None).unwrap_err();
    assert!(error.to_string().contains("PERMISSION_DENIED"), "{error}");
    // The protected row itself is refused as an anchor in every scoped form.
    let error =
        delete_messages_scoped(&db, &session.id, "agent-1", Some("turn"), None).unwrap_err();
    assert!(error.to_string().contains("PERMISSION_DENIED"), "{error}");
    assert_eq!(ids(&db, &session.id), vec!["u0", "agent-1"]);
}

#[test]
fn turn_scope_rejects_a_running_turn() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u1", "user", "2026-01-01T00:00:00Z"),
        Some(&turn),
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a1", "assistant", "2026-01-01T00:00:01Z"),
        Some(&turn),
    )
    .unwrap();
    let error = delete_messages_scoped(&db, &session.id, "u1", Some("turn"), None).unwrap_err();
    assert!(error.to_string().contains("CONFLICT"), "{error}");
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1"]);
}

#[test]
fn revision_scope_removes_2_of_2_and_activates_previous() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u0", "user", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let branch1 = branch("u1", "a1", "first", "2026-01-01T00:00:01Z");
    let branch2 = branch("u1", "a2", "second", "2026-01-01T00:00:01Z");
    save_message_revision(&db, &session.id, "u1", &branch1, false).unwrap();
    save_message_revision(&db, &session.id, "u1", &branch2, true).unwrap();
    let mut live_root = branch2[0].clone();
    live_root.revision_count = Some(2);
    live_root.active_revision = Some(2);
    append_message(&db, &session.id, &live_root, None).unwrap();
    append_message(&db, &session.id, &branch2[1], None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u9", "user", "2026-01-01T00:00:03Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a9", "assistant", "2026-01-01T00:00:04Z"),
        None,
    )
    .unwrap();

    let error =
        delete_messages_scoped(&db, &session.id, "u1", Some("revision"), Some(1)).unwrap_err();
    assert!(error.to_string().contains("CONFLICT"), "{error}");
    assert_eq!(ids(&db, &session.id).len(), 5);

    let result = delete_messages_scoped(&db, &session.id, "u1", Some("revision"), Some(2)).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a2", "u9", "a9"]);
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u0", "u1", "a1"]
    );
    assert_eq!(detail.messages[1].content, "redo it");
    assert_eq!(detail.messages[2].content, "first");
    assert_eq!(detail.messages[1].revision_count, Some(1));
    assert_eq!(detail.messages[1].active_revision, Some(1));
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].revision_index, 1);
    assert!(listed[0].is_active);
    assert!(activate_message_revision(&db, &session.id, "u1", 2, &[]).is_err());
    save_active_branch_revision(&db, &session.id).unwrap();
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(ids(&db, &session.id), vec!["u0", "u1", "a1"]);
}

#[test]
fn revision_scope_removes_1_of_2_and_activates_next() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let branch1 = branch("u1", "a1", "first", "2026-01-01T00:00:01Z");
    let branch2 = branch("u1", "a2", "second", "2026-01-01T00:00:01Z");
    save_message_revision(&db, &session.id, "u1", &branch1, true).unwrap();
    save_message_revision(&db, &session.id, "u1", &branch2, false).unwrap();
    let mut live_root = branch1[0].clone();
    live_root.revision_count = Some(2);
    live_root.active_revision = Some(1);
    append_message(&db, &session.id, &live_root, None).unwrap();
    append_message(&db, &session.id, &branch1[1], None).unwrap();

    let result = delete_messages_scoped(&db, &session.id, "u1", Some("revision"), Some(1)).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1"]);
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[1].content, "second");
    assert_eq!(detail.messages[0].revision_count, Some(1));
    assert_eq!(detail.messages[0].active_revision, Some(1));
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].revision_index, 1);
    assert!(listed[0].is_active);
    let restored = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(restored[1].content, "second");
}

#[test]
fn revision_scope_removes_the_sole_version() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &msg("u0", "user", "2026-01-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let branch1 = branch("u1", "a1", "only", "2026-01-01T00:00:01Z");
    save_message_revision(&db, &session.id, "u1", &branch1, true).unwrap();
    let mut live_root = branch1[0].clone();
    live_root.revision_count = Some(1);
    live_root.active_revision = Some(1);
    append_message(&db, &session.id, &live_root, None).unwrap();
    append_message(&db, &session.id, &branch1[1], None).unwrap();

    let result = delete_messages_scoped(&db, &session.id, "u1", Some("revision"), Some(1)).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1"]);
    assert_eq!(ids(&db, &session.id), vec!["u0"]);
    assert!(list_message_revisions(&db, &session.id, "u1")
        .unwrap()
        .is_empty());
    assert!(activate_message_revision(&db, &session.id, "u1", 1, &[]).is_err());
}

#[test]
fn legacy_delete_fixes_turn_boundary_for_child_and_steering_users() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut child = msg("child-user", "user", "2026-01-01T00:00:03Z");
    child.parent_tool_call_id = Some("task-1".into());
    let mut nested = msg("nested-user", "user", "2026-01-01T00:00:04Z");
    nested.nested_parent_tool_call_id = Some("task-1".into());
    let mut steering = msg("steer-1", "user", "2026-01-01T00:00:05Z");
    steering.steering = Some(true);
    for message in [
        msg("u1", "user", "2026-01-01T00:00:00Z"),
        msg("a1", "assistant", "2026-01-01T00:00:01Z"),
        child,
        nested,
        steering,
        msg("a1b", "assistant", "2026-01-01T00:00:06Z"),
        msg("u2", "user", "2026-01-01T00:00:07Z"),
        msg("a2", "assistant", "2026-01-01T00:00:08Z"),
    ] {
        append_message(&db, &session.id, &message, None).unwrap();
    }
    let result = delete_messages(&db, &session.id, "u1").unwrap();
    assert_eq!(
        result.deleted_ids,
        vec!["u1", "a1", "child-user", "nested-user", "steer-1", "a1b"]
    );
    assert_eq!(result.kept_count, 2);
    assert_eq!(result.last_seq, 2);
    assert_eq!(ids(&db, &session.id), vec!["u2", "a2"]);
}

fn seed_two_version_family(
    db: &Database,
    session_id: &str,
    root: &str,
    first_reply: &str,
    second_reply: &str,
    ts: &str,
) {
    let branch1 = branch(root, first_reply, "first", ts);
    let branch2 = branch(root, second_reply, "second", ts);
    save_message_revision(db, session_id, root, &branch1, false).unwrap();
    save_message_revision(db, session_id, root, &branch2, true).unwrap();
    let mut live_root = branch2[0].clone();
    live_root.revision_count = Some(2);
    live_root.active_revision = Some(2);
    append_message(db, session_id, &live_root, None).unwrap();
    append_message(db, session_id, &branch2[1], None).unwrap();
}

#[test]
fn turn_scope_retires_the_deleted_turns_variants_and_keeps_the_retained_family() {
    let dir = std::env::temp_dir().join(format!("pi-desktop-delete-scope-turn-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("test.sqlite");
    let db = Database::open(&db_path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    seed_two_version_family(&db, &session.id, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &session.id,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    append_message(
        &db,
        &session.id,
        &msg("u2", "user", "2026-01-01T00:00:04Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a9", "assistant", "2026-01-01T00:00:05Z"),
        None,
    )
    .unwrap();
    let result = delete_messages_scoped(&db, &session.id, "u1", Some("turn"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1second"]);
    assert_eq!(ids(&db, &session.id), vec!["u0", "r0b", "u2", "a9"]);
    assert!(list_message_revisions(&db, &session.id, "u1")
        .unwrap()
        .is_empty());
    assert!(activate_message_revision(&db, &session.id, "u1", 1, &[]).is_err());
    assert!(activate_message_revision(&db, &session.id, "u1", 2, &[]).is_err());
    let restored = activate_message_revision(&db, &session.id, "u0", 1, &[]).unwrap();
    assert_eq!(restored[1].content, "first");
    assert_eq!(ids(&db, &session.id), vec!["u0", "r0a"]);
    let restored = activate_message_revision(&db, &session.id, "u0", 2, &[]).unwrap();
    assert_eq!(restored[1].content, "second");
    assert_eq!(ids(&db, &session.id), vec!["u0", "r0b", "u2", "a9"]);
    drop(db);
    let reopened = Database::open(&db_path).unwrap();
    assert!(list_message_revisions(&reopened, &session.id, "u1")
        .unwrap()
        .is_empty());
    assert!(activate_message_revision(&reopened, &session.id, "u1", 1, &[]).is_err());
    assert_eq!(ids(&reopened, &session.id), vec!["u0", "r0b", "u2", "a9"]);
    let detail = get_session(&reopened, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[1].content, "second");
}

#[test]
fn after_scope_retires_every_later_turns_variants_and_keeps_the_anchor_family() {
    let dir =
        std::env::temp_dir().join(format!("pi-desktop-delete-scope-after-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("test.sqlite");
    let db = Database::open(&db_path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    seed_two_version_family(&db, &session.id, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &session.id,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    append_message(
        &db,
        &session.id,
        &msg("u2", "user", "2026-01-01T00:00:04Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a9", "assistant", "2026-01-01T00:00:05Z"),
        None,
    )
    .unwrap();
    let result = delete_messages_scoped(&db, &session.id, "u0", Some("after"), None).unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1second", "u2", "a9"]);
    assert_eq!(ids(&db, &session.id), vec!["u0", "r0b"]);
    assert!(list_message_revisions(&db, &session.id, "u1")
        .unwrap()
        .is_empty());
    assert!(activate_message_revision(&db, &session.id, "u1", 1, &[]).is_err());
    assert!(activate_message_revision(&db, &session.id, "u1", 2, &[]).is_err());
    let restored = activate_message_revision(&db, &session.id, "u0", 1, &[]).unwrap();
    assert_eq!(restored[1].content, "first");
    assert!(activate_message_revision(&db, &session.id, "u0", 2, &[]).is_ok());
    assert_eq!(ids(&db, &session.id), vec!["u0", "r0b"]);
    drop(db);
    let reopened = Database::open(&db_path).unwrap();
    assert!(list_message_revisions(&reopened, &session.id, "u1")
        .unwrap()
        .is_empty());
    assert!(activate_message_revision(&reopened, &session.id, "u1", 1, &[]).is_err());
    assert_eq!(ids(&reopened, &session.id), vec!["u0", "r0b"]);
}

#[test]
fn turn_scope_refuses_when_a_stored_variant_carries_a_protected_row() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut protected_branch = branch("u1", "a1", "first", "2026-01-01T00:00:00Z");
    protected_branch[1].session_message = Some(json!({ "senderId": "agent-1" }));
    save_message_revision(&db, &session.id, "u1", &protected_branch, false).unwrap();
    let branch2 = branch("u1", "a1second", "second", "2026-01-01T00:00:00Z");
    save_message_revision(&db, &session.id, "u1", &branch2, true).unwrap();
    let mut live_root = branch2[0].clone();
    live_root.revision_count = Some(2);
    live_root.active_revision = Some(2);
    append_message(&db, &session.id, &live_root, None).unwrap();
    append_message(&db, &session.id, &branch2[1], None).unwrap();
    let error = delete_messages_scoped(&db, &session.id, "u1", Some("turn"), None).unwrap_err();
    assert!(error.to_string().contains("PERMISSION_DENIED"), "{error}");
    assert_eq!(ids(&db, &session.id), vec!["u1", "a1second"]);
    assert_eq!(
        list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn legacy_turn_delete_keeps_stored_variants() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    seed_two_version_family(
        &db,
        &session.id,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:00Z",
    );
    append_message(
        &db,
        &session.id,
        &msg("u2", "user", "2026-01-01T00:00:02Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &msg("a9", "assistant", "2026-01-01T00:00:03Z"),
        None,
    )
    .unwrap();
    let result = delete_messages(&db, &session.id, "u1").unwrap();
    assert_eq!(result.deleted_ids, vec!["u1", "a1second"]);
    assert_eq!(ids(&db, &session.id), vec!["u2", "a9"]);
    assert_eq!(
        list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .len(),
        2
    );
    let restored = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(restored[1].content, "first");
}

#[test]
fn legacy_non_user_delete_keeps_the_family_that_contains_it() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    seed_two_version_family(
        &db,
        &session.id,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:00Z",
    );
    let result = delete_messages(&db, &session.id, "a1second").unwrap();
    assert_eq!(result.deleted_ids, vec!["a1second"]);
    assert_eq!(ids(&db, &session.id), vec!["u1"]);
    assert_eq!(
        list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn turn_scope_retirement_rolls_back_with_the_rewrite_transaction() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    seed_two_version_family(&db, &session.id, "u0", "r0a", "r0b", "2026-01-01T00:00:00Z");
    seed_two_version_family(
        &db,
        &session.id,
        "u1",
        "a1first",
        "a1second",
        "2026-01-01T00:00:02Z",
    );
    // Fault injection on the rewrite transaction's last statement: the
    // retirement DELETE runs earlier in the same transaction, so aborting
    // the final UPDATE must roll the retirement back with everything else.
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_rewrite_commit BEFORE UPDATE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected rewrite failure'); END;",
        )
        .unwrap();
    let error = delete_messages_scoped(&db, &session.id, "u1", Some("turn"), None).unwrap_err();
    assert!(
        error.to_string().contains("injected rewrite failure"),
        "{error}"
    );
    db.conn()
        .execute_batch("DROP TRIGGER fail_rewrite_commit;")
        .unwrap();
    // Rolled back together: the deleted turn's family is still indexed and
    // the retained family is untouched.
    assert_eq!(
        list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        list_message_revisions(&db, &session.id, "u0")
            .unwrap()
            .len(),
        2
    );
    // The rewrite already replaced the transcript file before its index
    // transaction (the pre-existing write order this change does not alter),
    // so the user-visible proof is the index state: retirement rolled back
    // with the reseat instead of committing on its own after the rewrite.
}
