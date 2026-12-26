//! Isolated `#[ignore]`d measurement: one top-level tool result's size is
//! the only variable across tiers. Every tier is a fresh synthetic
//! `TestDb` session with exactly 100 top-level messages, read back through
//! the real MAIN `get_session_scoped` path at the renderer parameters
//! (limit 100, content limit 64 KiB).
//!
//! Run (release, locked):
//!
//! ```text
//! cargo test --release -p host-core --bin pi-desktop-host-core --locked -- \
//!   --ignored --nocapture history_scope_top_tool_perf_reports_work
//! ```
//!
//! Timing vocabulary: "first query" is the first `get_session_scoped` call
//! in this process (it pays any layout build and warms the OS file cache);
//! it is never a cold-disk claim. "Hot" samples follow warm-up calls.
//! No wall-clock threshold is asserted; the only assertions are counts,
//! identities, preview validity, and first-vs-hot byte equality.
//! `read_stats` values are reported, never pinned, so a future reduction
//! in message lines parsed does not fail this fixture.
//!
//! Cost attribution calls production APIs directly, on their own timers:
//! `read_transcript_indices_with_layout` for read+decode of all 100 rows,
//! and `record_to_ui_for_display` for display conversion of the tool row
//! (each repetition converts a fresh clone; the clone is made before the
//! timer starts so it is not charged to the conversion).

use super::*;
use crate::transcripts::scope::HistoryScope;
use serde_json::json;
use std::io::{Read, Seek, SeekFrom};

const TOP_TOOL_ROWS: usize = 100;
const TOP_TOOL_INDEX: usize = 49;
const SMALL_TEXT: usize = 128;
const HOT_SAMPLES: usize = 5;
const DISPLAY_MARKER_TAIL: &str =
    "[truncated for display; the full content remains in the transcript]";

fn expected_id(index: usize) -> String {
    format!("top-tool-row-{index:03}")
}

fn top_tool_record(payload_bytes: usize) -> MessageRecord {
    MessageRecord {
        id: expected_id(TOP_TOOL_INDEX),
        role: "tool".into(),
        tool_name: Some("Read".into()),
        is_error: false,
        blocks: json!([{
            "type": "tool_call",
            "callId": "top-tool-call-049",
            "name": "Read",
            "args": { "path": "src/synthetic.rs" },
            "result": { "content": "x".repeat(payload_bytes) },
            "status": "success",
            "text": "tool ok",
        }]),
        meta: None,
        created_at: ts(TOP_TOOL_INDEX),
        announce_order: Some(TOP_TOOL_INDEX as i64 + 1),
        context_anchor: None,
    }
}

/// Fresh independent synthetic database per tier; returns the database,
/// session id, transcript file length, and a pristine copy of the tool
/// record (kept outside the written records for conversion measurement).
fn seeded_top_tool_session(
    payload_bytes: usize,
) -> (crate::db::test_support::TestDb, String, u64, MessageRecord) {
    let db = crate::db::test_support::TestDb::new();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let tool_record = top_tool_record(payload_bytes);
    let mut records = Vec::with_capacity(TOP_TOOL_ROWS);
    for index in 0..TOP_TOOL_ROWS {
        if index == TOP_TOOL_INDEX {
            records.push(top_tool_record(payload_bytes));
        } else {
            records.push(text_record(
                expected_id(index),
                if index % 2 == 0 { "user" } else { "assistant" },
                format!("row {index} {}", "t".repeat(SMALL_TEXT)),
                index,
                None,
            ));
        }
    }
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        &session.id,
        &session.created_at,
        &records,
        &[],
    )
    .unwrap();
    let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let file_len = std::fs::metadata(&path).unwrap().len();
    (db, session.id, file_len, tool_record)
}

fn median_ms(samples: &mut [f64]) -> f64 {
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    samples[samples.len() / 2]
}

fn tool_message(detail: &SessionDetail) -> &UiMessage {
    detail
        .messages
        .iter()
        .find(|message| message.id == expected_id(TOP_TOOL_INDEX))
        .expect("synthetic top-level tool message")
}

/// Preview validity for the one varied row: at or under the cap the ASCII
/// payload survives intact; above it the displayed `content` is bounded by
/// the cap, ends with the display marker, and serializes far below the
/// raw payload. No exact preview length is pinned beyond the cap bound.
fn assert_preview_valid(message: &UiMessage, payload_bytes: usize) {
    let tool_result = message
        .tool_result
        .as_ref()
        .expect("tool row carries a tool_result");
    let content = tool_result["content"]
        .as_str()
        .expect("tool_result.content is the synthetic string");
    let serialized_len = serde_json::to_vec(tool_result).unwrap().len();
    if payload_bytes <= CONTENT_LIMIT {
        assert_eq!(
            content.len(),
            payload_bytes,
            "under-cap payload must survive intact"
        );
        assert!(
            content.bytes().all(|byte| byte == b'x'),
            "under-cap payload bytes are the synthetic ASCII"
        );
        assert!(
            !content.contains("truncated for display"),
            "under-cap payload has no truncation marker"
        );
    } else {
        assert!(
            content.len() <= CONTENT_LIMIT,
            "previewed content is bounded by the content limit: {} > {CONTENT_LIMIT}",
            content.len()
        );
        assert!(
            content.ends_with(DISPLAY_MARKER_TAIL),
            "previewed content ends with the display truncation marker"
        );
        assert!(
            serialized_len < payload_bytes,
            "previewed tool_result ({serialized_len} B) is below the raw payload ({payload_bytes} B)"
        );
        assert!(
            serialized_len <= CONTENT_LIMIT + 256,
            "previewed tool_result stays within cap plus JSON overhead: {serialized_len} B"
        );
    }
}

fn assert_scoped_identity(detail: &SessionDetail) {
    assert_eq!(detail.messages.len(), TOP_TOOL_ROWS, "MAIN returned rows");
    assert!(
        detail
            .messages
            .iter()
            .all(|message| message.parent_tool_call_id.is_none()),
        "every returned row is top-level"
    );
    let expected: Vec<String> = (0..TOP_TOOL_ROWS).map(expected_id).collect();
    let actual: Vec<String> = detail.messages.iter().map(|m| m.id.clone()).collect();
    assert_eq!(actual, expected, "MAIN message identities in order");
}

/// On-disk size of the tool row's JSONL line (including its newline),
/// derived from layout offsets and verified against the actual bytes.
fn tool_row_raw_bytes(
    db: &crate::db::test_support::TestDb,
    session_id: &str,
    layout: &transcripts::TranscriptLayout,
) -> (u64, u64) {
    let start = layout.message_offsets[TOP_TOOL_INDEX];
    let end = layout
        .message_offsets
        .get(TOP_TOOL_INDEX + 1)
        .copied()
        .unwrap_or(layout.file_len);
    let raw_len = end - start;
    let path = transcripts::transcript_path(db.data_dir(), session_id).unwrap();
    let mut file = std::fs::File::open(&path).unwrap();
    file.seek(SeekFrom::Start(start)).unwrap();
    let mut raw = vec![0u8; raw_len as usize];
    file.read_exact(&mut raw).unwrap();
    assert_eq!(raw.last(), Some(&b'\n'), "tool row line ends with newline");
    (raw_len, raw_len - 1)
}

fn run_top_tool_tier(label: &str, payload_bytes: usize) {
    let (db, session_id, file_bytes, tool_original) = seeded_top_tool_session(payload_bytes);
    let main_options = || scoped_options(MAIN_LIMIT);

    // First query in this tier's process view (not a cold-disk claim):
    // pays any layout build. Stats are reported, not asserted.
    transcripts::read_stats::reset();
    let started = std::time::Instant::now();
    let first_detail = get_session_scoped(&db, &session_id, main_options(), HistoryScope::Main)
        .unwrap()
        .expect("synthetic top-tool session exists");
    let first_ms = started.elapsed().as_secs_f64() * 1_000.0;
    let first_lines = transcripts::read_stats::lines_parsed();
    let first_full = transcripts::read_stats::full_parses();
    let response_json_bytes = serde_json::to_vec(&first_detail).unwrap().len();
    assert_scoped_identity(&first_detail);
    let first_tool = tool_message(&first_detail);
    assert_preview_valid(first_tool, payload_bytes);
    let tool_result_json_bytes = serde_json::to_vec(first_tool.tool_result.as_ref().unwrap())
        .unwrap()
        .len();

    // Two warm-up calls, then timed hot samples.
    for _ in 0..2 {
        let _ = get_session_scoped(&db, &session_id, main_options(), HistoryScope::Main)
            .unwrap()
            .expect("synthetic top-tool session exists");
    }
    let mut hot_samples = Vec::with_capacity(HOT_SAMPLES);
    let mut hot_detail: Option<SessionDetail> = None;
    let (mut hot_lines, mut hot_full) = (0usize, 0usize);
    for _ in 0..HOT_SAMPLES {
        transcripts::read_stats::reset();
        let started = std::time::Instant::now();
        let detail = get_session_scoped(&db, &session_id, main_options(), HistoryScope::Main)
            .unwrap()
            .expect("synthetic top-tool session exists");
        hot_samples.push(started.elapsed().as_secs_f64() * 1_000.0);
        hot_lines = transcripts::read_stats::lines_parsed();
        hot_full = transcripts::read_stats::full_parses();
        if hot_detail.is_none() {
            hot_detail = Some(detail);
        }
    }
    let hot_detail = hot_detail.expect("hot detail captured");
    let hot_median = median_ms(&mut hot_samples);
    assert_eq!(
        serde_json::to_vec(&first_detail).unwrap(),
        serde_json::to_vec(&hot_detail).unwrap(),
        "first-query and hot MAIN pages must be byte-identical"
    );

    // Layout is taken only now, after the first query, so obtaining it
    // cannot warm the first-query timing above.
    let layout = session_layout(&db, &session_id).unwrap();
    assert_eq!(
        layout.message_offsets.len(),
        TOP_TOOL_ROWS,
        "layout covers every synthetic row"
    );
    let (tool_raw_incl_newline, tool_raw_excl_newline) =
        tool_row_raw_bytes(&db, &session_id, &layout);

    // Independent read+decode of all 100 rows through the production
    // indexed reader, on its own timer.
    let indices: Vec<usize> = (0..TOP_TOOL_ROWS).collect();
    let read_once = |db: &crate::db::test_support::TestDb| {
        transcripts::read_stats::reset();
        let started = std::time::Instant::now();
        let read = transcripts::read_transcript_indices_with_layout(
            db.data_dir(),
            &session_id,
            &layout,
            &indices,
            &[],
        )
        .unwrap();
        let elapsed = started.elapsed().as_secs_f64() * 1_000.0;
        (
            elapsed,
            transcripts::read_stats::lines_parsed(),
            transcripts::read_stats::full_parses(),
            read,
        )
    };
    let (read_first_ms, _, _, first_read) = read_once(&db);
    assert_eq!(
        first_read.messages.len(),
        TOP_TOOL_ROWS,
        "independent read rows"
    );
    let decoded_ids: Vec<String> = first_read.messages.iter().map(|m| m.id.clone()).collect();
    assert_eq!(
        decoded_ids,
        (0..TOP_TOOL_ROWS).map(expected_id).collect::<Vec<_>>(),
        "independent read identities"
    );
    let decoded_content = first_read.messages[TOP_TOOL_INDEX].blocks[0]["result"]["content"]
        .as_str()
        .expect("decoded tool payload is a string");
    assert_eq!(
        decoded_content.len(),
        payload_bytes,
        "independent read decodes the full raw payload before any display cap"
    );
    assert!(
        decoded_content.bytes().all(|byte| byte == b'x'),
        "decoded payload is the synthetic ASCII"
    );
    let mut read_samples = Vec::with_capacity(HOT_SAMPLES);
    let (mut read_lines, mut read_full) = (0usize, 0usize);
    for _ in 0..HOT_SAMPLES {
        let (elapsed, lines, full, _read) = read_once(&db);
        read_samples.push(elapsed);
        read_lines = lines;
        read_full = full;
    }
    let read_median = median_ms(&mut read_samples);

    // Independent display conversion of the tool row through the
    // production converter. The fresh clone is made before each timer
    // starts, so deep-clone cost is never charged to the conversion.
    let convert_once = |original: &MessageRecord| {
        let fresh = original.clone();
        let started = std::time::Instant::now();
        let message = record_to_ui_for_display(fresh, CONTENT_LIMIT);
        let elapsed = started.elapsed().as_secs_f64() * 1_000.0;
        std::hint::black_box(&message);
        (elapsed, message)
    };
    let (convert_first_ms, first_converted) = convert_once(&tool_original);
    assert_eq!(first_converted.id, expected_id(TOP_TOOL_INDEX));
    assert_preview_valid(&first_converted, payload_bytes);
    let mut convert_samples = Vec::with_capacity(HOT_SAMPLES);
    for _ in 0..HOT_SAMPLES {
        let (elapsed, converted) = convert_once(&tool_original);
        convert_samples.push(elapsed);
        assert_preview_valid(&converted, payload_bytes);
    }
    let convert_median = median_ms(&mut convert_samples);

    println!(
        "TOP_TOOL_PERF tier={label} payload_bytes={payload_bytes} file_bytes={file_bytes} \
         tool_row_raw_bytes_incl_newline={tool_raw_incl_newline} \
         tool_row_raw_bytes_excl_newline={tool_raw_excl_newline} \
         response_json_bytes={response_json_bytes} tool_result_json_bytes={tool_result_json_bytes} \
         messages={}",
        first_detail.messages.len()
    );
    println!(
        "TOP_TOOL_PERF_TIMING tier={label} first_query_ms={first_ms:.3} \
         hot_median_ms={hot_median:.3} hot_min_ms={:.3} hot_max_ms={:.3} \
         first_lines_parsed={first_lines} first_full_parses={first_full} \
         hot_last_lines_parsed={hot_lines} hot_last_full_parses={hot_full}",
        hot_samples[0],
        hot_samples[hot_samples.len() - 1]
    );
    println!(
        "TOP_TOOL_PERF_STAGES tier={label} read_first_ms={read_first_ms:.3} \
         read_hot_median_ms={read_median:.3} read_min_ms={:.3} read_max_ms={:.3} \
         read_last_lines_parsed={read_lines} read_last_full_parses={read_full} \
         convert_first_ms={convert_first_ms:.3} convert_median_ms={convert_median:.3} \
         convert_min_ms={:.3} convert_max_ms={:.3}",
        read_samples[0],
        read_samples[read_samples.len() - 1],
        convert_samples[0],
        convert_samples[convert_samples.len() - 1]
    );
}

#[test]
#[ignore = "top-level tool-size measurement fixture: run explicitly with --release --ignored --nocapture"]
fn history_scope_top_tool_perf_reports_work() {
    println!(
        "\n== top-level tool-size fixture: rows={TOP_TOOL_ROWS} main_limit={MAIN_LIMIT} \
         content_limit={CONTENT_LIMIT} (first_query is not a cold-disk claim; no time asserts) =="
    );
    for (label, payload_bytes) in [
        ("1KiB", 1024usize),
        ("80KiB", 80 * 1024),
        ("1MiB", 1024 * 1024),
        ("8MiB", 8 * 1024 * 1024),
        ("32MiB", 32 * 1024 * 1024),
    ] {
        run_top_tool_tier(label, payload_bytes);
    }
}
