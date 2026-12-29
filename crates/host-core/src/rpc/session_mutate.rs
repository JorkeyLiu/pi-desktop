//! Off-lock preparation for retained-pack splice history mutations
//! (`session.deleteTailFrom`, scoped turn/after `session.deleteMessagesScoped`).
//!
//! The expensive part of these operations is filesystem proof — layout
//! streams, retained-frame hash/shape verification, compaction-chain
//! restamp checks, and staging the retained-lines owner — none of which
//! needs the global AppState lock: every input is `data_dir` state plus
//! small owned captures. Each attempt therefore captures only
//! `(data_dir, ownership/indexed-roots)` under a brief lock, drops the
//! lock, and prepares the splice in `spawn_blocking`. Before anything is
//! renamed, the brief reacquire re-runs every database guard fresh
//! (session existence, turn ownership and bound, discard guards,
//! dropped revision roots, stored sequence) and the commit itself
//! rechecks the exact captured source stamp — owner, every pack
//! generation, and the snapshot sidecar — inside the session write
//! lock. A moved source or guard input discards the staged proof and
//! retries from a fresh capture; after bounded attempts the operation
//! falls back to the existing locked full path, which re-decides from
//! live state. At most the brief capture/reacquire/commit windows hold
//! the global lock, always in the established order (AppState before
//! session write lock; the session lock is never held while acquiring
//! AppState).
//!
//! Revision-scope deletion is deliberately not routed here: its
//! survivor materialization stays on the locked path, which still
//! applies the survivor-empty splice (`try_splice_scoped_plan`).

use super::*;

use crate::sessions;

const SESSION_MUTATE_MAX_ATTEMPTS: usize = 3;

pub(super) async fn delete_tail_from(
    state: Arc<Mutex<AppState>>,
    session_id: String,
    anchor_message_id: String,
) -> Result<Value, JsonRpcError> {
    // Trimmed before any off-lock decision, mirroring the locked path's
    // INVALID_PARAMS parity (locked `delete_tail_from` trims likewise).
    let anchor_message_id = anchor_message_id.trim().to_string();
    if anchor_message_id.is_empty() {
        return Err(session_collaboration_rpc_err(anyhow!(
            "INVALID_PARAMS: anchorMessageId required"
        )));
    }
    for _attempt in 0..SESSION_MUTATE_MAX_ATTEMPTS {
        // Brief capture: existence + data_dir only. No body is read and
        // no session lock is taken under the state lock here.
        let data_dir = {
            let st = state.lock().await;
            match sessions::session_summary(&st.db, &session_id) {
                Ok(Some(_)) => st.db.data_dir().to_path_buf(),
                _ => break,
            }
        };
        let sid = session_id.clone();
        let anchor = anchor_message_id.clone();
        let dir = data_dir.clone();
        let prepared =
            tokio::task::spawn_blocking(move || sessions::prepare_tail_splice(&dir, &sid, &anchor))
                .await
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        let prepared = match prepared {
            Some(Ok(prepared)) => prepared,
            Some(Err(error)) => return Err(session_collaboration_rpc_err(error)),
            None => break,
        };
        enum Next {
            Done(Value),
            Retry,
            Fallback,
        }
        let next = {
            let st = state.lock().await;
            match sessions::commit_prepared_tail_splice(&st.db, &session_id, prepared)
                .map_err(session_collaboration_rpc_err)?
            {
                sessions::PreparedCommit::Applied(result) => Next::Done(
                    serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
                ),
                sessions::PreparedCommit::Retry => Next::Retry,
                sessions::PreparedCommit::Fallback => Next::Fallback,
            }
        };
        match next {
            Next::Done(value) => return Ok(value),
            Next::Retry => {
                tokio::task::yield_now().await;
                continue;
            }
            Next::Fallback => break,
        }
    }
    let st = state.lock().await;
    let deleted = sessions::delete_tail_from(&st.db, &session_id, &anchor_message_id)
        .map_err(session_collaboration_rpc_err)?;
    serde_json::to_value(deleted).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
}

pub(super) async fn delete_messages_scoped(
    state: Arc<Mutex<AppState>>,
    session_id: String,
    message_id: String,
    scope: String,
    expected_revision: Option<i64>,
) -> Result<Value, JsonRpcError> {
    // Trim before every off-lock decision, mirroring the locked path
    // (`delete_messages_scoped` trims messageId and scope), then mirror
    // its parameter validation exactly: the splice must never silently
    // absorb a revision expectation it does not implement, and an
    // unsupported scope stays INVALID_PARAMS rather than a fallback.
    let message_id = message_id.trim().to_string();
    if message_id.is_empty() {
        return Err(session_collaboration_rpc_err(anyhow!(
            "INVALID_PARAMS: messageId required"
        )));
    }
    let scope = scope.trim().to_string();
    match scope.as_str() {
        "turn" | "after" | "revision" => {}
        other => {
            return Err(session_collaboration_rpc_err(anyhow!(
                "INVALID_PARAMS: unsupported delete scope: {other}"
            )));
        }
    }
    if scope == "revision" {
        match expected_revision {
            Some(value) if value >= 1 => {}
            Some(_) => {
                return Err(session_collaboration_rpc_err(anyhow!(
                    "INVALID_PARAMS: expectedRevision must be a positive integer"
                )));
            }
            None => {
                return Err(session_collaboration_rpc_err(anyhow!(
                    "INVALID_PARAMS: expectedRevision required for revision deletions"
                )));
            }
        }
    } else if expected_revision.is_some() {
        return Err(session_collaboration_rpc_err(anyhow!(
            "INVALID_PARAMS: expectedRevision applies only to revision deletions"
        )));
    }
    // Revision scope keeps the locked path (survivor-empty splices there
    // are handled inside `delete_messages_scoped` itself).
    if scope == "revision" {
        let st = state.lock().await;
        let deleted = sessions::delete_messages_scoped(
            &st.db,
            &session_id,
            &message_id,
            Some(&scope),
            expected_revision,
        )
        .map_err(session_collaboration_rpc_err)?;
        return serde_json::to_value(deleted).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
    }
    for _attempt in 0..SESSION_MUTATE_MAX_ATTEMPTS {
        // Brief capture: data_dir + indexed roots only. Ownership is
        // never loaded whole on this path: the bound is resolved by
        // targeted point lookups in a brief intermediate
        // reacquisition, and commit re-resolves it fresh (Retry on
        // drift, Fallback on ambiguous ownership).
        let capture = {
            let st = state.lock().await;
            match sessions::session_summary(&st.db, &session_id) {
                Ok(Some(_)) => sessions::capture_scoped_splice(&st.db, &session_id)
                    .map(|capture| (st.db.data_dir().to_path_buf(), capture)),
                _ => None,
            }
        };
        let Some((data_dir, capture)) = capture else {
            break;
        };
        // Phase 1, off-lock: one light stream under a source fence.
        // Anchor refusals proven there surface immediately.
        let stream_dir = data_dir.clone();
        let sid = session_id.clone();
        let mid = message_id.clone();
        let scope_c = scope.clone();
        let stream = tokio::task::spawn_blocking(move || {
            sessions::stream_scoped_splice(&stream_dir, &sid, &mid, &scope_c)
        })
        .await
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        let stream = match stream {
            Some(Ok(stream)) => stream,
            Some(Err(error)) => return Err(session_collaboration_rpc_err(error)),
            None => break,
        };
        // Phase 2, brief reacquisition: targeted boundary only.
        let turn_end = {
            let st = state.lock().await;
            sessions::resolve_scoped_splice_turn_end(&st.db, &session_id, &stream)
        };
        let Some(turn_end) = turn_end else {
            break;
        };
        // Phase 3, off-lock: stage the proof over the carried stream.
        let sid = session_id.clone();
        let scope_c = scope.clone();
        let indexed_roots = capture.indexed_roots.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            sessions::stage_scoped_splice(
                &data_dir,
                &sid,
                &scope_c,
                stream,
                turn_end,
                &indexed_roots,
            )
        })
        .await
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        let Some(prepared) = prepared else {
            break;
        };
        enum Next {
            Done(Value),
            Retry,
            Fallback,
        }
        let next = {
            let st = state.lock().await;
            match sessions::commit_prepared_scoped_splice(&st.db, &session_id, prepared)
                .map_err(session_collaboration_rpc_err)?
            {
                sessions::PreparedCommit::Applied(result) => Next::Done(
                    serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
                ),
                sessions::PreparedCommit::Retry => Next::Retry,
                sessions::PreparedCommit::Fallback => Next::Fallback,
            }
        };
        match next {
            Next::Done(value) => return Ok(value),
            Next::Retry => {
                tokio::task::yield_now().await;
                continue;
            }
            Next::Fallback => break,
        }
    }
    // Splice-ineligible shapes (notably a nonempty snapshot sidecar)
    // materialize off-lock under admission before the locked path.
    if let Some(value) =
        delete_scoped_full_off_lock(&state, &session_id, &message_id, &scope).await?
    {
        return Ok(value);
    }
    let st = state.lock().await;
    let deleted = sessions::delete_messages_scoped(
        &st.db,
        &session_id,
        &message_id,
        Some(&scope),
        expected_revision,
    )
    .map_err(session_collaboration_rpc_err)?;
    serde_json::to_value(deleted).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
}

/// Off-lock full materialize for scoped turn/after deletes the splice
/// cannot prove (notably a nonempty Task snapshot sidecar, where the
/// splice must not bypass snapshot semantics). Admission mirrors
/// `session_get`: the per-session gate is acquired before the shared
/// global semaphore, both under the request-budget deadline, and the
/// capture is taken fresh only after both admissions. Preparation
/// (live read with snapshot overlay, guards over captured facts,
/// compaction restamp) runs in `spawn_blocking` holding no AppState
/// lock; commit re-runs every DB guard fresh, then publishes through
/// the stamp-guarded rewrite funnel in a blocking thread. A detached
/// watcher owns the index reseat after publish, so cancelling this
/// future mid-publish can never strand a published file with a stale
/// index (the watcher reseats it the same way the inline path would).
/// Returns `Ok(None)` for any shape only the locked path decides.
async fn delete_scoped_full_off_lock(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    message_id: &str,
    scope: &str,
) -> Result<Option<Value>, JsonRpcError> {
    let started = std::time::Instant::now();
    for _attempt in 0..SESSION_MUTATE_MAX_ATTEMPTS {
        tokio::task::yield_now().await;
        session_get::check_budget(&started)?;
        let session_permit = session_get::session_gate(session_id)
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        session_get::check_budget(&started)?;
        let permit = session_get::session_get_semaphore()
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        session_get::check_budget(&started)?;
        let capture = {
            let st = state.lock().await;
            match sessions::session_summary(&st.db, session_id) {
                Ok(Some(_)) => sessions::capture_scoped_full(&st.db, session_id)
                    .map(|capture| (st.db.data_dir().to_path_buf(), capture)),
                _ => None,
            }
        };
        let Some((data_dir, capture)) = capture else {
            return Ok(None);
        };
        session_get::check_budget(&started)?;
        let sid = session_id.to_string();
        let mid = message_id.to_string();
        let scope_c = scope.to_string();
        let dir = data_dir.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _session_permit = session_permit;
            sessions::prepare_scoped_full(&dir, &sid, &mid, &scope_c, &capture)
        })
        .await
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        let prepared = match prepared {
            Some(Ok(prepared)) => prepared,
            // Never surface a preparation refusal directly: parts of it
            // are proven over captured DB facts (running-turn status,
            // turn ownership) that the file stamp does not cover, so a
            // turn that started or finished after capture can make the
            // verdict stale in either direction. The locked path
            // re-decides from live state with the exact same wording
            // (parity preserved), so any prep error is doubt -> fallback.
            Some(Err(_error)) => return Ok(None),
            None => return Ok(None),
        };
        enum Next {
            Ready,
            Retry,
            Fallback,
            TimedOut,
        }
        let next = {
            let st = state.lock().await;
            if session_get::check_budget(&started).is_err() {
                Next::TimedOut
            } else {
                match sessions::validate_prepared_scoped_full(&st.db, session_id, &prepared)
                    .map_err(session_collaboration_rpc_err)?
                {
                    sessions::PreparedCommit::Applied(()) => Next::Ready,
                    sessions::PreparedCommit::Retry => Next::Retry,
                    sessions::PreparedCommit::Fallback => Next::Fallback,
                }
            }
        };
        match next {
            Next::TimedOut => return Err(session_get::budget_timeout_err()),
            Next::Fallback => return Ok(None),
            Next::Retry => {
                tokio::task::yield_now().await;
                continue;
            }
            Next::Ready => {}
        }
        if prepared.deleted_ids().is_empty() {
            let st = state.lock().await;
            let result = sessions::reseat_prepared_scoped_full(&st.db, session_id, &prepared, None)
                .map_err(session_collaboration_rpc_err)?;
            return Ok(Some(
                serde_json::to_value(result)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
            ));
        }
        // Publish knowledge before the off-lock publish: from here a
        // missing/unavailable intent must not dissolve the fence —
        // the watcher fences every publish/reseat failure, and a
        // stale publish clears the mark below (nothing published).
        {
            let st = state.lock().await;
            // Resolve any prior pending intent (and its in-memory
            // evidence) BEFORE marking/publishing this one: the
            // publish writes its intent at the same path, and must
            // never overwrite unresolved proof of a previous
            // transition. Validate already ensured once; re-ensure
            // at the mark seam so nothing pending survives into this
            // publication.
            sessions::ensure_scoped_delete_recovered(&st.db, session_id)
                .map_err(session_collaboration_rpc_err)?;
            // No payload is known on this path (the publish builds
            // its intent off-lock); knowledge without evidence
            // still fences until strict replay.
            st.db.mark_pending_intent(session_id, None);
        }
        // Publish admission, reacquired fresh (the preparation permits
        // were released with the preparation closure). Expiring here
        // publishes nothing.
        session_get::check_budget(&started)?;
        let session_permit = session_get::session_gate(session_id)
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        session_get::check_budget(&started)?;
        let permit = session_get::session_get_semaphore()
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        session_get::check_budget(&started)?;
        let (publish_tx, publish_rx) =
            tokio::sync::oneshot::channel::<Result<Option<String>, String>>();
        let (reseat_tx, reseat_rx) =
            tokio::sync::oneshot::channel::<Result<Option<Value>, JsonRpcError>>();
        let watcher_state = state.clone();
        let watcher_sid = session_id.to_string();
        let watcher_prepared = prepared.clone();
        tokio::spawn(async move {
            let message = match publish_rx.await {
                Ok(Ok(Some(published_stamp))) => {
                    let reseated = {
                        let st = watcher_state.lock().await;
                        sessions::reseat_prepared_scoped_full(
                            &st.db,
                            &watcher_sid,
                            &watcher_prepared,
                            Some(published_stamp),
                        )
                    };
                    match reseated {
                        Ok(result) => Ok(Some(serde_json::to_value(result).unwrap_or(Value::Null))),
                        Err(error) => {
                            // A failed reseat after publish must fence
                            // until replay reconciles; never serve the
                            // stale index behind the published file.
                            let st = watcher_state.lock().await;
                            st.db.fence_session(&watcher_sid);
                            Err(session_collaboration_rpc_err(error))
                        }
                    }
                }
                Ok(Ok(None)) => {
                    // Stale: the stamp-guarded publish checked the
                    // source before any intent write and published
                    // nothing, so the pending mark is discharged.
                    let st = watcher_state.lock().await;
                    st.db.clear_pending_intent(&watcher_sid);
                    Ok(None)
                }
                Ok(Err(message)) => {
                    let st = watcher_state.lock().await;
                    st.db.fence_session(&watcher_sid);
                    Err(rpc_err(1000, message, "INTERNAL"))
                }
                Err(_) => {
                    let st = watcher_state.lock().await;
                    st.db.fence_session(&watcher_sid);
                    Err(rpc_err(1000, "publish task lost", "INTERNAL"))
                }
            };
            let _ = reseat_tx.send(message);
        });
        let pub_prepared = prepared.clone();
        let pub_dir = data_dir.clone();
        let pub_sid = session_id.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _session_permit = session_permit;
            let outcome = sessions::publish_prepared_scoped_full(&pub_dir, &pub_sid, &pub_prepared)
                .map_err(|e| e.to_string());
            let _ = publish_tx.send(outcome);
        })
        .await;
        match reseat_rx.await {
            Ok(Ok(Some(value))) => return Ok(Some(value)),
            Ok(Ok(None)) => {
                tokio::task::yield_now().await;
                continue;
            }
            Ok(Err(error)) => return Err(error),
            Err(_) => return Err(rpc_err(1000, "reseat watcher lost", "INTERNAL")),
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn ui(value: Value) -> crate::sessions::UiMessage {
        serde_json::from_value(value).unwrap()
    }

    fn msg(
        id: &str,
        role: &str,
        content: &str,
        index: usize,
        extra: Value,
    ) -> crate::sessions::UiMessage {
        let mut value = json!({
            "id": id, "role": role, "content": content,
            "createdAt": format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60),
        });
        if let Value::Object(fields) = extra {
            for (k, v) in fields {
                value[k] = v;
            }
        }
        ui(value)
    }

    /// While a large preparation is deterministically paused mid-proof,
    /// the global state lock stays free for unrelated work, and a
    /// same-session append in that window forces a fresh retry instead
    /// of a stale commit.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn off_lock_tail_preparation_holds_no_global_lock_and_retries_on_stale_source() {
        let data_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data_dir.path()).unwrap()));
        let session_id = {
            let st = state.lock().await;
            let session = sessions::create_session(&st.db, None, None, None, None, None).unwrap();
            let rows = vec![
                msg("u1", "user", "root ask", 0, json!({})),
                msg(
                    "task1",
                    "tool",
                    "",
                    1,
                    json!({
                        "toolName": "Task", "toolCallId": "call-1",
                        "toolResult": {"details": {"delegationId": "del-1", "status": "completed", "result": "completed"}},
                    }),
                ),
                msg(
                    "child1",
                    "assistant",
                    "retained child body",
                    2,
                    json!({ "parentToolCallId": "call-1" }),
                ),
                msg("u2", "user", "second ask", 3, json!({})),
                msg("a2", "assistant", "second answer", 4, json!({})),
            ];
            sessions::replace_messages(&st.db, &session.id, &rows).unwrap();
            session.id
        };

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        crate::transcripts::arm_splice_prep_gate(&session_id, entered_tx, release_rx);

        let task_state = state.clone();
        let task_session = session_id.clone();
        let task = tokio::spawn(async move {
            delete_tail_from(task_state, task_session, "u2".to_string()).await
        });

        // Preparation is paused at the early gate: right after the guarded
        // tail-window read, before the remaining guard reads and any
        // splice staging. An append in this window raced every guard
        // read the preparation relies on.
        let entered = entered_rx.recv_timeout(Duration::from_secs(10));
        assert!(entered.is_ok(), "preparation never reached the gate");

        // The global lock is free: a small unrelated read completes, and
        // a same-session append (which moves the exact source stamp)
        // lands while preparation is still paused.
        let lock = tokio::time::timeout(Duration::from_secs(5), state.lock()).await;
        assert!(lock.is_ok(), "global lock held during off-lock preparation");
        {
            let st = lock.unwrap();
            assert!(sessions::session_summary(&st.db, &session_id)
                .unwrap()
                .is_some());
            sessions::append_message(
                &st.db,
                &session_id,
                &msg("a-late", "assistant", "late answer", 5, json!({})),
                None,
            )
            .unwrap();
        }
        release_tx.send(()).unwrap();

        let result = tokio::time::timeout(Duration::from_secs(30), task)
            .await
            .expect("off-lock delete timed out")
            .expect("off-lock delete task panicked")
            .expect("off-lock delete failed");
        let deleted: Vec<String> = result["deletedIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(deleted, vec!["u2", "a2", "a-late"]);

        let st = state.lock().await;
        let detail = sessions::get_session(&st.db, &session_id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u1", "task1", "child1"]);
        assert_eq!(detail.messages[2].content, "retained child body");
    }

    /// Seed a session whose Task launch row carries an accepted
    /// snapshot (nonempty sidecar), so scoped deletion is splice-
    /// ineligible and must take the off-lock materialize path.
    fn seed_sidecar_session(db: &crate::db::Database) -> String {
        let session = sessions::create_session(db, None, None, None, None, None).unwrap();
        let rows = vec![
            msg("u1", "user", "root ask", 0, json!({})),
            msg(
                "task1",
                "tool",
                "",
                1,
                json!({
                    "toolName": "Task", "toolCallId": "call-1",
                    "toolResult": {"details": {"delegationId": "del-1", "status": "running", "result": "running"}},
                }),
            ),
            msg(
                "child1",
                "assistant",
                "retained child body",
                2,
                json!({ "parentToolCallId": "call-1" }),
            ),
            msg("u2", "user", "second ask", 3, json!({})),
            msg("a2", "assistant", "second answer", 4, json!({})),
        ];
        sessions::replace_messages(db, &session.id, &rows).unwrap();
        let read = crate::transcripts::read_transcript_with_compactions(db.data_dir(), &session.id)
            .unwrap();
        let existing = read
            .messages
            .iter()
            .find(|record| record.id == "task1")
            .unwrap()
            .clone();
        let mut incoming = existing.clone();
        incoming.blocks[0]["text"] = json!("still running");
        crate::transcripts::snapshots::accept(
            db.data_dir(),
            &session.id,
            &existing,
            &incoming,
            "2026-10-11T00:00:09.000Z",
        )
        .unwrap();
        let sidecar =
            crate::transcripts::snapshots::snapshot_path(db.data_dir(), &session.id).unwrap();
        let meta = std::fs::metadata(&sidecar).unwrap();
        assert!(meta.len() > 0, "fixture sidecar must be nonempty");
        session.id
    }

    /// With a nonempty Task snapshot sidecar, scoped deletion stays
    /// splice-ineligible (snapshot semantics are never bypassed), but
    /// the expensive materialize preparation runs off the AppState
    /// lock under admission: while it is deterministically paused,
    /// unrelated lock work completes, and a same-session append in
    /// that window invalidates the preparation instead of being
    /// overwritten by a stale publish.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn off_lock_scoped_full_with_sidecar_holds_no_global_lock_and_retries_on_append() {
        let data_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data_dir.path()).unwrap()));
        let session_id = {
            let st = state.lock().await;
            seed_sidecar_session(&st.db)
        };

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        crate::transcripts::arm_splice_prep_gate(&session_id, entered_tx, release_rx);

        let task_state = state.clone();
        let task_session = session_id.clone();
        let task = tokio::spawn(async move {
            delete_messages_scoped(
                task_state,
                task_session,
                "u2".to_string(),
                "turn".to_string(),
                None,
            )
            .await
        });

        let entered = entered_rx.recv_timeout(Duration::from_secs(10));
        assert!(entered.is_ok(), "preparation never reached the gate");

        let lock = tokio::time::timeout(Duration::from_secs(5), state.lock()).await;
        assert!(lock.is_ok(), "global lock held during off-lock preparation");
        {
            let st = lock.unwrap();
            assert!(sessions::session_summary(&st.db, &session_id)
                .unwrap()
                .is_some());
            sessions::append_message(
                &st.db,
                &session_id,
                &msg("a-late", "assistant", "late answer", 5, json!({})),
                None,
            )
            .unwrap();
        }
        release_tx.send(()).unwrap();

        let result = tokio::time::timeout(Duration::from_secs(30), task)
            .await
            .expect("off-lock delete timed out")
            .expect("off-lock delete task panicked")
            .expect("off-lock delete failed");
        let deleted: Vec<String> = result["deletedIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(deleted, vec!["u2", "a2", "a-late"]);

        let st = state.lock().await;
        let detail = sessions::get_session(&st.db, &session_id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u1", "task1", "child1"]);
        assert_eq!(detail.messages[2].content, "retained child body");
        // Snapshot semantics preserved: the overlaid Task text is in
        // the authoritative transcript after the rewrite.
        let path = crate::transcripts::transcript_path(st.db.data_dir(), &session_id).unwrap();
        let owner = std::fs::read_to_string(&path).unwrap();
        assert!(owner.contains("still running"), "snapshot overlay lost");
        assert!(!owner.contains("second ask"), "discarded row survived");
    }

    /// Cancelling an off-lock scoped-full preparation before publish
    /// leaves the transcript byte-identical and no temp files behind:
    /// the preparation closure's session permit is the deterministic
    /// completion signal (acquiring the gate proves it finished).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn off_lock_scoped_full_cancellation_leaves_no_temp_and_no_mutation() {
        let data_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data_dir.path()).unwrap()));
        let session_id = {
            let st = state.lock().await;
            seed_sidecar_session(&st.db)
        };
        // This test targets the scoped-full preparation specifically.
        // A producer-shaped sidecar now splices instead, so drift the
        // filed snapshot's meta (a non-producer overlay the splice
        // declines) to keep the delete on the scoped-full path whose
        // gate and session permit synchronize the cancellation below.
        {
            let st = state.lock().await;
            let sidecar = crate::transcripts::transcript_path(st.db.data_dir(), &session_id)
                .unwrap()
                .with_extension("snapshots.jsonl");
            // Append (never rewrite in place: the snapshot cache is
            // inode-keyed and tail-scans, so an edited line would be
            // invisible) a later snapshot for the same call whose meta
            // drifts from the launch row.
            let text = std::fs::read_to_string(&sidecar).unwrap();
            let mut line: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
            line["message"]["meta"] = serde_json::json!({"drift": true});
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&sidecar)
                .unwrap();
            use std::io::Write as _;
            writeln!(file, "{line}").unwrap();
        }
        let (path, before) = {
            let st = state.lock().await;
            let path = crate::transcripts::transcript_path(st.db.data_dir(), &session_id).unwrap();
            (path.clone(), std::fs::read(&path).unwrap())
        };

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        crate::transcripts::arm_splice_prep_gate(&session_id, entered_tx, release_rx);

        let task_state = state.clone();
        let task_session = session_id.clone();
        let task = tokio::spawn(async move {
            delete_messages_scoped(
                task_state,
                task_session,
                "u2".to_string(),
                "turn".to_string(),
                None,
            )
            .await
        });

        let entered = entered_rx.recv_timeout(Duration::from_secs(10));
        assert!(entered.is_ok(), "preparation never reached the gate");
        task.abort();
        release_tx.send(()).unwrap();

        // The preparation closure held the per-session gate; acquiring
        // it proves the orphaned preparation ran to completion and
        // released admission without publishing.
        let permit = tokio::time::timeout(
            Duration::from_secs(10),
            session_get::session_gate(&session_id).acquire_owned(),
        )
        .await
        .expect("preparation never released the session gate")
        .unwrap();
        drop(permit);

        let after = std::fs::read(&path).unwrap();
        assert_eq!(
            after, before,
            "cancelled preparation mutated the transcript"
        );
        let session_dir = path.parent().unwrap();
        let temps: Vec<_> = std::fs::read_dir(session_dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp"))
            .collect();
        assert!(temps.is_empty(), "temp files left behind: {temps:?}");
    }
    /// Locked-path parity: messageId/scope are trimmed before every off-lock
    /// decision, and validation failures answer the locked path's exact
    /// INVALID_PARAMS wording instead of falling through to a fallback.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn scoped_delete_trims_and_validates_with_locked_parity() {
        let data_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data_dir.path()).unwrap()));
        let session_id = {
            let st = state.lock().await;
            let session = sessions::create_session(&st.db, None, None, None, None, None).unwrap();
            let rows = vec![
                msg("u1", "user", "root ask", 0, json!({})),
                msg("a1", "assistant", "root answer", 1, json!({})),
                msg("u2", "user", "second ask", 2, json!({})),
                msg("a2", "assistant", "second answer", 3, json!({})),
            ];
            sessions::replace_messages(&st.db, &session.id, &rows).unwrap();
            session.id
        };

        let err = delete_messages_scoped(
            state.clone(),
            session_id.clone(),
            "  ".to_string(),
            "turn".to_string(),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1002);
        assert!(
            err.message.contains("INVALID_PARAMS: messageId required"),
            "{}",
            err.message
        );

        let err = delete_messages_scoped(
            state.clone(),
            session_id.clone(),
            "u2".to_string(),
            " bogus ".to_string(),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1002);
        assert!(
            err.message
                .contains("INVALID_PARAMS: unsupported delete scope: bogus"),
            "{}",
            err.message
        );

        let err = delete_messages_scoped(
            state.clone(),
            session_id.clone(),
            "u2".to_string(),
            " turn ".to_string(),
            Some(1),
        )
        .await
        .unwrap_err();
        assert!(
            err.message
                .contains("INVALID_PARAMS: expectedRevision applies only to revision deletions"),
            "{}",
            err.message
        );

        let err = delete_messages_scoped(
            state.clone(),
            session_id.clone(),
            "u2".to_string(),
            "revision".to_string(),
            None,
        )
        .await
        .unwrap_err();
        assert!(
            err.message
                .contains("INVALID_PARAMS: expectedRevision required for revision deletions"),
            "{}",
            err.message
        );

        // Trimmed ids/scopes take the off-lock path successfully.
        let result = delete_messages_scoped(
            state.clone(),
            session_id.clone(),
            " u2 ".to_string(),
            " turn ".to_string(),
            None,
        )
        .await
        .unwrap();
        let deleted: Vec<String> = result["deletedIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(deleted, vec!["u2", "a2"]);
    }

    /// The off-lock scoped splice resolves its turn bound with
    /// targeted ownership: a steering successor proven to share the
    /// anchor turn stays inside the turn, and a still-running turn
    /// owning only retained rows does not block the discard.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn off_lock_scoped_splice_uses_targeted_ownership() {
        let data_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data_dir.path()).unwrap()));
        let session_id = {
            let st = state.lock().await;
            let session = sessions::create_session(&st.db, None, None, None, None, None).unwrap();
            let turn1 = sessions::begin_turn(&st.db, &session.id, None, None).unwrap();
            let mut steer = msg("steer", "user", "steered ask", 4, json!({}));
            steer.steering = Some(true);
            for row in [
                msg("u1", "user", "root ask", 0, json!({})),
                msg("a1", "assistant", "root answer", 1, json!({})),
                msg("u2", "user", "second ask", 2, json!({})),
                msg("a2", "assistant", "second answer", 3, json!({})),
                steer,
                msg("a3", "assistant", "steered answer", 5, json!({})),
            ] {
                sessions::append_message(&st.db, &session.id, &row, Some(&turn1)).unwrap();
            }
            sessions::end_turn(&st.db, &turn1, "completed", None, None, false).unwrap();
            // A retained turn that stays running: the targeted guard
            // looks up the discarded ids, finds none owned by it, and
            // lets the splice apply.
            let running = sessions::begin_turn(&st.db, &session.id, None, None).unwrap();
            for row in [
                msg("u4", "user", "third ask", 6, json!({})),
                msg("a4", "assistant", "third answer", 7, json!({})),
            ] {
                sessions::append_message(&st.db, &session.id, &row, Some(&running)).unwrap();
            }
            session.id
        };
        let result = delete_messages_scoped(
            state.clone(),
            session_id.clone(),
            "u2".to_string(),
            "turn".to_string(),
            None,
        )
        .await
        .unwrap();
        let deleted: Vec<String> = result["deletedIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(deleted, vec!["u2", "a2", "steer", "a3"]);
        let st = state.lock().await;
        let detail = sessions::get_session(&st.db, &session_id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u1", "a1", "u4", "a4"]);
    }

    /// An empty scoped-full reseat revalidates stamp + stored
    /// sequence at reseat time. An append between validate and reseat
    /// must be counted from the live file, not the prepared snapshot.
    #[test]
    fn scoped_full_empty_reseat_recounts_after_append_between_validate_and_reseat() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let rows = vec![
            msg("u1", "user", "root ask", 0, json!({})),
            msg("a1", "assistant", "root answer", 1, json!({})),
            msg("u2", "user", "last ask", 2, json!({})),
        ];
        sessions::replace_messages(&db, &session.id, &rows).unwrap();

        let capture = sessions::capture_scoped_full(&db, &session.id).unwrap();
        let prepared =
            sessions::prepare_scoped_full(db.data_dir(), &session.id, "u2", "after", &capture)
                .expect("eligible preparation")
                .unwrap();
        assert!(prepared.deleted_ids().is_empty());
        assert!(matches!(
            sessions::validate_prepared_scoped_full(&db, &session.id, &prepared).unwrap(),
            sessions::PreparedCommit::Applied(())
        ));

        sessions::append_message(
            &db,
            &session.id,
            &msg("a-late", "assistant", "late answer", 3, json!({})),
            None,
        )
        .unwrap();

        let result =
            sessions::reseat_prepared_scoped_full(&db, &session.id, &prepared, None).unwrap();
        assert!(result.deleted_ids.is_empty());
        assert_eq!(
            result.kept_count, 4,
            "stale prepared count survived the append"
        );
        let detail = sessions::get_session(&db, &session.id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u1", "a1", "u2", "a-late"]);
    }

    /// An inflight checkpoint that appears after tail preparation
    /// (it is not covered by the source stamp) refuses the splice commit
    /// as Fallback with nothing renamed; the locked path owns the refusal.
    #[test]
    fn tail_splice_commit_rechecks_inflight_and_falls_back_without_renaming() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let rows = vec![
            msg("u1", "user", "root ask", 0, json!({})),
            msg("a1", "assistant", "root answer", 1, json!({})),
            msg("u2", "user", "second ask", 2, json!({})),
            msg("a2", "assistant", "second answer", 3, json!({})),
        ];
        sessions::replace_messages(&db, &session.id, &rows).unwrap();

        let prepared = sessions::prepare_tail_splice(db.data_dir(), &session.id, "u2")
            .expect("eligible preparation")
            .unwrap();
        sessions::save_inflight_message(
            &db,
            &session.id,
            None,
            &msg("a-stream", "assistant", "streaming…", 4, json!({})),
        )
        .unwrap();
        assert!(
            crate::transcripts::read_inflight(db.data_dir(), &session.id)
                .unwrap()
                .is_some(),
            "fixture inflight checkpoint missing"
        );

        let outcome = sessions::commit_prepared_tail_splice(&db, &session.id, prepared).unwrap();
        assert!(matches!(outcome, sessions::PreparedCommit::Fallback));
        let detail = sessions::get_session(&db, &session.id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["u1", "a1", "u2", "a2"],
            "fallback commit renamed the splice"
        );

        crate::transcripts::remove_inflight(db.data_dir(), &session.id).unwrap();
        let prepared = sessions::prepare_tail_splice(db.data_dir(), &session.id, "u2")
            .expect("eligible preparation")
            .unwrap();
        let outcome = sessions::commit_prepared_tail_splice(&db, &session.id, prepared).unwrap();
        assert!(matches!(outcome, sessions::PreparedCommit::Applied(_)));
        let detail = sessions::get_session(&db, &session.id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u1", "a1"]);
    }
    /// Revision delete (active v2 removed, v1 restored) reseats only the
    /// suffix: the unchanged prefix's index/FTS rows are never deleted
    /// and reinserted. Measured with sqlite total_changes — a full
    /// reseat changes at least 2*(live+combined) rows (DELETE+INSERT,
    /// FTS triggers included), the suffix path only
    /// 2*(discarded+inserted) plus the family/session bookkeeping.
    #[test]
    fn revision_delete_reseats_suffix_only_and_keeps_prefix_searchable() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.sqlite");
        let db = crate::db::Database::open(&db_path).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let sid = session.id.clone();
        for (id, role, content, i) in [
            ("u0", "user", "root ask", 0),
            ("a0", "assistant", "prefix answer needleword", 1),
            ("u00", "user", "earlier ask", 2),
            ("a00", "assistant", "earlier answer", 3),
        ] {
            sessions::append_message(&db, &sid, &msg(id, role, content, i, json!({})), None)
                .unwrap();
        }
        let mut root1 = msg("u1", "user", "redo it", 4, json!({}));
        root1.revision_root_id = Some("u1".to_string());
        let reply1 = msg(
            "a1v1",
            "assistant",
            "first answer uniquealpha",
            5,
            json!({}),
        );
        let branch1 = vec![root1.clone(), reply1];
        let mut root2 = root1.clone();
        let reply2 = msg(
            "a2v2",
            "assistant",
            "second answer uniquebeta",
            6,
            json!({}),
        );
        let branch2 = vec![root2.clone(), reply2.clone()];
        sessions::save_message_revision(&db, &sid, "u1", &branch1, false).unwrap();
        sessions::save_message_revision(&db, &sid, "u1", &branch2, true).unwrap();
        root2.revision_count = Some(2);
        root2.active_revision = Some(2);
        sessions::append_message(&db, &sid, &root2, None).unwrap();
        sessions::append_message(&db, &sid, &reply2, None).unwrap();

        let fts_count = |db: &crate::db::Database, term: &str| -> i64 {
            db.conn()
                .query_row(
                    "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?1",
                    rusqlite::params![term],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert_eq!(fts_count(&db, "needleword"), 1);
        assert_eq!(fts_count(&db, "uniquebeta"), 1);

        let before = db.conn().total_changes();
        let result =
            sessions::delete_messages_scoped(&db, &sid, "u1", Some("revision"), Some(2)).unwrap();
        let delta = db.conn().total_changes() - before;
        assert_eq!(
            result.deleted_ids,
            vec!["u1".to_string(), "a2v2".to_string()]
        );
        // Live rows before: 6 (4 prefix + u1 + a2v2); combined after: 6.
        // Measured on this fixture: the full reseat changes 68 rows;
        // the suffix path changes 28 (suffix DELETE/INSERT + FTS
        // triggers + family/session bookkeeping).
        assert!(
            delta <= 40,
            "revision delete reseated more than the suffix: total_changes delta {delta}"
        );

        let detail = sessions::get_session(&db, &sid).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u0", "a0", "u00", "a00", "u1", "a1v1"]);
        let root = detail.messages.iter().find(|m| m.id == "u1").unwrap();
        assert_eq!(root.active_revision, Some(1));
        assert_eq!(
            fts_count(&db, "needleword"),
            1,
            "prefix FTS row lost/duplicated"
        );
        assert_eq!(
            fts_count(&db, "uniquealpha"),
            1,
            "restored branch not searchable"
        );
        assert_eq!(
            fts_count(&db, "uniquebeta"),
            0,
            "discarded branch still searchable"
        );

        drop(db);
        let db = crate::db::Database::open(&db_path).unwrap();
        let detail = sessions::get_session(&db, &sid).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u0", "a0", "u00", "a00", "u1", "a1v1"]);
        assert_eq!(fts_count(&db, "needleword"), 1);
        assert_eq!(fts_count(&db, "uniquealpha"), 1);
    }
    /// Two-revision fixture: 4-row prefix, branches v1/v2 saved, v2 live.
    fn seed_two_revision_session(db: &crate::db::Database) -> String {
        let session = sessions::create_session(db, None, None, None, None, None).unwrap();
        let sid = session.id.clone();
        for (id, role, content, i) in [
            ("u0", "user", "root ask", 0),
            ("a0", "assistant", "prefix answer needleword", 1),
            ("u00", "user", "earlier ask", 2),
            ("a00", "assistant", "earlier answer", 3),
        ] {
            sessions::append_message(db, &sid, &msg(id, role, content, i, json!({})), None)
                .unwrap();
        }
        let mut root1 = msg("u1", "user", "redo it", 4, json!({}));
        root1.revision_root_id = Some("u1".to_string());
        let reply1 = msg(
            "a1v1",
            "assistant",
            "first answer uniquealpha",
            5,
            json!({}),
        );
        let branch1 = vec![root1.clone(), reply1];
        let mut root2 = root1.clone();
        let reply2 = msg(
            "a2v2",
            "assistant",
            "second answer uniquebeta",
            6,
            json!({}),
        );
        let branch2 = vec![root2.clone(), reply2.clone()];
        sessions::save_message_revision(db, &sid, "u1", &branch1, false).unwrap();
        sessions::save_message_revision(db, &sid, "u1", &branch2, true).unwrap();
        root2.revision_count = Some(2);
        root2.active_revision = Some(2);
        sessions::append_message(db, &sid, &root2, None).unwrap();
        sessions::append_message(db, &sid, &reply2, None).unwrap();
        sid
    }

    fn fts_match_count(db: &crate::db::Database, term: &str) -> i64 {
        db.conn()
            .query_row(
                "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?1",
                rusqlite::params![term],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// Activation (v2 live -> v1 restored) uses the same suffix-only
    /// reseat inside its transaction: measured total_changes stays far
    /// below the full-reseat baseline, prefix FTS survives exactly once,
    /// and the result is durable across reopen.
    #[test]
    fn revision_activate_reseats_suffix_only_and_keeps_prefix_searchable() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.sqlite");
        let db = crate::db::Database::open(&db_path).unwrap();
        let sid = seed_two_revision_session(&db);
        let prefix: Vec<sessions::UiMessage> = sessions::get_session(&db, &sid)
            .unwrap()
            .unwrap()
            .messages
            .into_iter()
            .take(4)
            .collect();

        let before = db.conn().total_changes();
        let combined = sessions::activate_message_revision(&db, &sid, "u1", 1, &prefix).unwrap();
        let delta = db.conn().total_changes() - before;
        assert!(
            delta <= 48,
            "revision activate reseated more than the suffix: total_changes delta {delta}"
        );
        let ids: Vec<&str> = combined.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u0", "a0", "u00", "a00", "u1", "a1v1"]);
        let root = combined.iter().find(|m| m.id == "u1").unwrap();
        assert_eq!(root.active_revision, Some(1));
        assert_eq!(fts_match_count(&db, "needleword"), 1);
        assert_eq!(fts_match_count(&db, "uniquealpha"), 1);
        assert_eq!(fts_match_count(&db, "uniquebeta"), 0);

        drop(db);
        let db = crate::db::Database::open(&db_path).unwrap();
        let detail = sessions::get_session(&db, &sid).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u0", "a0", "u00", "a00", "u1", "a1v1"]);
        assert_eq!(fts_match_count(&db, "needleword"), 1);
    }

    /// A drifted prefix column refuses the suffix reseat; the full
    /// reseat runs instead and repairs the index from the transcript.
    #[test]
    fn revision_delete_drifted_prefix_falls_back_and_repairs() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("test.sqlite")).unwrap();
        let sid = seed_two_revision_session(&db);
        db.conn()
            .execute(
                "UPDATE messages SET text = 'stale drift' WHERE session_id = ?1 AND id = 'a0'",
                rusqlite::params![sid],
            )
            .unwrap();

        let result =
            sessions::delete_messages_scoped(&db, &sid, "u1", Some("revision"), Some(2)).unwrap();
        assert_eq!(
            result.deleted_ids,
            vec!["u1".to_string(), "a2v2".to_string()]
        );
        let text: String = db
            .conn()
            .query_row(
                "SELECT text FROM messages WHERE session_id = ?1 AND id = 'a0'",
                rusqlite::params![sid],
                |row| row.get(0),
            )
            .unwrap();
        assert!(text.contains("needleword"), "drift not repaired: {text}");
        assert_eq!(fts_match_count(&db, "needleword"), 1);
        assert_eq!(fts_match_count(&db, "uniquealpha"), 1);
        assert_eq!(fts_match_count(&db, "uniquebeta"), 0);
    }

    /// Verifier units: exact prefix proves `Some(len)`; duplicate ids,
    /// stored-column drift, and a first-row divergence refuse (`None`);
    /// a snapshot overlay that changes a later prefix row truncates the
    /// proven prefix before that row (suffix reseat covers it).
    #[test]
    fn revision_suffix_verifier_proves_prefix_and_refuses_doubt() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let sid = session.id.clone();
        let rows = vec![
            msg("u0", "user", "root ask", 0, json!({})),
            msg(
                "task1",
                "tool",
                "",
                1,
                json!({
                    "toolName": "Task", "toolCallId": "call-1",
                    "toolResult": {"details": {"delegationId": "del-1", "status": "running", "result": "running"}},
                }),
            ),
            msg("a1", "assistant", "prefix answer needleword", 2, json!({})),
        ];
        sessions::replace_messages(&db, &sid, &rows).unwrap();
        let records_texts = |uis: &[sessions::UiMessage]| {
            let mut records = Vec::new();
            let mut texts = Vec::new();
            for ui in uis {
                let (record, text) = sessions::ui_to_record(ui);
                records.push(record);
                texts.push(text);
            }
            (records, texts)
        };
        let verify = |live: &[sessions::UiMessage], combined: &[sessions::UiMessage]| {
            let (records, texts) = records_texts(combined);
            sessions::revision_suffix_reseat_start(
                db.conn(),
                &sid,
                live,
                combined,
                &records,
                &texts,
            )
        };

        assert_eq!(verify(&rows, &rows), Some(3));

        let mut dup = rows.clone();
        dup.push(rows[2].clone());
        assert_eq!(verify(&rows, &dup), None, "duplicate ids must refuse");

        let mut diverged = rows.clone();
        diverged[0].content = "edited ask".to_string();
        assert_eq!(
            verify(&rows, &diverged),
            None,
            "first-row divergence must refuse"
        );

        db.conn()
            .execute(
                "UPDATE messages SET text = 'stale drift' WHERE session_id = ?1 AND id = 'a1'",
                rusqlite::params![sid],
            )
            .unwrap();
        assert_eq!(
            verify(&rows, &rows),
            None,
            "drifted stored column must refuse"
        );
        db.conn()
            .execute(
                "UPDATE messages SET text = 'prefix answer needleword' WHERE session_id = ?1 AND id = 'a1'",
                rusqlite::params![sid],
            )
            .unwrap();
        assert_eq!(verify(&rows, &rows), Some(3));

        // Accepted snapshot changes the Task row in the live read only:
        // the proven prefix stops before it.
        let read =
            crate::transcripts::read_transcript_with_compactions(db.data_dir(), &sid).unwrap();
        let existing = read
            .messages
            .iter()
            .find(|r| r.id == "task1")
            .unwrap()
            .clone();
        let mut incoming = existing.clone();
        incoming.blocks[0]["text"] = json!("still running");
        crate::transcripts::snapshots::accept(
            db.data_dir(),
            &sid,
            &existing,
            &incoming,
            "2026-10-11T00:00:09.000Z",
        )
        .unwrap();
        let mut overlayed_records = read.messages.clone();
        crate::transcripts::snapshots::overlay(db.data_dir(), &sid, &mut overlayed_records)
            .unwrap();
        let overlayed: Vec<sessions::UiMessage> = overlayed_records
            .into_iter()
            .map(sessions::record_to_ui)
            .collect();
        assert_eq!(
            verify(&overlayed, &rows),
            Some(1),
            "snapshot-changed row must fall in the reseated suffix"
        );
    }
    /// A running-turn CONFLICT proven over captured facts is stale
    /// once the turn finishes (DB status is not under the file stamp).
    /// The preparation error must not surface terminally: the locked
    /// oracle re-decides and the delete goes through.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn scoped_full_stale_running_turn_conflict_falls_back_to_locked_oracle() {
        let data_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data_dir.path()).unwrap()));
        let session_id = {
            let st = state.lock().await;
            let sid = seed_sidecar_session(&st.db);
            st.db
                .conn()
                .execute(
                    "INSERT INTO turns (id, session_id, started_at) VALUES ('turn-u2', ?1, 1)",
                    rusqlite::params![sid],
                )
                .unwrap();
            st.db
                .conn()
                .execute(
                    "UPDATE messages SET turn_id = 'turn-u2' WHERE session_id = ?1 AND id IN ('u2', 'a2')",
                    rusqlite::params![sid],
                )
                .unwrap();
            sid
        };

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        crate::transcripts::arm_splice_prep_gate(&session_id, entered_tx, release_rx);
        let task_state = state.clone();
        let task_session = session_id.clone();
        let task = tokio::spawn(async move {
            delete_messages_scoped(
                task_state,
                task_session,
                "u2".to_string(),
                "turn".to_string(),
                None,
            )
            .await
        });
        let entered = entered_rx.recv_timeout(Duration::from_secs(10));
        assert!(entered.is_ok(), "preparation never reached the gate");

        // The turn finishes while preparation is paused: the captured
        // running-turn fact is now stale.
        {
            let st = state.lock().await;
            st.db
                .conn()
                .execute(
                    "UPDATE turns SET status = 'completed' WHERE id = 'turn-u2'",
                    [],
                )
                .unwrap();
        }
        release_tx.send(()).unwrap();

        let result = tokio::time::timeout(Duration::from_secs(30), task)
            .await
            .expect("delete timed out")
            .expect("delete task panicked")
            .expect("stale running-turn conflict surfaced instead of locked re-decision");
        let deleted: Vec<String> = result["deletedIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(deleted, vec!["u2", "a2"]);
        let st = state.lock().await;
        let detail = sessions::get_session(&st.db, &session_id).unwrap().unwrap();
        let ids: Vec<&str> = detail.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["u1", "task1", "child1"]);
    }
}
