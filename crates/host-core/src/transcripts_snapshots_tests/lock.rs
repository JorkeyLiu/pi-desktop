/// The shared session-directory lock path the implementation must use.
fn shared_lock_path(data_dir: &Path) -> PathBuf {
    crate::transcripts::base_dir(data_dir).join(".snapshots.lock")
}

#[test]
fn two_writers_queue_and_settlement_is_never_lost() {
    use std::sync::{Arc, Barrier};
    use std::time::Duration;
    let dir = Arc::new(tempdir().unwrap());
    let base = base_task(dir.path());
    // Seed enough superseded bytes that writer B's append would fold.
    seed_bulky_superseded(dir.path(), &base, 34, 256 * 1024);
    reset_cache_for_tests();

    // Writer A holds the shared lock file directly (another process).
    let lock_path = shared_lock_path(dir.path());
    let holder = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .unwrap();
    holder.lock().unwrap();

    // Writer B accepts a settlement in a thread: it must queue, not
    // append unprotected, and not error silently.
    let barrier = Arc::new(Barrier::new(2));
    let child_dir = dir.clone();
    let child_base = base.clone();
    let child_barrier = barrier.clone();
    let writer = std::thread::spawn(move || {
        let settled = task_record(
            "m-task",
            "call-1",
            "delegate-1",
            "completed",
            "settled-report",
            None,
        );
        child_barrier.wait();
        accept(child_dir.path(), "s1", &child_base, &settled, CREATED_AT)
    });
    barrier.wait();
    std::thread::sleep(Duration::from_millis(300));
    // While A holds the lock, B must not have appended its line yet: the
    // raw file must not contain the settlement text.
    let raw_while_held = fs::read_to_string(snapshot_path(dir.path(), "s1").unwrap()).unwrap();
    assert!(
        !raw_while_held.contains("settled-report"),
        "writer queued behind the lock must not append unprotected"
    );
    drop(holder);
    let result = writer.join().unwrap();
    result.unwrap();
    // After release, B's append landed (possibly folded), the overlay is
    // the settlement, and a cold read agrees.
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "settled-report"
    );
    reset_cache_for_tests();
    let observed = overlay_one(dir.path(), &base);
    assert_eq!(
        observed.blocks[0]["result"]["details"]["status"],
        "completed"
    );
    assert_eq!(observed.blocks[0]["text"], "settled-report");
}

#[test]
fn forget_under_held_lock_succeeds_after_queue_and_never_resurrects() {
    use std::time::Duration;
    let dir = tempdir().unwrap();
    let base = base_task(dir.path());
    let progress = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "running",
        "progress-old",
        None,
    );
    assert_accept(dir.path(), &base, &progress);
    assert_eq!(
        overlay_one(dir.path(), &base).blocks[0]["text"],
        "progress-old"
    );

    let lock_path = shared_lock_path(dir.path());
    let holder = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .unwrap();
    holder.lock().unwrap();
    let edited = task_record(
        "m-task",
        "call-1",
        "delegate-1",
        "failed",
        "caller-edit",
        None,
    );
    let child_dir = dir.path().to_path_buf();
    let child_edited = edited.clone();
    let forgetter = std::thread::spawn(move || forget(&child_dir, "s1", &child_edited));
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        !forgetter.is_finished(),
        "forget must wait for the lock, not silently skip"
    );
    drop(holder);
    forgetter.join().unwrap().unwrap();
    let raw_after =
        fs::read_to_string(snapshot_path(dir.path(), "s1").unwrap()).unwrap_or_default();
    assert!(
        !raw_after.contains("progress-old"),
        "forget must actually remove the entry before reporting success"
    );
    // Overlay over a running launch row after forget: no resurrection.
    assert_eq!(overlay_one(dir.path(), &base).blocks[0]["text"], "started");
}
