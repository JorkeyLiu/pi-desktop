//! Child-payload pack lifecycle tests: exact full reads across migration,
//! append, rewrite and update; Main projection pack independence; Runtime
//! shell fidelity; fail-closed corruption; the derived delegation-run index.

use super::*;
use crate::transcripts::child_pack;
use crate::transcripts::scope::resolve_delegation_run;
use serde_json::json;
use tempfile::tempdir;

fn parent(id: &str, text: &str) -> MessageRecord {
    MessageRecord {
        id: id.into(),
        role: "user".into(),
        tool_name: None,
        is_error: false,
        blocks: json!([{ "type": "text", "text": text }]),
        meta: None,
        created_at: "2026-07-26T00:00:00.000Z".into(),
        announce_order: None,
        context_anchor: None,
    }
}

fn child(id: &str, parent_call: &str, text: &str) -> MessageRecord {
    let mut record = parent(id, text);
    record.role = "assistant".into();
    record.meta = Some(json!({ "parentToolCallId": parent_call }));
    record
}

fn tool_child(
    id: &str,
    parent_call: &str,
    tool_name: &str,
    call_id: &str,
    args: Value,
    result: Value,
) -> MessageRecord {
    MessageRecord {
        id: id.into(),
        role: "tool".into(),
        tool_name: Some(tool_name.into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": call_id,
            "name": tool_name,
            "args": args,
            "result": result,
        }]),
        meta: Some(json!({ "parentToolCallId": parent_call, "agentName": "scout" })),
        created_at: "2026-07-26T00:00:01.000Z".into(),
        announce_order: Some(7),
        context_anchor: Some(3),
    }
}

fn task_parent(id: &str, call_id: &str, delegation_id: &str) -> MessageRecord {
    MessageRecord {
        id: id.into(),
        role: "tool".into(),
        tool_name: Some("Task".into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": call_id,
            "name": "Task",
            "args": { "prompt": "work" },
            "result": { "details": { "delegationId": delegation_id, "status": "done" }, "text": "ok" },
        }]),
        meta: None,
        created_at: "2026-07-26T00:00:02.000Z".into(),
        announce_order: None,
        context_anchor: None,
    }
}

fn ids(records: &[MessageRecord]) -> Vec<&str> {
    records.iter().map(|record| record.id.as_str()).collect()
}

fn same_record(a: &MessageRecord, b: &MessageRecord) -> bool {
    serde_json::to_value(a).unwrap() == serde_json::to_value(b).unwrap()
}

#[test]
fn append_child_packs_frame_and_full_read_is_exact() {
    let dir = tempdir().unwrap();
    let p1 = parent("m1", "hello");
    let c1 = child("c1", "call-1", "child text");
    let p2 = parent("m2", "again");
    append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &p1).unwrap();
    append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &c1).unwrap();
    append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &p2).unwrap();

    let owner = std::fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
    assert!(
        owner.contains("\"child_ref\""),
        "owner holds a ref: {owner}"
    );
    assert!(
        !owner.contains("child text"),
        "child body must not sit in owner"
    );

    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c1", "m2"]);
    assert!(
        same_record(&read.messages[1], &c1),
        "packed frame round-trips exactly"
    );
}

#[test]
fn main_projection_never_touches_pack_and_full_read_fails_closed_without_it() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &parent("m1", "hello")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "secret body")).unwrap();
    append_message(dir.path(), "s1", "t", &parent("m2", "again")).unwrap();

    let gens = child_pack::list_gens(dir.path(), "s1");
    assert_eq!(gens.len(), 1);
    std::fs::remove_file(child_pack::pack_path(dir.path(), "s1", gens[0]).unwrap()).unwrap();

    let main = read_session_projection(dir.path(), "s1", SessionProjection::Main).unwrap();
    assert_eq!(
        ids(&main.messages),
        ["m1", "m2"],
        "Main is pack-independent"
    );

    assert!(
        read_transcript_with_compactions(dir.path(), "s1").is_err(),
        "full read must fail closed on a dangling ref"
    );
}

#[test]
fn corrupt_pack_frame_fails_full_but_not_main() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &parent("m1", "hello")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "body")).unwrap();
    let gen = child_pack::list_gens(dir.path(), "s1")[0];
    let pack = child_pack::pack_path(dir.path(), "s1", gen).unwrap();
    let mut bytes = std::fs::read(&pack).unwrap();
    bytes[10] ^= 0xff;
    std::fs::write(&pack, bytes).unwrap();

    assert!(read_transcript_with_compactions(dir.path(), "s1").is_err());
    let main = read_session_projection(dir.path(), "s1", SessionProjection::Main).unwrap();
    assert_eq!(ids(&main.messages), ["m1"]);
}

#[test]
fn legacy_mixed_file_migrates_on_first_full_read_exactly() {
    let dir = tempdir().unwrap();
    let path = transcript_path(dir.path(), "s1").unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let c1 = child("c1", "call-1", "legacy child");
    let mut content = String::new();
    content
        .push_str("{\"type\":\"session\",\"schema\":1,\"sessionId\":\"s1\",\"createdAt\":\"t\"}\n");
    content.push_str(&tagged("message", &parent("m1", "hello")).unwrap());
    content.push('\n');
    content.push_str(&tagged("message", &c1).unwrap());
    content.push('\n');
    content.push_str(&tagged("message", &parent("m2", "again")).unwrap());
    content.push('\n');
    std::fs::write(&path, &content).unwrap();

    // Main on the legacy file: no migration, no body parse of the child.
    let main = read_session_projection(dir.path(), "s1", SessionProjection::Main).unwrap();
    assert_eq!(ids(&main.messages), ["m1", "m2"]);
    assert_eq!(
        child_pack::list_gens(dir.path(), "s1").len(),
        0,
        "Main must not migrate"
    );

    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c1", "m2"]);
    assert!(same_record(&read.messages[1], &c1));
    assert_eq!(
        child_pack::list_gens(dir.path(), "s1").len(),
        1,
        "migration published a pack"
    );
    let owner = std::fs::read_to_string(&path).unwrap();
    assert!(owner.contains("\"schema\":2"), "owner upgraded: {owner}");
}

#[test]
fn runtime_projection_shells_are_clones_minus_tool_bodies() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &task_parent("t1", "call-1", "del-1")).unwrap();
    let read_child = tool_child(
        "r1",
        "call-1",
        "Read",
        "rc-1",
        json!({ "path": "/tmp/x" }),
        json!({ "text": "l1\nl2\nl3" }),
    );
    let bash_child = tool_child(
        "b1",
        "call-1",
        "Bash",
        "bc-1",
        json!({ "command": "ls" }),
        json!({ "text": "out" }),
    );
    let nested_task = tool_child(
        "t2",
        "call-1",
        "Task",
        "call-2",
        json!({ "prompt": "inner", "resume": "del-1" }),
        json!({ "details": { "delegationId": "del-2" }, "text": "ok" }),
    );
    let plain = child("c9", "call-2", "grandchild text");
    for record in [&read_child, &bash_child, &nested_task, &plain] {
        append_message(dir.path(), "s1", "t", record).unwrap();
    }

    let runtime = read_session_projection(dir.path(), "s1", SessionProjection::Runtime).unwrap();
    assert_eq!(ids(&runtime.messages), ["t1", "r1", "b1", "t2", "c9"]);

    // Read child: shell keeps args + original meta, drops result, carrier counts lines.
    let shell = &runtime.messages[1];
    let carrier = &shell.meta.as_ref().unwrap()["runtimeChildPayload"];
    assert_eq!(carrier["readResultLineCount"], json!(3));
    // Parity (rpc-design §6): hasContent is the first tool_call block's
    // own `text` — absent here — never the tool result's text.
    assert_eq!(carrier["hasContent"], json!(false));
    assert_eq!(shell.blocks[0]["args"]["path"], json!("/tmp/x"));
    assert!(
        shell.blocks[0].get("result").is_none(),
        "result body dropped"
    );
    assert_eq!(
        shell.meta.as_ref().unwrap()["agentName"],
        json!("scout"),
        "meta clone preserved"
    );
    assert_eq!(shell.announce_order, read_child.announce_order);

    // Bash child: shell without args, marked shell.
    let bash_shell = &runtime.messages[2];
    assert!(bash_shell.blocks[0].get("args").is_none());
    assert_eq!(
        bash_shell.meta.as_ref().unwrap()["runtimeChildPayload"]["hasContent"],
        json!(false)
    );

    // Nested Task child and non-tool child stay full.
    assert!(same_record(&runtime.messages[3], &nested_task));
    assert!(same_record(&runtime.messages[4], &plain));

    // A shell can never be written back over the full row.
    assert!(append_message(dir.path(), "s1", "t", shell).is_err());
}

#[test]
fn rewrite_reclaims_superseded_pack_generation() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &parent("m1", "hello")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "drop me")).unwrap();
    let before = child_pack::list_gens(dir.path(), "s1");
    assert_eq!(before.len(), 1);

    write_transcript(
        dir.path(),
        "s1",
        "t",
        &[parent("m1", "hello"), parent("m2", "kept")],
    )
    .unwrap();
    assert!(
        child_pack::list_gens(dir.path(), "s1").is_empty(),
        "old generation reclaimed"
    );
    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "m2"]);

    // Rewrite that keeps a child publishes a fresh generation only.
    write_transcript(
        dir.path(),
        "s1",
        "t",
        &[parent("m1", "hello"), child("c2", "call-9", "kept child")],
    )
    .unwrap();
    assert_eq!(child_pack::list_gens(dir.path(), "s1").len(), 1);
    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c2"]);
}

#[test]
fn update_message_rewrites_packed_child_in_place() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &parent("m1", "hello")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "old")).unwrap();
    append_message(dir.path(), "s1", "t", &parent("m2", "again")).unwrap();

    let mut updated = child("c1", "call-1", "new text");
    updated.announce_order = Some(7);
    assert!(update_message(dir.path(), "s1", &updated).unwrap());
    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c1", "m2"]);
    assert_eq!(read.messages[1].blocks[0]["text"], json!("new text"));
}

#[test]
fn remove_session_files_removes_pack_generations() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "body")).unwrap();
    assert!(!child_pack::list_gens(dir.path(), "s1").is_empty());
    remove_session_files(dir.path(), "s1");
    assert!(child_pack::list_gens(dir.path(), "s1").is_empty());
    assert!(!child_pack::pack_path(dir.path(), "s1", 0).unwrap().exists());
}

#[test]
fn unsupported_future_schema_fails_closed() {
    let dir = tempdir().unwrap();
    let path = transcript_path(dir.path(), "s1").unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        &path,
        "{\"type\":\"session\",\"schema\":3,\"sessionId\":\"s1\",\"createdAt\":\"t\"}\n",
    )
    .unwrap();
    assert!(read_transcript_with_compactions(dir.path(), "s1").is_err());
}

#[test]
fn delegation_run_index_resolves_resume_chain_and_ancestry() {
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &task_parent("t1", "call-1", "del-1")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "first run")).unwrap();
    // t2 itself is a child of call-1 (nested spawn resuming del-1).
    let resumed = tool_child(
        "t2",
        "call-1",
        "Task",
        "call-2",
        json!({ "prompt": "again", "resume": "del-1" }),
        json!({ "details": { "delegationId": "del-2" }, "text": "ok" }),
    );
    append_message(dir.path(), "s1", "t", &resumed).unwrap();
    append_message(dir.path(), "s1", "t", &child("c2", "call-2", "second run")).unwrap();

    let layout = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    for target in ["del-1", "call-1", "del-2", "call-2"] {
        let run =
            resolve_delegation_run(&layout, target).unwrap_or_else(|| panic!("run for {target}"));
        assert_eq!(
            run.canonical_id, "del-1",
            "stable logical session for {target}"
        );
        assert_eq!(run.call_ids, ["call-1", "call-2"]);
        assert_eq!(run.delegation_ids, ["del-1", "del-2"]);
    }
    let run = resolve_delegation_run(&layout, "del-2").unwrap();
    assert_eq!(run.children_by_call["call-1"], vec![1, 2]);
    assert_eq!(run.children_by_call["call-2"], vec![3]);
}

#[test]
fn rewrite_then_append_then_restart_reads_exactly() {
    // F1 regression: a rewrite carrying children must publish a schema-2
    // owner whose refs resolve after further appends and a cold re-read.
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &task_parent("t1", "call-1", "del-1")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "first")).unwrap();
    write_transcript(
        dir.path(),
        "s1",
        "t",
        &[
            task_parent("t1", "call-1", "del-1"),
            child("c1", "call-1", "first"),
            parent("m2", "after"),
        ],
    )
    .unwrap();
    let owner = std::fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
    assert!(owner.contains("\"schema\":2"), "rewrite header: {owner}");
    append_message(
        dir.path(),
        "s1",
        "t",
        &child("c2", "call-1", "appended child"),
    )
    .unwrap();
    append_message(dir.path(), "s1", "t", &parent("m3", "tail")).unwrap();
    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["t1", "c1", "m2", "c2", "m3"]);
    assert_eq!(read.messages[3].blocks[0]["text"], json!("appended child"));
    let gens = child_pack::list_gens(dir.path(), "s1");
    assert_eq!(gens.len(), 1, "exactly one live generation: {gens:?}");
}

#[test]
fn torn_final_child_ref_is_tolerated_then_repaired_by_next_append() {
    // F3 regression, crash -> read -> append -> restart: an unterminated
    // final child_ref (crash mid-append) is skipped by every reader and
    // truncated by the next append under the lock; everything after
    // reads exactly. A TERMINATED corrupt ref still fails closed.
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &parent("m1", "hello")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c1", "call-1", "kept")).unwrap();
    let path = transcript_path(dir.path(), "s1").unwrap();
    let mut raw = std::fs::read_to_string(&path).unwrap();
    raw.push_str("{\"type\":\"child_ref\",\"v\":1,\"gen\":0,\"off\":0"); // torn, no newline
    std::fs::write(&path, &raw).unwrap();

    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(
        ids(&read.messages),
        ["m1", "c1"],
        "torn tail skipped sequentially"
    );
    let main = read_session_projection(dir.path(), "s1", SessionProjection::Main).unwrap();
    assert_eq!(ids(&main.messages), ["m1"], "torn tail excluded by layout");

    append_message(dir.path(), "s1", "t", &parent("m2", "again")).unwrap();
    append_message(dir.path(), "s1", "t", &child("c2", "call-1", "second")).unwrap();
    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c1", "m2", "c2"]);
    assert_eq!(read.messages[3].blocks[0]["text"], json!("second"));

    // Terminated corruption is never repaired away: fail closed.
    let mut raw = std::fs::read_to_string(&path).unwrap();
    raw.push_str("{\"type\":\"child_ref\",\"v\":9}\n");
    std::fs::write(&path, &raw).unwrap();
    assert!(read_transcript_with_compactions(dir.path(), "s1").is_err());
    assert!(
        append_message(dir.path(), "s1", "t", &parent("m3", "nope")).is_err()
            || read_transcript_with_compactions(dir.path(), "s1").is_err()
    );
}

#[test]
fn shell_facts_parity_result_text_is_not_content() {
    // rpc-design §6: content empty + toolResult nonempty => hasContent
    // false; thinking counts only the `text` field of thinking blocks.
    let dir = tempdir().unwrap();
    append_message(dir.path(), "s1", "t", &task_parent("t1", "call-1", "del-1")).unwrap();
    let mut rec = tool_child(
        "r1",
        "call-1",
        "Read",
        "rc-1",
        json!({ "path": "/tmp/x" }),
        json!({ "text": "one\ntwo" }),
    );
    rec.blocks = json!([
        { "type": "thinking", "thinking": "hidden in thinking field" },
        { "type": "tool_call", "callId": "rc-1", "name": "Read",
          "text": "  ", "args": { "path": "/tmp/x" },
          "result": { "text": "one\ntwo" } },
    ]);
    append_message(dir.path(), "s1", "t", &rec).unwrap();
    let runtime = read_session_projection(dir.path(), "s1", SessionProjection::Runtime).unwrap();
    let carrier = &runtime.messages[1].meta.as_ref().unwrap()["runtimeChildPayload"];
    assert_eq!(
        carrier["hasContent"],
        json!(false),
        "whitespace text + result text: {carrier}"
    );
    assert_eq!(
        carrier["hasThinking"],
        json!(false),
        "thinking-field only: {carrier}"
    );
    assert_eq!(carrier["readResultLineCount"], json!(2));
}

#[test]
fn migration_repacks_committed_refs_instead_of_copying_them() {
    // A schema-1 header over committed refs (crash-interrupted publish
    // shape): migration must repack frames into the new generation and
    // reclaim the old one — copying a ref verbatim would dangle.
    let dir = tempdir().unwrap();
    let c1 = child("c1", "call-1", "packed body");
    append_message(dir.path(), "s1", "t", &parent("m1", "hello")).unwrap();
    append_message(dir.path(), "s1", "t", &c1).unwrap();
    append_message(dir.path(), "s1", "t", &parent("m2", "again")).unwrap();
    let gens_before = child_pack::list_gens(dir.path(), "s1");
    assert_eq!(gens_before.len(), 1);

    let path = transcript_path(dir.path(), "s1").unwrap();
    let mut raw = std::fs::read_to_string(&path).unwrap();
    let downgraded = raw.replacen("\"schema\":2", "\"schema\":1", 1);
    assert_ne!(downgraded, raw, "header carries schema 2 before downgrade");
    raw = downgraded;
    std::fs::write(&path, &raw).unwrap();
    // Layout caches key on identity; drop any resident layout via the
    // public invalidate path used by writers.
    crate::transcripts::layout::invalidate(dir.path(), "s1");

    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c1", "m2"]);
    assert!(
        same_record(&read.messages[1], &c1),
        "repacked frame round-trips exactly"
    );
    let gens_after = child_pack::list_gens(dir.path(), "s1");
    assert_eq!(
        gens_after.len(),
        1,
        "exactly one live generation after repack"
    );
    assert_ne!(gens_after[0], gens_before[0], "old generation reclaimed");
    let head = std::fs::read_to_string(&path).unwrap();
    assert!(
        head.contains("\"schema\":2"),
        "migration republishes schema 2"
    );

    append_message(dir.path(), "s1", "t", &child("c2", "call-1", "after")).unwrap();
    let read = read_transcript_with_compactions(dir.path(), "s1").unwrap();
    assert_eq!(ids(&read.messages), ["m1", "c1", "m2", "c2"]);
}

fn write_v1_raw(dir: &std::path::Path, session_id: &str, content: &str) -> std::path::PathBuf {
    let path = transcript_path(dir, session_id).unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, content).unwrap();
    path
}

fn append_raw(path: &std::path::Path, text: &str) {
    use std::io::Write as _;
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

fn v1_content(records: &[MessageRecord]) -> String {
    let mut content = String::from(
        "{\"type\":\"session\",\"schema\":1,\"sessionId\":\"s1\",\"createdAt\":\"t\"}\n",
    );
    for record in records {
        content.push_str(&tagged("message", record).unwrap());
        content.push('\n');
    }
    content
}

#[test]
fn v1_childless_repeated_reads_skip_stream_scan() {
    let dir = tempdir().unwrap();
    let mut content = v1_content(&[parent("m1", "hello")]);
    // An unaccounted junk line is skipped by both the layout scan and the
    // stream probe; it must not defeat the negative fast path.
    content.push_str("this is not a transcript line\n");
    content.push_str(&tagged("message", &parent("m2", "again")).unwrap());
    content.push('\n');
    let path = write_v1_raw(dir.path(), "s1", &content);

    let layout = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    crate::transcripts::read_stats::reset();
    for limit in [Some(1), Some(2), None] {
        let read = read_transcript_window_with_layout(dir.path(), "s1", &layout, 0, limit).unwrap();
        assert_eq!(ids(&read.messages).len(), limit.unwrap_or(2));
    }
    let runtime = read_session_projection(dir.path(), "s1", SessionProjection::Runtime).unwrap();
    assert_eq!(ids(&runtime.messages), ["m1", "m2"]);
    assert_eq!(
        crate::transcripts::read_stats::stream_has_child_scans(),
        0,
        "validated layout proves the childless v1 file; no stream rescan"
    );

    // The sequential window has no layout to reuse: it pays one probe to
    // prove the negative, then the remembered stamp answers repeats.
    let first = read_transcript_window(dir.path(), "s1", 0, None).unwrap();
    assert_eq!(ids(&first.messages), ["m1", "m2"]);
    assert_eq!(crate::transcripts::read_stats::stream_has_child_scans(), 1);
    let second = read_transcript_window(dir.path(), "s1", 0, None).unwrap();
    assert_eq!(ids(&second.messages), ["m1", "m2"]);
    assert_eq!(
        crate::transcripts::read_stats::stream_has_child_scans(),
        1,
        "unchanged file keeps the remembered negative"
    );
    assert_eq!(
        child_pack::file_schema_at(&path).unwrap(),
        Some(1),
        "childless v1 file is never migrated"
    );
}

#[test]
fn v1_childless_later_inline_child_still_migrates() {
    let dir = tempdir().unwrap();
    let path = write_v1_raw(
        dir.path(),
        "s1",
        &v1_content(&[parent("m1", "hello"), parent("m2", "again")]),
    );
    let stale = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    crate::transcripts::read_stats::reset();
    let read = read_transcript_window_with_layout(dir.path(), "s1", &stale, 0, None).unwrap();
    assert_eq!(ids(&read.messages), ["m1", "m2"]);
    let _ = read_transcript_window(dir.path(), "s1", 0, None).unwrap();
    assert_eq!(crate::transcripts::read_stats::stream_has_child_scans(), 1);

    // A later inline child lands outside the append APIs (raw append):
    // length and layout currency both change, so neither fast path may
    // keep answering "childless".
    let c1 = child("c1", "call-1", "later child");
    append_raw(&path, &format!("{}\n", tagged("message", &c1).unwrap()));
    let scans_before = crate::transcripts::read_stats::stream_has_child_scans();
    let migrated = read_transcript_window_with_layout(dir.path(), "s1", &stale, 0, None);
    assert!(
        migrated.is_err(),
        "migration under a held layout surfaces the boundary recovery"
    );
    assert!(
        crate::transcripts::read_stats::stream_has_child_scans() > scans_before,
        "changed file rescans instead of trusting the remembered negative"
    );
    assert_eq!(child_pack::file_schema_at(&path).unwrap(), Some(2));
    let owner = std::fs::read_to_string(&path).unwrap();
    assert!(
        owner.contains("\"child_ref\""),
        "owner holds a ref: {owner}"
    );
    assert!(!owner.contains("later child"), "child body packed: {owner}");

    let layout = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    let read = read_transcript_window_with_layout(dir.path(), "s1", &layout, 0, None).unwrap();
    assert_eq!(ids(&read.messages), ["m1", "m2", "c1"]);
    assert!(same_record(&read.messages[2], &c1));
}

#[test]
fn v1_torn_child_line_completion_migrates() {
    let dir = tempdir().unwrap();
    let path = write_v1_raw(
        dir.path(),
        "s1",
        &v1_content(&[parent("m1", "hello"), parent("m2", "again")]),
    );
    let stale = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    let c1 = child("c1", "call-1", "torn then finished");
    let mut line = tagged("message", &c1).unwrap();
    line.push('\n');
    let split = line.len() / 2;
    append_raw(&path, &line[..split]);

    // The torn prefix is excluded by the layout and unparseable to the
    // stream probe: reads keep serving the parents, one probe total.
    crate::transcripts::read_stats::reset();
    for _ in 0..2 {
        let read = read_transcript_window_with_layout(dir.path(), "s1", &stale, 0, None).unwrap();
        assert_eq!(ids(&read.messages), ["m1", "m2"], "torn tail excluded");
    }
    assert_eq!(crate::transcripts::read_stats::stream_has_child_scans(), 1);

    // Completing the torn child changes the stamp: the next read must
    // rescan, migrate, and resolve the finished child exactly.
    append_raw(&path, &line[split..]);
    let migrated = read_transcript_window_with_layout(dir.path(), "s1", &stale, 0, None);
    assert!(
        migrated.is_err(),
        "completion migrates under the stale layout"
    );
    assert_eq!(child_pack::file_schema_at(&path).unwrap(), Some(2));
    let layout = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    let read = read_transcript_window_with_layout(dir.path(), "s1", &layout, 0, None).unwrap();
    assert_eq!(ids(&read.messages), ["m1", "m2", "c1"]);
    assert!(same_record(&read.messages[2], &c1));
}

#[test]
fn v1_torn_child_ref_tail_dropped_by_migration() {
    let dir = tempdir().unwrap();
    let path = write_v1_raw(
        dir.path(),
        "s1",
        &v1_content(&[parent("m1", "hello"), parent("m2", "again")]),
    );
    let stale = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    append_raw(&path, "{\"type\":\"child_ref\",\"ref\":{\"id\":\"ghost\"");
    let migrated = read_transcript_window_with_layout(dir.path(), "s1", &stale, 0, None);
    assert!(
        migrated.is_err(),
        "a refused layout negative still runs the probe and migrates"
    );
    assert_eq!(child_pack::file_schema_at(&path).unwrap(), Some(2));
    let owner = std::fs::read_to_string(&path).unwrap();
    assert!(!owner.contains("ghost"), "torn ref never copied forward");
    let layout = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    let read = read_transcript_window_with_layout(dir.path(), "s1", &layout, 0, None).unwrap();
    assert_eq!(ids(&read.messages), ["m1", "m2"]);
}

#[test]
fn v1_childless_disk_cached_layout_skips_stream_scan() {
    let dir = tempdir().unwrap();
    let big = parent("m1", &"x".repeat(2_200_000));
    let path = write_v1_raw(dir.path(), "s1", &v1_content(&[big, parent("m2", "again")]));
    // First layout scans and persists the disk cache (>2 MiB file).
    let _scanned = crate::transcripts::layout::session_layout(dir.path(), "s1").unwrap();
    // A cold refresh against an empty base loads that disk cache.
    let loaded = crate::transcripts::layout::refresh_layout(
        dir.path(),
        "s1",
        crate::transcripts::layout::TranscriptLayout::default(),
    )
    .unwrap();
    assert_eq!(
        loaded.message_child.len(),
        loaded.message_offsets.len(),
        "disk-loaded layout carries complete per-row vectors"
    );
    let len_before = std::fs::metadata(&path).unwrap().len();
    assert_eq!(loaded.file_len, len_before);
    crate::transcripts::read_stats::reset();
    for _ in 0..2 {
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &loaded, 0, Some(1)).unwrap();
        assert_eq!(ids(&read.messages), ["m1"]);
    }
    assert_eq!(
        crate::transcripts::read_stats::stream_has_child_scans(),
        0,
        "disk-recovered layout proves the childless negative"
    );
    assert_eq!(child_pack::file_schema_at(&path).unwrap(), Some(1));
}
