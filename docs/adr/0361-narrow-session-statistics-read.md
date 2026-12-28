# ADR 0361: Narrow session statistics read for earlier rows; bounded checkpoints stay main-v1-gated

- Status: Accepted for implementation — implemented in the candidate
  tree, not shipped. No benchmark, byte bound, or parity claim beyond
  the proven equivalences below is made.
- Date: 2026-12-28
- Deciders: PI-Desktop core
- Related: [ADR 0335](0335-scoped-session-history-reads.md) ·
  [ADR 0347](0347-proven-context-checkpoints.md) ·
  [ADR 0359](0359-bounded-main-display-reads.md) ·
  [ADR 0362](0362-opt-in-delegation-run-records.md) ·
  `03-runtime/01-ipc-protocol.md` §Sessions ·
  `03-runtime/06-host-rpc-protocol.md` §Sessions

## Context

Earlier inspector rows were loaded by paging backwards through ordinary
history (`loadEarlierSessionTiming`: 1,000-row pages at `contentLimit`
256). That ships bodies the timing fold never reads, and a page span can
carry packed child bodies irrelevant to own-row totals. Display paging
stays; this consumer needs only durable timing/usage fields of own rows.

## Decision

### 1. Narrow statistics read, this consumer only

Host `session.getStatistics({ id, messageBefore, boundaryMessageId? })`
(`crates/host-core/src/rpc/session_statistics.rs`) returns for the
physical prefix `[0, messageBefore)` one stats row per own message id
(canonical keep-last content at the first slot) plus
`startsWithBoundary`, or exactly `{ unsupportedReason }` and nothing
else. Fields mirror `record_to_ui` over the projected subset; no body,
blocks, checkpoint, snapshot, or child payload crosses, and
`providerWaitMs` is never synthesised. Aggregation stays solely in the
renderer (`sumSessionTiming`): the Host projects, never aggregates.

A row is nested (excluded) only when `parentToolCallId`/
`nestedParentToolCallId` is a non-empty string (JS truth; empty/non-string
is own). Packed children are classified from layout `child_ref` identity
alone — owner line unread, pack frame never opened. Legacy inline
children in the prefix are read only for identity/ownership; bodies are
never materialised or returned, so no zero-child-body claim is made for
inline children.

### 2. Cross-process interface and local capability routing

Additive, no protocol-version bump: shared `IPC.sessionGetStatistics`
(`pi-desktop/session/statistics`) + `SessionTimingStatsRow`/
`SessionGetStatisticsResult`; Electron main handler; host RPC above.
Main strictly validates input and host output (unknown row fields
stripped, known values unclamped; duplicate row id or
missing/non-string `id`/`role`/`createdAt` or non-boolean
`startsWithBoundary` is a protocol error, never coerced).

Capability is explicit data, not a routing swallow: remote (`remote:`)
and native (`native-pi:`) ids answer `{ supported: false }` in the main
handler; `LOCAL_CAPABILITY_CHANNELS` (`backend-router.ts`) only lets
that channel reach the local handler for a remote id, and a malformed
remote id still fails closed. No remote-host statistics request is sent.

`boundaryMessageId` is the first row id of the durable `session.get`
response before live rows merge, carried with the durable window —
never derived from the live list. Anchored mismatch/out-of-range/
child-boundary fails visible `1008/STALE_BOUNDARY` with **no** fallback;
unanchored reads clamp. Results live only for the open panel: close,
switch, or unmount discards them, never caches across sessions.

### 3. Retained pager, non-support, real failures, input limits

Only explicit unsupported falls back to the unchanged legacy 1000/256
pager: `{ supported: false }` (remote/native, or older local host
answering exactly `-32601`+`NOT_FOUND`), or host exactly
`{ unsupportedReason: "ambiguousMessageIdentity" }` (same id own+child
in prefix), `"legacyPackedIdentity"` (packed ref id unprovable after the
one layout rebuild), or `"unstableSource"` (owner kept moving across the
bounded two attempts; permits then released).

All else is a real failure, never silent fallback: invalid input,
supported `rows: null` (unknown session; live window only), malformed
envelope or unknown reason, duplicate row id in the response,
missing-string-id/bad-JSON decode, IO, permission, timeout,
`STALE_BOUNDARY`. Typed verdicts stay distinct from genuine errors end
to end. Limits: `id`/`messageBefore` mandatory, `messageBefore` a
non-negative integer (floats/strings rejected, `INVALID_PARAMS` 1002);
anchor string or `null`=absent (empty legal), extra fields rejected in
main. Execution mirrors delegated `session.get` (per-session then
global admission, brief capture, off-lock projection, epoch
revalidation, ≤2 attempts); the request budget bounds waiting, not
recomputation. Response size still grows with own rows in the prefix.

### 4. Correctness trade-offs

- Canonical ids count once; the legacy pager may double-count an id
  duplicated across pages. That bug is deliberately not preserved and
  full-field parity with the pager is **not** claimed. Whole-session
  cumulative totals are unchanged either way.
- Prefix and live window fold as one chronological sequence via
  `startsWithBoundary` as seam — never two totals merged (that loses
  the turn boundary and double-counts overlap). Legitimate overlap
  merges by id, live copy wins.
- Snapshots are not read because `snapshots::accept` copies only the
  first `tool_call` block's `result`/`text`, leaving every projected
  field identical. That invariant is a dependency: if it changes, this
  read must be revisited.

### 5. Bounded checkpoint: main-v1 and provably equivalent, or the old path

`bounded_window_compactions` (`sessions.rs`) may resolve dividers from
the parent projection alone (`sessions/bounded_checkpoint.rs`) only if:

1. `checkpoint_proof::needs_full_read` is false — every filed/candidate
   proof is `sha256-main-v1:` with parent-row anchors. Legacy, unknown,
   and child-anchored proofs always take the full read; a legacy proof
   is never re-read as main-only.
2. Equivalence is proven: layout binds to file bytes (exact length;
   forward pass re-derives line kinds and each `child_ref` line; parent
   stamps match layout slots), projection is exactly the layout's
   parent rows, no duplicate parent ids, no packed-child id collides
   with a parent or placement-reachable id, page bounds are parent rows.

Then divider work does no sequential full parse and materialises no
unrelated packed child bodies — nothing claimed about the page's own
span verification (ADR 0359 frames still verified fail-closed). Every
doubt declines (`None`, never an error) to the full-line branch, the
semantic oracle, which surfaces the original failure as before.
Corruption timing is deferred, not denied: an edit behind a packed
frame is invisible here by design (ref bound; every colliding id
declined), so pack-body corruption is found later by a read that opens
that body — canonical/detail/child or the slow oracle — and fails
closed there. A skipped read never vouches for a pack it did not open.

## Consequences

One narrow request for earlier rows on supported local sessions; exact
legacy behaviour (and cost) elsewhere. One owner per layer — Host
projection, main validated capability envelope, renderer single fold +
anchor lifecycle — with no second aggregation, persisted stats index,
or remote statistics surface. Rollback additive both ways; no stored
data changes.

## Alternatives considered

Host-side aggregation (second fold/truth — rejected); persisted stats
summary (invalidation burden for a derivable projection — rejected for
now); smaller pager limits (still bodies + span children — rejected);
remote-host statistics (deferred; capability stays local).
