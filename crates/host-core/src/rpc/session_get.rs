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
//! Retry bounds: the loop awaits at every step (lock, semaphore,
//! blocking join, and an explicit cooperative yield between attempts),
//! so the serve loop's existing request budget (`with_request_budget`)
//! can fire between attempts; an internal deadline mirroring that same
//! budget bounds direct callers with the same timeout error, rechecked
//! at every await boundary (after semaphore admission, before spawning,
//! and under the brief reacquire before serving).
//! Admission is bounded like `session.getCompactionSource`: a permit is acquired
//! before capture work queues and moves into the blocking closure, so
//! at most this many heavyweight finishes exist at once and excess
//! requests wait holding no transcript copy. Limitation, honestly: a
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

fn session_get_semaphore() -> Arc<Semaphore> {
    SESSION_GET_SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(SESSION_GET_MAX_IN_FLIGHT)))
        .clone()
}

/// One finished delegated read: the detail (absent only when the scoped
/// read resolves no page) plus the runtime read-tool line counts.
struct DelegatedRead {
    detail: Option<sessions::SessionDetail>,
    read_line_counts: HashMap<String, u64>,
}

fn budget_timeout_err() -> JsonRpcError {
    JsonRpcError {
        code: -32030,
        message: format!("host rpc budget of {RPC_REQUEST_BUDGET_MS}ms exceeded"),
        data: Some(json!({ "errorCode": "HOST_RPC_TIMEOUT" })),
    }
}

/// The internal deadline mirroring the serve loop's request budget.
/// Checked at every await boundary (loop top, after semaphore admission,
/// and under the brief reacquire before serving) so a direct caller that
/// queued past its budget neither spawns a finish nor serves a result.
fn check_budget(started: &std::time::Instant) -> Result<(), JsonRpcError> {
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
    project_child_payloads: bool,
) -> Result<Value, JsonRpcError> {
    let started = std::time::Instant::now();
    loop {
        // Cooperative yield: the budget timeout can only fire at an
        // await point, so every retry passes through awaits (here, the
        // lock/semaphore/join below) rather than spinning on churn.
        tokio::task::yield_now().await;
        check_budget(&started)?;
        // Brief capture only: summary + exact source epoch + data_dir.
        // The source version is metadata only (owner/pack/sidecar
        // stamps); no child bodies are read under the state lock.
        let (data_dir, summary, epoch) = {
            let st = state.lock().await;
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
        let summary_value =
            serde_json::to_value(&summary).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Bounded admission before the blocking finish queues.
        let permit = session_get_semaphore()
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        let finish_dir = data_dir.clone();
        // Admission may have queued past the budget: recheck before
        // spawning so an expired direct call starts no finish at all.
        check_budget(&started)?;
        let finish_id = id.clone();
        let finish_epoch = epoch.clone();
        let finish_scope = scope.clone();
        let finish_options = read_options.clone();
        let facts_projection = finish_options.project_child_facts;
        let joined = tokio::task::spawn_blocking(move || -> Result<DelegatedRead, String> {
            let _permit = permit;
            let mut read = if runtime_projection {
                sessions::runtime_projection::get_session_runtime_projection_captured(
                    &finish_dir,
                    &finish_id,
                    summary,
                    true,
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
