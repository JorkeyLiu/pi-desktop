use super::*;
use crate::transcripts::{
    append_compaction, append_message, read_transcript_window_with_layout, remove_session_files,
    transcript_path, update_message, write_transcript, CompactionRecord, MessageRecord,
};
use serde_json::json;
use tempfile::tempdir;

const CREATED_AT: &str = "2026-10-11T00:00:00.000Z";

/// Every test in this module drives the one process-global layout cache
/// (`TRANSCRIPT_LAYOUTS`, with its single global invalidate epoch and
/// LRU budget). Sibling tests running in parallel therefore race each
/// other: a concurrent `invalidate()` bumps the epoch a victim's publish
/// is checked against, and the flooding/eviction tests tombstone a
/// victim's slot (charge 0) between its publish and its assertions.
/// Serializing the suite on this lock keeps each test's global-cache
/// observations its own; assertions are unchanged.
static LAYOUT_TEST_LOCK: Mutex<()> = Mutex::new(());

fn layout_test_guard() -> std::sync::MutexGuard<'static, ()> {
    LAYOUT_TEST_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn message(id: &str, text: &str) -> MessageRecord {
    MessageRecord {
        id: id.into(),
        role: "user".into(),
        tool_name: None,
        is_error: false,
        blocks: json!([{ "type": "text", "text": text }]),
        meta: None,
        created_at: CREATED_AT.into(),
        announce_order: None,
        context_anchor: None,
    }
}

fn task_message(status: &str, result: &str) -> MessageRecord {
    MessageRecord {
        id: "m150".into(),
        role: "tool".into(),
        tool_name: Some("Task".into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": "task-150",
            "name": "Task",
            "arguments": {},
            "result": { "details": {
                "delegationId": "delegate-150",
                "status": status,
                "result": result
            }},
            "text": result
        }]),
        meta: None,
        created_at: CREATED_AT.into(),
        announce_order: None,
        context_anchor: None,
    }
}

fn cold_read(dir: &Path) -> Vec<MessageRecord> {
    let layout = refresh_layout(dir, "layout-regression", TranscriptLayout::default()).unwrap();
    read_transcript_window_with_layout(dir, "layout-regression", &layout, 0, None)
        .unwrap()
        .messages
}

fn seed_cache(dir: &Path, messages: &[MessageRecord]) {
    write_transcript(dir, "layout-regression", CREATED_AT, messages).unwrap();
    assert_messages(&cold_read(dir), messages);
}

fn assert_messages(actual: &[MessageRecord], expected: &[MessageRecord]) {
    assert_eq!(actual.len(), expected.len());
    for (actual, expected) in actual.iter().zip(expected) {
        assert!(
            serde_json::to_value(actual).unwrap() == serde_json::to_value(expected).unwrap(),
            "message {} must remain unchanged",
            expected.id
        );
    }
}

include!("transcripts_layout_tests/cold.rs");
include!("transcripts_layout_tests/checkpoint.rs");
include!("transcripts_layout_tests/probe_coord.rs");
include!("transcripts_layout_tests/publication.rs");
include!("transcripts_layout_tests/resident.rs");
