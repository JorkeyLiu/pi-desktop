//! Local session statistics: a narrow, off-lock projection of the own
//! (top-level) transcript rows `session-timing` aggregates.
//!
//! `session.getStatistics` answers legacy timing/usage callers without
//! transferring message bodies: for the physical prefix
//! `[0, messageBefore)` it returns one stats row per own message id —
//! canonical keep-last content at the first slot, exactly the dedupe
//! every canonical transcript read applies — plus whether that
//! canonical sequence starts at a boundary (its first row is an own
//! `user`/`system` row). Aggregation stays in the renderer
//! (`sumSessionTiming`); this host only projects fields.
//!
//! Field conversion mirrors `sessions::record_to_ui` for the projected
//! subset only (meta `status`/`usage`/durations/`throughput`, and for
//! `tool` rows the first `tool_call` block's
//! `status`/`completedAt`/`durationMs`). Ownership mirrors the JS
//! truth: a row is nested when `parentToolCallId` or
//! `nestedParentToolCallId` is a non-empty string; an empty string or
//! a non-string value mirrors an absent field and stays own. Rows are
//! read with a one-pass selective projection — content, thinking,
//! tool args/results and every other block field are skipped by the
//! deserializer, never materialised. Packed child rows are classified
//! from the layout's `child_ref` identity alone: their owner lines are
//! not read, their pack frames are never opened, and no child body
//! crosses this boundary. Inline child lines inside the prefix are
//! parsed only for identity/ownership (conflict detection below).
//!
//! Optional `boundaryMessageId` anchors the prefix to the live window
//! it will be folded with (the renderer passes that window's first
//! row id, which sits at physical row `messageBefore`): that row must
//! exist and carry exactly the anchor id, verified with one selective
//! line read — a layout-proven child row there mismatches without
//! opening its pack. A mismatch (moved prefix, deleted boundary,
//! out-of-range cursor) fails `STALE_BOUNDARY` instead of silently
//! mixing a stale prefix into the window. Without the anchor the
//! clamp semantics above apply unchanged.
//!
//! A message id that appears as both an own row and a child row inside
//! the prefix cannot be represented without silently diverging from
//! the canonical full-read projection (which keeps the last copy and
//! then filters nested rows in JS), so the narrow read declines with
//! the typed `unsupportedReason: "ambiguousMessageIdentity"` verdict
//! instead of guessing — as it does for a legacy packed ref whose id
//! is still unprovable after the one layout rebuild
//! (`"legacyPackedIdentity"`), and for a source that keeps moving
//! past the bounded attempt budget (`"unstableSource"`). These
//! reasons carry no rows and leak nothing from any message body;
//! the caller falls back to the legacy read outside this RPC's
//! permits. Genuine I/O/decode failures still surface unchanged as
//! errors and are never converted into an unsupported verdict. A
//! candidate line without a string `id` likewise fails (canonical
//! reads cannot decode such a line either) instead of synthesising
//! one.
//!
//! Task snapshot overlays never change this projection: the snapshot
//! write path clones the launch row and copies only the first
//! tool_call block's `result`/`text` from the incoming snapshot, so
//! every projected field (meta status/usage/durations, first-block
//! status/completedAt/durationMs) is identical with or without the
//! overlay. Snapshot sidecars are therefore not opened here at all,
//! and a settlement landing mid-read changes no projected field, so
//! it does not invalidate the capture either.
//!
//! Execution mirrors the delegated `session.get` finish: capture
//! `(data_dir, summary, owner stamp)` under a brief lock, project
//! in `spawn_blocking` holding no global lock, then revalidate under
//! a brief reacquire. Whole attempts retry at most once (two
//! projection attempts total); a source still moving after the
//! second attempt declines as `unstableSource` rather than
//! retrying until the request deadline. Pack generations and the
//! snapshot sidecar are deliberately not part of the epoch: neither
//! is read here, so neither may invalidate a projection.
//! Real I/O and decode failures surface unchanged as `INTERNAL`;
//! only `id`/`messageBefore` shape problems are `INVALID_PARAMS`.

use super::*;

use anyhow::{anyhow, Context, Result};
use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Seek, SeekFrom};

/// One projected stats row: the `UiMessage` subset timing/usage
/// aggregation reads. `providerWaitMs` is deliberately absent — the
/// host never persisted it, so it is never synthesised here.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatsRow {
    id: String,
    role: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_stream_duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    throughput: Option<sessions::ThroughputTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<sessions::MessageUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_duration_ms: Option<i64>,
}

/// The anchor row at `messageBefore` does not carry the requested
/// `boundaryMessageId` (or does not exist, or is a child row). Kept
/// distinct from genuine read failures so the RPC layer can answer
/// `STALE_BOUNDARY` instead of `INTERNAL`.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct StaleBoundary(String);

/// The narrow read cannot represent this transcript shape: the same
/// message id is both an own row and a child row inside the prefix,
/// so no stats projection can match canonical dedupe-then-filter
/// semantics. This is a typed, caller-visible compatibility verdict
/// (the main process falls back to the legacy read), never a guess,
/// and it is kept strictly distinct from every anyhow I/O/decode
/// failure so genuine errors can never be swallowed as unsupported.
/// The payload is the wire reason only — opaque, leaking nothing
/// from any message body.
#[derive(Debug, thiserror::Error)]
#[error("ambiguousMessageIdentity")]
struct AmbiguousIdentity;

impl AmbiguousIdentity {
    fn into_anyhow() -> anyhow::Error {
        AmbiguousIdentity.into()
    }
}

/// A legacy packed `child_ref` whose indexed id is empty even after
/// the one allowed layout rebuild: cross-owner identity cannot be
/// proven for that row from the layout alone, so the narrow read
/// declines it (typed, like [`AmbiguousIdentity`]) instead of
/// silently skipping the identity check. Genuine I/O/decode
/// failures on the same path still surface unchanged.
#[derive(Debug, thiserror::Error)]
#[error("legacyPackedIdentity")]
struct LegacyPackedIdentity;

impl LegacyPackedIdentity {
    fn into_anyhow() -> anyhow::Error {
        LegacyPackedIdentity.into()
    }
}

/// Failure channel out of the blocking projection: a stale anchor is
/// reported as such; everything else surfaces unchanged.
#[derive(Debug)]
struct StatsFailure {
    stale: bool,
    timeout: bool,
    /// A known unsupported-representation verdict: the exact wire
    /// reason (`ambiguousMessageIdentity` / `legacyPackedIdentity`).
    /// Typed through the whole failure channel so it can never be
    /// confused with an anyhow I/O/decode error (`unsupported` is
    /// `None` for every genuine failure).
    unsupported: Option<&'static str>,
    message: String,
}

impl StatsFailure {
    fn stale(message: String) -> Self {
        Self {
            stale: true,
            timeout: false,
            unsupported: None,
            message,
        }
    }

    fn unsupported(reason: &'static str) -> Self {
        Self {
            stale: false,
            timeout: false,
            unsupported: Some(reason),
            message: reason.to_string(),
        }
    }

    fn other(error: anyhow::Error) -> Self {
        Self {
            stale: false,
            timeout: error
                .chain()
                .any(|cause| cause.to_string().contains("HOST_RPC_TIMEOUT")),
            unsupported: None,
            message: error.to_string(),
        }
    }

    fn timeout(message: String) -> Self {
        Self {
            stale: false,
            timeout: true,
            unsupported: None,
            message,
        }
    }
}

fn stale_boundary_err(message: String) -> JsonRpcError {
    rpc_err(1008, message, "STALE_BOUNDARY")
}

struct StatsOutcome {
    rows: Vec<StatsRow>,
    starts_with_boundary: bool,
}

/// Selective one-pass projection of one inline transcript message
/// line. Only the identity, role, creation stamp, meta bag (the
/// usage accounting ledger rides verbatim, exactly as
/// `record_to_ui` clones it) and — for tool rows — the first
/// `tool_call` block's three stats fields are captured; every other
/// block field (text, thinking, args, result, attachments) is
/// skipped by the deserializer without materialising.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatsLineProbe {
    id: Option<Value>,
    role: String,
    created_at: String,
    #[serde(default)]
    meta: Option<Value>,
    #[serde(default)]
    blocks: BlocksProbe,
}

/// Scalar stats fields of the first `tool_call` block of a line:
/// the only block data `record_to_ui`'s tool projection reads.
#[derive(Debug, Default, Clone)]
struct FirstToolCallStats {
    status: Option<Value>,
    completed_at: Option<Value>,
    duration_ms: Option<Value>,
}

/// Selective `blocks` probe mirroring the canonical tolerance:
/// `record_to_ui` ignores a non-array `blocks` and non-object block
/// entries, so this visitor does the same — only the first
/// `tool_call` object's `status`/`completedAt`/`durationMs` fields
/// are captured, everything else (args, result, text, thinking,
/// attachments, nested bodies) is skipped as `IgnoredAny` without
/// materialising. Malformed JSON still fails the line decode.
#[derive(Debug, Default, Clone)]
struct BlocksProbe(Option<FirstToolCallStats>);

#[derive(Deserialize)]
enum BlockKey {
    #[serde(rename = "type")]
    Type,
    #[serde(rename = "status")]
    Status,
    #[serde(rename = "completedAt")]
    CompletedAt,
    #[serde(rename = "durationMs")]
    DurationMs,
    #[serde(other)]
    Other,
}

/// One block entry: `Some(stats)` only for the first `tool_call`
/// object; every other shape (non-object entry, other block types)
/// yields `None`, exactly like the canonical scan that ignores them.
struct BlockElemProbe(Option<FirstToolCallStats>);

impl<'de> Deserialize<'de> for BlockElemProbe {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct BlockElemVisitor;
        impl<'de> Visitor<'de> for BlockElemVisitor {
            type Value = BlockElemProbe;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a transcript block entry")
            }

            fn visit_map<A>(self, mut map: A) -> std::result::Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut kind: Option<Value> = None;
                let mut stats = FirstToolCallStats::default();
                while let Some(key) = map.next_key::<BlockKey>()? {
                    match key {
                        BlockKey::Type => kind = Some(map.next_value()?),
                        BlockKey::Status => stats.status = Some(map.next_value()?),
                        BlockKey::CompletedAt => stats.completed_at = Some(map.next_value()?),
                        BlockKey::DurationMs => stats.duration_ms = Some(map.next_value()?),
                        BlockKey::Other => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                let found = if kind.as_ref().and_then(Value::as_str) == Some("tool_call") {
                    Some(stats)
                } else {
                    None
                };
                Ok(BlockElemProbe(found))
            }

            fn visit_seq<A>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(BlockElemProbe(None))
            }

            fn visit_bool<E>(self, _value: bool) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }

            fn visit_i64<E>(self, _value: i64) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }

            fn visit_u64<E>(self, _value: u64) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }

            fn visit_f64<E>(self, _value: f64) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }

            fn visit_str<E>(self, _value: &str) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }

            fn visit_string<E>(self, _value: String) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }

            fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
                Ok(BlockElemProbe(None))
            }
        }
        deserializer.deserialize_any(BlockElemVisitor)
    }
}

impl<'de> Deserialize<'de> for BlocksProbe {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct BlocksVisitor;
        impl<'de> Visitor<'de> for BlocksVisitor {
            type Value = BlocksProbe;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a transcript blocks array")
            }

            fn visit_seq<A>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut found: Option<FirstToolCallStats> = None;
                while let Some(elem) = seq.next_element::<BlockElemProbe>()? {
                    if found.is_none() {
                        found = elem.0;
                    }
                }
                Ok(BlocksProbe(found))
            }

            fn visit_map<A>(self, mut map: A) -> std::result::Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(BlocksProbe(None))
            }

            fn visit_bool<E>(self, _value: bool) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }

            fn visit_i64<E>(self, _value: i64) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }

            fn visit_u64<E>(self, _value: u64) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }

            fn visit_f64<E>(self, _value: f64) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }

            fn visit_str<E>(self, _value: &str) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }

            fn visit_string<E>(self, _value: String) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }

            fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
                Ok(BlocksProbe(None))
            }
        }
        deserializer.deserialize_any(BlocksVisitor)
    }
}

/// Parse `{ id, messageBefore, boundaryMessageId? }`: `id` and
/// `messageBefore` are mandatory (`id` a string, `messageBefore` a
/// non-negative integer — no floats, no strings); the anchor is
/// optional, must be a string when present (empty is legal), and a
/// null anchor behaves as absent.
fn parse_statistics_params(params: &Value) -> Result<(String, u64, Option<String>), JsonRpcError> {
    let id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?
        .to_string();
    let message_before = match params.get("messageBefore") {
        Some(value) => value.as_u64().ok_or_else(|| {
            rpc_err(
                1002,
                "messageBefore must be a non-negative integer",
                "INVALID_PARAMS",
            )
        })?,
        None => return Err(rpc_err(1002, "messageBefore required", "INVALID_PARAMS")),
    };
    let boundary_message_id = match params.get("boundaryMessageId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_str()
                .ok_or_else(|| {
                    rpc_err(1002, "boundaryMessageId must be a string", "INVALID_PARAMS")
                })?
                .to_string(),
        ),
    };
    Ok((id, message_before, boundary_message_id))
}

/// Serve `session.getStatistics`. Unknown sessions answer
/// `{ rows: null, startsWithBoundary: false }`, mirroring
/// `session.get`'s `{ session: null }`.
pub(super) async fn serve_session_statistics(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let (id, message_before, boundary_message_id) = parse_statistics_params(&params)?;
    let started = std::time::Instant::now();
    // Bounded source validation: at most two actual projection
    // attempts (initial + one retry) per request. A source that
    // keeps moving (owner appending on every attempt) must not
    // retry until the outer request deadline — after the second
    // attempt the read declines with `unstableSource` and the
    // caller falls back outside these permits. The request budget
    // above remains the outer await-boundary budget only.
    const MAX_PROJECTION_ATTEMPTS: u32 = 2;
    let mut attempts: u32 = 0;
    loop {
        // Cooperative yield + budget checks at every await boundary,
        // mirroring the delegated `session.get` finish.
        tokio::task::yield_now().await;
        session_get::check_budget(&started)?;
        // Per-session admission first (the same gate heavy delegated
        // reads use), then one shared global permit; queued waiters
        // hold no capture, no permit of the other stage, and no
        // blocking thread.
        let session_permit = session_get::session_gate(&id)
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        session_get::check_budget(&started)?;
        let permit = session_get::session_get_semaphore()
            .acquire_owned()
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Brief capture after both admissions: summary + owner-file
        // stamp + data_dir. Metadata only (one owner stat); pack
        // generations and the snapshot sidecar are not consulted,
        // and the global lock is never held across a file read.
        let (data_dir, summary_value, epoch) = {
            let st = state.lock().await;
            let summary = sessions::session_summary(&st.db, &id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            match summary {
                None => return Ok(json!({ "rows": Value::Null, "startsWithBoundary": false })),
                Some(summary) => {
                    let value = serde_json::to_value(&summary)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                    let epoch = transcripts::delegation_runs::owner_stamp(st.db.data_dir(), &id);
                    (st.db.data_dir().to_path_buf(), value, epoch)
                }
            }
        };
        session_get::check_budget(&started)?;
        attempts += 1;
        #[cfg(test)]
        test_hooks::after_attempt_capture(&id, attempts);
        let finish_dir = data_dir.clone();
        let finish_id = id.clone();
        let anchor = boundary_message_id.clone();
        let joined = tokio::task::spawn_blocking(move || -> Result<StatsOutcome, StatsFailure> {
            let _permit = permit;
            let _session_permit = session_permit;
            compute_statistics(
                &finish_dir,
                &finish_id,
                message_before,
                anchor.as_deref(),
                started + Duration::from_millis(RPC_REQUEST_BUDGET_MS),
            )
        })
        .await;
        let outcome = match joined {
            Err(join_error) => return Err(rpc_err(1000, join_error.to_string(), "INTERNAL")),
            Ok(Err(failure)) => {
                // Typed unsupported verdicts are final at any epoch:
                // they describe the transcript's representable
                // shape, not a race, so they never retry and never
                // degrade into INTERNAL. The permits held by the
                // finished blocking job are already released here.
                if let Some(reason) = failure.unsupported {
                    return Ok(json!({ "unsupportedReason": reason }));
                }
                // A raced rewrite/delete (or a decode failure the
                // owner append caused mid-read) retries the whole
                // attempt first (the anchor is rechecked against
                // the fresh layout) — but only within the bounded
                // attempt budget. Only a failure at an unchanged
                // epoch is genuine: stale anchors as
                // STALE_BOUNDARY, every other read failure
                // unchanged as INTERNAL.
                if source_epoch_moved(&state, &id, &data_dir, &summary_value, &epoch).await {
                    if attempts >= MAX_PROJECTION_ATTEMPTS {
                        return Ok(json!({ "unsupportedReason": "unstableSource" }));
                    }
                    continue;
                }
                if failure.stale {
                    return Err(stale_boundary_err(failure.message));
                }
                if failure.timeout {
                    return Err(session_get::budget_timeout_err());
                }
                return Err(rpc_err(1000, failure.message, "INTERNAL"));
            }
            Ok(Ok(outcome)) => outcome,
        };
        // Serialization is pure work over the owned rows: off-lock.
        let rows = serde_json::to_value(&outcome.rows)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // Brief reacquire: revalidate summary + exact source epoch
        // before serving. A moved epoch discards this attempt whole.
        enum AfterRead {
            Retry,
            TimedOut,
            Done(Value),
        }
        let after_read = {
            let st = state.lock().await;
            if session_get::check_budget(&started).is_err() {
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
                            || transcripts::delegation_runs::owner_stamp(&data_dir, &id) != epoch
                    }
                };
                if moved {
                    AfterRead::Retry
                } else {
                    AfterRead::Done(json!({
                        "rows": rows,
                        "startsWithBoundary": outcome.starts_with_boundary,
                    }))
                }
            }
        };
        match after_read {
            AfterRead::Retry => {
                if attempts >= MAX_PROJECTION_ATTEMPTS {
                    return Ok(json!({ "unsupportedReason": "unstableSource" }));
                }
                continue;
            }
            AfterRead::TimedOut => return Err(session_get::budget_timeout_err()),
            AfterRead::Done(value) => return Ok(value),
        }
    }
}

/// Whether the captured summary/epoch no longer describe the live
/// session (the delegated `session.get` rule): a failed summary
/// re-read cannot prove movement, so it reports unchanged and the
/// caller preserves its original error.
async fn source_epoch_moved(
    state: &Arc<Mutex<AppState>>,
    id: &str,
    data_dir: &Path,
    summary_value: &Value,
    epoch: &str,
) -> bool {
    let st = state.lock().await;
    match sessions::session_summary(&st.db, id) {
        Ok(Some(current)) => {
            serde_json::to_value(&current)
                .map(|value| value != *summary_value)
                .unwrap_or(true)
                || transcripts::delegation_runs::owner_stamp(data_dir, id) != *epoch
        }
        Ok(None) => true,
        Err(_) => false,
    }
}

/// Project the stats rows for physical prefix `[0, messageBefore)`
/// under layout recovery: a stale/corrupt boundary rebuilds the
/// layout once and the whole selection (anchor included) is
/// recomputed from the rebuilt layout. Without an anchor the prefix
/// end clamps to the layout's message count; with one, an
/// out-of-range cursor is `StaleBoundary`, never a clamp.
fn compute_statistics(
    data_dir: &Path,
    id: &str,
    message_before: u64,
    boundary_message_id: Option<&str>,
    deadline: std::time::Instant,
) -> Result<StatsOutcome, StatsFailure> {
    let mut rebuilt_attempt = false;
    transcripts::layout::with_layout_recovery(data_dir, id, |layout| {
        let rebuilt = rebuilt_attempt;
        rebuilt_attempt = true;
        project_prefix(
            data_dir,
            id,
            layout,
            message_before,
            boundary_message_id,
            deadline,
            rebuilt,
        )
    })
    .map_err(|error| {
        if error.is::<AmbiguousIdentity>() {
            StatsFailure::unsupported("ambiguousMessageIdentity")
        } else if error.is::<LegacyPackedIdentity>() {
            StatsFailure::unsupported("legacyPackedIdentity")
        } else if error.is::<StaleBoundary>() {
            StatsFailure::stale(error.to_string())
        } else if error
            .chain()
            .any(|cause| cause.to_string().contains("HOST_RPC_TIMEOUT"))
        {
            StatsFailure::timeout(error.to_string())
        } else {
            StatsFailure::other(error)
        }
    })
}

/// Verify the anchor row at physical index `message_before`: it must
/// exist and carry exactly `anchor` as its id, and it must be an own
/// row. A layout-proven child row (packed `child_ref`, or a non-empty
/// layout parent) mismatches without reading the line or its pack;
/// an inline row costs exactly one selective line read. Every
/// mismatch is `StaleBoundary`; decode/I/O failures stay genuine.
fn verify_boundary_anchor(
    data_dir: &Path,
    id: &str,
    layout: &transcripts::TranscriptLayout,
    message_before: u64,
    anchor: &str,
) -> Result<()> {
    let stale = |detail: String| anyhow::Error::new(StaleBoundary(detail));
    let total = layout.message_count();
    let cursor = usize::try_from(message_before).unwrap_or(usize::MAX);
    if cursor >= total {
        return Err(stale(format!(
            "boundaryMessageId {anchor:?} does not match: messageBefore {message_before}              is out of range for {total} message rows"
        )));
    }
    if layout.child_ref(cursor).is_some()
        || layout
            .parent_call_id(cursor)
            .is_some_and(|parent| !parent.is_empty())
    {
        return Err(stale(format!(
            "boundaryMessageId {anchor:?} does not match: physical row {cursor} is a child row"
        )));
    }
    let path = transcripts::transcript_path(data_dir, id)?;
    let file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(stale(format!(
                "boundaryMessageId {anchor:?} does not match: transcript is missing"
            )))
        }
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    read_inline_line(
        &mut reader,
        layout.message_offsets[cursor],
        &path,
        &mut line,
    )?;
    let probe: StatsLineProbe =
        serde_json::from_str(line.trim_end()).context("decode indexed transcript message")?;
    let actual = match &probe.id {
        Some(Value::String(id)) => id.clone(),
        _ => {
            return Err(anyhow!(
                "transcript message line at physical index {cursor} has no string id"
            ))
        }
    };
    if actual != anchor {
        return Err(stale(format!(
            "boundaryMessageId {anchor:?} does not match: physical row {cursor} carries id {actual:?}"
        )));
    }
    let meta = probe.meta.unwrap_or(Value::Null);
    let nested = meta
        .get("parentToolCallId")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty())
        || meta
            .get("nestedParentToolCallId")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty());
    if nested {
        return Err(stale(format!(
            "boundaryMessageId {anchor:?} does not match: physical row {cursor} is a child row"
        )));
    }
    Ok(())
}

/// Read the inline message line at `offset` through one forward
/// reader. A line that is not a complete `message` line at the
/// indexed offset is a layout boundary failure, so recovery rebuilds
/// and retries; genuine I/O failures propagate unchanged.
fn read_inline_line(
    reader: &mut BufReader<std::fs::File>,
    offset: u64,
    path: &Path,
    line: &mut String,
) -> Result<()> {
    reader
        .seek(SeekFrom::Start(offset))
        .with_context(|| format!("seek {}", path.display()))?;
    line.clear();
    let read = reader
        .read_line(line)
        .with_context(|| format!("read indexed transcript line in {}", path.display()))?;
    #[cfg(test)]
    transcripts::read_stats::count_message_line();
    if read == 0
        || !line.ends_with('\n')
        || transcripts::sniff_line_kind(line.trim_end()) != Some("message")
    {
        return Err(transcripts::layout::invalid_boundary());
    }
    Ok(())
}

/// The `record_to_ui` user/system boundary test over a stats row.
fn is_boundary_role(role: &str) -> bool {
    role == "user" || role == "system"
}

/// Project physical rows `[0, end)` of `layout` into stats rows.
fn project_prefix(
    data_dir: &Path,
    id: &str,
    layout: &transcripts::TranscriptLayout,
    message_before: u64,
    boundary_message_id: Option<&str>,
    deadline: std::time::Instant,
    rebuilt_after_layout_recovery: bool,
) -> Result<StatsOutcome> {
    let total = layout.message_count();
    // The anchor is checked against the raw cursor before any
    // clamping: with an anchor, out-of-range is stale, not clamped.
    if let Some(anchor) = boundary_message_id {
        verify_boundary_anchor(data_dir, id, layout, message_before, anchor)?;
    }
    let end = usize::try_from(message_before.min(u64::try_from(total).unwrap_or(u64::MAX)))
        .unwrap_or(total)
        .min(total);
    if end == 0 {
        return Ok(StatsOutcome {
            rows: Vec::new(),
            starts_with_boundary: false,
        });
    }
    // Physical row 0's ownership decides the boundary before any
    // body is read: a packed child_ref first line is a child first
    // line (`false`) straight from the layout.
    let first_is_packed_child = layout.child_ref(0).is_some();

    let path = transcripts::transcript_path(data_dir, id)?;
    let file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // The layout saw rows but the file vanished mid-read: the
            // epoch recheck retries; an unchanged epoch serves the
            // empty projection exactly like the indexed readers do.
            return Ok(StatsOutcome {
                rows: Vec::new(),
                starts_with_boundary: false,
            });
        }
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();

    // Own survivors in first-slot order; `slot_of` maps id -> slot.
    let mut rows: Vec<StatsRow> = Vec::new();
    let mut slot_of: HashMap<String, usize> = HashMap::new();
    let mut child_ids: HashSet<String> = HashSet::new();
    // Physical row 0 when it is an inline row: its id, and whether it
    // classified own (its survivor role is read back after dedupe).
    let mut first_inline: Option<(String, bool)> = None;

    for index in 0..end {
        // The blocking loop cannot be cancelled at an await point;
        // it stops itself at the request deadline instead of running
        // to completion behind a timed-out caller. The typed timeout
        // surfaces as INTERNAL, never as a partial projection.
        if index % 1024 == 0 && std::time::Instant::now() > deadline {
            return Err(anyhow!(
                "session statistics projection exceeded the host rpc budget"
            ))
            .context("HOST_RPC_TIMEOUT");
        }
        if let Some(meta) = layout.child_ref(index) {
            // opened. A legacy ref whose indexed id is empty carries
            // no identity evidence. On the first attempt that is a
            // layout-boundary failure: `with_layout_recovery`
            // invalidates and rebuilds once from the file, which
            // repairs a stale cache missing the id. Only if the
            // rebuilt layout still has no id does the row fail
            // explicitly — never silently skip the cross-owner
            // identity check for that row.
            if meta.id.is_empty() {
                if rebuilt_after_layout_recovery {
                    return Err(LegacyPackedIdentity::into_anyhow());
                }
                return Err(transcripts::layout::invalid_boundary());
            }
            child_ids.insert(meta.id.clone());
            continue;
        }
        let offset = layout.message_offsets[index];
        read_inline_line(&mut reader, offset, &path, &mut line)?;
        let probe: StatsLineProbe =
            serde_json::from_str(line.trim_end()).context("decode indexed transcript message")?;
        let row_id = match &probe.id {
            Some(Value::String(id)) => id.clone(),
            _ => {
                return Err(anyhow!(
                    "transcript message line at physical index {index} has no string id"
                ))
            }
        };
        let meta = probe.meta.clone().unwrap_or(Value::Null);
        let parent = meta.get("parentToolCallId").and_then(Value::as_str);
        let nested = meta.get("nestedParentToolCallId").and_then(Value::as_str);
        let own = parent.is_none_or(|value| value.is_empty())
            && nested.is_none_or(|value| value.is_empty());
        if index == 0 {
            first_inline = Some((row_id.clone(), own));
        }
        if !own {
            child_ids.insert(row_id);
            continue;
        }
        let row = stats_row_from_probe(probe, row_id);
        match slot_of.get(&row.id) {
            // Canonical duplicate: keep-last content at the first slot.
            Some(&slot) => rows[slot] = row,
            None => {
                slot_of.insert(row.id.clone(), rows.len());
                rows.push(row);
            }
        }
    }

    // Cross-ownership conflict inside the prefix: the narrow
    // representation cannot prove canonical identity, so decline it
    // with the typed unsupported verdict — never a silent choice,
    // and never an INTERNAL that would hide a compatibility path.
    for row in &rows {
        if child_ids.contains(&row.id) {
            return Err(AmbiguousIdentity::into_anyhow());
        }
    }

    // A packed child first line is a child first line without any
    // body read; an inline first line settles by its own parse
    // (layout child, nested-only, or own all land here).
    let starts_with_boundary = if first_is_packed_child {
        false
    } else {
        match &first_inline {
            // Own first row: the boundary is its canonical survivor's
            // role (a later duplicate copy may have replaced it).
            Some((first_id, true)) => slot_of
                .get(first_id)
                .and_then(|&slot| rows.get(slot))
                .is_some_and(|row| is_boundary_role(&row.role)),
            _ => false,
        }
    };
    Ok(StatsOutcome {
        rows,
        starts_with_boundary,
    })
}

/// Convert one parsed own line into its stats row, mirroring
/// `sessions::record_to_ui` field-for-field over the projected
/// subset. Only called for own rows; tool fields are populated only
/// for `tool` rows, from their first `tool_call` block.
fn stats_row_from_probe(probe: StatsLineProbe, row_id: String) -> StatsRow {
    let meta = probe.meta.unwrap_or(Value::Null);
    let status = meta
        .get("status")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    // Hand-mirrored from `record_to_ui`: input/output are required
    // i64s, total defaults to input+output, and every other usage
    // key rides verbatim in `accounting`.
    let usage = meta.get("usage").and_then(|value| {
        let input_tokens = value.get("inputTokens").and_then(|v| v.as_i64())?;
        let output_tokens = value.get("outputTokens").and_then(|v| v.as_i64())?;
        let total_tokens = value
            .get("totalTokens")
            .and_then(|v| v.as_i64())
            .unwrap_or(input_tokens + output_tokens);
        Some(sessions::MessageUsage {
            input_tokens,
            output_tokens,
            cache_read_tokens: value.get("cacheReadTokens").and_then(|v| v.as_i64()),
            cache_write_tokens: value.get("cacheWriteTokens").and_then(|v| v.as_i64()),
            reasoning_tokens: value.get("reasoningTokens").and_then(|v| v.as_i64()),
            total_tokens,
            accounting: value
                .as_object()?
                .iter()
                .filter(|(key, _)| {
                    !matches!(
                        key.as_str(),
                        "inputTokens"
                            | "outputTokens"
                            | "cacheReadTokens"
                            | "cacheWriteTokens"
                            | "reasoningTokens"
                            | "totalTokens"
                    )
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        })
    });
    let response_duration_ms = meta.get("responseDurationMs").and_then(|v| v.as_i64());
    let model_stream_duration_ms = meta.get("modelStreamDurationMs").and_then(|v| v.as_i64());
    let throughput = meta
        .get("throughput")
        .and_then(|value| serde_json::from_value::<sessions::ThroughputTotals>(value.clone()).ok());
    let (tool_status, tool_completed_at, tool_duration_ms) = if probe.role == "tool" {
        let block = probe.blocks.0.as_ref();
        (
            block
                .and_then(|b| b.status.as_ref())
                .and_then(Value::as_str)
                .map(str::to_string),
            block
                .and_then(|b| b.completed_at.as_ref())
                .and_then(Value::as_str)
                .map(str::to_string),
            block
                .and_then(|b| b.duration_ms.as_ref())
                .and_then(Value::as_i64),
        )
    } else {
        (None, None, None)
    };
    StatsRow {
        id: row_id,
        role: probe.role,
        created_at: probe.created_at,
        status,
        response_duration_ms,
        model_stream_duration_ms,
        throughput,
        usage,
        tool_status,
        tool_completed_at,
        tool_duration_ms,
    }
}

/// Test-only per-session hook invoked once per projection attempt,
/// right after the attempt's epoch capture and before its blocking
/// read starts. Production builds compile it out entirely (the call
/// site is `#[cfg(test)]`). Tests use it to move the owner file
/// deterministically between attempts — no sleeps, no races.
#[cfg(test)]
mod test_hooks {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};

    type Hook = Arc<dyn Fn(u32) + Send + Sync>;

    static HOOKS: OnceLock<Mutex<HashMap<String, Hook>>> = OnceLock::new();

    fn hooks() -> &'static Mutex<HashMap<String, Hook>> {
        HOOKS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(super) fn set(session_id: &str, hook: Hook) {
        hooks()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(session_id.to_string(), hook);
    }

    pub(super) fn clear(session_id: &str) {
        hooks()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(session_id);
    }

    /// Fire the hook registered for `session_id`, if any. Takes the
    /// callback out of the registry first so the hook itself may
    /// freely re-enter file/DB code without holding the lock.
    pub(super) fn after_attempt_capture(session_id: &str, attempt: u32) {
        let hook = hooks()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(session_id)
            .cloned();
        if let Some(hook) = hook {
            hook(attempt);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::UiMessage;
    use crate::state::AppState;
    use crate::transcripts::MessageRecord;
    use std::io::Write as _;

    fn ui(value: Value) -> UiMessage {
        serde_json::from_value(value).unwrap()
    }

    fn stamp(index: usize) -> String {
        format!("2026-10-11T00:{:02}:{:02}.000Z", index / 60, index % 60)
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        state: Arc<Mutex<AppState>>,
        id: String,
        data_dir: PathBuf,
    }

    fn fixture(title: &str) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some(title.into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let data_dir = app_state.db.data_dir().to_path_buf();
        Fixture {
            id: session.id.clone(),
            state: Arc::new(Mutex::new(app_state)),
            _dir: dir,
            data_dir,
        }
    }

    async fn call(fx: &Fixture, params: Value) -> Result<Value, JsonRpcError> {
        super::super::handle_request(
            fx.state.clone(),
            "session.getStatistics",
            params,
            mpsc::unbounded_channel().0,
        )
        .await
    }

    fn seed_ui(fx: &Fixture, rows: &[Value]) {
        let st = fx.state.try_lock().unwrap();
        for row in rows {
            sessions::append_message(&st.db, &fx.id, &ui(row.clone()), None).unwrap();
        }
    }

    /// Append one record straight to the transcript file (the public
    /// append path packs children and writes own lines verbatim, but
    /// unlike `sessions::append_message` it does not gate duplicates).
    fn seed_record(fx: &Fixture, record: &MessageRecord) {
        transcripts::append_message(&fx.data_dir, &fx.id, &stamp(0), record).unwrap();
    }

    fn record(id: &str, role: &str, meta: Option<Value>) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: role.into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": "body" }]),
            meta,
            created_at: stamp(0).to_string(),
            announce_order: None,
            context_anchor: None,
        }
    }

    fn append_raw_line(fx: &Fixture, line: &str) {
        let path = transcripts::transcript_path(&fx.data_dir, &fx.id).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(file, "{line}").unwrap();
    }

    #[tokio::test]
    async fn handshake_gate_precedes_params() {
        let dir = tempfile::tempdir().unwrap();
        let app_state = AppState::open(dir.path()).unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let err = super::super::handle_request(
            state,
            "session.getStatistics",
            json!({ "id": "x", "messageBefore": 1 }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1001);
    }

    #[tokio::test]
    async fn bad_params_are_invalid_params() {
        let fx = fixture("params");
        for params in [
            json!({ "messageBefore": 1 }),
            json!({ "id": 7, "messageBefore": 1 }),
            json!({ "id": fx.id }),
            json!({ "id": fx.id, "messageBefore": -1 }),
            json!({ "id": fx.id, "messageBefore": 1.5 }),
            json!({ "id": fx.id, "messageBefore": "3" }),
            json!({ "id": fx.id, "messageBefore": null }),
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": 7 }),
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": true }),
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": ["u1"] }),
        ] {
            let err = call(&fx, params).await.unwrap_err();
            assert_eq!(err.code, 1002, "params must be INVALID_PARAMS: {err:?}");
            assert_eq!(err.data.as_ref().unwrap()["errorCode"], "INVALID_PARAMS");
        }
    }

    #[tokio::test]
    async fn unknown_session_rows_null() {
        let fx = fixture("unknown");
        let value = call(&fx, json!({ "id": "no-such-session", "messageBefore": 5 }))
            .await
            .unwrap();
        assert_eq!(value["rows"], Value::Null);
        assert_eq!(value["startsWithBoundary"], false);
    }

    #[tokio::test]
    async fn basic_projection_mirrors_record_to_ui() {
        let fx = fixture("basic");
        seed_ui(
            &fx,
            &[
                json!({ "id": "u1", "role": "user", "content": "hi", "createdAt": stamp(0) }),
                json!({
                    "id": "a1", "role": "assistant", "content": "hello", "createdAt": stamp(1),
                    "status": "done",
                    "usage": { "inputTokens": 100, "outputTokens": 40, "cacheReadTokens": 10,
                               "totalTokens": 150, "operations": [{ "id": "op-1" }] },
                    "responseDurationMs": 2500, "modelStreamDurationMs": 2000,
                    "throughput": { "tokens": 190, "durationMs": 1900.0, "samples": 1, "basis": "request" },
                }),
                json!({
                    "id": "t1", "role": "tool", "content": "", "createdAt": stamp(2),
                    "toolName": "Bash", "toolCallId": "call-1", "toolStatus": "success",
                    "toolCompletedAt": stamp(3), "toolDurationMs": 700,
                }),
            ],
        );
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(value["startsWithBoundary"], true);
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        // No body materialises on the wire, and no invented wait.
        for row in rows {
            assert!(row.get("content").is_none(), "row leaked content: {row}");
            assert!(row.get("providerWaitMs").is_none());
        }
        assert_eq!(rows[0]["id"], "u1");
        assert_eq!(rows[0]["createdAt"], stamp(0));
        assert!(rows[0].get("usage").is_none());
        assert_eq!(rows[1]["status"], "done");
        assert_eq!(rows[1]["responseDurationMs"], 2500);
        assert_eq!(rows[1]["modelStreamDurationMs"], 2000);
        assert_eq!(rows[1]["throughput"]["tokens"], 190);
        assert_eq!(rows[1]["throughput"]["durationMs"], 1900.0);
        assert_eq!(rows[1]["usage"]["inputTokens"], 100);
        assert_eq!(rows[1]["usage"]["totalTokens"], 150);
        assert_eq!(rows[1]["usage"]["operations"][0]["id"], "op-1");
        assert_eq!(rows[2]["toolStatus"], "success");
        assert_eq!(rows[2]["toolCompletedAt"], stamp(3));
        assert_eq!(rows[2]["toolDurationMs"], 700);
        // Differential: every projected field equals canonical
        // `record_to_ui` over the same stored rows (own rows only).
        let st = fx.state.try_lock().unwrap();
        let detail = sessions::get_session(&st.db, &fx.id).unwrap().unwrap();
        let own: Vec<&UiMessage> = detail
            .messages
            .iter()
            .filter(|m| {
                m.parent_tool_call_id
                    .as_deref()
                    .is_none_or(|p| p.is_empty())
                    && m.nested_parent_tool_call_id
                        .as_deref()
                        .is_none_or(|p| p.is_empty())
            })
            .collect();
        assert_eq!(own.len(), rows.len());
        for (row, message) in rows.iter().zip(own.iter()) {
            assert_eq!(row["id"], message.id);
            assert_eq!(row["role"], message.role);
            assert_eq!(row["createdAt"], message.created_at);
            assert_eq!(
                row.get("status").cloned(),
                message.status.as_ref().map(|v| json!(v))
            );
            assert_eq!(
                row.get("responseDurationMs").cloned(),
                message.response_duration_ms.map(Value::from)
            );
            assert_eq!(
                row.get("usage").cloned(),
                message
                    .usage
                    .as_ref()
                    .map(|u| serde_json::to_value(u).unwrap())
            );
            assert_eq!(
                row.get("throughput").cloned(),
                message
                    .throughput
                    .as_ref()
                    .map(|t| serde_json::to_value(t).unwrap())
            );
            assert_eq!(
                row.get("toolStatus").cloned(),
                message.tool_status.as_ref().map(|v| json!(v))
            );
            assert_eq!(
                row.get("toolCompletedAt").cloned(),
                message.tool_completed_at.as_ref().map(|v| json!(v))
            );
            assert_eq!(
                row.get("toolDurationMs").cloned(),
                message.tool_duration_ms.map(Value::from)
            );
        }
    }

    #[tokio::test]
    async fn usage_edges_mirror_record_to_ui() {
        let fx = fixture("usage-edges");
        // Seeded as raw records: a float cache-token count cannot
        // enter through UiMessage, but a stored line can carry it and
        // `record_to_ui` drops it (not an i64).
        seed_record(
            &fx,
            &record(
                "a1",
                "assistant",
                Some(
                    json!({ "usage": { "inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 2.5 } }),
                ),
            ),
        );
        // Missing outputTokens: the whole usage is absent.
        seed_record(
            &fx,
            &record(
                "a2",
                "assistant",
                Some(json!({ "usage": { "inputTokens": 10 } })),
            ),
        );
        // Bad throughput (negative count): absent, not clamped.
        seed_record(
            &fx,
            &record(
                "a3",
                "assistant",
                Some(json!({ "throughput": { "tokens": -1, "durationMs": 10.0, "samples": 1 } })),
            ),
        );
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows[0]["usage"]["totalTokens"], 15);
        assert!(rows[0]["usage"].get("cacheReadTokens").is_none());
        assert!(rows[1].get("usage").is_none());
        assert!(rows[2].get("throughput").is_none());
    }

    #[tokio::test]
    async fn duplicates_keep_last_at_first_slot_within_prefix() {
        let fx = fixture("dup");
        seed_record(
            &fx,
            &record(
                "a1",
                "assistant",
                Some(json!({ "responseDurationMs": 100 })),
            ),
        );
        seed_record(&fx, &record("u1", "user", None));
        // Later duplicate copy of a1 with different stats.
        seed_record(
            &fx,
            &record(
                "a1",
                "assistant",
                Some(json!({ "responseDurationMs": 900 })),
            ),
        );
        let all = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = all["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "a1", "first slot keeps the first position");
        assert_eq!(rows[0]["responseDurationMs"], 900, "last copy wins");
        assert_eq!(rows[1]["id"], "u1");
        // Prefix ending before the duplicate sees the first copy.
        let head = call(&fx, json!({ "id": fx.id, "messageBefore": 1 }))
            .await
            .unwrap();
        let rows = head["rows"].as_array().unwrap();
        assert_eq!(rows[0]["responseDurationMs"], 100);
        assert_eq!(head["startsWithBoundary"], false);
        // Zero prefix: no rows, no boundary.
        let zero = call(&fx, json!({ "id": fx.id, "messageBefore": 0 }))
            .await
            .unwrap();
        assert_eq!(zero["rows"].as_array().unwrap().len(), 0);
        assert_eq!(zero["startsWithBoundary"], false);
    }

    #[tokio::test]
    async fn missing_id_line_is_an_error_not_synthesised() {
        let fx = fixture("missing-id");
        seed_record(&fx, &record("u1", "user", None));
        append_raw_line(
            &fx,
            &json!({
                "type": "message", "role": "user",
                "blocks": [{ "type": "text", "text": "x" }],
                "createdAt": stamp(1),
            })
            .to_string(),
        );
        let err = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap_err();
        assert_eq!(err.code, 1000);
        assert!(err.message.contains("id"), "diagnosable: {}", err.message);
    }

    #[tokio::test]
    async fn nested_excluded_empty_parent_kept() {
        let fx = fixture("nested");
        seed_record(&fx, &record("u1", "user", None));
        // Empty-string parent mirrors absent in JS: own row.
        seed_record(
            &fx,
            &record(
                "a-own",
                "assistant",
                Some(json!({ "parentToolCallId": "", "responseDurationMs": 50 })),
            ),
        );
        // Packed child (non-empty parent): excluded, body never read.
        seed_record(
            &fx,
            &record(
                "c1",
                "assistant",
                Some(json!({ "parentToolCallId": "call-1", "responseDurationMs": 999 })),
            ),
        );
        // Nested-only row: excluded.
        seed_record(
            &fx,
            &record(
                "c2",
                "assistant",
                Some(json!({ "parentToolCallId": "", "nestedParentToolCallId": "call-0" })),
            ),
        );
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = value["rows"].as_array().unwrap();
        let ids: Vec<&str> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
        assert_eq!(ids, ["u1", "a-own"]);
        assert_eq!(rows[1]["responseDurationMs"], 50);
    }

    #[tokio::test]
    async fn cross_owner_duplicate_id_is_ambiguous_unsupported() {
        let fx = fixture("conflict-packed");
        seed_record(&fx, &record("x1", "assistant", None));
        seed_record(
            &fx,
            &record(
                "x1",
                "assistant",
                Some(json!({ "parentToolCallId": "call-1" })),
            ),
        );
        // Typed unsupported verdict, opaque reason only: no rows,
        // no id leakage, no INTERNAL.
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(value["unsupportedReason"], "ambiguousMessageIdentity");
        assert!(value.get("rows").is_none(), "no rows: {value}");
        assert!(
            !value.to_string().contains("x1"),
            "reason must not leak the conflicting id: {value}"
        );
    }

    #[tokio::test]
    async fn cross_owner_duplicate_id_inline_is_ambiguous_unsupported() {
        let fx = fixture("conflict-inline");
        seed_record(&fx, &record("y1", "user", None));
        append_raw_line(
            &fx,
            &json!({
                "type": "message", "id": "y1", "role": "user",
                "blocks": [{ "type": "text", "text": "shadow" }],
                "meta": { "parentToolCallId": "call-9" },
                "createdAt": stamp(1),
            })
            .to_string(),
        );
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(value["unsupportedReason"], "ambiguousMessageIdentity");
        assert!(value.get("rows").is_none(), "no rows: {value}");
    }

    #[tokio::test]
    async fn child_first_line_means_no_boundary() {
        let fx = fixture("child-first");
        seed_record(
            &fx,
            &record("c0", "user", Some(json!({ "parentToolCallId": "call-1" }))),
        );
        seed_record(&fx, &record("u1", "user", None));
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(value["startsWithBoundary"], false);
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "u1");
    }

    #[tokio::test]
    async fn corrupted_pack_is_never_opened() {
        let fx = fixture("pack");
        seed_record(&fx, &record("u1", "user", None));
        let mut big = record(
            "c1",
            "assistant",
            Some(json!({ "parentToolCallId": "call-1", "responseDurationMs": 5 })),
        );
        big.blocks = json!([{ "type": "text", "text": "x".repeat(1_000_000) }]);
        seed_record(&fx, &big);
        // Corrupt every pack byte with a non-frame payload: any read
        // that opened or verified the frame would fail here.
        let gen = transcripts::child_pack::current_gen(&fx.data_dir, &fx.id).unwrap();
        let pack = transcripts::child_pack::pack_path(&fx.data_dir, &fx.id, gen).unwrap();
        std::fs::write(&pack, b"not a frame at all").unwrap();
        // Warm the layout, then prove the read succeeds anyway.
        let _ = call(&fx, json!({ "id": fx.id, "messageBefore": 99 })).await;
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "u1");
    }

    #[tokio::test]
    async fn snapshot_overlay_does_not_change_projection() {
        let fx = fixture("snapshot");
        let launch = ui(json!({
            "id": "task1", "role": "tool", "content": "", "createdAt": stamp(0),
            "toolName": "Task", "toolCallId": "call-1", "toolStatus": "running",
            "toolCompletedAt": stamp(1), "toolDurationMs": 42,
            "toolArgs": { "agent": "worker" },
            "toolResult": { "details": { "delegationId": "d1", "status": "running" } },
        }));
        let (launch_record, _) = sessions::ui_to_record(&launch);
        seed_record(&fx, &record("u1", "user", None));
        seed_record(&fx, &launch_record);
        let settled = ui(json!({
            "id": "task1", "role": "tool", "content": "settled text", "createdAt": stamp(0),
            "toolName": "Task", "toolCallId": "call-1", "toolStatus": "success",
            "toolCompletedAt": stamp(9), "toolDurationMs": 9999,
            "toolArgs": { "agent": "worker" },
            "toolResult": { "details": { "delegationId": "d1", "status": "completed", "result": "done" } },
        }));
        let (settled_record, _) = sessions::ui_to_record(&settled);
        transcripts::snapshots::accept(
            &fx.data_dir,
            &fx.id,
            &launch_record,
            &settled_record,
            &stamp(5),
        )
        .unwrap();
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = value["rows"].as_array().unwrap();
        let task = rows.iter().find(|r| r["id"] == "task1").unwrap();
        // accept() copies only result/text from the snapshot; the
        // block's status/completedAt/durationMs stay the launch
        // row's, so the projection equals the overlaid canonical row.
        assert_eq!(task["toolStatus"], "running");
        assert_eq!(task["toolCompletedAt"], stamp(1));
        assert_eq!(task["toolDurationMs"], 42);
    }

    #[tokio::test]
    async fn valid_boundary_anchor_serves_prefix() {
        let fx = fixture("anchor-ok");
        seed_ui(
            &fx,
            &[
                json!({ "id": "u1", "role": "user", "content": "hi", "createdAt": stamp(0) }),
                json!({ "id": "a1", "role": "assistant", "content": "", "createdAt": stamp(1),
                        "responseDurationMs": 321 }),
                json!({ "id": "u2", "role": "user", "content": "next", "createdAt": stamp(2) }),
            ],
        );
        // Anchor at the live window's first row (physical index 2):
        // rows are exactly the prefix before it, response unchanged.
        let value = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 2, "boundaryMessageId": "u2" }),
        )
        .await
        .unwrap();
        assert_eq!(value["startsWithBoundary"], true);
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["responseDurationMs"], 321);
        // Empty-string anchor is legal and matches an empty row id.
        seed_record(&fx, &record("", "user", None));
        let empty = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 3, "boundaryMessageId": "" }),
        )
        .await
        .unwrap();
        assert_eq!(empty["rows"].as_array().unwrap().len(), 3);
        // Null anchor behaves as absent (plain clamp semantics).
        let unanchored = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 99, "boundaryMessageId": null }),
        )
        .await
        .unwrap();
        assert_eq!(unanchored["rows"].as_array().unwrap().len(), 4);
    }

    #[tokio::test]
    async fn anchor_out_of_range_is_stale_not_clamped() {
        let fx = fixture("anchor-range");
        seed_record(&fx, &record("u1", "user", None));
        let err = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 99, "boundaryMessageId": "u1" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1008);
        assert_eq!(err.data.as_ref().unwrap()["errorCode"], "STALE_BOUNDARY");
        // Without the anchor the same cursor still clamps.
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(value["rows"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn anchor_mismatch_is_stale() {
        let fx = fixture("anchor-mismatch");
        seed_record(&fx, &record("u1", "user", None));
        seed_record(&fx, &record("u2", "user", None));
        let err = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": "nope" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1008);
        assert_eq!(err.data.as_ref().unwrap()["errorCode"], "STALE_BOUNDARY");
        assert!(
            err.message.contains("nope"),
            "names the anchor: {}",
            err.message
        );
        assert!(
            err.message.contains("u2"),
            "names the actual id: {}",
            err.message
        );
    }

    #[tokio::test]
    async fn anchor_on_child_row_is_stale_without_opening_pack() {
        let fx = fixture("anchor-child");
        seed_record(&fx, &record("u1", "user", None));
        seed_record(
            &fx,
            &record(
                "c1",
                "assistant",
                Some(json!({ "parentToolCallId": "call-1" })),
            ),
        );
        // Even with the child's exact id, a child boundary row can
        // never anchor an own prefix; the pack is never opened
        // (corrupt it to prove no frame is read).
        let gen = transcripts::child_pack::current_gen(&fx.data_dir, &fx.id).unwrap();
        let pack = transcripts::child_pack::pack_path(&fx.data_dir, &fx.id, gen).unwrap();
        std::fs::write(&pack, b"not a frame").unwrap();
        let err = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": "c1" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1008);
        assert!(err.message.contains("child"), "states why: {}", err.message);
    }

    #[tokio::test]
    async fn anchor_after_prefix_moves_is_stale() {
        let fx = fixture("anchor-moved");
        seed_record(&fx, &record("u1", "user", None));
        seed_record(&fx, &record("anchor-row", "user", None));
        // The window was captured at messageBefore=1 with anchor
        // "anchor-row"; a rewrite-era insert before it moves the row
        // to physical index 2, so the old (cursor, anchor) pair no
        // longer describes the same boundary.
        seed_record(&fx, &record("inserted", "user", None));
        // Reorder is not appendable; emulate the rewrite by writing
        // the whole transcript anew with the row shifted.
        transcripts::write_transcript(
            &fx.data_dir,
            &fx.id,
            &stamp(0),
            &[
                record("u1", "user", None),
                record("inserted", "user", None),
                record("anchor-row", "user", None),
            ],
        )
        .unwrap();
        // Warm the fresh layout, then assert the stale pair fails and
        // the corrected pair serves.
        let _ = call(&fx, json!({ "id": fx.id, "messageBefore": 99 })).await;
        let err = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": "anchor-row" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1008);
        let value = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 2, "boundaryMessageId": "anchor-row" }),
        )
        .await
        .unwrap();
        assert_eq!(value["rows"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn anchor_deleted_boundary_row_is_stale() {
        let fx = fixture("anchor-deleted");
        seed_record(&fx, &record("u1", "user", None));
        seed_record(&fx, &record("anchor-row", "user", None));
        // Boundary row deleted by a rewrite: the cursor now points
        // past the last row.
        transcripts::write_transcript(
            &fx.data_dir,
            &fx.id,
            &stamp(0),
            &[record("u1", "user", None)],
        )
        .unwrap();
        let _ = call(&fx, json!({ "id": fx.id, "messageBefore": 99 })).await;
        let err = call(
            &fx,
            json!({ "id": fx.id, "messageBefore": 1, "boundaryMessageId": "anchor-row" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1008);
        assert_eq!(err.data.as_ref().unwrap()["errorCode"], "STALE_BOUNDARY");
    }

    #[tokio::test]
    async fn blocks_shape_tolerance_mirrors_canonical() {
        let fx = fixture("blocks-shape");
        // blocks as a non-array object: canonical ignores it.
        append_raw_line(
            &fx,
            &json!({
                "type": "message", "id": "b1", "role": "assistant",
                "blocks": { "type": "tool_call", "status": "success", "durationMs": 5 },
                "meta": { "responseDurationMs": 11 },
                "createdAt": stamp(0),
            })
            .to_string(),
        );
        // Non-object entries before the first real tool_call: skipped,
        // and the FIRST tool_call wins over later ones.
        append_raw_line(
            &fx,
            &json!({
                "type": "message", "id": "t1", "role": "tool", "toolName": "Bash",
                "blocks": [
                    "junk", 7, null, ["nested"],
                    { "type": "text", "text": "nope", "status": "ignored" },
                    { "type": "tool_call", "status": "success",
                      "completedAt": "2026-10-11T00:00:03.000Z", "durationMs": 700,
                      "args": { "huge": "x" }, "result": { "body": "y" } },
                    { "type": "tool_call", "status": "error", "durationMs": 1 },
                ],
                "createdAt": stamp(1),
            })
            .to_string(),
        );
        // Semantic JSON damage (truncated line) still fails decode.
        append_raw_line(
            &fx,
            json!({
                "type": "message", "id": "t2", "role": "tool",
                "blocks": [{ "type": "tool_call", "status": "success" }],
                "createdAt": stamp(2),
            })
            .to_string()
            .trim_end_matches('}'),
        );
        let err = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap_err();
        assert_eq!(err.code, 1000, "malformed JSON line must fail: {err:?}");
        // Drop the broken line by truncating the file at its start:
        // rewrite the file without it.
        let path = transcripts::transcript_path(&fx.data_dir, &fx.id).unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        let keep = content.trim_end().rsplit_once('\n').unwrap().0;
        std::fs::write(&path, format!("{keep}\n")).unwrap();
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["responseDurationMs"], 11);
        assert!(
            rows[0].get("toolDurationMs").is_none(),
            "non-array blocks yield no tool fields: {}",
            rows[0]
        );
        assert_eq!(rows[1]["toolStatus"], "success");
        assert_eq!(rows[1]["toolDurationMs"], 700);
        assert_eq!(rows[1]["toolCompletedAt"], "2026-10-11T00:00:03.000Z");
    }

    #[tokio::test]
    async fn packed_ref_without_id_is_legacy_packed_unsupported() {
        let fx = fixture("pack-noid");
        seed_record(&fx, &record("u1", "user", None));
        seed_record(
            &fx,
            &record(
                "c1",
                "assistant",
                Some(json!({ "parentToolCallId": "call-1" })),
            ),
        );
        // Legacy shape: blank the id on the committed child_ref
        // line. The scan indexes the ref with an empty id and the
        // projection must fail loudly, not skip the identity check.
        let path = transcripts::transcript_path(&fx.data_dir, &fx.id).unwrap();
        let mut lines: Vec<String> = std::fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        let ref_at = lines
            .iter()
            .position(|l| l.contains("\"child_ref\""))
            .expect("a child_ref line exists");
        let mut value: Value = serde_json::from_str(&lines[ref_at]).unwrap();
        value
            .as_object_mut()
            .unwrap()
            .insert("id".into(), Value::String(String::new()));
        lines[ref_at] = value.to_string();
        std::fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();
        // The verdict after the one layout rebuild is the typed
        // unsupported reason — a successful response carrying no
        // rows, never an INTERNAL error and never a silent skip of
        // the identity check.
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(value["unsupportedReason"], "legacyPackedIdentity");
        assert!(value.get("rows").is_none(), "no rows: {value}");
        assert!(
            value.get("startsWithBoundary").is_none(),
            "no boundary flag: {value}"
        );
    }

    #[test]
    fn owner_epoch_ignores_pack_and_snapshot_churn() {
        // Deterministic source-epoch proof without the RPC loop: the
        // projection's moved-check compares summary + owner stamp
        // only, so pack-generation churn and snapshot-sidecar writes
        // cannot mark this read stale (or retry it).
        let dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(dir.path()).unwrap();
        let session = sessions::create_session(
            &app_state.db,
            Some("epoch".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        app_state.handshook = true;
        let data_dir = app_state.db.data_dir().to_path_buf();
        let id = session.id.clone();
        let st = app_state;
        let base = transcripts::delegation_runs::owner_stamp(&data_dir, &id);
        // Pack generation churn: a new generation file appears.
        let gen_path = transcripts::child_pack::pack_path(&data_dir, &id, 4242).unwrap();
        std::fs::create_dir_all(gen_path.parent().unwrap()).unwrap();
        std::fs::write(&gen_path, b"churn").unwrap();
        // Snapshot sidecar churn: the file the old epoch used to stat.
        let sidecar = transcripts::snapshots::snapshot_path(&data_dir, &id).unwrap();
        std::fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
        std::fs::write(&sidecar, b"{\"type\":\"snapshot\"}\n").unwrap();
        assert_eq!(
            transcripts::delegation_runs::owner_stamp(&data_dir, &id),
            base,
            "pack/snapshot churn must not move the owner-only epoch"
        );
        // An owner append DOES move it (append real rows first).
        let (rec, _) = sessions::ui_to_record(&ui(json!({
            "id": "u1", "role": "user", "content": "x", "createdAt": stamp(0),
        })));
        transcripts::append_message(&data_dir, &id, &stamp(0), &rec).unwrap();
        assert_ne!(
            transcripts::delegation_runs::owner_stamp(&data_dir, &id),
            base,
            "an owner append must move the epoch so retries stay correct"
        );
        let _ = st;
    }

    #[test]
    fn child_volume_does_not_change_pack_counters() {
        // Synchronous counters: thread-local read stats only observe
        // the calling thread, so drive the projection directly.
        for child_count in [1usize, 1000] {
            let dir = tempfile::tempdir().unwrap();
            let mut app_state = AppState::open(dir.path()).unwrap();
            let session = sessions::create_session(
                &app_state.db,
                Some("counters".into()),
                Some("agent".into()),
                None,
                None,
                None,
            )
            .unwrap();
            app_state.handshook = true;
            let data_dir = app_state.db.data_dir().to_path_buf();
            let id = session.id.clone();
            transcripts::append_message(&data_dir, &id, &stamp(0), &record("u1", "user", None))
                .unwrap();
            for n in 0..child_count {
                let mut child = record(
                    &format!("c{n}"),
                    "assistant",
                    Some(json!({ "parentToolCallId": "call-1" })),
                );
                if n == 0 {
                    child.blocks = json!([{ "type": "text", "text": "x".repeat(200_000) }]);
                }
                transcripts::append_message(&data_dir, &id, &stamp(0), &child).unwrap();
            }
            transcripts::append_message(
                &data_dir,
                &id,
                &stamp(0),
                &record(
                    "a-tail",
                    "assistant",
                    Some(json!({ "responseDurationMs": 77 })),
                ),
            )
            .unwrap();
            // Warm the resident layout on this thread, then measure.
            let layout = transcripts::layout::session_layout(&data_dir, &id).unwrap();
            transcripts::read_stats::reset();
            let outcome = project_prefix(
                &data_dir,
                &id,
                &layout,
                u64::MAX,
                None,
                std::time::Instant::now() + Duration::from_secs(60),
                false,
            )
            .unwrap();
            assert_eq!(outcome.rows.len(), 2, "child_count={child_count}");
            assert_eq!(
                transcripts::read_stats::pack_frames_read(),
                0,
                "packed children must never be opened (child_count={child_count})"
            );
            assert_eq!(
                transcripts::read_stats::pack_bytes_read(),
                0,
                "packed child bytes must never be read (child_count={child_count})"
            );
            assert_eq!(
                transcripts::read_stats::lines_parsed(),
                2,
                "only the two own lines are read; child_ref owner lines                  are not read either (child_count={child_count})"
            );
            drop(app_state);
        }
    }

    #[tokio::test]
    async fn moving_source_declines_unstable_after_two_attempts() {
        let fx = fixture("unstable");
        seed_record(&fx, &record("u1", "user", None));
        // Deterministic churn: after every attempt's epoch capture
        // (before its projection runs) the owner file grows, so the
        // attempt's revalidation sees a moved epoch. No sleeps.
        let seen = Arc::new(std::sync::Mutex::new(Vec::<u32>::new()));
        let hook_seen = seen.clone();
        let data_dir = fx.data_dir.clone();
        let id = fx.id.clone();
        test_hooks::set(
            &fx.id,
            Arc::new(move |attempt: u32| {
                hook_seen.lock().unwrap().push(attempt);
                let churn = record(&format!("churn-{attempt}"), "user", None);
                transcripts::append_message(&data_dir, &id, &stamp(0), &churn).unwrap();
            }),
        );
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        test_hooks::clear(&fx.id);
        assert_eq!(value["unsupportedReason"], "unstableSource");
        assert!(value.get("rows").is_none(), "no rows: {value}");
        assert_eq!(
            *seen.lock().unwrap(),
            vec![1, 2],
            "projection is bounded to initial + one retry"
        );
        // Both permits are released on the decline path: the
        // per-session gate can be re-acquired immediately and the
        // global semaphore still has capacity.
        drop(
            session_get::session_gate(&fx.id)
                .try_acquire_owned()
                .expect("session gate released after unstableSource"),
        );
        assert!(
            session_get::session_get_semaphore().available_permits() >= 1,
            "global permit released after unstableSource"
        );
    }

    #[tokio::test]
    async fn genuine_decode_failure_is_not_unsupported() {
        let fx = fixture("bad-json");
        append_raw_line(
            &fx,
            &json!({
                "type": "message", "id": "u1", "role": "user",
                "blocks": [{ "type": "text", "text": "ok" }],
                "createdAt": stamp(0),
            })
            .to_string(),
        );
        // Truncated JSON line: a genuine decode failure. It must
        // surface as INTERNAL unchanged, never as an unsupported
        // verdict the caller could fall back on.
        append_raw_line(
            &fx,
            json!({
                "type": "message", "id": "u2", "role": "user",
                "blocks": [{ "type": "text", "text": "broken" }],
                "createdAt": stamp(1),
            })
            .to_string()
            .trim_end_matches('}'),
        );
        let err = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap_err();
        assert_eq!(err.code, 1000, "decode failure stays INTERNAL: {err:?}");
        assert!(
            !err.message.contains("unsupportedReason"),
            "no unsupported envelope on genuine failure: {}",
            err.message
        );
    }

    #[tokio::test]
    async fn duplicate_own_id_across_1000_packed_rows_keeps_last_once() {
        let fx = fixture("dup-1000");
        seed_record(
            &fx,
            &record("dup", "assistant", Some(json!({ "responseDurationMs": 1 }))),
        );
        for n in 0..1000 {
            seed_record(
                &fx,
                &record(
                    &format!("c{n}"),
                    "assistant",
                    Some(json!({ "parentToolCallId": "call-1" })),
                ),
            );
        }
        seed_record(
            &fx,
            &record("dup", "assistant", Some(json!({ "responseDurationMs": 2 }))),
        );
        let value = call(&fx, json!({ "id": fx.id, "messageBefore": 2000 }))
            .await
            .unwrap();
        let rows = value["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "duplicate own id surfaces exactly once");
        assert_eq!(rows[0]["id"], "dup");
        assert_eq!(
            rows[0]["responseDurationMs"], 2,
            "keep-last content at the first (only) slot"
        );
    }

    #[tokio::test]
    async fn stale_layout_sees_appended_tail() {
        let fx = fixture("tail");
        seed_record(&fx, &record("u1", "user", None));
        let first = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        assert_eq!(first["rows"].as_array().unwrap().len(), 1);
        seed_record(
            &fx,
            &record(
                "a2",
                "assistant",
                Some(json!({ "responseDurationMs": 123 })),
            ),
        );
        let second = call(&fx, json!({ "id": fx.id, "messageBefore": 99 }))
            .await
            .unwrap();
        let rows = second["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["responseDurationMs"], 123);
    }
}
