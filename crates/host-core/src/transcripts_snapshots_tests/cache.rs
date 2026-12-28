fn seed_session_snapshot(
    dir: &Path,
    session: &str,
    id: &str,
    call_id: &str,
    delegation_id: &str,
    text: &str,
    pad: usize,
) -> MessageRecord {
    let base = task_record(id, call_id, delegation_id, "running", "started", None);
    append_message(dir, session, CREATED_AT, &base).unwrap();
    let progress = task_record(
        id,
        call_id,
        delegation_id,
        "running",
        text,
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(pad) })),
    );
    accept(dir, session, &base, &progress, CREATED_AT).unwrap();
    base
}

fn overlay_session(dir: &Path, session: &str, base: &MessageRecord) -> MessageRecord {
    let mut copy = base.clone();
    overlay(dir, session, std::slice::from_mut(&mut copy)).unwrap();
    copy
}

#[test]
fn cache_pressure_evicts_lru_sessions_and_reloads_them_from_disk() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    // Forty sessions at ~2 MiB of charged overlay each: slots stay
    // under the cap, bytes cannot — eviction must be by bytes (LRU).
    let mut bases = Vec::new();
    for index in 0..40 {
        let session = format!("press-{index}");
        let base = seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-press-{index}"),
            &format!("call-press-{index}"),
            &format!("delegate-press-{index}"),
            &format!("press-{index}-live"),
            2 * 1024 * 1024,
        );
        bases.push(base);
    }
    assert!(
        snapshot_cache_resident_bytes() <= SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
        "resident charge must return under budget after publishes, got {}",
        snapshot_cache_resident_bytes()
    );
    assert!(
        snapshot_cache_entry_count() <= SNAPSHOT_CACHE_MAX_ENTRIES,
        "slot budget holds"
    );
    assert!(
        !snapshot_cache_contains(dir.path(), "press-0"),
        "the least-recently-used early session must have been evicted under byte pressure"
    );
    // Eviction dropped only the derived copy: the sidecar still holds
    // the snapshot, and reading the evicted session reloads it.
    let reloaded = overlay_session(dir.path(), "press-0", &bases[0]);
    assert_eq!(reloaded.blocks[0]["text"], "press-0-live");
    assert!(
        snapshot_cache_contains(dir.path(), "press-0"),
        "re-read re-admits the evicted session from disk"
    );
    assert!(
        snapshot_cache_resident_bytes() <= SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
        "budget holds after reload too (press-0 is not oversize alone)"
    );
}

#[test]
fn cache_charge_is_incremental_on_append_and_stable_on_read() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = seed_session_snapshot(
        dir.path(),
        "charge-1",
        "m-charge",
        "call-charge",
        "delegate-charge",
        "charge-small",
        1024,
    );
    let charge_of = |dir: &Path| {
        with_cache(dir, "charge-1", |cache| {
            (cache.estimated_bytes, cache.by_key.len())
        })
        .unwrap()
    };
    let (small_charge, keys) = charge_of(dir.path());
    assert_eq!(keys, 1);
    assert!(
        small_charge > 1024,
        "charge accounts the owned message bodies, got {small_charge}"
    );
    // A pure read (cache hit) must not re-charge or re-scan.
    let scans_before = snapshot_cache_full_scans_for_tests(dir.path(), "charge-1");
    assert_eq!(
        overlay_session(dir.path(), "charge-1", &base).blocks[0]["text"],
        "charge-small"
    );
    let (after_read_charge, _) = charge_of(dir.path());
    assert_eq!(after_read_charge, small_charge, "reads do not re-charge");
    // Replacing the one key with a bulky snapshot moves the charge by
    // roughly the new body — via the appended line only, no full scan.
    let bulky = task_record(
        "m-charge",
        "call-charge",
        "delegate-charge",
        "running",
        "charge-bulky",
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(1024 * 1024) })),
    );
    accept(dir.path(), "charge-1", &base, &bulky, CREATED_AT).unwrap();
    let (bulky_charge, _) = charge_of(dir.path());
    assert!(
        bulky_charge > small_charge + 512 * 1024,
        "replacement charge tracks the new owned body: {small_charge} -> {bulky_charge}"
    );
    assert_eq!(
        snapshot_cache_full_scans_for_tests(dir.path(), "charge-1"),
        scans_before,
        "append/read of a resident entry never re-parses the whole sidecar"
    );
}

#[test]
fn oversized_single_session_stays_resident_without_rescanning() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    // One session, ~280 distinct keys at ~256 KiB each: its own
    // estimated charge exceeds the whole byte budget. Seeding goes
    // through the real append path (base row + accept per key).
    let mut first_base = None;
    for index in 0..280 {
        let base = seed_session_snapshot(
            dir.path(),
            "oversize-1",
            &format!("m-over-{index}"),
            &format!("call-over-{index}"),
            &format!("delegate-over-{index}"),
            &format!("over-{index}-live"),
            256 * 1024,
        );
        if index == 0 {
            first_base = Some(base);
        }
    }
    let first_base = first_base.unwrap();
    let (estimated, keys) = with_cache(dir.path(), "oversize-1", |cache| {
        (cache.estimated_bytes, cache.by_key.len())
    })
    .unwrap();
    assert_eq!(keys, 280);
    assert!(
        estimated > SNAPSHOT_CACHE_MAX_ESTIMATED_BYTES,
        "seeded entry alone exceeds the byte budget: {estimated}"
    );
    assert!(
        snapshot_cache_contains(dir.path(), "oversize-1"),
        "the oversize entry is admitted alone instead of never cached"
    );
    assert_eq!(
        snapshot_cache_entry_count(),
        1,
        "isolated store holds the oversize session alone"
    );
    // Further appends/reads of the hot oversize session are tail-only:
    // no whole-file reparse, and the newest snapshot still resolves.
    let scans_before = snapshot_cache_full_scans_for_tests(dir.path(), "oversize-1");
    let progress = task_record(
        "m-over-0",
        "call-over-0",
        "delegate-over-0",
        "running",
        "over-0-newer",
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(256 * 1024) })),
    );
    accept(dir.path(), "oversize-1", &first_base, &progress, CREATED_AT).unwrap();
    assert_eq!(
        overlay_session(dir.path(), "oversize-1", &first_base).blocks[0]["text"],
        "over-0-newer"
    );
    assert_eq!(
        snapshot_cache_full_scans_for_tests(dir.path(), "oversize-1"),
        scans_before,
        "hot oversize session must not be re-parsed from offset 0 per append/read"
    );
}

#[test]
fn fold_retry_floor_survives_overlay_eviction_and_reload() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let _hooks = install_fold_hooks(FoldHooksForTests {
        fail_for: Some((dir.path().to_path_buf(), "s1".into())),
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: None,
    });
    seed_bulky_superseded(dir.path(), &base, 48, 256 * 1024);
    drain_maintenance_for_tests();
    let floor_before = fold_retry_floor_for_tests(dir.path(), "s1")
        .expect("failed folds must record a decoupled retry floor");
    assert!(
        snapshot_cache_contains(dir.path(), "s1"),
        "seeded session resident before pressure"
    );
    // Slot pressure from 130 tiny real sessions: the overlay entry
    // (LRU) is evicted; the retry registry must not be.
    for index in 0..130 {
        let session = format!("tiny-{index}");
        seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-tiny-{index}"),
            &format!("call-tiny-{index}"),
            &format!("delegate-tiny-{index}"),
            "tiny-live",
            8,
        );
    }
    assert!(
        !snapshot_cache_contains(dir.path(), "s1"),
        "s1 overlay entry evicted under slot pressure"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(floor_before),
        "eviction must not erase the fold backoff floor"
    );
    // Reload from disk: obsolete accounting is re-derived, and the
    // loaded floor is the pre-eviction one.
    assert!(
        overlay_one(dir.path(), &base).blocks[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("turn-47-"),
        "newest seeded snapshot resolves after reload"
    );
    let (loaded_floor, obsolete) = with_cache(dir.path(), "s1", |cache| {
        (cache.next_fold_obsolete, cache.obsolete_bytes_total)
    })
    .unwrap();
    assert_eq!(
        loaded_floor, floor_before,
        "reloaded entry re-attaches the surviving floor"
    );
    assert!(
        obsolete >= 8 * 1024 * 1024,
        "obsolete re-derived on reload: {obsolete}"
    );
    // Staging still fails. One more append below the floor must not
    // retry the fold: a retry would fail and raise the floor; no retry
    // leaves it byte-identical and the line count grows by exactly one.
    let lines_before = snapshot_line_count(dir.path(), "s1");
    let progress = bulky_progress("post-eviction-1", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    drain_maintenance_for_tests();
    assert_eq!(snapshot_line_count(dir.path(), "s1"), lines_before + 1);
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(floor_before),
        "no fold retry below the surviving floor after reload"
    );
    // Let staging succeed again and grow obsolete past the floor: the
    // fold does retry, converges, and clears the registry entry.
    drop(_hooks);
    let mut converged = false;
    for turn in 0..40 {
        let progress = bulky_progress(&format!("post-eviction-retry-{turn}"), 256 * 1024);
        assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
        drain_maintenance_for_tests();
        if snapshot_line_count(dir.path(), "s1") <= 10 {
            converged = true;
            break;
        }
    }
    assert!(
        converged,
        "fold must retry and converge once past the surviving floor"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        None,
        "successful fold clears the retry registry entry"
    );
}

#[test]
fn fold_retry_recorded_for_captured_identity_after_eviction_between_plan_and_failure() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let _hooks = install_fold_hooks(FoldHooksForTests {
        fail_for: Some((dir.path().to_path_buf(), "s1".into())),
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: None,
    });
    seed_bulky_superseded(dir.path(), &base, 48, 256 * 1024);
    drain_maintenance_for_tests();
    // Start clean: invalidation drops the seeding-era entry and
    // floor, but the sidecar (and its obsolete accounting) remains.
    clear_cache(dir.path(), "s1");
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);
    // Capture a fold plan exactly as `maybe_fold_after_append` does:
    // ranges, the file identity at plan time, and the obsolete total.
    let plan = with_cache(dir.path(), "s1", fold_plan)
        .unwrap()
        .expect("seeded obsolete bytes must plan a fold");
    let obsolete = plan.obsolete;
    assert!(obsolete >= COMPACT_MIN_OBSOLETE_BYTES);
    // Evict s1's overlay slot *after* the plan clone and *before* the
    // fold runs: slot pressure from 130 tiny real sessions (their
    // publishes also take the cache mutex, sequentially here — no
    // file lock is held across this step, mirroring a reader thread
    // whose `with_cache` publish evicts s1 while a fold is in flight
    // under the shared write guard in another thread).
    for index in 0..130 {
        let session = format!("tiny-plan-{index}");
        seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-tiny-plan-{index}"),
            &format!("call-tiny-plan-{index}"),
            &format!("delegate-tiny-plan-{index}"),
            "tiny-live",
            8,
        );
    }
    assert!(
        !snapshot_cache_contains(dir.path(), "s1"),
        "s1 slot evicted between plan clone and fold failure"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        None,
        "no floor recorded yet at eviction time"
    );
    // The fold now fails (injected stage failure). With no resident
    // entry to update, the failure path must still record the floor
    // in the decoupled registry, for the identity captured at plan
    // time — taking only the cache mutex, so the write guard held by
    // the production caller cannot deadlock against it.
    let outcome = fold_now_for_tests(dir.path(), "s1");
    assert!(outcome.is_err(), "fold with injected stage failure must fail");
    let expected_floor = obsolete.saturating_add(COMPACT_RETRY_INCREMENT_BYTES);
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(expected_floor),
        "floor recorded for the captured identity despite the absent slot"
    );
    // Through the next real append: the reload must attach that floor
    // (identity match) and not retry the fold below it — a wrong or
    // unstable identity would drop the floor on load, retry, fail,
    // and raise it.
    let lines_before = snapshot_line_count(dir.path(), "s1");
    let progress = bulky_progress("after-plan-eviction", 256 * 1024);
    assert_accept(dir.path(), &overlay_one(dir.path(), &base), &progress);
    drain_maintenance_for_tests();
    assert_eq!(
        snapshot_line_count(dir.path(), "s1"),
        lines_before + 1,
        "no fold retry on the next append after reload"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(expected_floor),
        "floor unchanged through reload+append: identity matched, no retry"
    );
}

#[test]
fn sidecar_invalidation_clears_the_decoupled_retry_floor() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let path = snapshot_path(dir.path(), "s1").unwrap();
    let hooks = install_fold_hooks(FoldHooksForTests {
        fail_for: Some((dir.path().to_path_buf(), "s1".into())),
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: None,
    });
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    drain_maintenance_for_tests();
    assert!(
        fold_retry_floor_for_tests(dir.path(), "s1").is_some(),
        "failed folds recorded a floor"
    );
    // forget drops the entry (and the whole sidecar): file-changed
    // invalidation, unlike capacity eviction, clears the floor too.
    forget(dir.path(), "s1", &base).unwrap();
    assert!(!path.exists(), "forget discarded the sidecar");
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);
    assert!(!snapshot_cache_contains(dir.path(), "s1"));
    // A fresh snapshot for the same session starts with no stale
    // backoff gating it, and overlays normally.
    let progress = bulky_progress("after-invalidation", 256 * 1024);
    assert_accept(dir.path(), &base, &progress);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "after-invalidation"
    );
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);

    // Re-record a floor, then discard (session deletion): also cleared.
    // (Releasing the previous install-drop and re-installing simulates
    // a later process/run still failing folds.)
    drop(hooks);
    drain_maintenance_for_tests();
    let _hooks2 = install_fold_hooks(FoldHooksForTests {
        fail_for: Some((dir.path().to_path_buf(), "s1".into())),
        after_stage_for: None,
        after_stage: None,
        panic_fold_for: None,
    });
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    drain_maintenance_for_tests();
    assert!(fold_retry_floor_for_tests(dir.path(), "s1").is_some());
    discard(dir.path(), "s1").unwrap();
    assert_eq!(fold_retry_floor_for_tests(dir.path(), "s1"), None);
    assert!(!snapshot_cache_contains(dir.path(), "s1"));
    assert!(!path.exists());
    // Isolated store: discarding the only session releases everything.
    assert_eq!(snapshot_cache_entry_count(), 0);
    assert_eq!(snapshot_cache_resident_bytes(), 0);
}

#[test]
fn cache_eviction_is_lru_not_fifo_touch_protects_the_oldest_session() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base_a = seed_session_snapshot(
        dir.path(),
        "lru-a",
        "m-lru-a",
        "call-lru-a",
        "delegate-lru-a",
        "a-live",
        8,
    );
    let base_b = seed_session_snapshot(
        dir.path(),
        "lru-b",
        "m-lru-b",
        "call-lru-b",
        "delegate-lru-b",
        "b-live",
        8,
    );
    // Fill the isolated store to exactly the slot cap: a + b + 126.
    for index in 0..126 {
        let session = format!("lru-f{index}");
        seed_session_snapshot(
            dir.path(),
            &session,
            &format!("m-lru-f{index}"),
            &format!("call-lru-f{index}"),
            &format!("delegate-lru-f{index}"),
            "filler-live",
            8,
        );
    }
    assert_eq!(snapshot_cache_entry_count(), SNAPSHOT_CACHE_MAX_ENTRIES);
    assert!(snapshot_cache_contains(dir.path(), "lru-a"));
    assert!(snapshot_cache_contains(dir.path(), "lru-b"));
    // Touch the oldest entry. Under FIFO it would still be the next
    // victim; under LRU it is now the most-recently-used.
    assert_eq!(
        overlay_session(dir.path(), "lru-a", &base_a).blocks[0]["text"],
        "a-live"
    );
    // One more publish over the cap evicts exactly one entry.
    seed_session_snapshot(
        dir.path(),
        "lru-extra",
        "m-lru-extra",
        "call-lru-extra",
        "delegate-lru-extra",
        "extra-live",
        8,
    );
    assert!(
        snapshot_cache_contains(dir.path(), "lru-a"),
        "touched oldest session survives slot pressure (LRU, not FIFO)"
    );
    assert!(
        !snapshot_cache_contains(dir.path(), "lru-b"),
        "least-recently-used untouched session is the victim"
    );
    assert_eq!(snapshot_cache_entry_count(), SNAPSHOT_CACHE_MAX_ENTRIES);
    // The victim reloads correctly from disk.
    assert_eq!(
        overlay_session(dir.path(), "lru-b", &base_b).blocks[0]["text"],
        "b-live"
    );
    assert!(snapshot_cache_contains(dir.path(), "lru-b"));
}

#[test]
fn cache_charge_shrinks_when_a_large_snapshot_is_replaced_by_a_small_one() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = seed_session_snapshot(
        dir.path(),
        "shrink-1",
        "m-shrink",
        "call-shrink",
        "delegate-shrink",
        "shrink-large",
        1024 * 1024,
    );
    let charge_of =
        |dir: &Path| with_cache(dir, "shrink-1", |cache| cache.estimated_bytes).unwrap();
    let large_charge = charge_of(dir.path());
    let small = task_record(
        "m-shrink",
        "call-shrink",
        "delegate-shrink",
        "running",
        "shrink-small",
        Some(json!({ "generation": 1, "summary": "s", "blob": "x".repeat(8) })),
    );
    accept(dir.path(), "shrink-1", &base, &small, CREATED_AT).unwrap();
    let small_charge = charge_of(dir.path());
    assert!(
        small_charge + 512 * 1024 < large_charge,
        "replacing the only key with a small snapshot releases the large charge: {large_charge} -> {small_charge}"
    );
    assert_eq!(
        overlay_session(dir.path(), "shrink-1", &base).blocks[0]["text"],
        "shrink-small"
    );
    // Isolated store held only this session: discard releases all.
    discard(dir.path(), "shrink-1").unwrap();
    assert_eq!(snapshot_cache_entry_count(), 0);
    assert_eq!(snapshot_cache_resident_bytes(), 0);
}

#[test]
fn retry_floor_for_a_replaced_file_identity_never_gates_the_new_file() {
    let _cache = ScopedTestCache::install();
    let dir = tempdir().unwrap();
    let base = seed_session_snapshot(
        dir.path(),
        "s1",
        "m-task",
        "call-1",
        "delegate-1",
        "mismatch-live",
        8,
    );
    // Record a floor against a foreign identity, as `note_fold_failure`
    // would for a file that has since been replaced.
    let bogus_floor = u64::MAX / 2;
    {
        let cache_store = snapshot_cache();
        let mut guard = cache_store
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        guard.next_tick = guard.next_tick.saturating_add(1);
        let tick = guard.next_tick;
        guard.retry.insert(
            cache_key(dir.path(), "s1"),
            FoldRetryState {
                identity: crate::transcripts::layout::FileIdentity::Available {
                    platform: "test",
                    volume_id: 1,
                    file_id: [9; 16],
                },
                next_fold_obsolete: bogus_floor,
                last_used: tick,
            },
        );
    }
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        Some(bogus_floor)
    );
    // The real read path must drop the mismatched floor (single
    // truth: the registry entry dies, the loaded copy is 0) and
    // still resolve the overlay.
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "mismatch-live"
    );
    assert_eq!(
        fold_retry_floor_for_tests(dir.path(), "s1"),
        None,
        "identity-mismatched floor is dropped on load, not carried"
    );
    assert_eq!(
        with_cache(dir.path(), "s1", |cache| cache.next_fold_obsolete).unwrap(),
        0,
        "no stale floor survives in the resident copy"
    );
}
