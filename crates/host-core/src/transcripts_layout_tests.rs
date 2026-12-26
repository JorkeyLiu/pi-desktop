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
    seed_cached_layout(
        &layout_key(dir.path(), "layout-regression"),
        Arc::new(stale),
    );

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
    assert_eq!(layout.canonical_ranks(), &[0][..]);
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
    assert_eq!(layout.canonical_ranks(), &[0, 1, 2, 3, 4, 5][..]);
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
    assert_eq!(layout.canonical_ranks(), &[1, 0][..]);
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
    assert_eq!(layout.canonical_ranks(), &[0, 1, 2, 3, 4, 5, 6, 7][..]);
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
    assert_eq!(layout.canonical_ranks(), &[0, 1, 2][..]);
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
    assert_eq!(layout.canonical_ranks(), &[0, 1, 2, 3, 4, 5][..]);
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
    assert_eq!(
        layout.canonical_ranks(),
        &[0, 1, 2, 3, 4, 5, 6, 8, 7, 9][..]
    );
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
    assert_eq!(layout.canonical_ranks(), &[0, 1, 2, 3, 4, 5, 7, 6][..]);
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
    assert_eq!(layout.canonical_ranks(), &[0, 2, 3, 1][..]);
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
#[test]
fn delayed_layout_publication_cannot_regress_newer_cache_snapshot() {
    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one")],
    )
    .unwrap();
    let _first = session_layout(dir.path(), "layout-regression").unwrap();
    let key = layout_key(dir.path(), "layout-regression");
    let first_expectation = cached_expectation(&key);
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m2", "two"),
    )
    .unwrap();
    let middle = session_layout(dir.path(), "layout-regression").unwrap();
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m3", "three"),
    )
    .unwrap();
    let newest = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(newest.message_count(), 3);

    // Deterministically replay the interleaving in which a reader that
    // refreshed from `_first` (producing `middle`) is delayed until after a
    // fresher reader has already published `newest`. Its delayed publish
    // must not regress the cache entry other readers hot-hit.
    publish_layout(&key, first_expectation, &middle);
    let cached = layout_cache()
        .lock()
        .unwrap()
        .slots
        .get(&key)
        .and_then(|slot| slot.layout.clone())
        .expect("cache entry present");
    assert!(
        Arc::ptr_eq(&cached, &newest),
        "a delayed publisher must not overwrite a newer published snapshot"
    );
    let hot = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(
        Arc::ptr_eq(&hot, &newest),
        "the next read must hot-hit the newest snapshot, not rescan a regressed one"
    );
    assert_eq!(hot.message_count(), 3);

    // A legitimate publisher based on the current entry still advances it.
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m4", "four"),
    )
    .unwrap();
    let advanced = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(advanced.message_count(), 4);
    assert!(!Arc::ptr_eq(&advanced, &newest));
}

#[test]
fn stale_refresh_cannot_refill_invalidated_slot_and_recovery_publishes() {
    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one")],
    )
    .unwrap();
    let _first = session_layout(dir.path(), "layout-regression").unwrap();
    let key = layout_key(dir.path(), "layout-regression");
    let first_expectation = cached_expectation(&key);
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m2", "two"),
    )
    .unwrap();
    // A snapshot a pre-invalidate reader refreshed from `_first`. Its
    // content is valid for the pre-invalidate file, but it must not
    // become the cached snapshot once invalidate has vacated the slot.
    let stale = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(stale.message_count(), 2);

    invalidate(dir.path(), "layout-regression");
    publish_layout(&key, first_expectation, &stale);
    {
        let state = layout_cache().lock().unwrap();
        assert!(
            !state.slots.contains_key(&key),
            "a stale pre-invalidate publisher must not refill the vacated slot"
        );
    }

    // Recovery after its own invalidate publishes into the still-vacant
    // slot: the stale refill above must not block it (which would leave
    // every later read rescanning instead of hot-hitting).
    let rebuilt = Arc::new(scan_current_file(dir.path(), "layout-regression").unwrap());
    cache_rebuilt_layout(
        dir.path(),
        "layout-regression",
        cached_expectation(&key),
        &rebuilt,
    );
    let hot = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(
        Arc::ptr_eq(&hot, &rebuilt),
        "recovery's rebuilt snapshot must be the cached hot snapshot"
    );
    assert_eq!(hot.message_count(), 2);
}

#[test]
fn concurrent_readers_see_valid_prefixes_while_appending() {
    const ROUNDS: usize = 8;
    const READERS: usize = 4;
    let dir = tempdir().unwrap();
    let dir_path = dir.path().to_path_buf();
    let seed = vec![message("m0", "zero")];
    let appended: Vec<MessageRecord> = (1..=ROUNDS)
        .map(|index| message(&format!("m{index}"), &format!("appended {index}")))
        .collect();
    let mut expected_all = seed.clone();
    expected_all.extend(appended.iter().cloned());
    write_transcript(&dir_path, "layout-regression", CREATED_AT, &seed).unwrap();
    // Populate the process cache before the concurrent phase.
    assert_eq!(
        session_layout(&dir_path, "layout-regression")
            .unwrap()
            .message_count(),
        1
    );

    // Per-reader channels instead of barriers: if a reader panics, its
    // channels disconnect and the writer's recv fails instead of hanging.
    let mut start_txs = Vec::new();
    let mut done_rxs = Vec::new();
    let mut handles = Vec::new();
    for _ in 0..READERS {
        let (start_tx, start_rx) = std::sync::mpsc::channel::<()>();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        start_txs.push(start_tx);
        done_rxs.push(done_rx);
        let expected_all = expected_all.clone();
        let reader_dir = dir_path.clone();
        handles.push(std::thread::spawn(move || {
            for round in 0..ROUNDS {
                if start_rx.recv().is_err() {
                    return;
                }
                // The writer appends this round's message concurrently
                // with these reads, so the count may be the pre-append
                // total or include the new row -- never anything else.
                for _ in 0..2 {
                    let layout = session_layout(&reader_dir, "layout-regression").unwrap();
                    let count = layout.message_count();
                    assert!(
                        (round + 1..=round + 2).contains(&count),
                        "round {round}: layout count {count} outside the append window"
                    );
                    assert!(
                        layout
                            .message_offsets
                            .windows(2)
                            .all(|pair| pair[0] < pair[1]),
                        "round {round}: message offsets must be strictly increasing"
                    );
                    let read = read_transcript_window_with_layout(
                        &reader_dir,
                        "layout-regression",
                        &layout,
                        0,
                        None,
                    )
                    .unwrap();
                    assert_messages(&read.messages, &expected_all[..count]);
                }
                if done_tx.send(()).is_err() {
                    return;
                }
            }
        }));
    }
    for appended_message in &appended {
        for start_tx in &start_txs {
            start_tx.send(()).expect("reader start channel open");
        }
        append_message(&dir_path, "layout-regression", CREATED_AT, appended_message).unwrap();
        for done_rx in &done_rxs {
            done_rx.recv().expect("reader finished its round");
        }
    }
    for handle in handles {
        handle.join().unwrap();
    }

    let layout = session_layout(&dir_path, "layout-regression").unwrap();
    assert_eq!(layout.message_count(), ROUNDS + 1);
    let read = read_transcript_window_with_layout(&dir_path, "layout-regression", &layout, 0, None)
        .unwrap();
    assert_messages(&read.messages, &expected_all);
}
#[test]
fn held_layout_stays_stable_while_cache_is_invalidated_and_rewritten() {
    let dir = tempdir().unwrap();
    let dir_path = dir.path().to_path_buf();
    let seed = vec![message("m1", "one"), message("m2", "two")];
    write_transcript(&dir_path, "layout-regression", CREATED_AT, &seed).unwrap();
    let held = session_layout(&dir_path, "layout-regression").unwrap();
    let held_offsets = held.message_offsets.clone();
    assert_eq!(held.message_count(), 2);

    // Channels instead of barriers: a panic on either side disconnects
    // the channel and fails the test instead of hanging it.
    let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let observed_first_offsets: std::sync::Arc<std::sync::Mutex<Vec<u64>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let worker_observed = observed_first_offsets.clone();
    let worker_dir = dir_path.clone();
    let worker = std::thread::spawn(move || {
        let mut calls = 0usize;
        with_layout_recovery(&worker_dir, "layout-regression", |layout| {
            calls += 1;
            if calls == 1 {
                *worker_observed.lock().unwrap() = layout.message_offsets.clone();
                started_tx.send(()).expect("main thread is listening");
                // If the main thread went away, stop instead of hanging.
                release_rx
                    .recv()
                    .map_err(|_| anyhow::anyhow!("released channel closed"))?;
                // The held snapshot must be unchanged by everything the
                // main thread did while this operation was paused.
                assert_eq!(layout.message_count(), 2);
                assert_eq!(&layout.message_offsets, &*worker_observed.lock().unwrap());
                return Err(invalid_boundary());
            }
            let read = read_transcript_window_with_layout(
                &worker_dir,
                "layout-regression",
                layout,
                0,
                None,
            )?;
            Ok(read
                .messages
                .iter()
                .map(|record| record.id.clone())
                .collect::<Vec<_>>())
        })
    });

    started_rx
        .recv()
        .expect("worker reached its first operation");
    // While the recovery operation above holds its (soon to be rejected)
    // layout, invalidate and rewrite the transcript, then publish and read
    // the rewritten layout through the normal path.
    invalidate(&dir_path, "layout-regression");
    let rewritten = vec![
        message("r1", "rewritten one"),
        message("r2", "rewritten two"),
    ];
    write_transcript(&dir_path, "layout-regression", CREATED_AT, &rewritten).unwrap();
    let current = session_layout(&dir_path, "layout-regression").unwrap();
    assert_eq!(current.message_count(), 2);
    let current_read =
        read_transcript_window_with_layout(&dir_path, "layout-regression", &current, 0, None)
            .unwrap();
    assert_messages(&current_read.messages, &rewritten);
    release_tx.send(()).expect("worker is listening");

    let recovered_ids = worker.join().unwrap().unwrap();
    assert_eq!(recovered_ids, ["r1", "r2"]);
    assert_eq!(held.message_offsets, held_offsets);
    assert_eq!(held.message_count(), 2);

    // Neither the pre-rewrite held snapshot nor the paused recovery may
    // leave stale content published: reads now serve the rewritten rows.
    let after = session_layout(&dir_path, "layout-regression").unwrap();
    let after_read =
        read_transcript_window_with_layout(&dir_path, "layout-regression", &after, 0, None)
            .unwrap();
    assert_messages(&after_read.messages, &rewritten);
    let hot = session_layout(&dir_path, "layout-regression").unwrap();
    assert!(Arc::ptr_eq(&after, &hot));
}
#[test]
fn session_layout_append_reuses_cache_snapshot_only_without_old_reader() {
    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one")],
    )
    .unwrap();
    let mut base =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    if !base.identity.is_available() {
        // Without a file identity the refresh path cannot reuse offsets;
        // see unavailable_file_identity_disables_disk_cache_but_keeps_reads_available.
        return;
    }
    base.message_offsets.reserve(8);
    let offsets_ptr = base.message_offsets.as_ptr();
    seed_cached_layout(&layout_key(dir.path(), "layout-regression"), Arc::new(base));

    // No old reader holds the cached snapshot: although the cache itself
    // references it, the append path drops that reference first and
    // extends the allocation in place.
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m2", "two"),
    )
    .unwrap();
    let reused = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(reused.message_count(), 2);
    assert_eq!(
        reused.message_offsets.as_ptr(),
        offsets_ptr,
        "a reader-free append through session_layout must reuse the cached snapshot allocation"
    );

    // Once an old reader holds the snapshot, the next append must copy on
    // write so the held snapshot stays stable.
    let held_offsets = reused.message_offsets.clone();
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m3", "three"),
    )
    .unwrap();
    let cloned = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(cloned.message_count(), 3);
    assert_eq!(reused.message_offsets, held_offsets);
    assert_eq!(reused.message_count(), 2);
    assert_ne!(
        cloned.message_offsets.as_ptr(),
        reused.message_offsets.as_ptr(),
        "a shared snapshot must be cloned on write, not mutated under its readers"
    );
}

#[test]
fn canonical_ranks_reuse_unchanged_snapshot_and_invalidate_on_shared_append() {
    let stamp = |id: &str, order: i64| {
        let mut record = message(id, id);
        record.announce_order = Some(order);
        record
    };
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &[stamp("a", 7), stamp("b", 3), stamp("c", 3)]);
    let first = session_layout(dir.path(), "layout-regression").unwrap();
    let first_ranks = first.canonical_ranks();
    // Physical tie break: the two stamp-3 rows keep physical order.
    assert_eq!(first_ranks, &[2, 0, 1][..]);
    let first_ptr = first_ranks.as_ptr();

    // An unchanged snapshot is shared, and its ranks are reused as-is
    // rather than re-sorted and copied per read.
    let second = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(
        second.canonical_ranks().as_ptr(),
        first_ptr,
        "unchanged canonical ranks must be reused, not recomputed"
    );

    // A real append while the old snapshot is retained: readers of the
    // old snapshot keep its exact ranks; the refreshed snapshot ranks
    // the new row (stamp 1) first.
    append_message(dir.path(), "layout-regression", CREATED_AT, &stamp("d", 1)).unwrap();
    let refreshed = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(!Arc::ptr_eq(&first, &refreshed));
    assert_eq!(first_ranks, &[2, 0, 1][..]);
    assert_eq!(first_ranks.as_ptr(), first_ptr);
    let refreshed_ranks = refreshed.canonical_ranks();
    assert_eq!(refreshed_ranks, &[3, 1, 2, 0][..]);
    assert_eq!(
        refreshed.canonical_ranks().as_ptr(),
        refreshed_ranks.as_ptr(),
        "refreshed ranks must then be reused until the next mutation"
    );
    let coords: Vec<i64> = (0..4)
        .map(|index| refreshed.effective_coord(index))
        .collect();
    assert_eq!(coords, vec![7, 3, 3, 1]);
}

#[test]
fn canonical_ranks_invalidate_on_unique_in_place_append_with_coord_rework() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    let dir = tempdir().unwrap();
    let mut messages: Vec<MessageRecord> = (1..=6)
        .map(|n| stamp(&format!("legacy-{n}"), None))
        .collect();
    messages.push(stamp("floored-1", Some(1)));
    messages.push(stamp("floored-3", Some(3)));
    seed_cache(dir.path(), &messages);

    let mut base =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    base.message_offsets.reserve(8);
    let offsets_ptr = base.message_offsets.as_ptr();
    let before = base.canonical_ranks().to_vec();
    assert_eq!(before, vec![0, 1, 2, 3, 4, 5, 6, 7]);

    // Stamp 2 lands inside the floored run between existing stamps 1
    // and 3: inserting it renumbers the earlier stamp-3 row 8 -> 9
    // (coord rework), so any retained ranks would be stale twice over.
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &stamp("inserted-2", Some(2)),
    )
    .unwrap();
    let refreshed = refresh_layout_shared(dir.path(), "layout-regression", Arc::new(base)).unwrap();
    assert_eq!(refreshed.message_count(), 9);
    assert_eq!(
        refreshed.message_offsets.as_ptr(),
        offsets_ptr,
        "a uniquely owned snapshot must be extended in place"
    );
    assert_eq!(
        refreshed.effective_coord(7),
        9,
        "stamp-3 row is reworked past stamp 2"
    );
    assert_eq!(refreshed.effective_coord(8), 8);
    let refreshed_ranks = refreshed.canonical_ranks();
    assert_eq!(refreshed_ranks, &[0, 1, 2, 3, 4, 5, 6, 8, 7][..]);
    assert_eq!(
        refreshed.canonical_ranks().as_ptr(),
        refreshed_ranks.as_ptr(),
        "recomputed ranks must be reused until the next mutation"
    );
}

#[test]
fn canonical_ranks_revalidate_after_rewrite_and_reload() {
    let stamp = |id: &str, order: Option<i64>| {
        let mut record = message(id, id);
        record.announce_order = order;
        record
    };
    let dir = tempdir().unwrap();
    seed_cache(dir.path(), &[stamp("a", Some(7)), stamp("b", Some(3))]);
    let first = session_layout(dir.path(), "layout-regression").unwrap();
    let first_ranks = first.canonical_ranks();
    assert_eq!(first_ranks, &[1, 0][..]);

    invalidate(dir.path(), "layout-regression");
    let rewritten = vec![stamp("x", None), stamp("y", Some(1)), stamp("z", Some(2))];
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &rewritten).unwrap();
    let reloaded = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(!Arc::ptr_eq(&first, &reloaded));
    assert_eq!(first_ranks, &[1, 0][..], "held snapshot stays stable");
    let coords: Vec<i64> = (0..3)
        .map(|index| reloaded.effective_coord(index))
        .collect();
    assert_eq!(coords, vec![1, 2, 3]);
    let reloaded_ranks = reloaded.canonical_ranks();
    assert_eq!(reloaded_ranks, &[0, 1, 2][..]);
    let hot = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(Arc::ptr_eq(&reloaded, &hot));
    assert_eq!(hot.canonical_ranks().as_ptr(), reloaded_ranks.as_ptr());
}

#[test]
fn invalidated_cold_reader_cannot_refill_or_block_recovery() {
    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one")],
    )
    .unwrap();
    let key = layout_key(dir.path(), "layout-regression");

    // A cold reader observes the vacant slot and refreshes from the
    // current file, but is delayed before it can publish.
    let cold_claim = cached_expectation(&key);
    let stale = refresh_layout_shared(dir.path(), "layout-regression", Arc::default()).unwrap();
    assert_eq!(stale.message_count(), 1);

    // Invalidation lands while the slot is still empty, so there is no
    // entry to remove: the delayed cold publish must nevertheless not
    // refill the slot afterwards.
    invalidate(dir.path(), "layout-regression");
    publish_layout(&key, cold_claim, &stale);
    {
        let state = layout_cache().lock().unwrap();
        assert!(
            !state.slots.contains_key(&key),
            "a cold reader delayed across invalidate must not refill the vacant slot"
        );
    }

    // Recovery claims the vacant slot immediately after its own
    // invalidation and publishes; hot reads then hit its snapshot.
    let rebuilt = Arc::new(scan_current_file(dir.path(), "layout-regression").unwrap());
    publish_layout(&key, cached_expectation(&key), &rebuilt);
    let hot = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(
        Arc::ptr_eq(&hot, &rebuilt),
        "recovery's publish must not be blocked by the invalidated cold reader"
    );
    assert_eq!(hot.message_count(), 1);
}

#[test]
fn unique_append_through_session_layout_publishes_snapshot() {
    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one")],
    )
    .unwrap();
    let mut base =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    if !base.identity.is_available() {
        return;
    }
    base.message_offsets.reserve(8);
    let offsets_ptr = base.message_offsets.as_ptr();
    seed_cached_layout(&layout_key(dir.path(), "layout-regression"), Arc::new(base));

    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m2", "two"),
    )
    .unwrap();
    let reused = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(reused.message_count(), 2);
    assert_eq!(
        reused.message_offsets.as_ptr(),
        offsets_ptr,
        "a reader-free append must reuse the snapshot allocation"
    );

    // The appended snapshot must actually be published: the next read
    // hot-hits it instead of finding a placeholder and rescanning.
    let hot = session_layout(dir.path(), "layout-regression").unwrap();
    assert!(
        Arc::ptr_eq(&hot, &reused),
        "a uniquely owned append must publish its refreshed snapshot"
    );
}

/// Hand-built layout with `rows` messages and no bodies: the resident
/// estimate is driven by the parallel vectors (and the rank reserve),
/// so reserving capacity is how a test sizes an entry deterministically
/// without writing a huge transcript.
fn sized_layout(rows: usize) -> TranscriptLayout {
    let mut layout = TranscriptLayout::default();
    layout.message_offsets.reserve(rows);
    layout.message_parent.reserve(rows);
    layout.message_announce.reserve(rows);
    layout.message_anchor.reserve(rows);
    layout.effective_coords.reserve(rows);
    layout.top_level.reserve(rows);
    layout
}

fn cache_state_with(entries: &[(LayoutKey, Arc<TranscriptLayout>)]) -> LayoutCacheState {
    let mut state = LayoutCacheState {
        slots: HashMap::new(),
        next_token: 1,
        invalidate_epoch: 0,
        tick: 0,
        resident_bytes: 0,
    };
    for (key, layout) in entries {
        let tick = fresh_tick(&mut state);
        let estimated_bytes = estimated_resident_bytes(layout);
        state.resident_bytes = state.resident_bytes.saturating_add(estimated_bytes);
        state.slots.insert(
            key.clone(),
            CachedLayout {
                token: 7,
                layout: Some(layout.clone()),
                estimated_bytes,
                last_used: tick,
                evicted: false,
                append_base: None,
            },
        );
    }
    state
}

/// Runs through the real `session_layout` append path (demotion ->
/// tail scan -> publish), not a helper: a seeded snapshot whose pooled
/// / Task strings carry slack capacity. The first append is
/// copy-on-write (a held reader forces a clone, dropping the slack);
/// the second is sole-owner in-place. Both publishes must charge the
/// *captured* prefix heap (slack included, counted once) on top of the
/// new layout's actual Vec charges -- a full re-estimate at publish
/// would silently drop the slack (charge == full estimate), and
/// re-adding it per append would grow the gap without bound.
#[test]
fn append_publish_through_session_layout_reuses_captured_charge_cow_and_sole_owner() {
    fn slot_charge(dir: &Path) -> usize {
        let state = layout_cache().lock().unwrap();
        state.slots[&layout_key(dir, "layout-regression")].estimated_bytes
    }
    fn prefix_heap(layout: &TranscriptLayout) -> usize {
        let mut heap: usize = layout.parent_call_ids.iter().map(|id| id.capacity()).sum();
        for task in &layout.task_calls {
            heap += task.call_id.capacity();
            if let Some(id) = &task.delegation_id {
                heap += id.capacity();
            }
            if let Some(resume) = &task.resume {
                heap += resume.capacity();
            }
        }
        heap
    }

    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one")],
    )
    .unwrap();
    let mut base =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    if !base.identity.is_available() {
        return;
    }
    // Slack-carrying prefix strings: capacity far above length. A
    // copy-on-write clone drops the slack; an in-place append keeps
    // the strings (and capacities) untouched.
    let mut pool_id = String::new();
    pool_id.reserve_exact(64);
    pool_id.push_str("pool-1");
    base.parent_call_ids.push(pool_id);
    let mut call_id = String::new();
    call_id.reserve_exact(48);
    call_id.push_str("task-1");
    let mut delegation_id = String::new();
    delegation_id.reserve_exact(32);
    delegation_id.push_str("del-1");
    base.task_calls.push(TaskCallIndex {
        message_index: 0,
        call_id,
        delegation_id: Some(delegation_id),
        resume: None,
    });
    base.message_offsets.reserve(8);
    let seeded_heap = prefix_heap(&base);
    seed_cached_layout(&layout_key(dir.path(), "layout-regression"), Arc::new(base));

    let held = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(held.message_count(), 1);
    assert_eq!(prefix_heap(&held), seeded_heap);

    // COW append: the held reader forces a clone of the demoted
    // snapshot, so prefix string capacities shrink to their lengths.
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m2", "two"),
    )
    .unwrap();
    let cow = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(cow.message_count(), 2);
    assert!(
        !Arc::ptr_eq(&cow, &held),
        "the held reader forces copy-on-write"
    );
    assert_eq!(held.message_count(), 1, "the held snapshot stays stable");
    let carried = seeded_heap.saturating_sub(prefix_heap(&cow));
    assert!(
        carried > 0,
        "the fixture must carry prefix slack: {carried}"
    );
    assert_eq!(
        slot_charge(dir.path()),
        estimated_resident_bytes(&cow) + carried,
        "a COW append publish must reuse the captured prefix charge, \
         not a full re-estimate over every pooled id and Task row"
    );

    // Sole-owner append: no reader holds the snapshot, so the demoted
    // allocation is reused in place and the carried slack must not be
    // counted a second time.
    let cow_offsets = cow.message_offsets.as_ptr();
    let cow_heap = prefix_heap(&cow);
    drop(held);
    drop(cow);
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m3", "three"),
    )
    .unwrap();
    let sole = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(sole.message_count(), 3);
    assert_eq!(
        sole.message_offsets.as_ptr(),
        cow_offsets,
        "a reader-free append must reuse the cached allocation in place"
    );
    assert_eq!(
        prefix_heap(&sole),
        cow_heap,
        "an in-place append leaves prefix strings untouched"
    );
    assert_eq!(
        slot_charge(dir.path()),
        estimated_resident_bytes(&sole) + carried,
        "a sole-owner append publish must reuse the captured charge exactly \
         once (carried slack constant, never accumulated per append)"
    );
}

#[test]
fn rewritten_transcript_publish_recomputes_the_full_charge() {
    // Replacement is not an append: session_layout must fall back to
    // the full estimate for the rebuilt layout, with no captured
    // prefix charge leaking across the rewrite.
    let dir = tempdir().unwrap();
    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("m1", "one"), message("m2", "two")],
    )
    .unwrap();
    let mut base =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    if !base.identity.is_available() {
        return;
    }
    let mut pool_id = String::new();
    pool_id.reserve_exact(64);
    pool_id.push_str("pool-1");
    base.parent_call_ids.push(pool_id);
    seed_cached_layout(&layout_key(dir.path(), "layout-regression"), Arc::new(base));

    write_transcript(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &[message("only", "x")],
    )
    .unwrap();
    let rebuilt = session_layout(dir.path(), "layout-regression").unwrap();
    assert_eq!(rebuilt.message_count(), 1);
    let state = layout_cache().lock().unwrap();
    let slot = &state.slots[&layout_key(dir.path(), "layout-regression")];
    assert_eq!(
        slot.estimated_bytes,
        estimated_resident_bytes(&rebuilt),
        "a rebuilt (non-append) publication is charged by the full estimate"
    );
}

#[test]
fn resident_budget_evicts_least_recently_used_and_honors_recency() {
    let dir = tempdir().unwrap();
    let key = |id: &str| layout_key(dir.path(), id);
    // Each entry alone fits the byte budget; all three together do not.
    let rows = LAYOUT_CACHE_MAX_ESTIMATED_BYTES * 2 / 5 / 56;
    let a = Arc::new(sized_layout(rows));
    let b = Arc::new(sized_layout(rows));
    let c = Arc::new(sized_layout(rows));
    let mut state = cache_state_with(&[(key("a"), a), (key("b"), b), (key("c"), c)]);
    // `a` is read again after `b` and `c` were inserted, so `b` is now
    // the least recently used resident entry.
    let tick = fresh_tick(&mut state);
    state.slots.get_mut(&key("a")).unwrap().last_used = tick;
    evict_lru(&mut state, &key("c"));
    assert!(
        state.slots.contains_key(&key("a")),
        "recently used entry survives"
    );
    assert!(state.slots.contains_key(&key("c")), "pinned entry survives");
    let evicted_b = &state.slots[&key("b")];
    assert!(
        evicted_b.evicted && evicted_b.layout.is_none() && evicted_b.estimated_bytes == 0,
        "least recently used entry is evicted first, leaving a tombstone"
    );
    assert_ne!(
        evicted_b.token, 7,
        "the tombstone fences pre-eviction tokens"
    );
    assert!(state.resident_bytes <= LAYOUT_CACHE_MAX_ESTIMATED_BYTES);
    assert_eq!(
        state.resident_bytes,
        state
            .slots
            .values()
            .map(|slot| slot.estimated_bytes)
            .sum::<usize>(),
        "the running charge must match the resident slots"
    );
}

#[test]
fn resident_entry_budget_evicts_oldest_beyond_max_entries() {
    let dir = tempdir().unwrap();
    let key = |index: usize| layout_key(dir.path(), &format!("s{index}"));
    let entries: Vec<(LayoutKey, Arc<TranscriptLayout>)> = (0..=LAYOUT_CACHE_MAX_ENTRIES)
        .map(|index| (key(index), Arc::new(sized_layout(1))))
        .collect();
    let mut state = cache_state_with(&entries);
    evict_lru(&mut state, &key(LAYOUT_CACHE_MAX_ENTRIES));
    assert_eq!(state.slots.len(), LAYOUT_CACHE_MAX_ENTRIES);
    assert!(
        !state.slots.contains_key(&key(0)),
        "the oldest entry is evicted to satisfy the entry budget"
    );
    assert!(state.slots.contains_key(&key(LAYOUT_CACHE_MAX_ENTRIES)));
}

#[test]
fn oversize_entry_is_admitted_alone_and_placeholder_is_pinned() {
    let dir = tempdir().unwrap();
    let key = |id: &str| layout_key(dir.path(), id);
    let small = Arc::new(sized_layout(1));
    let oversize = Arc::new(sized_layout(LAYOUT_CACHE_MAX_ESTIMATED_BYTES / 48 + 1));
    assert!(
        estimated_resident_bytes(&oversize) > LAYOUT_CACHE_MAX_ESTIMATED_BYTES,
        "the fixture entry must exceed the byte budget alone"
    );
    let mut state = cache_state_with(&[(key("small"), small), (key("big"), oversize.clone())]);
    // A placeholder slot (an append in flight) must never be evicted:
    // its publisher still has to claim it.
    let placeholder = CachedLayout {
        token: 99,
        layout: None,
        estimated_bytes: 0,
        last_used: 0,
        evicted: false,
        append_base: None,
    };
    state.slots.insert(key("inflight"), placeholder);
    evict_lru(&mut state, &key("big"));
    assert!(
        state.slots.contains_key(&key("big")),
        "oversize entry admitted"
    );
    let small_slot = &state.slots[&key("small")];
    assert!(
        small_slot.evicted && small_slot.layout.is_none(),
        "oversize admission evicts every other resident entry (to a tombstone)"
    );
    let inflight = &state.slots[&key("inflight")];
    assert!(
        !inflight.evicted && inflight.layout.is_none() && inflight.token == 99,
        "a placeholder slot is pinned against eviction, untouched"
    );
}

#[test]
fn estimated_bytes_reserves_lazy_canonical_ranks() {
    let dir = tempdir().unwrap();
    let messages: Vec<MessageRecord> = (0..16)
        .map(|index| message(&format!("m{index}"), "x"))
        .collect();
    write_transcript(dir.path(), "layout-regression", CREATED_AT, &messages).unwrap();
    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    // Not yet canonical-read: the estimate must already reserve the
    // ranks allocation the first canonical read will grow.
    let before = estimated_resident_bytes(&layout);
    let reserve = layout.message_count() * std::mem::size_of::<usize>();
    assert!(before >= reserve, "unfilled ranks are reserved up front");
    assert_eq!(layout.canonical_ranks().len(), 16);
    let after = estimated_resident_bytes(&layout);
    assert!(
        after >= before,
        "filling the ranks never lowers the charge below its reserve: {before} -> {after}"
    );
    assert!(
        after - before <= reserve,
        "the filled ranks charge within the reserved slack: {before} -> {after}"
    );
}

#[test]
fn estimated_bytes_charges_run_coords_vec_storage_and_heap_without_double_count() {
    // Every newly charged allocation is pinned by an exact delta: the
    // expected value is computed from capacities measured before and
    // after the mutation, so allocator rounding cannot flake it, while
    // a missing charge (run_coords / Vec element storage) or a double
    // count (element header charged again in the heap walk) fails.
    let mut layout = TranscriptLayout::default();

    // Coord-walk run table storage.
    let before = estimated_resident_bytes(&layout);
    let runs_before = layout.coord_walk.run_coords.capacity();
    layout.coord_walk.run_coords.reserve_exact(3);
    let runs_after = layout.coord_walk.run_coords.capacity();
    assert!(runs_after > runs_before, "the fixture must grow run_coords");
    assert_eq!(
        estimated_resident_bytes(&layout) - before,
        (runs_after - runs_before) * std::mem::size_of::<(i64, i64)>(),
        "run_coords capacity is charged at element size"
    );

    // Pooled parent ids: Vec<String> element storage (header + inline
    // fields) plus the heap body, charged exactly once each.
    let mut parent_id = String::new();
    parent_id.reserve_exact(11);
    parent_id.push_str("parent-call");
    let parent_heap = parent_id.capacity();
    let before = estimated_resident_bytes(&layout);
    let pool_before = layout.parent_call_ids.capacity();
    layout.parent_call_ids.push(parent_id);
    let pool_after = layout.parent_call_ids.capacity();
    assert_eq!(
        estimated_resident_bytes(&layout) - before,
        (pool_after - pool_before) * std::mem::size_of::<String>() + parent_heap,
        "parent pool charges Vec storage once plus heap capacity once"
    );

    // Task rows: Vec<TaskCallIndex> element storage covers every inline
    // field (call-id header and each Option<String>), heap bodies of
    // call_id / delegation_id / resume charged separately, once.
    let mut call_id = String::new();
    call_id.reserve_exact(7);
    call_id.push_str("task-00");
    let mut delegation_id = String::new();
    delegation_id.reserve_exact(9);
    delegation_id.push_str("delegate-");
    let mut resume = String::new();
    resume.reserve_exact(6);
    resume.push_str("resume");
    let heap = call_id.capacity() + delegation_id.capacity() + resume.capacity();
    let before = estimated_resident_bytes(&layout);
    let tasks_before = layout.task_calls.capacity();
    layout.task_calls.push(TaskCallIndex {
        message_index: 0,
        call_id,
        delegation_id: Some(delegation_id),
        resume: Some(resume),
    });
    let tasks_after = layout.task_calls.capacity();
    assert_eq!(
        estimated_resident_bytes(&layout) - before,
        (tasks_after - tasks_before) * std::mem::size_of::<TaskCallIndex>() + heap,
        "Task rows charge Vec storage (incl. Option fields) once plus heap once"
    );
}

#[test]
fn estimated_bytes_from_captured_base_charges_only_the_appended_delta() {
    fn sized_string(len: usize) -> String {
        let mut value = String::new();
        value.reserve_exact(len);
        value.push_str(&"x".repeat(len));
        value
    }
    fn build(prefix_ids: usize, extra_task: bool) -> TranscriptLayout {
        let mut layout = TranscriptLayout {
            file_len: 100 + prefix_ids as u64,
            ..TranscriptLayout::default()
        };
        for index in 0..prefix_ids {
            layout.parent_call_ids.push(sized_string(8 + index % 5));
        }
        layout.task_calls.push(TaskCallIndex {
            message_index: 0,
            call_id: sized_string(7),
            delegation_id: Some(sized_string(9)),
            resume: None,
        });
        if extra_task {
            layout.file_len += 10;
            layout.task_calls.push(TaskCallIndex {
                message_index: 1,
                call_id: sized_string(4),
                delegation_id: None,
                resume: Some(sized_string(6)),
            });
        }
        layout
    }

    // A long prefix makes any implementation that re-walks every pooled
    // id slow AND would still have to produce this exact charge; the
    // delta path must reproduce the full estimate for a true append.
    let previous = build(64, false);
    let previous_estimated = estimated_resident_bytes(&previous);
    let base = AppendEstimateBase::capture(&previous, previous_estimated);
    let appended = build(64, true);
    let delta_estimated = estimated_bytes_after_append_from_base(&base, &appended)
        .expect("a monotonic append uses the delta estimate");
    assert_eq!(
        delta_estimated,
        estimated_resident_bytes(&appended),
        "the append delta reproduces the full capacity estimate exactly"
    );
    assert!(delta_estimated > previous_estimated);

    // Non-append publications fall back to the full estimate: a shorter
    // layout or a regressed file length is not a monotonic append.
    let shorter = build(1, false);
    assert_eq!(
        estimated_bytes_after_append_from_base(&base, &shorter),
        None,
        "a layout shorter than the previous snapshot is not an append"
    );
    let mut regressed = build(64, true);
    regressed.file_len = 0;
    assert_eq!(
        estimated_bytes_after_append_from_base(&base, &regressed),
        None,
        "a regressed file length is not an append"
    );
}

#[test]
fn flooding_sessions_evicts_resident_layouts_but_keeps_held_readers() {
    let dir = tempdir().unwrap();
    let total = LAYOUT_CACHE_MAX_ENTRIES + 16;
    let mut held_a: Option<Arc<TranscriptLayout>> = None;
    let mut held_last: Option<Arc<TranscriptLayout>> = None;
    for index in 0..total {
        let session_id = format!("flood-{index}");
        write_transcript(
            dir.path(),
            &session_id,
            CREATED_AT,
            &[message("m1", "one"), message("m2", "two")],
        )
        .unwrap();
        let layout = session_layout(dir.path(), &session_id).unwrap();
        assert_eq!(layout.message_count(), 2);
        if index == 0 {
            held_a = Some(layout.clone());
        }
        if index == total - 1 {
            held_last = Some(layout.clone());
        }
    }
    let held_a = held_a.unwrap();
    // The held snapshot is untouched by eviction: eviction only drops
    // the cache's hold, never a reader's.
    assert_eq!(held_a.message_count(), 2);
    assert_eq!(
        read_transcript_window_with_layout(dir.path(), "flood-0", &held_a, 0, None)
            .unwrap()
            .messages
            .len(),
        2,
        "a held reader still reads its snapshot after eviction"
    );
    // Before re-reading flood-0 (which would republish it), prove it
    // is not resident: its slot is gone or a tombstone with no layout.
    // (Residency of the most recent entry is proven deterministically
    // on local state in the budget tests above; the process-global
    // cache here is shared with parallel tests, so only the held
    // reader's content -- not a global hot-hit -- is asserted below.)
    {
        let state = layout_cache().lock().unwrap();
        let oldest = layout_key(dir.path(), "flood-0");
        assert!(
            state
                .slots
                .get(&oldest)
                .is_none_or(|slot| slot.layout.is_none()),
            "flood-0 must not be resident after the flood"
        );
    }
    // The oldest session was evicted, so its next read rescans into a
    // fresh snapshot with identical content (not the held allocation).
    let reread = session_layout(dir.path(), "flood-0").unwrap();
    assert!(
        !Arc::ptr_eq(&reread, &held_a),
        "an evicted session must be refreshed, not served a stale hold"
    );
    assert_eq!(reread.message_offsets, held_a.message_offsets);
    // The most recent session's held snapshot still reads correctly
    // (content assertion only: residency of the last entry is proven
    // deterministically on local state in the budget tests above, not
    // by racing the process-global cache here).
    let held_last = held_last.unwrap();
    assert_eq!(
        read_transcript_window_with_layout(
            dir.path(),
            &format!("flood-{}", total - 1),
            &held_last,
            0,
            None,
        )
        .unwrap()
        .messages
        .len(),
        2
    );
}

#[test]
fn stale_publish_after_eviction_does_not_regress_resident_entry() {
    // Deterministic local-state replay of the delayed-publisher race:
    // a publisher observes the slot Vacant, a fresher publisher fills
    // it, eviction tombstones it, and only then does the stale
    // publisher try to publish its older snapshot. No process-global
    // cache, no flooding reads that would keep the target MRU.
    let dir = tempdir().unwrap();
    let key = layout_key(dir.path(), "layout-regression");
    let other_key = layout_key(dir.path(), "oversize-neighbour");
    let mut state = LayoutCacheState {
        slots: HashMap::new(),
        next_token: 1,
        invalidate_epoch: 0,
        tick: 0,
        resident_bytes: 0,
    };

    // The stale publisher observed Vacant at epoch 0 and was delayed.
    let stale_vacant = PublishExpectation::Vacant { epoch: 0 };
    let stale_layout = Arc::new(sized_layout(2));

    // A fresher publisher, also from Vacant at the same epoch, fills
    // the slot first.
    let fresher = Arc::new(sized_layout(1));
    let fresher_estimate = estimated_resident_bytes(&fresher);
    assert!(
        publish_into(
            &mut state,
            &key,
            PublishExpectation::Vacant { epoch: 0 },
            &fresher,
            fresher_estimate,
        ),
        "the fresher vacant publisher fills the slot"
    );
    let fresher_token = state.slots[&key].token;
    assert!(Arc::ptr_eq(
        state.slots[&key].layout.as_ref().unwrap(),
        &fresher
    ));

    // Evict the fresher entry by admitting an oversize neighbour
    // alone (deterministic: byte-budget eviction of every other
    // resident entry, converting this slot to a tombstone).
    let oversize = Arc::new(sized_layout(LAYOUT_CACHE_MAX_ESTIMATED_BYTES / 48 + 1));
    let oversize_estimate = estimated_resident_bytes(&oversize);
    assert!(oversize_estimate > LAYOUT_CACHE_MAX_ESTIMATED_BYTES);
    assert!(
        publish_into(
            &mut state,
            &other_key,
            PublishExpectation::Vacant { epoch: 0 },
            &oversize,
            oversize_estimate,
        ),
        "the oversize neighbour is admitted alone"
    );

    // Prove absence first: the target slot holds no resident layout,
    // its charge is released, and a fresh token fences old holders.
    let tombstone = &state.slots[&key];
    assert!(
        tombstone.evicted && tombstone.layout.is_none() && tombstone.estimated_bytes == 0,
        "the evicted fresher entry is absent (tombstone, no resident layout)"
    );
    assert_ne!(
        tombstone.token, fresher_token,
        "eviction fences pre-eviction tokens"
    );
    assert_eq!(
        state.resident_bytes,
        state
            .slots
            .values()
            .map(|slot| slot.estimated_bytes)
            .sum::<usize>(),
        "the evicted charge is released from the running total"
    );

    // The delayed stale Vacant publisher must now be rejected and
    // must not refill the slot with its older snapshot.
    let resident_before = state.resident_bytes;
    assert!(
        !publish_into(
            &mut state,
            &key,
            stale_vacant,
            &stale_layout,
            estimated_resident_bytes(&stale_layout),
        ),
        "a stale Vacant publisher cannot refill an evicted slot"
    );
    assert!(
        state.slots[&key].layout.is_none(),
        "the rejected stale publish leaves the slot absent"
    );
    assert_eq!(state.resident_bytes, resident_before);

    // A pre-eviction Token holder is likewise fenced by the fresh token.
    let epoch = state.invalidate_epoch;
    assert!(
        !publish_into(
            &mut state,
            &key,
            PublishExpectation::Token {
                token: fresher_token,
                epoch,
            },
            &stale_layout,
            estimated_resident_bytes(&stale_layout),
        ),
        "a pre-eviction token cannot publish into the tombstone"
    );
    assert!(state.slots[&key].layout.is_none());

    // A fresh observer claims the tombstone by its new token and its
    // publish succeeds -- eviction fencing does not block refresh.
    let fresh_token = state.slots[&key].token;
    let refreshed = Arc::new(sized_layout(3));
    assert!(
        publish_into(
            &mut state,
            &key,
            PublishExpectation::Token {
                token: fresh_token,
                epoch,
            },
            &refreshed,
            estimated_resident_bytes(&refreshed),
        ),
        "a fresh token holder refreshes the tombstoned slot"
    );
    assert!(Arc::ptr_eq(
        state.slots[&key].layout.as_ref().unwrap(),
        &refreshed
    ));
    assert!(!state.slots[&key].evicted);
}

#[test]
fn hot_session_layout_reads_are_cheap_and_share_the_snapshot() {
    // Deterministic local-state proof of the hot path: publishing the
    // exact snapshot a slot already holds is a no-op -- recency stamp
    // only, no new charge, no token change, no eviction sweep. The
    // absurd estimate and stale expectation passed here must be
    // ignored entirely, which no timing or refresh-count threshold
    // (flaky against the process-global cache under parallel floods)
    // could prove.
    let dir = tempdir().unwrap();
    let key = layout_key(dir.path(), "layout-regression");
    let layout = Arc::new(sized_layout(4));
    let mut state = cache_state_with(&[(key.clone(), layout.clone())]);
    let charge_before = state.resident_bytes;
    let token_before = state.slots[&key].token;
    let estimated_before = state.slots[&key].estimated_bytes;
    let tick_before = state.slots[&key].last_used;
    let slots_before = state.slots.len();

    assert!(
        publish_into(
            &mut state,
            &key,
            PublishExpectation::Vacant { epoch: 999 },
            &layout,
            usize::MAX,
        ),
        "re-publishing the resident snapshot reports success as a no-op"
    );
    assert_eq!(
        state.resident_bytes, charge_before,
        "a hot no-op adds no charge"
    );
    assert_eq!(
        state.slots.len(),
        slots_before,
        "a hot no-op inserts no slot"
    );
    let slot = &state.slots[&key];
    assert_eq!(slot.token, token_before, "a hot no-op keeps the slot token");
    assert_eq!(slot.estimated_bytes, estimated_before);
    assert!(Arc::ptr_eq(slot.layout.as_ref().unwrap(), &layout));
    assert!(
        slot.last_used > tick_before,
        "a hot no-op stamps recency only (O(1), one slot)"
    );
}
