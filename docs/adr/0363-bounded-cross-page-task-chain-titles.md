# ADR 0363: Bounded cross-page Task chain titles on MAIN display reads

- Status: Accepted — additive optional `chainDescription` display field
  implemented in `crates/host-core/src/sessions/chain_titles.rs`, with the
  `UiMessage` contract in `packages/shared/src/types/messages.ts` and
  `crates/host-core/src/sessions.rs`. Renderer consumption ships with the
  renderer owner; this record claims no integrated E2E result.
- Date: 2026-12-28
- Deciders: PI-Desktop core
- Related: [ADR 0335](0335-scoped-session-history-reads.md) ·
  [ADR 0359](0359-bounded-main-display-reads.md) ·
  [ADR 0362](0362-opt-in-delegation-run-records.md)

## Context

ADR 0359 bounds the production latest-`main` display read (cold start:
scope `Main`, limit 100). A `Task` row retained in that page may be a
resume whose chain root — the row carrying the human `description` that
titles the whole chain — sits on an earlier, non-retained page. The
renderer derives chain titles from the full in-memory transcript, so on a
bounded read it cannot see the root and falls back to a degraded title.

The existing `projectChildFacts` projection does not solve this: it is
only set for known-idle/local reads, while the production cold read is
not known-idle. The title fact therefore must not depend on that flag,
and no new RPC flag is introduced.

## Decision

Stamp an optional `chainDescription?: string` on retained, eligible
canonical `Task` rows of a bounded latest page when the title can be
derived from layout metadata plus targeted reads of Task rows that are
on the stamped rows' chains. Absence is meaningful: readers without the
fact keep their own derivation, which is exactly today's behavior, so
the field is additive and backwards-compatible.

Gates (both required, independent of `projectChildFacts`):

1. Legacy `get_session_with_options` bounded latest with no scope:
   `message_limit > 0`, no `message_before` / `message_around`, and
   not `announce_order` — the same latest-shape exclusions as the
   scoped gate.
2. Scoped `get_session_scoped_captured` (including the off-lock captured
   production path): `HistoryScope::Main`, `limit > 0`, no `before`, no
   `around`, and not `announce_order`.

Canonical, around, before, announce-order, and unbounded shapes carry no
`chainDescription`.

The field is a read-only display projection:

- It is never persisted. `ui_to_record`'s allowlist already excludes it,
  and the write guard `reject_child_payload_marked`
  (`crates/host-core/src/rpc/mod.rs`) rejects any incoming message with
  `chain_description.is_some()`, alongside `childPayloadSummary` and
  `childRunFacts`.
- Stamping is page-local and derives its evidence metadata
  independently of the projected children. Derivation runs *inside*
  the page read's own layout closure — the legacy bounded closure and
  `scoped_read_parts` respectively — on that closure's borrowed
  `TranscriptLayout` and the page's surviving, snapshot-overlaid
  records, so titles share the page's epoch instead of opening a
  second layout after capture. Titles never call
  `with_layout_recovery` afresh (an optional fact must not trigger
  layout recovery on a read path), and a derivation error serves the
  page unstamped (with a warning) rather than failing the read. The
  off-lock delegated production path additionally revalidates the
  whole result against its captured `SourceVersion` before serving
  and retries any moved epoch whole (`rpc/session_get.rs`), and the
  under-lock RPC reads hold the same `AppState` lock writers take, so
  no production path can serve a page and titles from different
  epochs; only a direct non-RPC caller passing no expected epoch can
  observe a transient mismatch inside this optional fact, and the
  page itself remains the captured one.
- No schema, persistent, or cache format changes. Rollback is removal of
  the stamping calls and the write-guard clause; old and new readers
  interoperate because the field is optional with serde
  default + skip-none on the wire.

## Derivation oracle

The host mirrors the renderer's full-transcript derivation so a bounded
fact equals what the renderer would compute from the complete history:

- A `Task` call is accepted under the same rules as the renderer's
  `isAcceptedSubagentCall` (delegation-start tool name, truthy call id,
  distinct effective delegation id, `running`/`preparing`, parent-call
  child evidence or valid child-run facts, otherwise not `error`/`denied`).
- Title text is the earliest non-empty normalized `description` over the
  reachable set. Normalization reproduces JavaScript whitespace
  collapsing (`/\s+/g` → single space, then JS trim), including U+FEFF
  and excluding U+0085; Rust's `char::is_whitespace` is not equivalent
  and is not used.
- Reachability is directed per alias seed set, not an undirected
  component: forward accepted-resume edges plus kept backward resume
  links (`childOf` last-accepted-per-prior, then bare links
  first-accepted-per-target). An earlier sibling fork stays isolated.
- The title query is per alias over all alias seeds unioned (every
  accepted call answering to the delegation id or the call id), matching
  the renderer's `factsForAlias`. Consequently a root whose own
  `description` is non-string or whose `toolArgs` is a non-object still
  receives the alias title derived from a later described resume row.
- Nested `Task` calls have independent chains and are included.
- Two distinct id mappings, mirroring two distinct renderer
  functions. A call's *effective alias* for acceptance and for its
  own title query is `delegationIdForMessage` over
  `toolResultPayload`: `details` when a non-null details value is
  present, else the envelope's text payload when any text block
  exists (an empty-string block counts), else the envelope itself —
  so an envelope-only handle counts exactly when no text block
  displaces it, and `details: null` falls through to the text
  payload. *Resume target* resolution instead uses the details-only
  map (`detailsDelegationIdOf` / `callByDelegationId`): an
  envelope-only handle is never a resume target, even though it is
  the root's own effective alias. The layout scan already extracts
  details-only delegation ids, so the host resume map matches
  without a second extraction.
- `scope::resolve_delegation_run` is deliberately not reused: it is
  undirected and has no accepted-call gate, so it would assert titles
  the renderer would not.

## Boundedness

The derivation reuses layout metadata (`task_calls`, `parent_call_ids`)
to choose the relevant page-chain candidates, then targeted-reads only
the candidate `Task` rows (with snapshot overlay) — never child bodies
and never unrelated Task rows. Candidate selection is a potential-superset
closure over layout metadata (forward resume targets, backward link
priors, and alias siblings); precise edges are then decided only from
the targeted rows. Duplicate-call-id rows are never read. Rows
already materialized in the retained page are reused from the page
records (already snapshot-overlaid by the page read), so only
*extra* candidates cost IO. Extra candidates are capped before any
frame is read — at most 64 rows and 256 KiB of layout frame spans
(packed length when pinned, else owner-line span, the
delegation-runs `frame_len` precedent) — and snapshot growth is
charged *before any snapshot body is cloned*: the resident snapshot
cache's span map holds the exact live line bytes of the newest
accepted line per key (zero-body metadata), and the bounded overlay
(`snapshots::overlay_bounded_resident`) sums those spans for the
extra candidates it would clone and refuses — cloning nothing —
once the total exceeds the budget remaining after the owner frames.
Counting full live line bytes is conservative. The cache's 64 MiB
estimated-resident admission budget is *not* a bound here: a single
oversize entry is admitted alone, so admission never bounds one
snapshot's size; only the pre-clone span check does. The bounded
overlay is also resident-only: it validates the sidecar cheaply
(file identity + parsed complete-line length against current
metadata) and never reloads or rescans it, so an eviction/reset
between the page overlay and the title overlay omits the fact
instead of triggering a cold sidecar load under the optional work.
No sidecar at all is decidable without a cache entry (provably no
snapshot to apply) and still derives titles. This bounds only the
*optional title* work: the ordinary page read's own snapshot
overlay (retained rows, via the unchanged `snapshots::overlay`)
keeps its existing behavior and is not claimed bounded by this
record. A huge related alias component behind a small page
therefore omits its facts instead of unbounded targeted IO under
the read lock; the renderer fallback then applies.

Evidence: `chain_title_bounded_read_skips_unrelated_task_and_child_bodies`
warms the layout, resets the transcript read counters, and asserts that
a page whose chain is unrelated to 200 preceding unrelated Task+child
fixtures stamps correctly while `lines_parsed()` stays below 150 and
`pack_record_deserializes()` stays 0 — i.e. unrelated bodies are
untouched. The cross-page test compares the bounded fact against a
hand-derived oracle taken from the actual full (unbounded) read's
description derivation, not against the stamping helper itself.
Two budget tests pin the caps: an 80-resume alias component behind
one retained resume omits with `lines_parsed() < 150`, and a single
300 KiB candidate row omits on its layout span before any targeted
read (`lines_parsed() < 150`).
Three snapshot-budget tests pin the pre-clone span check with a
test-only overlay-clone counter (thread-local, so parallel tests
cannot pollute it): a small off-page launch carrying a 2 MiB accepted
snapshot omits with zero title-attributable clones and zero sidecar
full scans on the measured read (the retained seed carries no
snapshot, so the page overlay itself clones none); two ~160 KiB
snapshot lines that individually fit but cumulatively exceed the
remaining budget likewise clone nothing; and a small warm resident
snapshot still stamps with exactly one bounded clone. Direct
bounded-overlay tests pin the resident rule: under-budget applies,
over-budget refuses untouched, and an evicted or stale (grown past
the parsed length) resident entry refuses with no clone and no scan,
while a missing sidecar applies nothing.

## Conservative omissions

Where the bounded evidence cannot decide, the fact is omitted rather
than guessed; the renderer fallback then applies:

- Duplicate call ids anywhere in the layout, or a retained non-Task row
  sharing the call id: the row is unstamped.
- Aliases the layout scan does not index (it probes the exact `Task`
  tool name only): absent.
- Links whose acceptance cannot be decided from candidate rows (a
  non-candidate or duplicate next call): the prior, the next call,
  and any displaced kept link's next call are tainted and unstamped.
- An accepted candidate whose non-blank resume target resolves to no
  indexed call (an unindexed `functions.Task`/`subagent` intermediate,
  an envelope-only handle, or a missing delegation): the candidate is
  tainted and unstamped rather than asserting its own title over a
  chain that may continue through an unseen row.
- Candidate sets over the 64-row / 256 KiB extra budgets: no facts
  for the page.
- Snapshot spans for extra candidates over the remaining 256 KiB
  budget (owner frames already charged), or a sidecar that is
  present but has no current resident cache entry (evicted/reset
  since the page overlay, or grown past the parsed length): no
  facts for the page. A missing sidecar is not an omission — it
  proves there is no snapshot to apply.
- Any derivation error (layout recovery / targeted read failure): the
  whole page is served unstamped with a warning.
- Non-latest shapes (canonical/around/before/announce/unbounded): no
  fact by gate.

## Compatibility and fence

- Additive optional field; old readers ignore it, new readers without
  facts fall back to local derivation. No persisted data changes, so no
  migration and no old-data/new-code hazard.
- The write fence keeps display projections out of canonical records;
  accepting a client-supplied `chainDescription` on save would let a
  stale or forged title persist as if it were transcript truth.
- Permission, session, and branch isolation are unchanged: stamping runs
  only on rows already materialized for the requesting session/page, and
  candidate reads are layout-scoped to that same session.
