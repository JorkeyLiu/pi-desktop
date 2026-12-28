//! Append-triggered compaction, split by ownership:
//!
//! - [`plan`] — pure decisions: source stamps, the trigger, backoff.
//! - [`stage`] — private temp ownership (locked markers, reaping)
//!   and the keyed test hooks.
//! - [`publish`] — staged streaming + guarded publish/restage loop.
//! - [`worker`] — process worker queue, spawn/retry, bounded drain.
//!
//! Trigger accounting is one scalar per resident entry
//! (`obsolete_bytes_total`, derived from the latest spans the reader
//! already maintains — see the cache module), so updates past any file
//! size cost O(1) memory each and a cold oversized sidecar converges on
//! its first update exactly like a hot one. There is no scan ceiling:
//! the former 32 MiB ceiling only ever gated the per-range tracking set
//! this module no longer keeps.
//!
//! Scheduling is a single process-wide maintenance worker: appends
//! queue (coalesced per session) and return; the worker stages the
//! folded copy outside every lock, then publishes under the shared
//! write guard with an optimistic source-stamp revalidation. A tail
//! that only grew during staging is grafted byte-for-byte onto the
//! staged copy (bounded; larger growth restages); any other source
//! change aborts and restages outside the guard, and a queued entry
//! survives stale aborts so a finite burst always converges — even
//! when its final append has already returned. Readers never mutate.

mod plan;
mod publish;
mod stage;
mod worker;

#[cfg(test)]
pub(super) use plan::fold_plan;
#[cfg(test)]
pub(super) use plan::FoldPlan;
#[cfg(test)]
pub(super) use plan::COMPACT_MAX_SCAN_BYTES;
#[cfg(test)]
pub(super) use plan::COMPACT_MIN_OBSOLETE_BYTES;
#[cfg(test)]
pub(super) use plan::COMPACT_RETRY_INCREMENT_BYTES;
#[cfg(test)]
pub(super) use publish::stage_and_publish;
#[cfg(test)]
pub(super) use publish::FoldOutcome;
#[cfg(test)]
pub(super) use stage::reap_scan_count_for_tests;
#[cfg(test)]
pub(super) use stage::{create_stage, install_fold_hooks, reap_stale_stages, FoldHooksForTests};
pub(super) use stage::{has_stage_files, reap_stale_stages_locked};
pub(crate) use worker::drain_snapshot_maintenance;
#[cfg(test)]
pub(super) use worker::isolated_worker_for_tests;
pub(super) use worker::maybe_fold_after_append;
#[cfg(test)]
pub(super) use worker::{drain_maintenance_for_tests, fold_now_for_tests};
