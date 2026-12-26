#[test]
fn layout_probe_reads_only_the_top_level_announce_order() {
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
