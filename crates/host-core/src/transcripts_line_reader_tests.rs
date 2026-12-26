//! Focused tests for the indexed layout-line reader: buffer reuse across
//! physically adjacent rows, seek counts on sparse selections, and the
//! boundary/UTF-8/EOF handling shared with the sequential readers.

use super::*;
use serde_json::json;
use tempfile::tempdir;

fn record(id: &str, text: &str) -> MessageRecord {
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

fn compaction() -> CompactionRecord {
    CompactionRecord {
        id: "compact-1".into(),
        summary: "summary".into(),
        first_kept_message_id: Some("m1".into()),
        through_message_id: "m2".into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: Some(json!({ "input": 100, "output": 20 })),
        retained_tail: Some(json!([{ "role": "user", "content": "again", "timestamp": 1 }])),
        details: None,
        provider_id: Some("provider-1".into()),
        model_id: Some("model-1".into()),
        source: None,
        created_at: "2026-07-26T00:00:02Z".into(),
    }
}

/// Layout fixture whose rows are physically adjacent except for an
/// unknown-kind line between m3 and m4 and a compaction between m4 and
/// m5. m1 carries unicode and m2 is CRLF-terminated; a torn tail without
/// a newline ends the file past the layout's `file_len`.
fn write_adjacent_fixture(dir: &Path) -> (TranscriptLayout, u64) {
    let path = transcript_path(dir, "adj").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut content = String::new();
    content.push_str(&header_line("adj", "2026-07-26T00:00:00Z").unwrap());
    content.push('\n');
    for (id, text) in [
        ("m0", "plain zero"),
        ("m1", "héllo 🌍 ünïcodé"),
        ("m2", "crlf two"),
        ("m3", "plain three"),
    ] {
        content.push_str(&tagged("message", &record(id, text)).unwrap());
        content.push_str(if id == "m2" { "\r\n" } else { "\n" });
    }
    content.push_str("{\"type\":\"future_kind\",\"x\":1}\n");
    content.push_str(&tagged("message", &record("m4", "after unknown")).unwrap());
    content.push('\n');
    let compaction_line = tagged("compaction", &compaction()).unwrap();
    content.push_str(&compaction_line);
    content.push('\n');
    for (id, text) in [("m5", "after compaction"), ("m6", "tail six")] {
        content.push_str(&tagged("message", &record(id, text)).unwrap());
        content.push('\n');
    }
    content.push_str("{\"type\":\"message\",\"id\":\"torn\"");
    fs::write(&path, content).unwrap();
    let layout = refresh_layout(dir, "adj", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.message_count(), 7);
    assert_eq!(layout.compaction_offsets.len(), 1);
    let compaction_offset = layout.compaction_offsets[0];
    (layout, compaction_offset)
}

fn message_texts(read: &TranscriptRead) -> Vec<(String, String)> {
    read.messages
        .iter()
        .map(|message| {
            (
                message.id.clone(),
                message.blocks[0]["text"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[test]
fn layout_window_reuses_buffer_across_adjacent_rows() {
    let dir = tempdir().unwrap();
    let (layout, _) = write_adjacent_fixture(dir.path());
    read_stats::reset();
    let read = read_transcript_window_with_layout(dir.path(), "adj", &layout, 0, Some(7)).unwrap();
    let expected: Vec<(String, String)> = [
        ("m0", "plain zero"),
        ("m1", "héllo 🌍 ünïcodé"),
        ("m2", "crlf two"),
        ("m3", "plain three"),
        ("m4", "after unknown"),
        ("m5", "after compaction"),
        ("m6", "tail six"),
    ]
    .iter()
    .map(|(id, text)| (id.to_string(), text.to_string()))
    .collect();
    assert_eq!(message_texts(&read), expected);
    assert_eq!(read.compactions.len(), 1);
    assert_eq!(
        read_stats::seeks(),
        2,
        "one seek to the first row and one across the unknown-kind line \
         between m3 and m4; every other wanted row is physically adjacent"
    );
}

#[test]
fn layout_indices_match_sequential_for_arbitrary_selections() {
    let dir = tempdir().unwrap();
    let (layout, compaction_offset) = write_adjacent_fixture(dir.path());
    let sequential = read_transcript(dir.path(), "adj").unwrap();
    let oracle: Vec<Vec<String>> = sequential
        .iter()
        .map(|message| {
            vec![
                message.id.clone(),
                message.blocks[0]["text"].as_str().unwrap().to_string(),
            ]
        })
        .collect();
    let selections: Vec<Vec<usize>> = vec![
        vec![0, 1, 2, 3, 4, 5, 6],
        vec![6, 0, 1, 3, 3, 5],
        vec![0, 3, 6],
        vec![4, 4, 4],
        vec![2],
        vec![5, 4],
        vec![],
    ];
    for selection in &selections {
        let read = read_transcript_indices_with_layout(
            dir.path(),
            "adj",
            &layout,
            selection,
            &[compaction_offset],
        )
        .unwrap();
        let mut sorted = selection.clone();
        sorted.sort_unstable();
        let expected: Vec<Vec<String>> =
            sorted.iter().map(|index| oracle[*index].clone()).collect();
        let actual: Vec<Vec<String>> = read
            .messages
            .iter()
            .map(|message| {
                vec![
                    message.id.clone(),
                    message.blocks[0]["text"].as_str().unwrap().to_string(),
                ]
            })
            .collect();
        assert_eq!(actual, expected, "selection {selection:?}");
        assert_eq!(read.compactions.len(), 1, "selection {selection:?}");
    }
    // Sparse selection with physical gaps both ways: rows visited in
    // file order are m0, m1, m3, m3, compaction, m5, m6. Adjacency is
    // reused only for m0->m1 and compaction->m5->m6, i.e. 4 seeks.
    read_stats::reset();
    let _ = read_transcript_indices_with_layout(
        dir.path(),
        "adj",
        &layout,
        &[6, 0, 1, 3, 3, 5],
        &[compaction_offset],
    )
    .unwrap();
    assert_eq!(read_stats::seeks(), 4);
}

#[test]
fn layout_reader_reads_multi_fill_row_and_adjacent_successor() {
    // A row far larger than the 8 KiB buffer refills it many times; the
    // physically adjacent successor must still be served from the same
    // forward reader with exactly one seek and byte-identical lines.
    const BIG_BYTES: usize = 128 * 1024;
    let dir = tempdir().unwrap();
    let path = transcript_path(dir.path(), "big").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let big_text = format!("{}end-marker", "x".repeat(BIG_BYTES));
    let big_line = format!(
        "{}\n",
        tagged("message", &record("big", &big_text)).unwrap()
    );
    let next_line = format!(
        "{}\n",
        tagged("message", &record("next", "adjacent successor")).unwrap()
    );
    fs::write(
        &path,
        format!(
            "{}\n{big_line}{next_line}",
            header_line("big", "2026-07-26T00:00:00Z").unwrap()
        ),
    )
    .unwrap();
    let layout = refresh_layout(dir.path(), "big", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.message_count(), 2);
    assert!(
        layout.message_offsets[1] - layout.message_offsets[0] > BIG_BYTES as u64,
        "the big row spans many buffer fills"
    );

    read_stats::reset();
    let mut reader = LayoutLineReader::new(File::open(&path).unwrap());
    let mut line = String::new();
    reader
        .read_at(layout.message_offsets[0], "message", &mut line)
        .unwrap();
    assert_eq!(line.as_bytes(), big_line.as_bytes());
    reader
        .read_at(layout.message_offsets[1], "message", &mut line)
        .unwrap();
    assert_eq!(line.as_bytes(), next_line.as_bytes());
    assert_eq!(
        read_stats::seeks(),
        1,
        "adjacent successor reuses the buffer"
    );

    // The production window path agrees byte-for-byte with the sequential
    // reader on the same file, again with a single seek.
    read_stats::reset();
    let windowed =
        read_transcript_window_with_layout(dir.path(), "big", &layout, 0, Some(2)).unwrap();
    let sequential = read_transcript(dir.path(), "big").unwrap();
    let windowed_texts: Vec<String> = windowed
        .messages
        .iter()
        .map(|message| message.blocks[0]["text"].as_str().unwrap().to_string())
        .collect();
    let sequential_texts: Vec<String> = sequential
        .iter()
        .map(|message| message.blocks[0]["text"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(windowed_texts, sequential_texts);
    assert_eq!(windowed_texts[0].len(), BIG_BYTES + "end-marker".len());
    assert_eq!(read_stats::seeks(), 1);
}

#[test]
fn layout_reader_errors_reset_and_still_validate() {
    let dir = tempdir().unwrap();
    let (layout, _) = write_adjacent_fixture(dir.path());
    let path = transcript_path(dir.path(), "adj").unwrap();
    let mut reader = LayoutLineReader::new(File::open(&path).unwrap());
    let mut line = String::new();
    // Wrong expected kind at a real message offset is a boundary error,
    // and the same reader must then read that row correctly.
    let error = reader
        .read_at(layout.message_offsets[0], "compaction", &mut line)
        .unwrap_err();
    assert!(error.is::<layout::InvalidLayoutBoundary>(), "{error:?}");
    reader
        .read_at(layout.message_offsets[0], "message", &mut line)
        .unwrap();
    assert!(line.contains("\"m0\""));
    // The torn tail past `file_len` has no newline: boundary error, not
    // a partial line handed to the caller.
    let error = reader
        .read_at(layout.file_len, "message", &mut line)
        .unwrap_err();
    assert!(error.is::<layout::InvalidLayoutBoundary>(), "{error:?}");
    // EOF at the real end of file is the same boundary error.
    let file_len = fs::metadata(&path).unwrap().len();
    let error = reader.read_at(file_len, "message", &mut line).unwrap_err();
    assert!(error.is::<layout::InvalidLayoutBoundary>(), "{error:?}");
    // After those failures the reader still serves the CRLF row m2,
    // reached by a discontinuous seek.
    reader
        .read_at(layout.message_offsets[2], "message", &mut line)
        .unwrap();
    assert!(line.ends_with("\r\n"), "{line:?}");
    assert!(line.contains("\"m2\""));
}

#[test]
fn layout_reader_rejects_invalid_utf8_as_boundary() {
    let dir = tempdir().unwrap();
    let path = transcript_path(dir.path(), "badutf8").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut bytes = header_line("badutf8", "2026-07-26T00:00:00Z")
        .unwrap()
        .into_bytes();
    bytes.push(b'\n');
    let bad_offset = bytes.len() as u64;
    bytes.extend_from_slice(&[0xff, 0xfe, b'\n']);
    fs::write(&path, bytes).unwrap();
    let mut reader = LayoutLineReader::new(File::open(&path).unwrap());
    let mut line = String::new();
    let error = reader
        .read_at(bad_offset, "message", &mut line)
        .unwrap_err();
    assert!(error.is::<layout::InvalidLayoutBoundary>(), "{error:?}");
    reader.read_at(0, "session", &mut line).unwrap();
    assert!(line.contains("badutf8"));
}
