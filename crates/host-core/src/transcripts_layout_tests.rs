use super::*;
use crate::transcripts::{
    append_compaction, append_message, read_transcript_window_with_layout, remove_session_files,
    transcript_path, update_message, write_transcript, CompactionRecord, MessageRecord,
};
use serde_json::json;
use tempfile::tempdir;

const CREATED_AT: &str = "2026-10-11T00:00:00.000Z";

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

#[test]
fn cold_layout_preserves_unicode_after_a_growing_rewrite() {
    let dir = tempdir().unwrap();
    let mut messages = vec![
        message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize)),
        message("m2", "before"),
        message("m3", "last"),
    ];
    seed_cache(dir.path(), &messages);
    messages[1] = message("m2", &"xx中文".repeat(3000));
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();
    for _ in 0..3 {
        assert_messages(&cold_read(dir.path()), &messages);
    }
}

#[test]
fn cold_layout_preserves_all_messages_after_a_same_length_rewrite() {
    let dir = tempdir().unwrap();
    let mut messages = vec![
        message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize)),
        message("m2", "a"),
        message("m3", "x中文中文"),
    ];
    seed_cache(dir.path(), &messages);
    let path = transcript_path(dir.path(), "layout-regression").unwrap();
    let previous_len = fs::metadata(&path).unwrap().len();
    messages[1] = message("m2", "a中文");
    messages[2] = message("m3", "x中文");
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().len(), previous_len);
    assert_messages(&cold_read(dir.path()), &messages);
}

#[test]
fn cold_layout_ignores_a_previous_zero_identity_cache() {
    let dir = tempdir().unwrap();
    let mut messages = vec![
        message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize)),
        message("m2", "a"),
        message("m3", "x中文中文"),
    ];
    seed_cache(dir.path(), &messages);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let cache = layout_cache_path(dir.path(), "layout-regression").unwrap();
    // Emulate an existing Windows cache, without editing user history.
    let offsets = layout
        .message_offsets
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(" ");
    fs::write(
        &cache,
        format!(
            "0 {}\n{} 0\n{}\n",
            layout.file_len,
            layout.message_count(),
            offsets
        ),
    )
    .unwrap();
    messages[1] = message("m2", "a中文");
    messages[2] = message("m3", "x中文");
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();
    assert_messages(&cold_read(dir.path()), &messages);
}

#[test]
fn cold_layout_keeps_append_only_history() {
    let dir = tempdir().unwrap();
    let mut messages = vec![message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize))];
    seed_cache(dir.path(), &messages);
    messages.push(message("m2", "中文😀 appended"));
    append_message(dir.path(), "layout-regression", CREATED_AT, &messages[1]).unwrap();
    assert_messages(&cold_read(dir.path()), &messages);
}

#[test]
fn a_damaged_disk_cache_is_rebuilt_without_skipping_messages() {
    let dir = tempdir().unwrap();
    let messages: Vec<MessageRecord> = (0..300)
        .map(|index| message(&format!("m{index}"), &format!("内容🙂{index}")))
        .chain(std::iter::once(message("large", &"大🙂".repeat(400_000))))
        .collect();
    seed_cache(dir.path(), &messages);
    let cache = layout_cache_path(dir.path(), "layout-regression").unwrap();
    let mut tokens: Vec<String> = fs::read_to_string(&cache)
        .unwrap()
        .split_ascii_whitespace()
        .map(str::to_owned)
        .collect();
    assert_eq!(tokens[0], LAYOUT_CACHE_MAGIC);
    tokens[8] = u64::MAX.to_string();
    fs::write(&cache, tokens.join("\n")).unwrap();

    let rebuilt =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(rebuilt.message_count(), messages.len());
    let actual = read_transcript_window_with_layout(
        dir.path(),
        "layout-regression",
        &rebuilt,
        rebuilt.message_count().saturating_sub(100),
        Some(100),
    )
    .unwrap()
    .messages;
    assert_messages(&actual, &messages[messages.len() - 100..]);
    assert!(fs::read_to_string(cache).unwrap().contains("checksum "));
}

#[test]
fn cold_layout_after_updating_an_earlier_message_preserves_the_tail() {
    let dir = tempdir().unwrap();
    let mut messages = vec![
        message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize)),
        message("m2", "before"),
        message("m3", "last"),
    ];
    seed_cache(dir.path(), &messages);
    messages[1] = message("m2", &"xx中文".repeat(3000));
    assert!(update_message(dir.path(), "layout-regression", &messages[1]).unwrap());
    assert_messages(&cold_read(dir.path()), &messages);
}

#[test]
fn a_growing_middle_rewrite_does_not_reuse_stale_in_memory_offsets() {
    let dir = tempdir().unwrap();
    let body = "中文🙂".repeat(800);
    let mut messages: Vec<MessageRecord> = (0..300)
        .map(|index| {
            if index == 150 {
                task_message("running", "partial")
            } else {
                message(&format!("m{index}"), &body)
            }
        })
        .collect();
    seed_cache(dir.path(), &messages);

    let path = transcript_path(dir.path(), "layout-regression").unwrap();
    let old_len = fs::metadata(&path).unwrap().len();
    assert!(old_len > LAYOUT_CACHE_MIN_LEN);
    let cached =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(cached.file_len, old_len);

    for index in 300..343 {
        let appended = message(&format!("m{index}"), &body);
        append_message(dir.path(), "layout-regression", CREATED_AT, &appended).unwrap();
        messages.push(appended);
    }

    // Grow a row in the middle. The resulting file remains longer than the
    // cache's scanned prefix, which used to make refresh_layout scan only the
    // new tail while keeping every offset after this row stale.
    messages[150] = task_message("completed", &format!("{}{}", body, "状态🙂".repeat(80)));
    assert!(update_message(dir.path(), "layout-regression", &messages[150]).unwrap());
    assert!(fs::metadata(&path).unwrap().len() > cached.file_len);

    let refreshed = refresh_layout(dir.path(), "layout-regression", cached).unwrap();
    let total = refreshed.message_count();
    let actual = read_transcript_window_with_layout(
        dir.path(),
        "layout-regression",
        &refreshed,
        total.saturating_sub(100),
        Some(100),
    )
    .unwrap()
    .messages;
    assert_messages(&actual, &messages[messages.len() - 100..]);
}

#[test]
fn layout_recovery_rebuilds_once_and_recomputes_the_window() {
    let dir = tempdir().unwrap();
    let body = "中文🙂".repeat(800);
    let messages: Vec<MessageRecord> = (0..300)
        .map(|index| message(&format!("m{index}"), &body))
        .collect();
    seed_cache(dir.path(), &messages);
    let mut stale =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let path = transcript_path(dir.path(), "layout-regression").unwrap();
    let bytes = fs::read(&path).unwrap();
    let line_start = stale.message_offsets[250] as usize;
    let line_end = bytes[line_start..]
        .iter()
        .position(|byte| *byte == b'\n')
        .map(|offset| line_start + offset)
        .unwrap();
    let line = &bytes[line_start..line_end];
    let text_prefix = b"\"text\":\"";
    let text_start = line
        .windows(text_prefix.len())
        .position(|window| window == text_prefix)
        .unwrap()
        + text_prefix.len();
    // Point into the second byte of a Chinese character so read_line sees
    // invalid UTF-8 at a cached boundary and activates the common retry.
    stale.message_offsets[250] += (text_start + 1) as u64;
    layout_cache()
        .lock()
        .unwrap()
        .insert(layout_key(dir.path(), "layout-regression"), Arc::new(stale));

    let (total, actual) = with_layout_recovery(dir.path(), "layout-regression", |layout| {
        let total = layout.message_count();
        let start = total.saturating_sub(100);
        let read = read_transcript_window_with_layout(
            dir.path(),
            "layout-regression",
            layout,
            start,
            Some(100),
        )?;
        Ok((total, read.messages))
    })
    .unwrap();
    assert_eq!(total, messages.len());
    assert_messages(&actual, &messages[messages.len() - 100..]);
}

#[test]
fn real_invalid_utf8_is_reported_without_changing_transcript_bytes() {
    let dir = tempdir().unwrap();
    let path = transcript_path(dir.path(), "layout-regression").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let bytes =
        b"{\"type\":\"session\"}\n{\"type\":\"message\",\"id\":\"broken\",\"content\":\"\xff\"}\n";
    fs::write(&path, bytes).unwrap();

    let error =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap_err();
    assert!(format!("{error:#}").contains("valid UTF-8"));
    assert_eq!(fs::read(path).unwrap(), bytes);
}

#[test]
fn a_reliable_identity_persists_a_layout() {
    let dir = tempdir().unwrap();
    let messages = vec![message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize))];
    seed_cache(dir.path(), &messages);
    let path = transcript_path(dir.path(), "layout-regression").unwrap();
    let metadata = fs::metadata(&path).unwrap();
    let identity = file_identity(&path, &metadata);
    assert_eq!(
        layout_cache_path(dir.path(), "layout-regression")
            .unwrap()
            .exists(),
        identity.is_available()
    );
}

#[test]
fn unavailable_file_identity_disables_disk_cache_but_keeps_reads_available() {
    let dir = tempdir().unwrap();
    let first = message("m1", &"可读🙂".repeat(LAYOUT_CACHE_MIN_LEN as usize / 6));
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        std::slice::from_ref(&first),
    )
    .unwrap();
    let length = fs::metadata(transcript_path(dir.path(), "layout-regression").unwrap())
        .unwrap()
        .len();
    let layout = refresh_with_identity(
        dir.path(),
        "layout-regression",
        TranscriptLayout::default(),
        length,
        FileIdentity::Unavailable,
    )
    .unwrap();
    assert_eq!(layout.message_count(), 1);
    assert!(!layout_cache_path(dir.path(), "layout-regression")
        .unwrap()
        .exists());

    let second = message("m2", "仍可读取🙂");
    append_message(dir.path(), "layout-regression", CREATED_AT, &second).unwrap();
    let next_length = fs::metadata(transcript_path(dir.path(), "layout-regression").unwrap())
        .unwrap()
        .len();
    let refreshed = refresh_with_identity(
        dir.path(),
        "layout-regression",
        layout,
        next_length,
        FileIdentity::Unavailable,
    )
    .unwrap();
    assert_eq!(refreshed.message_count(), 2);
}

#[test]
fn an_unwritable_layout_cache_does_not_block_transcript_reads() {
    let dir = tempdir().unwrap();
    let messages = vec![message(
        "large",
        &"可读🙂".repeat(LAYOUT_CACHE_MIN_LEN as usize / 6),
    )];
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();
    let cache = layout_cache_path(dir.path(), "layout-regression").unwrap();
    fs::create_dir_all(cache.with_extension("layout.tmp")).unwrap();

    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.message_count(), 1);
    let read =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 0, None)
            .unwrap();
    assert_messages(&read.messages, &messages);
    assert!(!cache.exists());
}

#[test]
fn remove_session_files_cleans_up_layout_cache_and_tmp() {
    let dir = tempdir().unwrap();
    let transcript = transcript_path(dir.path(), "s1").unwrap();
    let layout = transcript.with_extension("jsonl.layout");
    let layout_tmp = transcript.with_extension("jsonl.layout.tmp");
    let legacy_tmp = transcript.with_extension("layout.tmp");
    fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    fs::write(&transcript, "content").unwrap();
    fs::write(&layout, "layout").unwrap();
    fs::write(&layout_tmp, "tmp").unwrap();
    fs::write(&legacy_tmp, "tmp").unwrap();
    remove_session_files(dir.path(), "s1");
    assert!(!transcript.exists());
    assert!(!layout.exists());
    assert!(!layout_tmp.exists());
    assert!(!legacy_tmp.exists());
}

#[test]
fn an_older_layout_cache_version_is_ignored_and_rebuilt() {
    let dir = tempdir().unwrap();
    let messages = vec![
        message("m1", &"x".repeat(LAYOUT_CACHE_MIN_LEN as usize)),
        task_message("completed", "done"),
        MessageRecord {
            id: "m-child".into(),
            role: "assistant".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": "child" }]),
            meta: Some(json!({ "parentToolCallId": "task-150" })),
            created_at: CREATED_AT.into(),
            announce_order: None,
            context_anchor: None,
        },
    ];
    seed_cache(dir.path(), &messages);
    let cache = layout_cache_path(dir.path(), "layout-regression").unwrap();
    if !cache.exists() {
        // Filesystems without a stable identity never persist a layout cache.
        return;
    }
    let raw = fs::read_to_string(&cache).unwrap();
    let mut lines: Vec<&str> = raw.lines().collect();
    let stale = lines[0].replace(&format!(" {LAYOUT_CACHE_VERSION}"), " 2");
    lines[0] = &stale;
    fs::write(&cache, format!("{}\n", lines.join("\n"))).unwrap();

    let layout = refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default())
        .expect("a stale cache version is a miss, not an error");
    assert_eq!(layout.task_calls().len(), 1);
    assert_eq!(
        layout.task_calls()[0].delegation_id.as_deref(),
        Some("delegate-150")
    );
    assert_eq!(layout.parent_call_id(2), Some("task-150"));
    assert_eq!(layout.top_level_indices(), &[0, 1]);
    assert_messages(&cold_read(dir.path()), &messages);

    // The rebuild persists the current version again.
    let rebuilt = fs::read_to_string(&cache).unwrap();
    assert!(
        rebuilt
            .lines()
            .next()
            .unwrap()
            .ends_with(&format!(" {LAYOUT_CACHE_VERSION}")),
        "a rebuilt cache must be written at the current version"
    );
}

fn checkpoint(id: &str, through: &str) -> CompactionRecord {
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
        tokens_before: 42_000,
        usage: Some(json!({ "input": 100, "output": 20 })),
        retained_tail: None,
        details: None,
        provider_id: None,
        model_id: None,
        source: None,
        created_at: CREATED_AT.into(),
    }
}

/// A rebuild files its checkpoint once the turn's last record is written, so the
/// newest checkpoint has no message after it. The tail window is what a session
/// open reads, and the newest element of the chain is the active model context,
/// the rebuilt markers' usage, and the undo invalidation source.
#[test]
fn tail_window_carries_the_checkpoint_filed_after_the_last_message() {
    let dir = tempdir().unwrap();
    for id in ["m1", "m2"] {
        append_message(
            dir.path(),
            "layout-regression",
            CREATED_AT,
            &message(id, id),
        )
        .unwrap();
    }
    append_compaction(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &checkpoint("compact-tail", "m2"),
    )
    .unwrap();

    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.message_count(), 2);
    let read =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 1, Some(1))
            .unwrap();
    assert_eq!(read.messages.len(), 1);
    assert_eq!(read.messages[0].id, "m2");
    assert_eq!(
        read.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["compact-tail"],
        "the checkpoint filed after the last message is the active view"
    );

    // The unwindowed read is the model-context path and agrees.
    let whole =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 0, None)
            .unwrap();
    assert_eq!(whole.compactions.len(), 1);
}

/// An older window keeps the partition it had: a checkpoint after its last row
/// belongs to the next window, where it is the divider in force. The tail window
/// carries both that divider and the one filed after it.
#[test]
fn older_window_does_not_carry_the_checkpoint_filed_after_the_tail() {
    let dir = tempdir().unwrap();
    for id in ["m1", "m2"] {
        append_message(
            dir.path(),
            "layout-regression",
            CREATED_AT,
            &message(id, id),
        )
        .unwrap();
    }
    append_compaction(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &checkpoint("mid", "m2"),
    )
    .unwrap();
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m3", "m3"),
    )
    .unwrap();
    append_compaction(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &checkpoint("compact-tail", "m3"),
    )
    .unwrap();

    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let older =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 0, Some(2))
            .unwrap();
    assert_eq!(
        older
            .messages
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["m1", "m2"]
    );
    assert!(
        older.compactions.is_empty(),
        "a checkpoint after this window's last row belongs to the next window: {:?}",
        older
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>()
    );

    let tail =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 2, Some(2))
            .unwrap();
    assert_eq!(
        tail.messages
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["m3"]
    );
    assert_eq!(
        tail.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["mid", "compact-tail"]
    );
}

#[test]
fn layout_probe_reads_only_the_top_level_announce_order() {
    let dir = tempdir().unwrap();
    let path = transcript_path(dir.path(), "layout-regression").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let line = json!({
        "type": "message",
        "id": "nested-stamp",
        "role": "tool",
        "blocks": [{
            "type": "text",
            "text": "quoted announceOrder\":77 must not count"
        }],
        "createdAt": CREATED_AT,
        "announceOrder": 2,
        "contextAnchor": 5,
        "meta": { "result": { "meta": { "announceOrder": 99, "contextAnchor": 88 } } }
    });
    fs::write(&path, format!("{{\"type\":\"session\"}}\n{line}\n")).unwrap();

    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.message_count(), 1);
    assert_eq!(layout.announce_order(0), 2);
    assert_eq!(layout.context_anchor(0), 5);
    assert_eq!(layout.max_announce(), 2);
    assert_eq!(layout.canonical_ranks(), vec![0]);
}
#[test]
fn overlapping_stamped_suffix_ranks_after_the_legacy_prefix() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    let messages = vec![
        stamp("legacy-1", None),
        stamp("legacy-2", None),
        stamp("legacy-3", None),
        stamp("prompt", Some(1)),
        stamp("assistant", Some(2)),
        stamp("next", Some(1025)),
    ];
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &messages);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    // Stored stamps stay verbatim; effective coords normalize in memory:
    // legacy identity 1..=3, overlapping run remapped past the barrier
    // (1->4, 2->5), and the large stamp keeps its magnitude (1025).
    assert_eq!(layout.announce_order(3), 1);
    let coords: Vec<i64> = (0..6).map(|index| layout.effective_coord(index)).collect();
    assert_eq!(coords, vec![1, 2, 3, 4, 5, 1025]);
    assert_eq!(layout.canonical_ranks(), vec![0, 1, 2, 3, 4, 5]);
    assert_eq!(layout.max_effective_coord(), 1025);
}

#[test]
fn pure_stamped_and_pure_legacy_layouts_keep_identity_coords() {
    let mut stamped = message("a", "a");
    stamped.announce_order = Some(7);
    let mut stamped_b = message("b", "b");
    stamped_b.announce_order = Some(3);
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &[stamped, stamped_b]);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.effective_coord(0), 7);
    assert_eq!(layout.effective_coord(1), 3);
    assert_eq!(layout.canonical_ranks(), vec![1, 0]);
    assert_eq!(layout.max_effective_coord(), 7);

    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &[message("x", "x"), message("y", "y")]);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.effective_coord(0), 1);
    assert_eq!(layout.effective_coord(1), 2);
    assert_eq!(layout.max_effective_coord(), 2);
}
#[test]
fn nonprefix_stamped_run_and_later_barrier_keep_physical_segments() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    // Legacy prefix, an overlapping stamped run, a fresh RAW legacy row
    // (physical barrier), then another stamped run seeded past the first.
    let messages = vec![
        stamp("legacy-1", None),
        stamp("legacy-2", None),
        stamp("legacy-3", None),
        stamp("prompt", Some(1)),
        stamp("assistant", Some(2)),
        stamp("raw-barrier", None),
        stamp("fresh", Some(10)),
        stamp("fresh-reply", Some(11)),
    ];
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &messages);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let coords: Vec<i64> = (0..8).map(|index| layout.effective_coord(index)).collect();
    assert_eq!(coords, vec![1, 2, 3, 4, 5, 6, 10, 11]);
    assert_eq!(layout.canonical_ranks(), vec![0, 1, 2, 3, 4, 5, 6, 7]);
    assert_eq!(layout.max_effective_coord(), 11);
    // Stored stamps stay verbatim.
    assert_eq!(layout.announce_order(3), 1);
    assert_eq!(layout.announce_order(5), 0);
}

#[test]
fn unnumbered_row_after_stamped_run_stays_after_it() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    // Pure stamped run with large stamps, then a fresh unnumbered row: the
    // barrier must not jump ahead of the stamped run to its physical coord.
    let messages = vec![
        stamp("s1", Some(1025)),
        stamp("s2", Some(1026)),
        stamp("late-legacy", None),
    ];
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &messages);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.effective_coord(0), 1025);
    assert_eq!(layout.effective_coord(1), 1026);
    assert_eq!(layout.effective_coord(2), 1027);
    assert_eq!(layout.canonical_ranks(), vec![0, 1, 2]);
    assert_eq!(layout.max_effective_coord(), 1027);
}

#[test]
fn disk_cache_tail_append_keeps_effective_coords() {
    let stamp = |id: &str, order: Option<i64>, pad: usize| {
        let mut record = message(id, &"x".repeat(pad));
        record.announce_order = order;
        record
    };
    let pad = LAYOUT_CACHE_MIN_LEN as usize / 2;
    let dir = tempdir().unwrap();
    let head = vec![
        stamp("legacy-1", None, pad),
        stamp("legacy-2", None, pad),
        stamp("prompt", Some(1), 1),
        stamp("reply", Some(2), 1),
    ];
    seed_cache(dir.path(), &head);
    // Persisting a >2MiB layout writes the disk cache; a cold load must
    // derive the same effective coords (identity: 1,2,3,4).
    let cold =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let coords: Vec<i64> = (0..4).map(|index| cold.effective_coord(index)).collect();
    assert_eq!(coords, vec![1, 2, 3, 4]);
    assert_eq!(cold.max_effective_coord(), 4);

    // Tail-append a stamped row minted from the seed (5) plus a raw
    // unnumbered row; the tail scan must extend coords without redoing
    // the head: 5 for the stamp, 6 for the barrier.
    let mut tail = stamp("fresh", Some(5), 1);
    append_message(dir.path(), "layout-regression", CREATED_AT, &tail).unwrap();
    tail = stamp("raw-tail", None, 1);
    append_message(dir.path(), "layout-regression", CREATED_AT, &tail).unwrap();
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let coords: Vec<i64> = (0..6).map(|index| layout.effective_coord(index)).collect();
    assert_eq!(coords, vec![1, 2, 3, 4, 5, 6]);
    assert_eq!(layout.canonical_ranks(), vec![0, 1, 2, 3, 4, 5]);
    assert_eq!(layout.max_effective_coord(), 6);
}

#[test]
fn inverted_overlapping_run_keeps_raw_stamp_order() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    // Legacy prefix (barrier 6), then a physically inverted overlapping
    // run 1, 4, 2, 4: raw order must survive the remap — 1 < 2 < 4, the
    // two 4s tie (physical order breaks it), and every row lands past
    // the barrier.
    let mut messages: Vec<MessageRecord> = (1..=6)
        .map(|n| stamp(&format!("legacy-{n}"), None))
        .collect();
    messages.push(stamp("inv-1", Some(1)));
    messages.push(stamp("inv-4a", Some(4)));
    messages.push(stamp("inv-2", Some(2)));
    messages.push(stamp("inv-4b", Some(4)));
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &messages);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let coords: Vec<i64> = (0..10).map(|index| layout.effective_coord(index)).collect();
    assert_eq!(coords, vec![1, 2, 3, 4, 5, 6, 7, 9, 8, 9]);
    // Rank space: legacy 1..6, then inv-1, inv-2, inv-4a, inv-4b.
    assert_eq!(layout.canonical_ranks(), vec![0, 1, 2, 3, 4, 5, 6, 8, 7, 9]);
    assert_eq!(layout.max_effective_coord(), 9);
    assert!(layout.coords_overlap());
}

#[test]
fn large_stamp_before_small_stamp_stays_ahead_after_legacy() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    // Legacy prefix (barrier 6), then raw 1025 physically before raw 1:
    // the run overlaps (its smallest stamp 1 sits inside the legacy
    // range), so the whole run is floored in sorted-stamp order — both
    // rows land past the barrier, the 1-row keeps its stamp lead over
    // the 1025-row, and 1025 keeps its magnitude.
    let mut messages: Vec<MessageRecord> = (1..=6)
        .map(|n| stamp(&format!("legacy-{n}"), None))
        .collect();
    messages.push(stamp("big", Some(1025)));
    messages.push(stamp("small", Some(1)));
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &messages);
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let coords: Vec<i64> = (0..8).map(|index| layout.effective_coord(index)).collect();
    assert_eq!(coords, vec![1, 2, 3, 4, 5, 6, 1025, 7]);
    // Rank space: legacy prefix, then small (7) before big (1025).
    assert_eq!(layout.canonical_ranks(), vec![0, 1, 2, 3, 4, 5, 7, 6]);
    assert_eq!(layout.max_effective_coord(), 1025);
    assert!(layout.coords_overlap());

    // Seed identity: a row minted at max + 1 (1026) derives to itself on
    // a rescan, and the next max is 1026 — no second remap.
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &stamp("fresh", Some(1026)),
    )
    .unwrap();
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.effective_coord(8), 1026);
    assert_eq!(layout.max_effective_coord(), 1026);
    assert_eq!(layout.announce_order(8), 1026);
}

#[test]
fn anchored_rows_rank_by_tuple_not_physical_or_announce_alone() {
    let stamped = |id: &str, order: i64, anchor: Option<i64>| {
        let mut r = message(id, id);
        r.announce_order = Some(order);
        r.context_anchor = anchor;
        r
    };
    let dir = tempdir().unwrap();
    seed_cache(
        dir.path(),
        &[
            stamped("root", 1, None),
            stamped("gen-late", 9, Some(1)),
            stamped("steer", 3, None),
            stamped("gen-early", 5, Some(1)),
        ],
    );
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.canonical_ranks(), vec![0, 2, 3, 1]);
    assert_eq!(
        layout.canonical_position(1),
        crate::transcripts::CanonicalPosition {
            anchor: 1,
            local: 9
        }
    );
    assert_eq!(layout.effective_coord(1), 9);
    assert_eq!(layout.max_effective_coord(), 9);
}

#[test]
fn session_layout_hot_hit_shares_snapshot_and_append_keeps_old_reader_stable() {
    let dir = tempdir().unwrap();
    let messages = vec![message("m1", "one"), message("m2", "two")];
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();

    let first = session_layout(dir.path(), "layout-regression").unwrap();
    let second = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(
        Arc::ptr_eq(&first, &second),
        "an unchanged hot read must share the cached snapshot instead of deep-cloning it"
    );
    assert_eq!(
        first.message_offsets.as_ptr(),
        second.message_offsets.as_ptr(),
        "a hot hit must not copy the offset vector"
    );

    // Append while the old reader still holds its snapshot: the new
    // layout advances, the held snapshot stays exactly as it was.
    let first_len = first.file_len;
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m3", "three"),
    )
    .unwrap();
    let third = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(!Arc::ptr_eq(&first, &third));
    assert_eq!(first.message_count(), 2);
    assert_eq!(first.file_len, first_len);
    assert_eq!(third.message_count(), 3);

    // Invalidation drops the cached entry; the next read rescans into a
    // fresh snapshot with the same content.
    invalidate(dir.path(), "layout-regression");
    let fourth = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(!Arc::ptr_eq(&third, &fourth));
    assert_eq!(fourth.message_count(), 3);
    assert_eq!(fourth.message_offsets, third.message_offsets);

    // A full rewrite (new file identity) is never served the stale snapshot.
    let rewritten = vec![
        message("r1", "rewritten"),
        message("r2", "again"),
        message("r3", "third"),
    ];
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &rewritten).unwrap();
    let fifth = session_layout(dir.path(), "layout-regression").unwrap();
    let read = read_transcript_window_with_layout(dir.path(), "layout-regression", &fifth, 0, None)
        .unwrap();
    assert_messages(&read.messages, &rewritten);
    assert_eq!(
        third.message_count(),
        3,
        "held snapshots stay stable across rewrites"
    );
}

#[test]
fn refresh_shared_append_without_old_reader_reuses_the_allocation() {
    let dir = tempdir().unwrap();
    let messages = vec![message("m1", "one")];
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();
    let mut base =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    base.message_offsets.reserve(8);
    let offsets_ptr = base.message_offsets.as_ptr();

    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m2", "two"),
    )
    .unwrap();
    let refreshed = refresh_layout_shared(dir.path(), "layout-regression", Arc::new(base)).unwrap();
    assert_eq!(refreshed.message_count(), 2);
    assert_eq!(
        refreshed.message_offsets.as_ptr(),
        offsets_ptr,
        "a uniquely owned snapshot must be extended in place, not deep-cloned"
    );
}
