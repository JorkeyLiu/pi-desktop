# ADR 0360: Opt-in durable delegation run records as the bounded-read authority

- Status: Accepted — public contract and on-disk format (schema 4) are
  implemented in `crates/host-core/src/transcripts/delegation_runs.rs`.
  Schema 3 replaces the unshipped schema-2 journal format: measured ABBA
  write cost of per-child durable publication (100×4KiB children
  1414→3316 ms; 128 KiB children 2087→5083 ms) made the tail an
  unacceptable tax on every append, so records are now built once per
  opted-in read from the canonical source instead of maintained per
  child. Schema 4 (replacing the likewise unshipped schema 3) adds a writer-bounded
  64 MiB snapshot (demotion/omission instead of publishing unreadable state),
  one compact ordered covered-children digest per call so a fence-stale rebuild reuses provably stable runs
  without pack IO instead of discarding every run on any append, striped
  build locks that always rendezvous, and per-run `readFiles` bounded by total
  distinct-target bytes rather than a file count. The schema-2 files were never shipped; a v2 head fences as
  `Stale` and is replaced wholesale by the next build.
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
Format (schema 4, domain `pi-desktop.delegation-runs.v4`; beside the
owner transcript, in the sessions directory): per session
`<id>.delegation-runs.head` (one JSON line, published last) and
`<id>.delegation-runs.gen<N>.snap` (header line plus one digested line
per run, the whole file bound by the head's snapshot hash/length; the
header line additionally carries its own scoped pay). There is no tail
and no journal: child appends and `Task` snapshot settlements write
nothing to the run files. Every pay — head self-pay and the snapshot
header pay — is explicitly scoped by session id and generation in its
digest inputs, so a snapshot or head transplanted across sessions or
generations never verifies. Each record additionally carries a
`taskBind` binding it to its `Task` row (`taskMessageId`, `callId`,
`delegationId`), and one ordered `coveredDigest` per call: a
domain-separated, length-delimited SHA-256 over every covered child
row's layout entry (index/id/pack gen/off/len/pay, nested lineage,
packed-vs-inline kind, and hint), built from the verified records at
fold time. The digest replaces one stored covered ref per child, so
the snapshot footprint is fixed per call instead of scaling with
child count; a fence-stale rebuild recomputes the digest from the
fresh layout in one pass and reuses the run only on an exact match.
The head carries its own self-pay plus `sessionId` and
generation, and binds the generation it names: snapshot hash and
length, the physical message count covered, the pack generation, and an
`ownerStamp` source fence (owner file identity, length, `mtime_ns`, and
`ctime_ns` at publish time). At equal length the stamp must match
exactly; identity, length, or timestamp drift is `Stale`, never a torn
read. Publication per built snapshot (session write lock + shared
snapshot guard + per-session build lock held) is: write the snapshot
temp and sync it, rename it into place, sync the directory, write the
head temp and sync it, rename the head last, sync the directory, then
delete the superseded generation's files — a crash before the head
rename leaves the previous head+generation authoritative, and an
orphaned newer snapshot is unreferenced until a later build overwrites
it. All paths are symlink-fenced on read and write.

Limits are part of the format: a retained final assistant row is capped
at 256 KiB (a larger final row makes its run ineligible and falls back
to the legacy path, never truncated into the record); the serialized snapshot
is writer-bounded to the 64 MiB loader maximum (a run that does not fit demotes
to a slim terminal-ineligible record or is omitted, so no published snapshot is
unreadable and a prior snapshot stays authoritative when nothing fits);
`readFiles` is bounded by total distinct-target bytes (64 MiB global max,
first-seen order preserved, hash-set dedup — no file-count cap); and pre-existing
calls (present before any snapshot was built for the session) are
recorded ineligible in the snapshot header so they resolve to the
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
(a writer outside the snapshot appended children, a rewrite or fork
replacement landed, the owner shrank) — never serves the stale
snapshot. The opted-in read that finds it stale rebuilds once from the
live canonical source under the locks below and serves the fresh view;
if the walk aborts (source moved, session gone), that read falls
back to the legacy read for that session. Staleness never serves stale
facts. Pre-existing v2 histories and imports that predate any snapshot
resolve through the legacy paths until an opted-in read builds them
(see below); calls recorded `PREEXISTING` are never served as facts —
safe explicit fallback, not a silent empty view. An *invalid* record
set — any checksum, bind, coverage, or symlink failure under a present
v4 head — fails the read closed instead. Checksums are verified before
the fence is consulted, so tampering cannot masquerade as staleness.

Crash safety is head-last publication: the snapshot is synced and
renamed before the head that names it, so a crash anywhere leaves
either the old complete pair or a complete new pair, never a mix, and
an orphaned newer snapshot is simply unreferenced. Schema versions: a
schema-2 interim record set is `Stale` (legacy fallback, never served,
replaced wholesale by the next build); a schema newer than 4 is a hard
error.

Building is source-driven and read-triggered: `ensure_runs` runs only
on an opted-in read (`delegationRuns: true` display/runtime shapes).
It loads first (a present-but-invalid v4 snapshot fails closed; absent
or stale starts from the live source), then, under the session write
lock, the shared snapshot guard, and the per-session build lock, folds
each needed settled call from the canonical layout + pack + snapshot
overlay in bounded batches. Only complete calls needed on that read
are processed. Canonical child frames are verified (frame id against
the ref, recorded parent against the call, no nested/structural
misattribution, and a stamped hint when present must equal the derived
hint; hintless v2 refs fold from the derived hint alone). Settlement
may arrive via the snapshot sidecar overlay. All terminal dispositions
are published as one generation (`publish_snapshot`) after rechecking
the live owner stamp, pack generation, and layout extent; prior
terminal records are preserved, the owner transcript, pack, and
snapshots are never mutated. A settled call becomes eligible, or
terminally ineligible (recorded once, cheap to revisit with no pack
IO); still-active, duplicate, dispatch-refused (no delegation id), or
otherwise ambiguous calls get no record yet and keep the exact legacy
fallback. A source movement during the walk aborts the publish and
serves legacy for that read. If nothing terminal changed, nothing is
published.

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
mutating, model-context, or fork path as complete history. Composition
is per call: calls the records serve take their facts from the records,
and every other call on the page folds exactly as the non-opted-in read
does (the legacy fold excludes record-served calls and never overrides
their facts), so a mixed settled+running page equals the legacy page
for both calls — ids and facts — with the echo on when at least one
call was served.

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
record content and the cold-response contract in §06. An entry is
emitted only for a call that was actually shortened **and** whose
served `Task` row carries a replayable chain identity — a non-empty
delegation id plus a persisted agent identity, chained through any
resume edge the runtime rebuild would follow (same recorded identity
as the chain root). A dispatch-refused `Task` (no delegation id, no
chain) is served as an ordinary parent row and never emits a summary;
the strict boot refuses unknown calls rather than relaxing.

Resume completion stays lazy and authoritative on the TypeScript side:
when the runtime resumes a chain, it performs the existing scoped
delegation fetch based on the `delegationRuns: true` echo in the cold
response. No echo, no run-record shortcut — the resume path is the
legacy one. A failed fetch, `session: null`, or a scope-echo mismatch
remains a hard error for that resume, never a degraded seed.

### 6. Append after restart stays safe

Run records are append-safe across restart with zero write-path work.
Child appends and `Task` settlement/progress snapshot appends write
nothing to the run files: the canonical pack/owner/snapshot syncs the
append paths already pay are the only per-child syncs, which removes
the measured ABBA write regression (100×4 KiB children 1414→3316 ms,
128 KiB children 2087→5083 ms under per-child journal publication).
Later appends move the fence (covered message count, `ownerStamp`,
pack generation, retained-final revalidation), so the snapshot fences
`Stale` and the next opted-in read rebuilds once from the live source —
a read never serves facts or a final row that a later durable append
superseded, including a late child appended after settlement and a
settlement refresh arriving through the snapshot overlay. The one
write-path obligation is in-place mutation: a spliced/replaced child
row can change covered content without moving the fence, so that path
drops the snapshot wholesale (under the session write lock) for the
next rebuild. A reason recorded `no-delegation-id` marks a
dispatch-refused Task (no chain, no replayable identity) terminally
ineligible so it is never summarized or served as facts.

Cleanup is part of the contract, not an afterthought: session delete,
owner rewrite/migration, and fork replacement remove every run file
for the session with the owner — head first, under the per-session
build lock (the same lock a build holds while publishing), so an
in-flight build can never resurrect deleted files — so no stale
snapshot can be resurrected against a replaced owner; the `ownerStamp`
fence is the second line of defence for any replacement that raced past
cleanup.

## Compatibility and migration


- **No destructive migration.** Existing transcripts, `child_ref` lines,
  packs, snapshots, and layout caches are not rewritten to mint records.
  Records are built additively on opted-in reads (never by rewriting
  canonical files); old histories without them read legacy.
- **Old builds and downgrade: no promise made.** These files are
  additive siblings an older build never names; no schema gate change
  accompanies them here, and this record does not claim an older build
  ignores, refuses, or otherwise tolerates a profile containing them;
  no downgrade behaviour is claimed. Backup, copy, relocation, and
  session-delete paths must treat the run files as part of the session
  (carried or removed with the owner file) or a later restore could
  resurrect records for a replaced owner — the source fence, not the
  filenames, is what stands in the way of that.
- **Pre-existing v2 and imported histories: build on opted-in read,
  else explicit legacy fallback.** With a live source and no head,
  nothing is seeded empty; schema-2 interim and schema-1 record sets
  are `Stale` (schema >4 is a hard error). On an opted-in read
  (`delegationRuns: true` display/runtime shapes only), absent, stale,
  or non-terminal views build their wanted calls: `ensure_runs` loads
  first (an invalid present v4 snapshot fails closed), then, under the
  session write lock, the shared snapshot guard, and the per-session
  build lock, folds each needed settled call from the canonical layout
  + pack + snapshot overlay in bounded batches. Only complete calls
  needed on that read are processed. Canonical child frames are
  verified (frame id against the ref, recorded parent against the
  call, no nested/structural misattribution, and a stamped hint when
  present must equal the derived hint; hintless v2 refs fold from the
  derived hint alone). Settlement may arrive via the snapshot sidecar
  overlay. All terminal dispositions are published as one generation
  (`publish_snapshot`) after rechecking the live owner stamp, pack
  generation, and layout extent; prior terminal runs are preserved,
  the owner transcript, pack, and snapshots are never mutated. A
  settled call becomes eligible, or terminally ineligible (recorded
  once, cheap to revisit with no pack IO); still-active, duplicate,
  dispatch-refused, or otherwise ambiguous calls get no record and
  keep the exact legacy fallback. A source movement during the walk
  aborts the publish and serves legacy for that read.
- **Rollback of the opt-in itself is additive.** An older Host ignores
  the unknown field and answers legacy; the renderer detects the absent
  echo and keeps legacy behaviour, reporting no run-record bound for
  that mode. `projectChildFacts` and `runtimeProjection` alone are
  byte-for-byte the contracts ADR 0359 and the delegated-histories ADR
  already specify.
- **Write cost, stated honestly; no benchmark yet.** Coverage is partial
  by design: unsupported shapes and pre-existing calls stay legacy (the
  opted-in read builds them once), and the writer pays zero extra sync
  operations per child append; one snapshot publish per opted-in build.
  Cold load is O(runs) by construction. No measured figure is claimed;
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

Schema 4 is implemented in `crates/host-core/src/transcripts/delegation_runs.rs`
(domain `pi-desktop.delegation-runs.v4`): head-last snapshot publication
with no tail/journal and no in-process run cache, `ownerStamp`
exact-match fencing with one rebuild from the live source on the next
opted-in read, schema-2/3 `Stale` fallback (replaced wholesale, never
served) and schema >4 hard error, build-on-opted-in-read for imported /
pre-existing v2 histories (`ensure_runs`), delete/rewrite/fork cleanup
serialized under the per-session build lock, and the
`delegationRunHistory` record content and cold-response echo (§5) —
emitted only for calls actually shortened whose served Task row carries
a replayable chain identity (a dispatch-refused Task with no delegation
id never emits one). Targeted tests pass (delegation-runs, crash,
tamper, stale-rebuild, mixed settled+running composition, no
per-child publication, delete-under-build-lock); broad test-suite and
release validation run separately, and no benchmark figure is claimed
here (write cost: zero extra syncs per child append; one snapshot
publish per opted-in build).
