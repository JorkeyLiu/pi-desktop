#[test]
fn session_layout_hot_hit_shares_snapshot_and_append_keeps_old_reader_stable() {
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
