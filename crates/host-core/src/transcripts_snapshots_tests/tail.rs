/// Raw accepted-shaped snapshot line for an arbitrary key/message.
fn raw_snapshot_line(call_id: &str, delegation_id: &str, message: MessageRecord) -> String {
    crate::transcripts::tagged(
        "snapshot",
        &SnapshotLine {
            schema: SNAPSHOT_SCHEMA,
            session_id: "s1".into(),
            saved_at: CREATED_AT.into(),
            call_id: call_id.into(),
            delegation_id: delegation_id.into(),
            message,
        },
    )
    .unwrap()
}

#[test]
fn forget_removes_a_parseable_unterminated_tail_only_sidecar() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    // The whole sidecar is one unterminated, fully parseable schema-1 line
    // for the forgotten key. Mandatory forget must remove it too.
    let tail = raw_snapshot_line("call-1", "delegate-1", bulky_progress("tail-only", 8));
    fs::write(&path, tail.as_bytes()).unwrap(); // no trailing \n
    forget(dir.path(), "s1", &base).unwrap();
    assert!(
        !path.exists(),
        "excluded parseable tail-only sidecar must not survive forget"
    );
    reset_cache_for_tests();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}

#[test]
fn forget_drops_parseable_tail_beside_other_complete_lines() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let other_line = raw_snapshot_line(
        "call-2",
        "delegate-2",
        task_record(
            "m-task-2",
            "call-2",
            "delegate-2",
            "running",
            "other-complete",
            None,
        ),
    );
    let trap = raw_snapshot_line("call-1", "delegate-1", bulky_progress("trap-tail", 8));
    fs::write(&path, format!("{other_line}\n{trap}")).unwrap(); // trap unterminated
    forget(dir.path(), "s1", &base).unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(
        raw.contains("other-complete"),
        "other key line survives forget"
    );
    assert!(
        !raw.contains("trap-tail"),
        "excluded parseable tail must be dropped by forget, got: {raw:?}"
    );
    // Append another task afterwards: cold read must not resurrect call-1.
    let other_base = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "started-2",
        None,
    );
    let other_progress = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "other-progress",
        None,
    );
    assert_accept(dir.path(), &other_base, &other_progress);
    reset_cache_for_tests();
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
    assert_eq!(
        overlay_one(dir.path(), &other_base).blocks[0]["text"],
        "other-progress"
    );
}

#[test]
fn append_of_another_task_fences_a_parseable_tail_instead_of_promoting_it() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let complete = raw_snapshot_line("call-1", "delegate-1", bulky_progress("complete-newest", 8));
    let trap = raw_snapshot_line("call-1", "delegate-1", bulky_progress("trap-tail", 8));
    fs::write(&path, format!("{complete}\n{trap}")).unwrap(); // trap unterminated
                                                              // Appending a DIFFERENT task must not terminate-and-promote the tail
                                                              // over the newest complete line for call-1.
    let other_base = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "started-2",
        None,
    );
    let other_progress = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "other-progress",
        None,
    );
    assert_accept(dir.path(), &other_base, &other_progress);
    let raw = fs::read_to_string(&path).unwrap();
    assert!(
        raw.contains(&format!("{trap}{TORN_TAIL_FENCE}")),
        "tail raw bytes preserved with fence suffix, got tail of: {:?}",
        &raw[raw.len().saturating_sub(200)..]
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "complete-newest",
        "fenced tail must not supersede the newest complete line"
    );
    assert_eq!(
        overlay_one(dir.path(), &other_base).blocks[0]["text"],
        "other-progress"
    );
}

#[test]
fn reader_skips_invalid_utf8_lines_and_torn_multibyte_tail() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let before = raw_snapshot_line("call-1", "delegate-1", bulky_progress("before-invalid", 8));
    let after = raw_snapshot_line("call-1", "delegate-1", bulky_progress("after-invalid", 8));
    let mut bytes = format!("{before}\n").into_bytes();
    bytes.extend_from_slice(&[0xff, 0xfe, 0x80, b'\n']); // invalid UTF-8 complete line
    bytes.extend_from_slice(format!("{after}\n").as_bytes());
    bytes.extend_from_slice(&[0xe2, 0x82]); // torn multibyte tail, no newline
    fs::write(&path, &bytes).unwrap();
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalid"
    );
    // Second read must not error forever on the invalid line.
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalid"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalid"
    );
}

#[test]
fn rewrite_create_failure_preserves_original_and_foreign_tmp() {
    let dir = tempdir().unwrap();
    let _base = base_task(dir.path());
    seed_raw_bulky(dir.path(), "s1", "tf", 4, 8);
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let before = fs::read(&path).unwrap();
    // A directory squatting on the temp path: creating the rewrite temp
    // fails, and that foreign occupant is not ours to delete.
    let tmp = path.with_extension("snapshots.tmp");
    fs::create_dir(&tmp).unwrap();
    let sentinel = tmp.join("sentinel");
    fs::write(&sentinel, "keep me").unwrap();
    let retain = HashSet::from([index_key("call-1", "delegate-1")]);
    assert!(
        prune_after_rewrite(dir.path(), "s1", &retain).is_err(),
        "temp creation failure must be an explicit error"
    );
    assert_eq!(
        fs::read(&path).unwrap(),
        before,
        "original untouched on failure"
    );
    assert_eq!(
        fs::read_to_string(&sentinel).unwrap(),
        "keep me",
        "foreign tmp occupant must survive a failed create"
    );
}

#[test]
fn append_fences_an_oversized_parseable_tail_at_any_size() {
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let complete = raw_snapshot_line("call-1", "delegate-1", bulky_progress("complete-newest", 8));
    // One parseable schema-1 tail line just past the 32 MiB scan ceiling.
    // The ceiling bounds fold tracking only; tail classification happens
    // in the reader scan that already buffers this line, so the append
    // fences it exactly like a small tail — never a bare termination that
    // would promote it over `complete-newest`.
    let oversized_tail = raw_snapshot_line(
        "call-1",
        "delegate-1",
        bulky_progress(
            "oversized-tail",
            COMPACT_MAX_SCAN_BYTES as usize + 64 * 1024,
        ),
    );
    assert!(
        oversized_tail.len() as u64 > COMPACT_MAX_SCAN_BYTES,
        "seed tail must exceed the scan ceiling: {}",
        oversized_tail.len()
    );
    fs::write(&path, format!("{complete}\n{oversized_tail}")).unwrap(); // tail unterminated
    let other_base = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "started-2",
        None,
    );
    let other_progress = task_record(
        "m-task-2",
        "call-2",
        "delegate-2",
        "running",
        "other-progress",
        None,
    );
    assert_accept(dir.path(), &other_base, &other_progress);
    let raw = fs::read(&path).unwrap();
    assert!(
        raw.windows(TORN_TAIL_FENCE.len())
            .any(|w| w == TORN_TAIL_FENCE.as_bytes()),
        "oversized parseable tail must be fenced, not promoted"
    );
    // The tail text occurs twice in its own line (result and block text);
    // both occurrences preserved means the bytes were fenced in place,
    // not truncated or duplicated.
    assert!(
        raw.windows(b"oversized-tail".len())
            .filter(|w| *w == b"oversized-tail")
            .count()
            == 2,
        "oversized tail bytes preserved (fenced in place)"
    );
    reset_cache_for_tests();
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "complete-newest",
        "oversized tail must not supersede the newest complete line"
    );
    assert_eq!(
        overlay_one(dir.path(), &other_base).blocks[0]["text"],
        "other-progress"
    );
}

#[test]
fn append_snapshot_line_creates_missing_file_and_appends_to_existing() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("nested").join("s1.snapshots.jsonl");
    // Missing file (and missing parent): the open creates both, and the
    // opened file's length is 0, so this is the plain single-line append.
    append_snapshot_line(&path, false, 0, "first".into()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\n");
    // Existing complete file: appended after the last complete line.
    append_snapshot_line(&path, false, 6, "second".into()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\n");
    // Unterminated tail, unfenced: plain termination ahead of the record.
    fs::write(&path, "first\ntorn").unwrap();
    append_snapshot_line(&path, false, 6, "second".into()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\ntorn\nsecond\n");
}

#[test]
fn append_snapshot_line_io_failure_is_an_explicit_error() {
    let dir = tempdir().unwrap();
    // A directory squatting on the sidecar path: the open fails, and the
    // error propagates instead of being masked as an empty sidecar.
    let path = dir.path().join("s1.snapshots.jsonl");
    fs::create_dir(&path).unwrap();
    assert!(
        append_snapshot_line(&path, false, 0, "line".into()).is_err(),
        "append to a non-file path must fail explicitly"
    );
}
