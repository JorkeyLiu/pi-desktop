//! Process maintenance worker: coalesced per-session queue, single
//! thread spawn/retry, panic isolation, and bounded drain. Jobs
//! carry their cache store so scoped test stores (and production's
//! global) stay isolated when the worker thread runs them.

use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

use super::super::cache::{cache_key, snapshot_cache, CacheKey, SnapshotCacheState};

// ---------------------------------------------------------------------------
// Single-flight coalesced worker. Jobs carry their cache store so
// scoped test stores (and production's global) stay isolated when the
// worker thread runs them. Queue is a bounded set (one entry per
// session); appends never spawn threads.
// ---------------------------------------------------------------------------

struct MaintenanceJob {
    key: CacheKey,
    store: Arc<Mutex<SnapshotCacheState>>,
}

struct WorkerState {
    queue: VecDeque<MaintenanceJob>,
    queued: HashSet<CacheKey>,
    running: bool,
    /// A worker thread spawn is in flight (set under the lock before
    /// spawning, cleared when the outcome is recorded).
    starting: bool,
    worker_alive: bool,
    /// Last spawn failure, kept observable: queueing retries the
    /// spawn on the next job/drain instead of latching a dead worker.
    spawn_failed: bool,
    last_spawn_error: Option<String>,
    shutdown: bool,
}

// Queue state is O(number of distinct sessions with pending
// maintenance): at most one queued job per (data_dir, session) key,
// each job one CacheKey + one store Arc — no file bytes, and no
// growth per update. There is deliberately no global numeric cap:
// dropping a session's sole queued job would break finite-burst
// convergence when no further append ever comes (the settlement may
// be the last write). Proportional-to-pending-sessions state with a
// single worker thread is the accepted bound instead.

/// One maintenance worker: its queue/state plus the thread running
/// it. Production has exactly one (the global below); tests build
/// isolated instances so spawn-failure and shutdown behavior can be
/// exercised deterministically without touching the global worker
/// that parallel tests share.
pub(crate) struct MaintenanceWorker {
    state: Mutex<WorkerState>,
    cv: Condvar,
    #[cfg(test)]
    fail_next_spawn: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    fail_all_spawns: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    spawn_attempts: std::sync::atomic::AtomicUsize,
}

impl MaintenanceWorker {
    fn new() -> Self {
        MaintenanceWorker {
            state: Mutex::new(WorkerState {
                queue: VecDeque::new(),
                queued: HashSet::new(),
                running: false,
                starting: false,
                worker_alive: false,
                spawn_failed: false,
                last_spawn_error: None,
                shutdown: false,
            }),
            cv: Condvar::new(),
            #[cfg(test)]
            fail_next_spawn: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            fail_all_spawns: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            spawn_attempts: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, WorkerState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Ensure this worker's thread is running. Retried on every call
    /// after a failure (never latched): a failed spawn is recorded in
    /// `spawn_failed`/`last_spawn_error`, logged by the caller, and
    /// returned as an error so the failure stays observable; queued
    /// jobs stay queued for the next attempt. Concurrent callers
    /// coalesce through `starting`.
    ///
    /// `for_drain` separates two acceptances that must not be
    /// conflated: after shutdown, *new* queues are refused (see
    /// `queue_job`), but a thread may still be (re)spawned to drain
    /// work that was queued before shutdown began — otherwise a
    /// spawn failure at shutdown time would strand already-accepted
    /// jobs forever.
    fn ensure_worker(self: &Arc<Self>, for_drain: bool) -> Result<()> {
        {
            let guard = self.lock_state();
            if guard.worker_alive || guard.starting {
                return Ok(());
            }
            if guard.shutdown && !for_drain {
                return Ok(());
            }
        }
        // Claim the spawn slot so racing callers do not spawn twice.
        {
            let mut guard = self.lock_state();
            if guard.worker_alive || guard.starting {
                return Ok(());
            }
            if guard.shutdown && !for_drain {
                return Ok(());
            }
            guard.starting = true;
        }
        let spawn_result: std::io::Result<std::thread::JoinHandle<()>> = {
            #[cfg(test)]
            {
                self.spawn_attempts
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if self
                    .fail_all_spawns
                    .load(std::sync::atomic::Ordering::SeqCst)
                    || self
                        .fail_next_spawn
                        .swap(false, std::sync::atomic::Ordering::SeqCst)
                {
                    Err(std::io::Error::other("injected worker spawn failure"))
                } else {
                    let worker = self.clone();
                    std::thread::Builder::new()
                        .name("snapshot-maintenance".into())
                        .spawn(move || worker.run_loop())
                }
            }
            #[cfg(not(test))]
            {
                let worker = self.clone();
                std::thread::Builder::new()
                    .name("snapshot-maintenance".into())
                    .spawn(move || worker.run_loop())
            }
        };
        let mut guard = self.lock_state();
        guard.starting = false;
        match spawn_result {
            Ok(_handle) => {
                guard.worker_alive = true;
                guard.spawn_failed = false;
                guard.last_spawn_error = None;
                self.cv.notify_all();
                Ok(())
            }
            Err(error) => {
                guard.spawn_failed = true;
                guard.last_spawn_error = Some(error.to_string());
                self.cv.notify_all();
                Err(error).with_context(|| "spawn snapshot maintenance worker")
            }
        }
    }

    fn run_loop(self: Arc<Self>) {
        loop {
            let job = {
                let mut guard = self.lock_state();
                loop {
                    if guard.shutdown && guard.queue.is_empty() {
                        guard.worker_alive = false;
                        self.cv.notify_all();
                        return;
                    }
                    if let Some(job) = guard.queue.pop_front() {
                        guard.queued.remove(&job.key);
                        guard.running = true;
                        break job;
                    }
                    guard = self.cv.wait(guard).unwrap_or_else(|p| p.into_inner());
                }
            };
            // A panic in one fold must neither kill the worker nor
            // leave `running` latched (which would hang every drain):
            // catch, report observably, reset, and continue.
            let worker = self.clone();
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                super::publish::run_fold_attempts(
                    &worker,
                    &job.store,
                    &job.key.data_dir,
                    &job.key.session_id,
                )
            }));
            match result {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!(%error, session = %job.key.session_id, "snapshot maintenance fold failed; sidecar left append-only");
                }
                Err(payload) => {
                    let detail = payload
                        .downcast_ref::<&str>()
                        .map(|s| (*s).to_string())
                        .or_else(|| payload.downcast_ref::<String>().cloned())
                        .unwrap_or_else(|| "unknown panic".into());
                    tracing::error!(%detail, session = %job.key.session_id, "snapshot maintenance fold panicked; sidecar left append-only, worker continues");
                }
            }
            let mut guard = self.lock_state();
            guard.running = false;
            self.cv.notify_all();
        }
    }

    /// Queue one session for maintenance (coalesced: repeated queues
    /// while queued collapse into the pending run — the run re-plans
    /// at the end, so work queued during a run is not lost). Called
    /// after every durable append; cheap when the trigger does not
    /// fire. Never dropped for capacity: every queued session is
    /// guaranteed a run (returns false only after shutdown began —
    /// that refusal is exactly the separate acceptance rule:
    /// shutdown closes *new* queues, never *existing* work).
    pub(crate) fn queue_job(
        self: &Arc<Self>,
        stores: Arc<Mutex<SnapshotCacheState>>,
        key: CacheKey,
    ) -> bool {
        self.queue_job_inner(stores, key, false)
    }

    /// Queue the continuation of a turn already in flight (a grafted
    /// publish that must yield, a stale-exhausted turn). Unlike a
    /// *new* queue this is existing work, exactly like the pre-shutdown
    /// jobs drain respawns for: accepted even after shutdown began, so
    /// a drain can never strand the rest of a burst whose last append
    /// already returned. Still coalesced per session.
    pub(crate) fn queue_turn_continuation(
        self: &Arc<Self>,
        stores: Arc<Mutex<SnapshotCacheState>>,
        key: CacheKey,
    ) -> bool {
        self.queue_job_inner(stores, key, true)
    }

    fn queue_job_inner(
        self: &Arc<Self>,
        stores: Arc<Mutex<SnapshotCacheState>>,
        key: CacheKey,
        continuation: bool,
    ) -> bool {
        let queued = {
            let mut guard = self.lock_state();
            if guard.shutdown && !continuation {
                return false;
            }
            if guard.queued.contains(&key) {
                true
            } else {
                guard.queued.insert(key.clone());
                guard.queue.push_back(MaintenanceJob { key, store: stores });
                true
            }
        };
        if queued {
            self.cv.notify_one();
            if let Err(error) = self.ensure_worker(continuation) {
                // Observable, not swallowed: the job stays queued and
                // the next queue/drain retries the spawn.
                tracing::error!(%error, "snapshot maintenance worker unavailable; queued job retained for retry");
            }
        }
        queued
    }

    /// Wait until the queue is empty and no run is in flight, bounded
    /// by `timeout`. A dead/absent worker is respawned (for_drain:
    /// existing queued work may always be drained, even under
    /// shutdown) with exponential backoff between failed attempts —
    /// never a busy spin — and the deadline is rechecked at the top
    /// of every iteration. On timeout the still-queued jobs are
    /// dropped and an error is returned instead of hanging forever.
    /// Caller must hold no snapshot locks.
    fn wait_drained(self: &Arc<Self>, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut retry_delay = Duration::from_millis(10);
        let mut guard = self.lock_state();
        loop {
            if guard.queue.is_empty() && !guard.running && !guard.starting {
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                let dropped = guard.queue.len();
                guard.queue.clear();
                guard.queued.clear();
                return Err(format!(
                    "snapshot maintenance drain timed out after {timeout:?}: {dropped} queued job(s) dropped, running={}, spawn_failed={} ({})",
                    guard.running,
                    guard.spawn_failed,
                    guard.last_spawn_error.as_deref().unwrap_or("no error recorded")
                ));
            }
            let needs_spawn =
                !guard.worker_alive && !guard.starting && !guard.running && !guard.queue.is_empty();
            if needs_spawn {
                drop(guard);
                match self.ensure_worker(true) {
                    Ok(()) => {
                        retry_delay = Duration::from_millis(10);
                        guard = self.lock_state();
                        continue;
                    }
                    Err(_error) => {
                        // Backoff slice on the condvar (no notifier
                        // will fire for a failed spawn; the timeout
                        // is the wake), then retry — bounded by the
                        // same deadline checked above.
                        let mut g = self.lock_state();
                        let slice =
                            retry_delay.min(deadline.saturating_duration_since(Instant::now()));
                        if !slice.is_zero() {
                            let (next, _) = self
                                .cv
                                .wait_timeout(g, slice)
                                .unwrap_or_else(|p| p.into_inner());
                            g = next;
                        }
                        retry_delay = (retry_delay * 2).min(Duration::from_millis(250));
                        guard = g;
                        continue;
                    }
                }
            }
            let (next, _) = self
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|p| p.into_inner());
            guard = next;
        }
    }

    /// Production shutdown for this worker: close new queues, then
    /// drain already-queued work to completion (respawning the
    /// thread if its spawn previously failed), bounded by `timeout`.
    pub(crate) fn drain(self: &Arc<Self>, timeout: Duration) -> Result<(), String> {
        {
            let mut guard = self.lock_state();
            guard.shutdown = true;
            self.cv.notify_all();
        }
        self.wait_drained(timeout)
    }

    #[cfg(test)]
    pub(crate) fn queued_len(&self) -> usize {
        self.lock_state().queue.len()
    }

    #[cfg(test)]
    pub(crate) fn spawn_failed(&self) -> bool {
        self.lock_state().spawn_failed
    }

    #[cfg(test)]
    pub(crate) fn fail_next_spawn_for_tests(&self) {
        self.fail_next_spawn
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn set_fail_all_spawns_for_tests(&self, on: bool) {
        self.fail_all_spawns
            .store(on, std::sync::atomic::Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn spawn_attempt_count(&self) -> usize {
        self.spawn_attempts
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn await_worker_exit(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut guard = self.lock_state();
        loop {
            if !guard.worker_alive && !guard.starting {
                return true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next, _) = self
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|p| p.into_inner());
            guard = next;
        }
    }
    #[cfg(test)]
    pub(crate) fn await_shutdown_for_tests(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut guard = self.lock_state();
        loop {
            if guard.shutdown {
                return true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next, _) = self
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|p| p.into_inner());
            guard = next;
        }
    }
}

static WORKER: OnceLock<Arc<MaintenanceWorker>> = OnceLock::new();

fn worker() -> Arc<MaintenanceWorker> {
    WORKER
        .get_or_init(|| Arc::new(MaintenanceWorker::new()))
        .clone()
}

/// Queue one session for maintenance on the global worker.
pub(crate) fn queue_job(store: Arc<Mutex<SnapshotCacheState>>, key: CacheKey) -> bool {
    worker().queue_job(store, key)
}

pub(crate) fn queue_maintenance(data_dir: &Path, session_id: &str) {
    queue_job(snapshot_cache(), cache_key(data_dir, session_id));
}

/// Append-path entry: queue coalesced maintenance. The append is
/// already durable, so this never blocks on the fold and never fails
/// the append; the worker owns staging, backoff, and publication.
pub(crate) fn maybe_fold_after_append(data_dir: &Path, session_id: &str) {
    queue_maintenance(data_dir, session_id);
}

/// Block (bounded) until queued maintenance is drained (no locks
/// held by the caller). Used at host shutdown (after request tasks
/// drain). New queues close first; already-queued work is drained
/// (respawning the thread if its spawn previously failed) within
/// the bound. A drain failure is logged loudly, never a hang.
pub(crate) fn drain_snapshot_maintenance() {
    if let Err(detail) = worker().drain(Duration::from_secs(30)) {
        tracing::error!("{detail}");
    }
}

/// Test synchronization: wait (bounded) until the queue is empty and
/// no run is in flight, without shutting the worker down. Panics on
/// timeout instead of hanging the suite; a failed worker spawn is
/// retried (with backoff) inside the wait.
#[cfg(test)]
pub(crate) fn drain_maintenance_for_tests() {
    if let Err(error) = worker().ensure_worker(false) {
        tracing::warn!(%error, "maintenance worker spawn failed at drain entry; drain will retry");
    }
    if let Err(detail) = worker().wait_drained(Duration::from_secs(60)) {
        panic!("{detail}");
    }
}

#[cfg(test)]
pub(crate) fn isolated_worker_for_tests() -> Arc<MaintenanceWorker> {
    Arc::new(MaintenanceWorker::new())
}

/// Synchronous one-session fold for tests that drove staging/failure
/// directly: plans, stages, and publishes (or restages) outside any
/// held lock, records backoff on failure, and propagates the error.
#[cfg(test)]
pub(crate) fn fold_now_for_tests(data_dir: &Path, session_id: &str) -> Result<()> {
    let store = snapshot_cache();
    super::publish::run_fold_attempts(&worker(), &store, data_dir, session_id)
}
