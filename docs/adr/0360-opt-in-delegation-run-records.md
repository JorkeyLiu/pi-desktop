# ADR 0360: Opt-in durable delegation run records as the bounded-read authority

- Status: Accepted — public contract and on-disk format (schema 2) are
  implemented in `crates/host-core/src/transcripts/delegation_runs.rs`.
  Acceptance (broad tests, release validation, measured costs) is
  tracked separately; this record claims no benchmark result.
- Date: 2026-12-27
- Deciders: PI-Desktop core
- Supersedes in part:
  [ADR 0359](0359-bounded-main-display-reads.md) §7 and its
  "Persist a per-chain summary (DB truth or sidecar index). Deferred, not
  adopted" alternative, and
  [ADR session-storage-delegated-histories](session-storage-delegated-histories.md)'s
  "No second persisted index is introduced" clause — each only for the
  opt-in authority decided here. ADR 0359's display contract and the
  compact-reference/pack storage model otherwise stand, and no old
  history is rewritten under this record.
- Related: [ADR 0279](0279-resumable-subagent-delegations.md) ·
  [ADR 0335](0335-scoped-session-history-reads.md) ·
  [ADR 0359](0359-bounded-main-display-reads.md) ·
  [session-storage-delegated-histories](session-storage-delegated-histories.md) ·
  `03-runtime/04-data-storage.md` §2.1 ·
  `03-runtime/06-host-rpc-protocol.md` §Sessions

## Context

ADR 0359 made a bounded latest-`main` display read carry per-call
`ChildRunFacts` instead of cold child rows, and the delegated-histories
storage split let that read plan pack omissions from a hint stamped on
each `child_ref` line. Both deliberately introduced no persisted facts:
ADR 0359 §7 deferred a persisted per-chain summary because the Host then
still parsed the rows it folded, and the delegated-histories ADR ruled
out a second persisted index because runs resolved from layout facts on
demand.

That deferral is now the bottleneck this record removes, narrowly. A
hint on a reference can prove display facts for shapes it covers, but it
cannot serve as the authority for every call a settled read must answer:
the runtime cold-start projection still resolves packs to recover final
child rows and per-call structure, and supported delegations therefore
still pay pack I/O and per-child planning on reads that could be
answered from a per-call execution record. The settled next step is an
additive, opt-in, durable per-Task-call record that becomes the
authority for the two opt-in read shapes below, without becoming a new
session, a new entity-id space, or a rewrite of existing histories.

## Decision

### 1. Additive per-call execution records; canonical storage retained

The Host persists one additive, durable, self-verified execution record
per `Task` call. Each record links the identities that already exist —
`callId`, `delegationId`, resume-run identity, and nested-delegation
identity — and introduces no new session and no new entity id. Canonical
physical child references (`child_ref` lines) and payload packs are
retained unchanged as the body authority: a record never replaces a
child body, and no destructive migration rewrites existing transcripts,
references, or packs. Histories written before these records existed
Format (schema 2, domain `pi-desktop.delegation-runs.v2`; beside the
owner transcript, in the sessions directory): per session
`<id>.delegation-runs.head` (one JSON line, published last),
`<id>.delegation-runs.gen<N>.snap` (header line plus one digested line
per run), and `<id>.delegation-runs.gen<N>.tail` (append-only digested
revisions chained by `prev`). Every pay — head self-pay, snapshot and
tail line pays — is explicitly scoped by session id and generation in
its digest inputs, so a line or head transplanted across sessions or
generations never verifies. Each record additionally carries a
`taskBind` binding it to its `Task` row (`taskMessageId`, `callId`,
`delegationId`). The head carries its own self-pay plus `sessionId` and
generation, and binds the generation it names: snapshot and tail hashes
and lengths, tail revision count and sequence, the physical message
count covered, the pack generation, and an `ownerStamp` source fence
(owner file identity, length, `mtime_ns`, and `ctime_ns` at publish
time). At equal length the stamp must match exactly; identity, length,
or timestamp drift is `Stale`, never a torn read. Publication per
revision (session write lock held) is: append and sync the tail line,
fold into the in-process cache, rename the head — and on compaction,
write generation N+1's snapshot and empty tail, sync both, publish the
head naming N+1, then delete generation N. All three paths are
symlink-fenced on read and write.

Limits are part of the format: a retained final assistant row is capped
at 256 KiB (a larger final row makes its run ineligible and falls back
to the legacy path, never truncated into the record); the tail compacts
into a fresh snapshot generation at 512 revisions or 512 KiB; and
pre-existing calls (present before run recording began for the session)
are recorded ineligible in the snapshot header so they resolve to the
legacy path rather than to absent facts. Individual unsupported shapes
(nested lineage, structural child `Task`, unsupported hint shape,
oversized final row, child spliced in place) likewise mark the run
ineligible with a recorded reason instead of guessing.

### 2. One new opt-in on `session.get`; existing flags unchanged alone

`session.get` gains one new opt-in, sent as the literal
`delegationRuns: true`. It is honoured on exactly two read shapes:

- the latest bounded `main` display read — literal `true`,
  `historyScope: { kind: "main" }`, positive `messageLimit`, no
  `messageBefore`/`messageAround`/`announceOrder` (the same eligibility
  `projectChildFacts` already enforces), **and the renderer idle gate**:
  the renderer sends it only while the session is idle; and
- the ordinary unbounded cold-start read — literal `true`,
  `runtimeProjection: true`, and no `historyScope`, no
  `messageLimit`/`messageBefore`/`messageAround`, no effective
  `contentLimit` (the same eligibility `runtimeProjection` already
  enforces).

Every other shape ignores the flag and returns the exact legacy answer.
Sending `delegationRuns` on an ineligible shape changes nothing, and
sending either existing flag alone (`projectChildFacts` or
`runtimeProjection`) keeps its current behaviour exactly, including its
integrity rules. The response echoes `delegationRuns: true` **iff** a
run-record path actually served the read; an absent echo means the
answer is a legacy result, whatever was requested. No protocol version
bump is involved.

### 3. Supported histories avoid pack I/O and per-child planning

For a history whose delegations the run records support, an honoured
`delegationRuns` read does no pack I/O and no per-child planning: the
records, not resolved child frames, answer both opt-in shapes. Missing
or unsupported old data (a history, or a call, with no applicable record)
takes the legacy path for that data — never an empty or partial answer
presented as run-record output, and never an error solely for being old.

Invalid run records fail closed. A record that is present but does not
verify must error the read; there is no fallback that silently serves
empty facts, an empty runtime projection, or a degraded seed in its
place. One deferral is deliberate and narrow: a `delegationRuns` read
itself does not open child bodies, so body-only corruption in a pack is
detected later, when a canonical, detail, or child read actually
accesses that body — not by the run-record read that never touched it.
Full, detail, and resume reads keep full integrity exactly as today:
they resolve and verify every frame they retain, and a resume that needs
a body still fails closed on a corrupt one.

Stale and invalid are different outcomes and must not be conflated. A
*stale* source fence — the head's owner identity/length, covered
message count, or pack generation no longer matches the live source
(a writer outside the run log appended children, a rewrite or fork
replacement landed, the owner shrank) — makes the whole view fall back
to the legacy read for that session. Staleness never serves stale
facts, and it never re-seeds an empty record set over a live source:
pre-existing v2 histories and imports that predate run recording resolve
through the legacy paths until an opted-in read backfills them (see
below); calls recorded `PREEXISTING` are never served as facts — safe
explicit fallback, not a silent empty view. A stale fence likewise
falls back and never publishes. An *invalid* record set —
any checksum, chain, bind, coverage, or symlink failure under a present
head — fails the read closed instead. Checksums are verified before
the fence is consulted, so tampering cannot masquerade as staleness.

Crash recovery is committed-prefix recovery: the tail chain is verified
through the head's committed prefix (hash/length/count/sequence, chained
through `prev`); an unpublished suffix beyond that prefix is truncated
under the session writer lock before the next append continues the
chain. A tail shorter than the head describes, or whose committed
prefix mismatches, fails closed. Schema versions: a schema-1 record set
is `Stale` (legacy fallback, never served); a schema newer than 2 is a
hard error.

Seeding is source-driven: with a live source and no head, the first
seed records every existing call `PREEXISTING` (ineligible). On an opted-in read (`delegationRuns: true` display/runtime shapes only), absent or verified-ready views backfill their preexisting calls: `ensure_preexisting_runs` loads first (an invalid present log fails closed; `Stale` never backfills and publishes nothing), then, under the session write lock, the snapshot write guard, and the per-session writer lock, folds each needed settled call from the canonical layout + pack + snapshot overlay in bounded batches, reusing the same fold semantics as the live append hooks. Only complete calls needed on that read are processed. Canonical child frames are verified (frame id against the ref, recorded parent against the call, no nested/structural misattribution, and a stamped hint when present must equal the derived hint; hintless v2 refs fold from the derived hint alone). Settlement may arrive via the snapshot sidecar overlay. All terminal dispositions are published as one generation (`publish_generation`) after rechecking the live owner stamp, pack generation, and layout extent; prior runs are preserved, the owner transcript, pack, and snapshots are never mutated, and there is no per-child fsync backfill path. A settled call becomes eligible, or terminally ineligible (recorded once, cheap to revisit with no pack IO); still-active, duplicate, or otherwise ambiguous calls stay preexisting and keep the exact legacy fallback. A source movement during the walk aborts the publish and serves legacy for that read.

### 4. Display shape: exact `ChildRunFacts`, page-local caps

On the bounded `main` shape, an honoured read displays the exact
existing `ChildRunFacts` semantics of ADR 0359 — same fields, same
producer rules, same consumers — now sourced from the run records
instead of folded/read child rows. Caps remain page-local: facts are
computed for the calls on the returned page, bounded by delegations on
that page, never aggregated from off-page children. Physical
coordinates, cursors, compaction records, and `mainDisplayProjection`
semantics are unchanged. A display answer under this opt-in is fenced
exactly like the ADR 0359 projection: it must never be fed to a
mutating, model-context, or fork path as complete history.

### 5. Runtime shape: structure and final rows kept, ordinary chatter omitted

On the `runtimeProjection` shape, an honoured read preserves the
original structural rows and chronology: parent (top-level) rows in
order, the original structural `Task`/`TaskWait`-family rows, and each
child's final assistant recovery row **including its original
content/thinking/usage**. Ordinary child chatter is omitted entirely —
not shipped as shells — so the runtime cold start no longer pays for
per-child tool/user chatter it never seeds from. This deliberately
differs from today's `runtimeProjection` alone, which keeps marked
shells for ordinary child tool rows; under `delegationRuns` those rows
are absent, and row counts on this opt-in shape reflect that omission
rather than the legacy shell count. Parent chronology (the interleaving
of top-level rows with structural delegation rows) is preserved.

The cold answer additionally echoes `delegationRunHistory` — only on the
`runtimeProjection` + `delegationRuns` shape, and only when that path
actually served the read:
`Array<{ callId: string; childCount: number; readFiles: string[];
readLineCount: number; lastRowAt?: number }>`, with **one entry per
independently shortened `Task` call**. The per-call metadata the runtime
seed needs must survive shortening in this echo, because the omitted
rows no longer carry it: `childCount` is the distinct count of directly
owned children **including the retained final assistant row**; the
agent name used is the seed's when it matches, else the record's
fallback; `readFiles`/`readLineCount` are exactly the current runtime
`extractReadFiles` semantics (`delegation-history.ts`) — read-tool rows
only (`Read`/`Glob`/`Grep`/`BrowserPreview`), targets
(`path`/`file_path`/`pattern`, trimmed) deduplicated preserving order,
line count summed by that function's line rule, with
`details.agent` authoritative for the agent identity; and `lastRowAt`
is the numeric **maximum** epoch-millisecond timestamp across **all**
children of the call — not the last-appended row — in the same units as
TypeScript message timestamps (`createdAt` validated as a JS
millisecond number), omitted when no child carries a valid one. Display
reads are unchanged by this field. The echo is part of the required
record content and the cold-response contract in §06.

Resume completion stays lazy and authoritative on the TypeScript side:
when the runtime resumes a chain, it performs the existing scoped
delegation fetch based on the `delegationRuns: true` echo in the cold
response. No echo, no run-record shortcut — the resume path is the
legacy one. A failed fetch, `session: null`, or a scope-echo mismatch
remains a hard error for that resume, never a degraded seed.

### 6. Append after restart stays safe

Run records are append-safe across restart. Hooks on the session write
paths keep the log current: a `Task` row append or its settlement/
progress refresh (the `<sessionId>.snapshots.jsonl` overlay settling a
still-`running` base row) appends a revision for that call — a refresh
for the same `taskMessageId` re-binds to the settled row, a different
row claiming the same `callId` marks the run ineligible
(`duplicate-call`) — and a packed child append folds its hint-derived
primitives into its parent run, marking the run ineligible instead of
guessing for nested lineage, structural child `Task`, unsupported
shapes, oversized final rows, or a child spliced in place. A read must
never serve facts or a final row that a later durable append superseded.

Cleanup is part of the contract, not an afterthought: session delete,
owner rewrite/migration, and fork replacement remove every run file for
the session (and the in-process cache entry) with the owner, so no stale
snapshot can be resurrected against a replaced owner; the `ownerStamp`
fence is the second line of defence for any replacement that raced past
cleanup.

## Compatibility and migration


- **No destructive migration.** Existing transcripts, `child_ref` lines,
  packs, snapshots, and layout caches are not rewritten to mint records.
  Records accrue additively (per call, as calls execute/append); old
  histories without them read legacy.
- **Old builds and downgrade: no promise made.** These files are
  additive siblings an older build never names; no schema gate change
  accompanies them here, and this record does not claim an older build
  ignores, refuses, or otherwise tolerates a profile containing them;
  no downgrade behaviour is claimed. Backup, copy, relocation, and
  session-delete paths must treat the run files as part of the session
  (carried or removed with the owner file) or a later restore could
  resurrect records for a replaced owner — the source fence, not the
  filenames, is what stands in the way of that.
- **Pre-existing v2 and imported histories: opt-in backfill, else
  explicit legacy fallback.** With a live source and no head, seeding
  records every existing call `PREEXISTING` (ineligible); nothing is
  re-seeded empty over a live source, and schema-1 record sets are
  `Stale` (schema >2 is a hard error). On an opted-in read (`delegationRuns: true` display/runtime shapes only), absent or verified-ready views backfill their preexisting calls: `ensure_preexisting_runs` loads first (an invalid present log fails closed; `Stale` never backfills and publishes nothing), then, under the session write lock, the snapshot write guard, and the per-session writer lock, folds each needed settled call from the canonical layout + pack + snapshot overlay in bounded batches, reusing the same fold semantics as the live append hooks. Only complete calls needed on that read are processed. Canonical child frames are verified (frame id against the ref, recorded parent against the call, no nested/structural misattribution, and a stamped hint when present must equal the derived hint; hintless v2 refs fold from the derived hint alone). Settlement may arrive via the snapshot sidecar overlay. All terminal dispositions are published as one generation (`publish_generation`) after rechecking the live owner stamp, pack generation, and layout extent; prior runs are preserved, the owner transcript, pack, and snapshots are never mutated, and there is no per-child fsync backfill path. A settled call becomes eligible, or terminally ineligible (recorded once, cheap to revisit with no pack IO); still-active, duplicate, or otherwise ambiguous calls stay preexisting and keep the exact legacy fallback. A source movement during the walk aborts the publish and serves legacy for that read.
- **Rollback of the opt-in itself is additive.** An older Host ignores
  the unknown field and answers legacy; the renderer detects the absent
  echo and keeps legacy behaviour, reporting no run-record bound for
  that mode. `projectChildFacts` and `runtimeProjection` alone are
  byte-for-byte the contracts ADR 0359 and the delegated-histories ADR
  already specify.
- **Write cost, stated honestly; no benchmark yet.** Coverage is partial
  by design: unsupported shapes and pre-existing calls stay legacy, and
  the writer pays 3 extra sync operations per child append (tail append,
  head publish, and the pack/transcript syncs the fold rides on) plus a
  periodic snapshot compaction every 512 tail revisions. Cold load is
  O(runs + bounded tail) by construction. No measured figure is claimed;
  acceptance measurement is separate from this record.

## Alternatives considered

- **Per-child hint only (extend the `childFactsHint` approach).**
  Rejected as the authority: a hint stamped at pack time proves display
  facts only for the shapes it can cover, still sits on a reference that
  must be planned per child, and cannot carry the runtime shape (final
  assistant rows with original content/thinking/usage, structural
  chronology, omission of ordinary chatter) — so per-child planning and,
  for uncovered shapes, pack reads would remain.
- **Global/full cache of resolved children.** Rejected as an authority:
  a cache is process-local derived state (the layout and snapshot caches
  already show the shape); it would not survive restart, would need its
  own invalidation against appends and settlement refreshes, and would
  still pay full resolution on a cold boot — exactly when the runtime
  cold start needs the bound.
- **Destructive new storage model (rewriting histories into a new
  record-per-delegation layout).** Rejected: a rewrite migration would
  risk user data, strand older builds, and invalidate the pack/reference
  invariants ADR session-storage-delegated-histories settled, for a
  benefit the additive record achieves without touching existing files.
- **Keep ADR 0359 stage one as the end state.** Superseded for this
  opt-in only: ADR 0359 was explicitly stage one (wire/renderer bound,
  Host still parsing spans, persisted summary deferred). This record
  adopts the deferred persisted authority narrowly, for the two opt-in
  shapes, with ADR 0359's display semantics carried over unchanged.

## Consequences

- Supported histories answer both opt-in shapes with no pack I/O and no
  per-child planning; unsupported or absent records degrade to the exact
  legacy answers, visibly (no echo), never silently.
- Integrity gains one precise, bounded hole and no others: body-only
  pack corruption surfaces at canonical/detail/child access, because the
  run-record read does not open bodies — while invalid records themselves
  fail the run-record read closed, and full/detail/resume keep full
  verification.
- The runtime cold start under `delegationRuns` is structurally faithful
  (parent chronology, structural rows, final child assistant rows intact)
  and smaller (ordinary child chatter omitted, not shelled); resume
  authority moves explicitly to the echo-gated scoped fetch.
- Two earlier clauses are superseded in part and must no longer be read
  as absolute: ADR 0359 §7's deferral of a persisted summary, and the
  delegated-histories ADR's "no second persisted index". Both remain in
  force for every read that does not opt in with `delegationRuns: true`,
  and neither old record is rewritten.

## Implementation status

Schema 2 is implemented in `crates/host-core/src/transcripts/delegation_runs.rs`
(domain `pi-desktop.delegation-runs.v2`): committed-prefix tail recovery with
suffix truncation under the writer lock, `ownerStamp` exact-match fencing,
schema-1 `Stale` fallback and schema >2 hard error, `PREEXISTING` seeding for
live sources without a head, delete/rewrite/fork cleanup, and the
`delegationRunHistory` record content and cold-response echo (§5). The six
private crash tests pass and `cargo check` passes in the implementation
seam; broad test-suite and release validation run separately, and no
benchmark figure is claimed here (write cost: 3 extra sync operations per
child append plus periodic snapshot compaction every 512 revisions;
pre-existing coverage is backfilled on opted-in reads as above, and
still-active or ambiguous calls stay legacy).
