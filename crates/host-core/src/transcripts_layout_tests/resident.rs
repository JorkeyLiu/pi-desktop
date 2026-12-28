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
    let _layout_test_guard = layout_test_guard();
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
        nested_parent: false,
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
        nested_parent: false,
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
    let _layout_test_guard = layout_test_guard();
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
        nested_parent: false,
        });
        if extra_task {
            layout.file_len += 10;
            layout.task_calls.push(TaskCallIndex {
                message_index: 1,
                call_id: sized_string(4),
                delegation_id: None,
                resume: Some(sized_string(6)),
        nested_parent: false,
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
    let _layout_test_guard = layout_test_guard();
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
