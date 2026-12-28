# ADR 0362: Opt-in durable delegation run records as the bounded-read authority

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
  The operation-isolation revision in §§3 and 6 below changes only lock
  scope and build streaming: opt-in generation runs without holding
  the global RPC `AppState` lock or the root `.snapshots.lock` across
  the fold. It changes no schema, on-disk format, or `session.get`
  protocol element of this record.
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
read. Publication per built snapshot takes only the short final window
  (session write lock → shared snapshot guard, i.e. the root
  `.snapshots.lock` → per-session build lock, held to allocate the
  generation, revalidate the exact captured source epoch — sidecar
  stamp included, so the check through the head rename is atomic
  against `snapshots::accept` settlements — and run the head-last
  rename sequence; the guard is taken nowhere in capture or the fold,
  and the global RPC `AppState` lock is not held across generation):
  write the snapshot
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
live canonical source (capture and publication under the short locks
below; the fold itself off-lock) and serves the fresh view. If capture
or the walk aborts (source moved, session gone), the whole response
retries from one coherent captured source or falls back to the legacy
read for that session — a page and run records from different source
epochs are never combined into one response. Staleness never serves
stale facts. Pre-existing v2 histories and imports that predate any snapshot
resolve through the legacy paths until an opted-in read builds them
(see below); calls recorded `PREEXISTING` are never served as facts —
safe explicit fallback, not a silent empty view. An *invalid* record
set — any checksum, bind, coverage, or symlink failure under a present
v4 head — fails the read closed instead. Checksums are verified before
the fence is consulted, so tampering cannot masquerade as staleness.
The one load retry is bounded and race-only: a snapshot missing under a
just-read head retries only when the head has since changed or
disappeared; an unchanged head with a missing snapshot is corruption
and fails closed.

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
or stale starts from the live source), then joins a per-session
singleflight registered before capture: one leader builds while
followers wait holding no global or session lock and then reload the
winner's view. On the delegated RPC path that singleflight is now
only reached by the admitted leader: same-session followers queue
awaitably in per-session RPC admission (one active heavy finish per
session) before consuming the shared global bound, so they never
wait out this singleflight holding a global permit; synchronous
builders still rendezvous here exactly as described. The leader captures source metadata under a short
session write lock — the fresh layout facts and the exact source epoch
(owner stamp, pack generation, and the `Task` snapshot sidecar stamp)
— and folds each needed settled call off-lock from the canonical
layout + pack + snapshot overlay, streaming child bodies in batches
bounded by both 128 rows and 8 MiB of encoded frame bytes (as a single
oversized frame forms its own batch) so a whole history need not be
resident. No global RPC `AppState` lock, root `.snapshots.lock`,
shared snapshot guard, or per-session build lock is held across the
fold. Only complete
calls needed on that read are processed. Canonical child frames are
verified (frame id against the ref, recorded parent against the call,
no nested/structural misattribution, and a stamped hint when present
must equal the derived hint; hintless v2 refs fold from the derived
hint alone). Settlement may arrive via the snapshot sidecar overlay.
The captured epoch is rechecked between batches (exact-epoch
invalidation aborts the fold) and at publication. Output is staged
first — serialize, write, and sync the snapshot temp holding no global
or session lock, bounded as ever by the 64 MiB `MAX_RUN_LOG_BYTES`
slimming — and only then taken into the short final session →
snapshot guard → build-stripe window, which does exact recheck and
atomic renames only (the root guard is not held across the full
snapshot write): the next generation is allocated there, all terminal
dispositions publish as one generation only on exact epoch and
head-generation revalidation, with the sidecar stamp checked under the
guard so no `snapshots::accept` settlement can land between the check
and the head rename — prior terminal records are preserved, the owner
transcript, pack, and snapshots are never mutated. A builder that
loses that window over the same captured epoch reloads the winner's
generation instead of refolding; a moved source still aborts. A settled
call becomes eligible, or terminally
ineligible (recorded once, cheap to revisit with no pack IO);
still-active, duplicate, dispatch-refused (no delegation id), or
otherwise ambiguous calls get no record yet and keep the exact legacy
fallback. A source movement during capture or the walk aborts the
publish; the whole response retries from one coherent source or serves
legacy for that read. If nothing terminal changed, nothing is published.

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
settlement refresh arriving through the snapshot overlay. The write-path
obligations are in-place mutations: a spliced/replaced child
row can change covered content without moving the fence, and a
canonical `Task` parent replacement (e.g. a tail `update_message`) can
change parent-derived record fields while the owner fence only grows,
so both paths drop the snapshot wholesale (under the session write
lock) for the next rebuild. No in-memory run cache is introduced:
verified disk records remain the repeat-read authority, so a ready
snapshot serves a repeat opted-in read without re-folding. A reason
recorded `no-delegation-id` marks a dispatch-refused Task (no chain,
no replayable identity) terminally ineligible so it is never
summarized or served as facts.

Cleanup is part of the contract, not an afterthought: session delete,
owner rewrite/migration, and fork replacement remove every run file
for the session with the owner — head first, joining the session
mutation lock that serializes edits/deletes against a builder's short
publication ownership — so an in-flight build can never resurrect
deleted files or publish stale records after an edit/delete, and no
stale snapshot can be resurrected against a replaced owner; the
`ownerStamp` fence is the second line of defence for any replacement
that raced past cleanup.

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
  or non-terminal views build their wanted calls as in §3: `ensure_runs`
  loads first (an invalid present v4 snapshot fails closed), captures
  the exact owner/pack/`Task`-sidecar source epoch under a short session
  write lock, folds each needed settled call off-lock from the canonical
  layout + pack + snapshot overlay in bounded 128-row batches, and
  publishes one generation (`publish_snapshot`) under the short final
  session → snapshot-guard → build-stripe window only on exact epoch
  and head-generation revalidation, with the generation allocated at
  publication; a losing builder over an intact epoch reloads the
  winner's generation. Canonical
  child frames are verified as in §3; prior terminal runs are preserved
  and the owner transcript, pack, and snapshots are never mutated. A
  settled call becomes eligible, or terminally ineligible (recorded
  once, cheap to revisit with no pack IO); still-active, duplicate,
  dispatch-refused, or otherwise ambiguous calls get no record and keep
  the exact legacy fallback. A source movement during capture or the
  walk aborts the publish; the whole response retries from one coherent
  source or serves legacy for that read.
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
- Generation is operation-isolated: an in-flight opt-in fold holds no
  global RPC `AppState` lock, no root `.snapshots.lock` guard, and no
  build stripe, so unrelated sessions and same-session writers are not
  convoyed behind the fold; only short capture ownership and the short
  final session → snapshot-guard → build-stripe publication window are
  locked, and a source epoch mismatch can never publish stale records
  or tear one response across epochs.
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
serialized against publication ownership and the session mutation lock,
and the
`delegationRunHistory` record content and cold-response echo (§5) —
emitted only for calls actually shortened whose served Task row carries
a replayable chain identity (a dispatch-refused Task with no delegation
id never emits one). Targeted host-core tests pass (50 delegation-runs,
18 runtime-projection including 14 RPC paused-fold/repeat-read tests,
and 3 handshake/conflict tests; clippy clean). No benchmark figure is
claimed here (write cost: zero extra syncs per child append; one
snapshot publish per opted-in build).

The operation-isolation revision (§§3, 6) is implemented as recorded
there: per-session singleflight before capture with lock-free
followers (their wait holds no global/session lock and is not
interruptible — a stated limitation; the leader always releases it);
no global RPC `AppState` lock, root `.snapshots.lock` guard, or build
stripe across capture or the fold (the root guard is taken only in the
short final session → snapshot-guard → build-stripe window, over a
temp snapshot already serialized, written, and synced outside those
locks); off-lock streaming in batches bounded by 128 rows and a target
of 8 MiB encoded frame bytes plus the largest single frame, with
exact-epoch invalidation; exact owner/pack/`Task`-sidecar epoch
revalidation at capture, between batches, and at publication; and no
in-memory run cache (verified disk records remain the repeat-read
authority). These bounds are encoded/serialized byte accounting, not
a memory promise: parsed overhead is additional, and retained output
(skeleton, settled records, serializer) can approach roughly three
64 MiB snapshots per builder — one per session under singleflight,
four concurrent finishes at the RPC layer. On the RPC side
(`crates/host-core/src/rpc/session_get.rs`), an eligible opted-in read
queues in two awaitable admission stages inside the existing request
budget — a per-session stage (at most one heavy finish per session)
before the shared global semaphore (4 across sessions) — captures
only summary + epoch + `data_dir` fresh after both admissions under
a brief `AppState` lock, finishes in `spawn_blocking` holding no db
reference and both permits, and revalidates summary and epoch
whole-response before serving (retry under the existing request
budget), and may
still publish a current-epoch derived snapshot after a request
timeout, since the blocking finish is noninterruptible — never stale
after a mutation. No benchmark or heavy-E2E result is claimed for
this revision.
