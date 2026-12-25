//! Measurement and contract tests for `session.fork`.
//!
//! The measurement fixture is isolated and explicit:
//!
//! ```text
//! cargo test -p host-core --bin pi-desktop-host-core -- \
//!   --ignored --nocapture fork_performance_fixture_reports_work
//! ```
//!
//! It reports the wall-clock stage time beside the deterministic counters a
//! fork performs: whole-file transcript parses, indexed rows written, and the
//! number and serialized size of messages the call hands back. The counters
//! carry the before/after claim because a shared machine makes millisecond
//! thresholds meaningless.

use super::*;

/// A short conversation: the response bound is a no-op there.
const SHORT_ROWS: usize = 8;
/// A long conversation: duplicate whole-file reads and an unbounded response
/// both become visible here.
const LONG_ROWS: usize = 4_000;
/// Text per row. `LONG_ROWS` of it makes a multi-megabyte transcript.
const ROW_TEXT: usize = 2_048;

fn fixture_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-fork-perf-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn message(id: &str, role: &str, content: &str, ts: &str) -> UiMessage {
    UiMessage {
        id: id.into(),
        role: role.into(),
        content: content.into(),
        command: None,
        skill_mentions: None,
        attachments: None,
        voice_origin: None,
        steering: None,
        created_at: ts.into(),
        thinking: None,
        thinking_signature: None,
        thinking_redacted: None,
        status: None,
        response_finality: None,
        model_id: None,
        provider_id: None,
        usage: None,
        response_duration_ms: None,
        model_stream_duration_ms: None,
        response_output_tokens: None,
        throughput: None,
        error: None,
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
        tool_name: None,
        tool_call_id: None,
        provider_tool_call_id: None,
        tool_status: None,
        tool_args: None,
        tool_result: None,
        tool_completed_at: None,
        tool_duration_ms: None,
        is_error: None,
        parent_tool_call_id: None,
        nested_parent_tool_call_id: None,
        agent_name: None,
        hosted_search: None,
        model_system: None,
        session_message: None,
        announce_order: None,
        context_anchor: None,
        canonical_coord: None,
        canonical_position: None,
        child_payload_summary: None,
    }
}

/// A deterministic conversation: prompts, answers, and a tool row per pair,
/// all carrying realistic payload size.
fn conversation(namespace: &str, rows: usize) -> Vec<UiMessage> {
    let body = "x".repeat(ROW_TEXT);
    (0..rows)
        .map(|index| {
            let id = format!("{namespace}-m{index:05}");
            let ts = format!("2025-05-01T00:00:00.{:03}Z", index % 1000);
            let role = match index % 4 {
                0 => "user",
                1 => "assistant",
                _ => "tool",
            };
            let mut row = message(&id, role, &format!("row {index} {body}"), &ts);
            if role == "tool" {
                row.tool_name = Some("read".into());
                row.tool_call_id = Some(format!("call{index:05}"));
                row.tool_result = Some(serde_json::json!({ "content": body }));
            }
            row
        })
        .collect()
}

fn seeded_session(db: &Database, rows: usize) -> (SessionSummary, Vec<UiMessage>) {
    let session = create_session(db, None, None, None, None, None).unwrap();
    let messages = conversation(&session.id, rows);
    replace_messages(db, &session.id, &messages).unwrap();
    (session, messages)
}

struct ForkWork {
    elapsed_ms: f64,
    full_parses: usize,
    stored_messages: usize,
    returned_messages: usize,
    returned_bytes: usize,
    message_start: Option<i64>,
    has_more_before: Option<bool>,
}

/// Run one fork on a fresh child of the same source and report its work.
fn measure_fork(db: &Database, source_id: &str, window: ForkResponseWindow) -> ForkWork {
    transcripts::read_stats::reset();
    let started = std::time::Instant::now();
    let result = fork_session_through_with_window(db, source_id, None, None, window).unwrap();
    let elapsed_ms = started.elapsed().as_secs_f64() * 1_000.0;
    // The fork call's own work. The durability check below reads the child
    // again, so it is taken after this point rather than inside the count.
    let full_parses = transcripts::read_stats::full_parses();
    let ForkSessionResult::Created(session) = result else {
        panic!("a completed source must fork");
    };
    // The child is durable regardless of what the response carries.
    let stored = get_session(db, &session.summary.id).unwrap().unwrap();
    ForkWork {
        elapsed_ms,
        full_parses,
        stored_messages: stored.messages.len(),
        returned_messages: session.messages.len(),
        returned_bytes: serde_json::to_vec(&session.messages).unwrap().len(),
        message_start: session.message_start,
        has_more_before: session.has_more_before,
    }
}

#[test]
#[ignore = "measurement fixture: run explicitly with --ignored --nocapture"]
fn fork_performance_fixture_reports_work() {
    for rows in [SHORT_ROWS, LONG_ROWS] {
        println!("\n== fork fixture: {rows} rows ==");
        let db = fixture_db();
        let (source, _messages) = seeded_session(&db, rows);

        let full = measure_fork(&db, &source.id, ForkResponseWindow::default());
        println!(
            "fork (legacy full response)                   {:>9.2} ms   full_transcript_parses={} stored_messages={} returned_messages={} returned_bytes={}",
            full.elapsed_ms,
            full.full_parses,
            full.stored_messages,
            full.returned_messages,
            full.returned_bytes,
        );

        let bounded = measure_fork(
            &db,
            &source.id,
            ForkResponseWindow {
                message_limit: Some(100),
                content_limit: Some(64 * 1024),
            },
        );
        println!(
            "fork (bounded initial page)                   {:>9.2} ms   full_transcript_parses={} stored_messages={} returned_messages={} returned_bytes={} message_start={:?} has_more_before={:?}",
            bounded.elapsed_ms,
            bounded.full_parses,
            bounded.stored_messages,
            bounded.returned_messages,
            bounded.returned_bytes,
            bounded.message_start,
            bounded.has_more_before,
        );
    }
}

/// The child is the source prefix, not a page of it: a bounded response must
/// publish the whole branch and leave the newest page as the only thing it
/// withholds from the caller.
#[test]
fn a_bounded_fork_response_still_stores_the_whole_branch() {
    let db = fixture_db();
    let (source, messages) = seeded_session(&db, LONG_ROWS);

    let ForkSessionResult::Created(bounded) = fork_session_through_with_window(
        &db,
        &source.id,
        None,
        None,
        ForkResponseWindow {
            message_limit: Some(100),
            content_limit: Some(64 * 1024),
        },
    )
    .unwrap() else {
        panic!("a completed source must fork");
    };

    assert_eq!(bounded.messages.len(), 100, "the response is one page");
    assert_eq!(bounded.message_start, Some((LONG_ROWS - 100) as i64));
    assert_eq!(bounded.message_end, Some(LONG_ROWS as i64));
    assert_eq!(bounded.has_more_before, Some(true));
    assert_eq!(bounded.has_more_after, Some(false));

    // The stored child holds every row, in order, and the returned tail is
    // literally the last page of that same transcript.
    let stored = get_session(&db, &bounded.summary.id).unwrap().unwrap();
    assert_eq!(
        stored.messages.len(),
        LONG_ROWS,
        "history was not truncated"
    );
    assert_eq!(stored.summary.message_count, LONG_ROWS as i64);
    let first_returned = stored.messages.len() - bounded.messages.len();
    assert_eq!(
        serde_json::to_value(&bounded.messages).unwrap(),
        serde_json::to_value(&stored.messages[first_returned..]).unwrap()
    );
    assert!(!stored.messages.is_empty());
    assert_ne!(
        stored.messages[0].id, messages[0].id,
        "the child's ids are its own"
    );
}

/// The page the fork hands back is pageable: the cursor it reports is a real
/// `session.get` window over the child, so older rows are reachable through
/// the same request shape the renderer already uses.
#[test]
fn a_bounded_fork_page_resumes_through_the_ordinary_session_window() {
    let db = fixture_db();
    let (source, _messages) = seeded_session(&db, LONG_ROWS);
    let ForkSessionResult::Created(bounded) = fork_session_through_with_window(
        &db,
        &source.id,
        None,
        None,
        ForkResponseWindow {
            message_limit: Some(100),
            content_limit: None,
        },
    )
    .unwrap() else {
        panic!("a completed source must fork");
    };

    // One older page, requested exactly the way the renderer asks for it.
    let older = get_session_with_options(
        &db,
        &bounded.summary.id,
        SessionReadOptions {
            message_before: bounded.message_start,
            message_limit: Some(100),
            ..SessionReadOptions::default()
        },
    )
    .unwrap()
    .expect("the forked child exists");
    assert_eq!(older.messages.len(), 100);
    assert_eq!(older.message_start, Some((LONG_ROWS - 200) as i64));
    assert_eq!(older.has_more_before, Some(true));

    // The two pages are adjacent and disjoint.
    let tail_first = bounded.messages.first().unwrap();
    let older_last = older.messages.last().unwrap();
    assert_eq!(older.message_end, bounded.message_start);
    assert!(!bounded
        .messages
        .iter()
        .any(|message| message.id == older_last.id));
    assert!(older
        .messages
        .iter()
        .all(|message| message.id != tail_first.id));

    // The head of the child is reachable by continuing the same cursor.
    let mut start = older.message_start;
    let mut oldest: Option<UiMessage> = None;
    while let Some(cursor) = start.filter(|cursor| *cursor > 0) {
        let page = get_session_with_options(
            &db,
            &bounded.summary.id,
            SessionReadOptions {
                message_before: Some(cursor),
                message_limit: Some(100),
                ..SessionReadOptions::default()
            },
        )
        .unwrap()
        .expect("the forked child exists");
        assert!(!page.messages.is_empty());
        oldest = page.messages.first().cloned();
        start = page.message_start;
    }
    let stored = get_session(&db, &bounded.summary.id).unwrap().unwrap();
    assert_eq!(
        oldest.map(|message| message.id),
        stored.messages.first().map(|message| message.id.clone()),
        "paging reaches the child's first row"
    );
}

/// A message-scoped fork answers the page that ends at its anchor, and the
/// rows after it stay out of the child entirely.
#[test]
fn a_bounded_message_fork_stays_within_the_anchor_prefix() {
    let db = fixture_db();
    let (source, messages) = seeded_session(&db, LONG_ROWS);
    let anchor = messages[500].id.clone();
    let ForkSessionResult::Created(child) = fork_session_through_with_window(
        &db,
        &source.id,
        None,
        Some(&anchor),
        ForkResponseWindow {
            message_limit: Some(100),
            content_limit: None,
        },
    )
    .unwrap() else {
        panic!("a completed anchor must fork");
    };

    let stored = get_session(&db, &child.summary.id).unwrap().unwrap();
    assert_eq!(stored.messages.len(), 501, "the anchor prefix is the child");
    assert_eq!(child.messages.len(), 100);
    assert_eq!(child.message_start, Some(401));
    assert_eq!(child.message_end, Some(501));
    let stored_last = stored.messages.last().unwrap();
    let returned_last = child.messages.last().unwrap();
    assert_eq!(
        returned_last.id, stored_last.id,
        "the page ends at the anchor"
    );
    assert_eq!(returned_last.role, "user");
}

/// A fork keeps only the pasted files its transcript refers to, including a
/// canonical alias of a real file, and rewrites every reference to the child.
#[test]
fn a_fork_copies_only_referenced_pasted_files_and_rewrites_their_paths() {
    let root = tempfile::tempdir().unwrap();
    // An ancestor symlink forces a canonical path distinct from the path the
    // renderer stores, exercising the second spelling of the same input.
    #[cfg(unix)]
    let data_dir = {
        let link = root.path().join("data-link");
        std::os::unix::fs::symlink(root.path(), &link).unwrap();
        link
    };
    #[cfg(not(unix))]
    let data_dir = root.path().to_path_buf();
    let db = Database::open(&data_dir.join("test.sqlite")).unwrap();

    let source = create_session(&db, None, None, None, None, None).unwrap();
    let source_pasted = crate::scratch::session_dir(db.data_dir(), &source.id)
        .unwrap()
        .join("pasted");
    std::fs::create_dir_all(&source_pasted).unwrap();
    let kept = source_pasted.join("kept.txt");
    let skipped = source_pasted.join("skipped.txt");
    let aliased = source_pasted.join("aliased.txt");
    std::fs::write(&kept, "kept").unwrap();
    std::fs::write(&skipped, "skipped").unwrap();
    std::fs::write(&aliased, "aliased").unwrap();
    let canonical = aliased.canonicalize().unwrap();

    let mut prompt = message(
        "pasted-prompt",
        "user",
        &format!(
            "read @\"{}\" and @\"{}\"",
            kept.display(),
            canonical.display()
        ),
        "2025-05-01T00:00:00.000Z",
    );
    prompt.attachments = Some(vec![
        MessageAttachment {
            kind: "file".into(),
            name: "kept.txt".into(),
            reference: kept.to_string_lossy().into_owned(),
            mime_type: None,
            size: None,
            text: None,
            inline_path: None,
        },
        MessageAttachment {
            kind: "file".into(),
            name: "aliased.txt".into(),
            reference: canonical.to_string_lossy().into_owned(),
            mime_type: None,
            size: None,
            text: None,
            inline_path: None,
        },
    ]);
    replace_messages(&db, &source.id, &[prompt]).unwrap();

    let ForkSessionResult::Created(child) =
        fork_session_through(&db, &source.id, None, None).unwrap()
    else {
        panic!("a completed source must fork")
    };

    let child_pasted = crate::scratch::session_dir(db.data_dir(), &child.summary.id)
        .unwrap()
        .join("pasted");
    assert_eq!(
        std::fs::read_to_string(child_pasted.join("kept.txt")).unwrap(),
        "kept"
    );
    assert_eq!(
        std::fs::read_to_string(child_pasted.join("aliased.txt")).unwrap(),
        "aliased"
    );
    assert!(!child_pasted.join("skipped.txt").exists());

    let stored = get_session(&db, &child.summary.id).unwrap().unwrap();
    let kept_target = child_pasted.join("kept.txt").to_string_lossy().into_owned();
    let aliased_target = child_pasted
        .join("aliased.txt")
        .to_string_lossy()
        .into_owned();
    let attachments = stored.messages[0].attachments.as_ref().unwrap();
    assert_eq!(attachments[0].reference, kept_target);
    assert_eq!(attachments[1].reference, aliased_target);
    assert!(stored.messages[0].content.contains(&kept_target));
    assert!(stored.messages[0].content.contains(&aliased_target));
    assert!(!stored.messages[0]
        .content
        .contains(&canonical.to_string_lossy().into_owned()));
}

/// The fork's own read is a single whole-file pass, not one per consumer.
#[test]
fn a_fork_reads_the_source_transcript_once() {
    let db = fixture_db();
    let (source, _messages) = seeded_session(&db, LONG_ROWS);
    transcripts::read_stats::reset();
    fork_session_through(&db, &source.id, None, None).unwrap();
    assert_eq!(
        transcripts::read_stats::full_parses(),
        1,
        "the fork parsed the source transcript more than once"
    );
}
