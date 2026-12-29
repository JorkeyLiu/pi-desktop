//! Off-lock finish for the eligible opted-in `session.get` shapes
//! (`delegationRuns:true` beside the runtime-projection cold-start shape
//! or the bounded MAIN latest display page with `projectChildFacts`).
//!
//! The expensive first delegation-runs generation (and every filesystem
//! read behind these shapes) must not hold the global AppState lock: a
//! cold opted-in read used to block every other session behind its fold.
//! Each attempt therefore captures only `(data_dir, SessionSummary,
//! SourceVersion)` under a brief lock, drops the lock, and runs the
//! whole read — fold included — in `spawn_blocking` over the
//! `data_dir`-only sessions seams. Before serving, the captured summary
//! and the exact source epoch (owner stamp + child-pack generation +
//! Task-snapshot sidecar stamp) are revalidated under a brief
//! reacquire; remote decoration happens in that same brief reacquire,
//! after the read validated. A moved epoch (append, rewrite, delete
//! raced the read) retries the whole operation from a fresh capture —
//! never a torn summary/page/runs mix, and never an under-lock fallback
//! that repeats the expensive build. Read errors retry only when the
//! epoch provably moved; a genuine error at an unchanged epoch surfaces
//! as the existing `INTERNAL` (1000) before any remote decoration
//! (`INVALID_PARAMS`, 1002) can mask it.
//!
//! Retry bounds: the loop awaits at every step (per-session gate,
//! global semaphore, lock, blocking join, and an explicit cooperative
//! yield between attempts),
//! so the serve loop's existing request budget (`with_request_budget`)
//! can fire between attempts; an internal deadline mirroring that same
//! budget bounds direct callers with the same timeout error, rechecked
//! at every await boundary (after each admission stage, before
//! spawning, and under the brief reacquire before serving).
//! Admission is bounded in two awaitable stages, both before any
//! capture: a per-session stage admits at most one heavyweight finish
//! per session, and only then does the request consume one of the
//! shared global permits (mirroring `session.getCompactionSource`),
//! which moves into the blocking closure. Same-session followers
//! therefore queue in async admission holding no global permit, no
//! blocking thread, and no transcript copy, so one busy session can
//! never consume the whole global bound and starve unrelated
//! sessions; the summary/source capture is taken fresh only after
//! both admissions, so queueing time cannot stale an attempt into a
//! retry. (The synchronous per-session build singleflight inside the
//! delegation-runs fold remains for non-RPC builders, which cannot
//! await; an admitted RPC leader is normally its leader.)
//! Limitation, honestly: a
//! blocking fold already running when the budget fires is not
//! interruptible — it runs to its next epoch check and may still
//! publish, but only a snapshot revalidated against the exact captured
//! source (the publication path rechecks the source version under its
//! locks), so a timed-out or raced read can never publish stale or
//! torn facts; at worst it publishes the current derived snapshot a
//! later read would have built anyway.

use super::*;

use std::collections::HashMap;

/// Admission bound for delegated `session.get` finishes, mirroring
/// `COMPACTION_SOURCE_MAX_IN_FLIGHT`: permits move into the blocking
/// closures, so queued/cancelled attempts never accumulate copies.
const SESSION_GET_MAX_IN_FLIGHT: usize = 4;

static SESSION_GET_SEMAPHORE: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();

pub(super) fn session_get_semaphore() -> Arc<Semaphore> {
    SESSION_GET_SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(SESSION_GET_MAX_IN_FLIGHT)))
        .clone()
}

/// Per-session admission gates (one active heavy finish per session),
/// acquired *before* the shared global semaphore above so queued
/// same-session followers never consume a global permit while waiting
/// (their wait is awaitable and cancellable, unlike the blocking
/// singleflight inside the fold). Registration is a weak map keyed by
/// session id: an entry lives only while a holder or waiter owns the
/// semaphore, dead entries prune on the next insertion, and the map
/// lock is never held across an await or the state lock, so no lock
/// ordering cycle with the global state lock is possible.
static SESSION_GATES: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
> = std::sync::OnceLock::new();

pub(super) fn session_gate(id: &str) -> Arc<Semaphore> {
    let gates = SESSION_GATES.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut map = gates.lock().unwrap_or_else(|poison| poison.into_inner());
    map.retain(|_, weak| weak.upgrade().is_some());
    if let Some(existing) = map.get(id).and_then(std::sync::Weak::upgrade) {
        return existing;
    }
    let gate = Arc::new(Semaphore::new(1));
    map.insert(id.to_string(), Arc::downgrade(&gate));
    gate
}

/// One finished delegated read: the detail (absent only when the scoped
/// read resolves no page) plus the runtime read-tool line counts.
struct DelegatedRead {
    detail: Option<sessions::SessionDetail>,
    read_line_counts: HashMap<String, u64>,
}

pub(super) fn budget_timeout_err() -> JsonRpcError {
    JsonRpcError {
        code: -32030,
        message: format!("host rpc budget of {RPC_REQUEST_BUDGET_MS}ms exceeded"),
        data: Some(json!({ "errorCode": "HOST_RPC_TIMEOUT" })),
    }
}

/// The internal deadline mirroring the serve loop's request budget.
/// Checked at every await boundary (loop top, after each admission
/// stage, and under the brief reacquire before serving) so a direct
/// caller that queued past its budget neither spawns a finish nor
/// serves a result.
pub(super) fn check_budget(started: &std::time::Instant) -> Result<(), JsonRpcError> {
    if started.elapsed() > Duration::from_millis(RPC_REQUEST_BUDGET_MS) {
        Err(budget_timeout_err())
    } else {
        Ok(())
    }
}

/// Whether the captured summary/epoch no longer describe the live
/// session. A failed summary re-read cannot prove movement, so it
/// reports unchanged and the caller preserves its original error.
async fn source_epoch_moved(
    state: &Arc<Mutex<AppState>>,
    id: &str,
    data_dir: &Path,
    summary_value: &Value,
    epoch: &transcripts::delegation_runs::SourceVersion,
) -> bool {
    let st = state.lock().await;
    match sessions::session_summary(&st.db, id) {
        Ok(Some(current)) => {
            serde_json::to_value(&current)
                .map(|value| value != *summary_value)
                .unwrap_or(true)
                || transcripts::delegation_runs::source_version(data_dir, id) != *epoch
        }
        Ok(None) => true,
        Err(_) => false,
    }
}

/// Serve one eligible opted-in `session.get` (parsing already done by
/// the caller, unchanged). `runtime_projection` selects the cold-start
/// runtime shape; otherwise `scope` carries the bounded MAIN display
/// shape. Retries whole operations while the source epoch keeps moving
/// until the request budget deadline; see the module docs.
pub(super) async fn delegated_session_get(
    state: Arc<Mutex<AppState>>,
    id: String,
    read_options: sessions::SessionReadOptions,
    scope: Option<transcripts::scope::HistoryScope>,
    runtime_projection: bool,
    compaction_provenance: bool,
    project_child_payloads: bool,
) -> Result<Value, JsonRpcError> {
    let started = std::time::Instant::now();
    loop {
        // Cooperative yield: the budget timeout can only fire at an
        // await point, so every retry passes through awaits (here, the
        // lock/semaphore/join below) rather than spinning on churn.
        tokio::task::yield_now().await;
        check_budget(&started)?;
        // Per-session admission first, before any global permit or
        // state lock is touched: at most one heavy finish per session
        // runs, and same-session followers wait here awaitably —
        // holding no global permit, blocking thread, or capture — so
        // they cannot starve unrelated sessions behind the global
        // bound. A budget timeout or dropped future cancels the wait
        // and the semaphore removes the waiter.
        let session_permit = session_gate(&id)
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Admission may have queued past the budget: expire here,
        // before consuming a global permit.
        check_budget(&started)?;
        // Bounded global admission across different sessions; the
        // permit moves into the blocking closure below.
        let permit = session_get_semaphore()
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Brief capture only, taken fresh after both admissions so
        // queueing time cannot stale this attempt (a follower admitted
        // after the leader publishes normally hits the ready fast
        // path instead of discarding a pre-queue capture and
        // requeueing): summary + exact source epoch + data_dir. The
        // source version is metadata only (owner/pack/sidecar
        // stamps); no child bodies are read under the state lock.
        let (data_dir, summary, epoch) = {
            let st = state.lock().await;
            // Same-process pending gate before capturing summary/
            // epoch/snapshots: a pending publication forward-recovers
            // (or errors) instead of being captured stale off-lock.
            sessions::ensure_scoped_delete_recovered(&st.db, &id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let summary = sessions::session_summary(&st.db, &id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            match summary {
                None => return Ok(json!({ "session": Value::Null })),
                Some(summary) => {
                    let epoch = transcripts::delegation_runs::source_version(st.db.data_dir(), &id);
                    (st.db.data_dir().to_path_buf(), summary, epoch)
                }
            }
        };
        let finish_dir = data_dir.clone();
        let summary_value =
            serde_json::to_value(&summary).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Admission may have queued past the budget: recheck before
        // spawning so an expired direct call starts no finish at all.
        check_budget(&started)?;
        let finish_id = id.clone();
        let finish_provenance = compaction_provenance;
        let finish_epoch = epoch.clone();
        let finish_scope = scope.clone();
        let finish_options = read_options.clone();
        let facts_projection = finish_options.project_child_facts;
        let joined = tokio::task::spawn_blocking(move || -> Result<DelegatedRead, String> {
            // Both permits ride into the closure: even if the async
            // caller is cancelled/times out at the join, the global
            // bound and the one-per-session bound cover the blocking
            // finish until it actually ends.
            let _permit = permit;
            let _session_permit = session_permit;
            let mut read = if runtime_projection {
                sessions::runtime_projection::get_session_runtime_projection_captured(
                    &finish_dir,
                    &finish_id,
                    summary,
                    true,
                    finish_provenance,
                    Some(&finish_epoch),
                )
                .map(|projected| DelegatedRead {
                    detail: Some(projected.detail),
                    read_line_counts: projected.read_result_line_counts,
                })
            } else {
                sessions::get_session_scoped_captured(
                    &finish_dir,
                    &finish_id,
                    summary,
                    finish_options,
                    finish_scope.expect("delegated display read carries its scope"),
                    Some(&finish_epoch),
                )
                .map(|detail| DelegatedRead {
                    detail,
                    read_line_counts: HashMap::new(),
                })
            }
            .map_err(|error| error.to_string())?;
            // Same precedence as the legacy arm: an eligible facts
            // request is exclusive, payload redaction is skipped then.
            if project_child_payloads && !facts_projection {
                if let Some(detail) = read.detail.as_mut() {
                    sessions::redact_child_payloads(&mut detail.messages);
                }
            }
            Ok(read)
        })
        .await;
        let read = match joined {
            Err(join_error) => {
                return Err(rpc_err(1000, join_error.to_string(), "INTERNAL"));
            }
            Ok(Err(message)) => {
                // A read error caused by a raced rewrite/delete retries
                // the whole operation; only an error at an unchanged
                // epoch is genuine, and it surfaces as INTERNAL before
                // any remote decoration could mask it.
                if source_epoch_moved(&state, &id, &data_dir, &summary_value, &epoch).await {
                    continue;
                }
                return Err(rpc_err(1000, message, "INTERNAL"));
            }
            Ok(Ok(read)) => read,
        };
        let DelegatedRead {
            detail,
            read_line_counts,
        } = read;
        // Serialization is pure work over the owned detail: off-lock.
        let value =
            serde_json::to_value(detail).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Brief reacquire: revalidate summary + exact source epoch,
        // then decorate. A moved epoch discards this attempt whole.
        enum AfterRead {
            Retry,
            TimedOut,
            Done(Value),
        }
        let after_read = {
            let st = state.lock().await;
            // The blocking finish may have outlived the budget: an
            // expired direct call neither revalidates nor serves.
            if check_budget(&started).is_err() {
                AfterRead::TimedOut
            } else {
                // Re-ensure at serve: a publication that became
                // pending during the off-lock finish forward-recovers
                // here; the summary/epoch comparison below then
                // discards this attempt as moved (Retry) instead of
                // serving the pre-recovery snapshot.
                sessions::ensure_scoped_delete_recovered(&st.db, &id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                let current = sessions::session_summary(&st.db, &id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                let moved = match current {
                    None => true,
                    Some(current) => {
                        let current_value = serde_json::to_value(&current)
                            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                        current_value != summary_value
                            || transcripts::delegation_runs::source_version(&data_dir, &id) != epoch
                    }
                };
                if moved {
                    AfterRead::Retry
                } else {
                    let mut decorated = remote_tools::decorate_session(&st.db, value)?;
                    if !read_line_counts.is_empty() {
                        inject_read_result_line_counts(&mut decorated, &read_line_counts);
                    }
                    AfterRead::Done(json!({ "session": decorated }))
                }
            }
        };
        match after_read {
            AfterRead::Retry => continue,
            AfterRead::TimedOut => return Err(budget_timeout_err()),
            AfterRead::Done(value) => return Ok(value),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use crate::transcripts::delegation_runs::fold_gate;

    fn stamp(index: usize) -> String {
        format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
    }

    fn ui(value: Value) -> sessions::UiMessage {
        serde_json::from_value(value).unwrap()
    }

    /// One session whose settled `Task` call needs a real delegation-runs
    /// fold on an opted-in read, so the fold gate can park its builder.
    fn opted_in_session(app_state: &AppState, title: &str) -> String {
        let session = sessions::create_session(
            &app_state.db,
            Some(title.into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let rows = [
            ui(
                json!({ "id": "root-user", "role": "user", "content": "root", "createdAt": stamp(0) }),
            ),
            ui(json!({
                "id": "task-msg", "role": "tool", "content": "", "createdAt": stamp(1),
                "toolName": "Task", "toolCallId": "call-1", "toolStatus": "success",
                "toolArgs": { "agent": "worker", "task": "do the thing" },
                "toolResult": { "details": {
                    "delegationId": "delegation-1", "agent": "worker",
                    "status": "running", "startedAt": 1700000000000i64,
                }},
            })),
            ui(json!({
                "id": "child-final", "role": "assistant", "content": "settled final",
                "createdAt": stamp(2), "parentToolCallId": "call-1", "agentName": "worker",
            })),
            ui(json!({
                "id": "task-msg", "role": "tool", "content": "", "createdAt": stamp(3),
                "toolName": "Task", "toolCallId": "call-1", "toolStatus": "success",
                "toolArgs": { "agent": "worker", "task": "do the thing" },
                "toolResult": { "details": {
                    "delegationId": "delegation-1", "agent": "worker",
                    "status": "completed", "startedAt": 1700000000000i64,
                }},
            })),
        ];
        for row in &rows {
            sessions::append_message(&app_state.db, &session.id, row, None).unwrap();
        }
        session.id
    }

    fn spawn_read(
        state: Arc<Mutex<AppState>>,
        id: &str,
    ) -> tokio::task::JoinHandle<Result<Value, JsonRpcError>> {
        let options = sessions::SessionReadOptions {
            message_around: None,
            message_before: None,
            message_limit: None,
            content_limit: None,
            announce_order: false,
            project_child_facts: false,
            delegation_runs: true,
        };
        tokio::spawn(delegated_session_get(
            state,
            id.to_string(),
            options,
            None,
            true,
            false,
            false,
        ))
    }

    async fn wait_fold_entered(data_dir: PathBuf, id: String, wanted: usize) -> bool {
        tokio::task::spawn_blocking(move || {
            fold_gate::wait_entered(&data_dir, &id, wanted, Duration::from_secs(10))
        })
        .await
        .unwrap()
    }

    /// Four competing opted-in reads for the same session A must queue
    /// awaitably *before* consuming the shared global permits: with the
    /// leader parked inside the fold, an unrelated opted-in read for
    /// session B still completes. (On the pre-fix admission order the
    /// three same-session followers sat in the blocking singleflight
    /// already holding permits, so B timed out here.)
    #[tokio::test]
    async fn same_session_followers_do_not_consume_global_permits() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let a = opted_in_session(&app_state, "A");
        let b = opted_in_session(&app_state, "B");
        let dir = app_state.db.data_dir().to_path_buf();
        let state = Arc::new(Mutex::new(app_state));

        // Serialize parked-leader tests: the parked leader holds a
        // process-global admission permit (see fold_gate docs).
        let _parked_leader = fold_gate::parked_leader_lock().lock().await;
        let mut armed_gate = fold_gate::ArmedGate::arm(&dir, &a);
        let mut a_handles = Vec::new();
        for _ in 0..SESSION_GET_MAX_IN_FLIGHT {
            a_handles.push(spawn_read(state.clone(), &a));
        }
        let leader_entered = wait_fold_entered(dir.clone(), a.clone(), 1).await;

        let b_handle = spawn_read(state.clone(), &b);
        let b_before_release = tokio::time::timeout(Duration::from_secs(10), b_handle).await;
        let a_finished_before_release = a_handles.iter().all(|handle| handle.is_finished());

        armed_gate.open();
        let mut a_results = Vec::new();
        for handle in a_handles {
            a_results.push(
                tokio::time::timeout(Duration::from_secs(10), handle)
                    .await
                    .expect("same-session read completes after release"),
            );
        }
        armed_gate.disarm();

        assert!(
            leader_entered,
            "the same-session leader reached the fold gate"
        );
        assert!(
            matches!(b_before_release, Ok(Ok(Ok(_)))),
            "unrelated opted-in B must complete while A is parked at the gate (got {b_before_release:?})"
        );
        assert!(
            !a_finished_before_release,
            "no same-session A read may finish while the leader is parked"
        );
        for result in a_results {
            let value = result
                .expect("same-session read task joins")
                .expect("read succeeds");
            assert_eq!(value["session"]["id"], a.as_str());
        }
    }

    /// Cancelling a queued same-session follower (request-budget timeout
    /// or dropped future) removes it from the queue: the leader and a
    /// later fresh read for the session still complete.
    #[tokio::test]
    async fn cancelled_same_session_waiter_releases_the_session_gate() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let a = opted_in_session(&app_state, "A");
        let dir = app_state.db.data_dir().to_path_buf();
        let state = Arc::new(Mutex::new(app_state));

        let _parked_leader = fold_gate::parked_leader_lock().lock().await;
        let mut armed_gate = fold_gate::ArmedGate::arm(&dir, &a);
        let leader = spawn_read(state.clone(), &a);
        let leader_entered = wait_fold_entered(dir.clone(), a.clone(), 1).await;

        let follower = spawn_read(state.clone(), &a);
        follower.abort();
        let cancelled = follower.await;
        assert!(
            cancelled.is_err(),
            "the queued follower is cancelled while the leader is parked"
        );

        armed_gate.open();
        let leader_result = tokio::time::timeout(Duration::from_secs(10), leader)
            .await
            .expect("leader completes after release");
        armed_gate.disarm();
        assert!(leader_entered, "the leader reached the fold gate");
        leader_result
            .expect("leader task joins")
            .expect("leader read succeeds");

        let fresh = spawn_read(state.clone(), &a);
        let fresh_result = tokio::time::timeout(Duration::from_secs(10), fresh)
            .await
            .expect("fresh read completes after cancellation");
        let value = fresh_result
            .expect("fresh task joins")
            .expect("fresh read succeeds");
        assert_eq!(value["session"]["id"], a.as_str());

        // The gate registry must not leak this session: with every
        // permit dropped its weak entry is dead, and the next
        // registration's prune pass removes it.
        drop(session_gate("session-gate-prune-probe"));
        let gates = SESSION_GATES.get().expect("gate registry initialised");
        let map = gates.lock().unwrap_or_else(|poison| poison.into_inner());
        assert!(
            !map.contains_key(&a),
            "a completed session's gate entry prunes instead of leaking"
        );
    }
}
