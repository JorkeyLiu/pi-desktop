# Heavy session performance remediation

Status: original diagnosis and phased plan. P0/P1 implementation and current verification are tracked in [heavy-session-validation.md](heavy-session-validation.md) and [heavy-session-product-validation.md](heavy-session-product-validation.md); those two documents are the latest evidence entry points. The overall remediation is not complete and this note is not a release verdict. P2 (deletion), P3 (hot/cold history), and P4 (storage) have no delivery evidence recorded here.

## Measured checkpoint: `8cef87a81` vs frozen `b205cc281`

**Status of this checkpoint.** Historical evidence below is retained
unchanged, not replaced. Delivery review froze `b205cc281` against
`113950dbf` (52 commits, 266 files). The commits since `b205cc281`
are slices, not independent landings: do not isolate the first
chain-membership checkpoint. The `childRunFacts` Host/IPC/renderer
contract pieces and the cache-correctness fences (`63044da0f` rebuild
when child-run facts move; `8cef87a81` proves parent acceptance,
including per-row duplicates) must stay together within their
respective slices. This is V1 scope only and is **not** a release
approval.

**Test source and environment.** `8cef87a81` measured against
`b205cc281`. Synthetic fixture, macOS arm64, Node 24.12, Electron
43.6, release Host binary, under heavy unrelated background
contention (load average ~100). Absolute values are therefore
contention-inflated and not clean-machine comparable. Rotation
figures are standard, unprofiled; do not mix in CPU-profiler runs.

### Renderer rotation (`l3-lifecycle`, 2,000 events at 80/s, 25 s)

| Measure (P95 unless noted) | `b205cc281` | `8cef87a81` |
| --- | --- | --- |
| Effective pooled DOM proxy | 635 / 850 ms | **220 / 243 ms** (budget 250) |
| Handler duration | 61.8 / 62.3 ms | 18.6 / 18.5 ms |
| Queue peak depth | 37 / 57 | 9 / 10 |

Both runs at `8cef87a81` handled 2,003 events across 12 boundaries;
all 406 child checks were correct and no eligible event was
uncovered. The correction in `8cef87a81` was needed because reused
chain membership could otherwise stand in for proof that the parent
`Task` call was actually accepted; duplicates are checked per row.

### Product E2E (`standard`, 22 MB and 300 MB, `--assert-budgets`)

Both runs exit 2 with functionality/correctness **PASS**; the exit is
the budget assertion, not a correctness failure. Full tab-switch
samples (budget 500 ms): 22 MB `[884, 246, 166]`, 300 MB
`[846, 325, 365]`. The first sample is card-clicked at 22 MB and
dock-clicked at 300 MB; trusted click-to-ready on those first
samples is 56.4 ms and 95.2 ms (6/6 ready overall) — a DOM
present/ready span, not paint and not IPC. Input feedback is
31 ms / 123 ms at n=1 each (budget 100 ms). Receipt-to-visible is
61 ms / 111 ms but **inconclusive** in both runs (one exposure-only
baseline chunk uncovered each), so it is not a PASS. No sustained
soak was run.

Reproduce (see also Running in [heavy-session-product-validation.md](heavy-session-product-validation.md)):

```bash
node scripts/e2e-heavy-session.mjs --mode l3-lifecycle --main-message-deltas 100 --delta-bytes 128 --events 2000 --duration-ms 25000 --rate 80 --assert-budgets
node scripts/e2e-heavy-session-product.mjs --mode standard --go --assert-budgets --seed-target-bytes 22000000
node scripts/e2e-heavy-session-product.mjs --mode standard --go --assert-budgets --seed-target-bytes 300000000
```


**Latest factual closure (2026-12-25).** Source `2b30d91d806a…` (189 dirty
entries retained, not ours; main untouched, no commits). Current Host
`119b0e78…` (delete-owned), JS `1db49c60…`. Release300 baseline
(`959dc114…`, kept separate and valid): correctness PASS, tab p95
994 ms n=3 FAIL. Standard-22MB first-tab runs on `119b0e78…`:
first 845 ms, then 938 ms — tab budget 500 still FAIL; phase boundary
narrowed, root **not** resolved/closed (details at end). Current
full300 on latest Rust: NOT RUN. Not ready to ship.

Delivered so far is narrow, and the distinction matters. Within P1, change-set subagent ingest routing, the canonical session-message snapshot/index owners, bounded relevant-row derivation, terminal-UI commit evidence, and the append-index lineage (one grow-only index per straight-line append lineage in `session-transcript-updates.ts`, bounded views instead of per-append index copies) are implemented; the 15-minute owner run passes its provisional budgets on the legacy-churn producer (pre-repair identity; see the validation document) — there is no long soak under the corrected producer. The append-index change has since been measured current-only in Electron (short L3 runs, validation document); no established old-vs-new pair exists, because the narrowed interface makes the HEAD snapshot incompatible with the new callers. Remaining O(N) work is unchanged by the append-index lineage: every structural edit still copies the block list (`snapshot.blocks.slice()` in the replacements/append paths), and the projection owner still copies entry/part/item arrays per changed entry (`previous.entries.slice()`, `parts`/`items` slices in `transcript-projection.ts`). Those array/projection copies stay on the table; they are not claimed bounded by the append-index work. P2 deletion, P3 hot/cold history, and P4 storage remain **not done**.

## Executive summary

- Foreground stalls follow the materialized store of the active session, even when that session is not running.
- Switching to a fresh or light session removes the stalls, and background sessions do not drive foreground frame gaps.
- Users now report minutes of card staleness after progressively laggy streams, so freshness gates the work ahead of raw throughput.
- Prior optimizations bounded paint count and snapshot frequency, not rows handled per ingest, per read, or per delete.
- Deletion on a heavy session takes seconds at the host and then reloads the full transcript in the renderer.
- The remedy is bounded end-to-end flow control from producer to UI, routed incremental ingest, physically bounded reads, and a deletion path without a full reload.
- Storage redesign stays a later ADR decision. Top rows are main rows, child rows fold under `Task` cards, and wire bytes differ from raw file bytes.

## Why prior optimizations did not bound the work

Coalescing keeps the latest value per key and flushes next frame. See
[frame-batcher.ts](../../apps/desktop/src/lib/frame-batcher.ts#L10). It cuts render frequency while the flush still
walks every row it was handed.

Incremental snapshots cut some rebuilds. See
[subagent-index-incremental.ts](../../apps/desktop/src/lib/subagent-index-incremental.ts#L40). Probe calls still
covered about 19,900 rows each, so per-call cost stayed high while frequency fell.

DOM windowing mounts only a small row window. The probe mounted 61 message rows while the store held 19,881 rows, and
projection, indexing, and history routing still ran over the full set.

Lazy tabs mount only the active panel tab. See
[WorkPanel.tsx](https://github.com/JorkeyLiu/pi-desktop/blob/main/apps/desktop/src/components/workpanel/WorkPanel.tsx#L222) and
[WorkPanel.tsx](https://github.com/JorkeyLiu/pi-desktop/blob/main/apps/desktop/src/components/workpanel/WorkPanel.tsx#L235). Hidden tabs still join live ingest,
so retained history entries keep receiving row application work.

The snapshot sidecar appends `Task` overlays instead of splicing the transcript. See
[snapshots.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/transcripts/snapshots.rs#L1). Readers still fold overlays over returned
rows, and rewrites fold accepted overlays back in. See
[transcripts.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/transcripts.rs#L1367),
[transcripts.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/transcripts.rs#L1384), and
[transcripts.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/transcripts.rs#L1421).

Live ingest derives chain identities from the whole live array in
[subagent-history.ts](../../apps/desktop/src/lib/subagent-history.ts#L554), then asks only whether an entry touches
those identities via [subagent-history.ts](../../apps/desktop/src/lib/subagent-history.ts#L575) called from
[subagent-history-runtime.ts](../../apps/desktop/src/stores/runtime/subagent-history-runtime.ts#L592). Presence is not
change. The runtime still applies rows to every touching entry at
[subagent-history-runtime.ts](../../apps/desktop/src/stores/runtime/subagent-history-runtime.ts#L599) and
[subagent-history-runtime.ts](../../apps/desktop/src/stores/runtime/subagent-history-runtime.ts#L608). One true
same-chain delta per frame merged twelve entries per frame in the probe. A scratch-only skip of the eleven unrelated
entries cut merges from 360 to 30 over thirty frames, restored pacing, and left visible text plus unrelated entries
verified unchanged.

## The moving exemplar

The anonymous exemplar carried about 166 dispatches, 19,836 messages in total, 1,638 top rows, 18,198 child rows, and
a 302,676,087-byte transcript file. An earlier sample put about 87 percent of bytes in tool rows.

| Measure | Value |
| --- | --- |
| Dispatches | about 166 |
| Messages | 19,836 total, 1,638 top, 18,198 child |
| Transcript file | 302,676,087 bytes |

The latest 100 top rows on physical main held 1,607 rows and 27,434,518 raw bytes, including 1,507 child rows and
excluding 140 children after the last top row. The worst aligned page held 2,288 rows and 40,371,797 bytes. A top-row
count therefore promises nothing about bytes. Reads need a byte budget before deserialization plus an explicit
continuation rule.

## Evidence

All figures below come from experiments, not shipping suites, and none claims end-to-end user timing.

### Host stdio on synthetic sessions

An isolated fresh release binary ran over stdio. Large suites ran three times each and the 25-row suite ran twice.
Both large suites held 19,090 rows with 166 `Task` rows and 17,928 child rows. These early figures are
historical only: their source hash was not recovered, so they are **not** like-for-like with the
candidate in the consolidated facts at the end of this document and no old-vs-new ratio is claimed
from them. (The dev-pin Host `8747fc4e…` used by the middle 300 MB stages is history only;
current release candidates are anchored there.)

| Suite | Rows and size | Options median | Scoped delete median | Uncapped get median |
| --- | --- | --- | --- | --- |
| Large payload | 19,090 rows, 316.4 MB | 305.6 ms | 2,150.5 ms | 2,502.7 ms, 314,198,410 bytes |
| Small payload | 19,090 rows, 15.5 MB | 108.8 ms | 460.8 ms | 188.0 ms |
| Tiny | 25 rows | 0.2 ms | 8.4 ms, under 10 ms per run | 0.3 ms |

Payload size alone moved uncapped get from 188.0 ms to 2,502.7 ms. One small-payload delete took 3,062.1 ms against a
460.8 ms median and stays an outlier, not a headline.

A bounded latest-100 read projected 1,612 rows and 26,682,642 wire bytes at 1,787.2 ms median, still paying layout
rebuild after mutation. Bounded entry points sit at [sessions.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/sessions.rs#L2137) and
[sessions.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/sessions.rs#L2147).

Limitations bound the table. The recovered index used a positional fallback after 115 rows were removed. Synthetic
sessions held no revisions and no compactions. No UI or IPC parse path ran end to end, and stage sums stay directional
because stages overlap in wall time.

### Renderer probe, corrected controlled runs only

Only two corrected controlled runs count as headline evidence. An earlier run with uncontrolled IPC volume is
excluded. The scrubbed scratch counterfactual is the only scratch change behind the skip figures below.

| Item | Setting |
| --- | --- |
| Machine and runtime | macOS on Apple M1, hidden Electron 43.6.0, 1600 by 1000 |
| Source | Production HEAD 8327c37fb plus unrelated uncommitted changes, built CSS that may lag source |
| Fixture | 90 turns, 19,881 store rows, 18,260 child rows, 166 `Task` rows, 61 mounted message rows |
| Texts and IPC | Synthetic small texts, stub scoped IPC with zero reads while steady |

Each steady phase sent three true same-chain deltas per frame for thirty frames. Phases covered 0 entries, 1 entry
with 1 tab, and 12 entries alternating baseline with a skip-11 counterfactual, then a switch to a light session and a
return. Only the active tab mounted panel content. No forced worst case became a headline. The manual switch back used
a warm cache and stays a caveat. There is no real UI end-to-end claim and no inference about idle state or persistent
freeze, because every steady phase streamed deltas.

Values are mean and p95 `requestAnimationFrame` gaps in milliseconds per run.

| Phase | Run A | Run B |
| --- | --- | --- |
| 0 entries | 13.82 / 14.8 | 13.81 / 14.7 |
| 1 entry, 1 tab | 16.43 / 21.0 | 16.82 / 21.0 |
| 12 entries baseline | 21.6 to 19.06 / 22.0 to 20.9 | 23.34 to 21.21 / 24.8 to 25.2 |
| 12 entries, skip 11 | 13.83 to 15.13 / 15.5 to 18.2 | 15.13 to 15.57 / 17.5 to 17.9 |
| Light away, then return | 13.88 / 14.1, then 19.48 / 20.6 | 13.86 / 14.7, then 23.39 / 28.0 |

### Lifecycle burst probe, one run

A complementary probe ran exactly once against the real store with twelve history entries, no per-event `flushSync` during the burst, and no IPC at all during any burst arm.

Each burst sent 26 synchronous envelopes in one loop. The multi-chain form carried eight delta, child-end, and Task-end sets plus TaskWait start and end. The single-chain control repeated the same chain eight times as an artificial control. The synthetic Task `tool_end` is a proxy for settlement, since the actual progress snapshot path uses `message_end` for child completion.

| Burst arm | Max frame gap | `applySubagentLiveRows` calls |
| --- | --- | --- |
| Heavy multi-chain, first set | 1084.6 ms | 312 |
| Heavy multi-chain, second set | 930.1 ms | 312 |
| Same chain repeated eight times | 1070.8 ms | 312 |
| Light session visible, other chains | 21 ms | 0 |

Each heavy burst also recorded 315 `incrementalSubagentChainCallIds` calls covering about 6.3 million input rows, where input rows need not mean rows actually visited. The light-visible arm recorded none of that work while its frame gap stayed at 21 ms.

No causal claim follows that production always delivers events this way. Nothing here supports an inference about real IPC scheduling or real event frequency. The probe only shows the cost shape when many lifecycle envelopes land synchronously on a foreground heavy session.

### Producer lag probe, one run

A later probe ran once with an independent Electron main clock. Real timestamps were stamped at emission in the main process and compared with handler entry after preload delivery into the production `handleAgentEvent` path. Payloads stayed synthetic, scoped read stubs advanced the durable frontier, and the fixture matched the earlier 19.9k-row heavy session with twelve entries. Two arms each emitted 800 events over ten seconds at 80 per second.

One arm mixed 98 deltas, 1 child `message_end`, and 1 running Task snapshot `message_end` per hundred events. The other mixed 60 deltas, 20 child ends, and 20 running snapshots per hundred, a lifecycle rate of 32 per second that stays synthetic and well above production rates.

| Arm | Emitted to handler entry, first / mid / last | rAF p95 | Scoped reads |
| --- | --- | --- | --- |
| 98 / 1 / 1 | 1 / 127 / 83 ms | 94 ms | 0 |
| 60 / 20 / 20 | 1 / 6659 / 12283 ms | 162.7 ms | 1 |

Last-event lag is a proxy for post-send recovery, not a full drain measure and not a paint measure. Store counters converged in both arms and the panel sequence served as a proxy for visibility, with no numeric main-card DOM measurement. No phase measured minutes, so reported minutes-scale staleness stays a user report that this probe can explain in mechanism but cannot reproduce in duration.

An earlier 28.6-second figure is discarded. Its scoped stub stopped advancing beyond 100 and forced 184 reads, inflating handler lag. Nothing follows from it about any production read loop.

Three different clocks must not be conflated. Snapshot freshness comes from topology folds over Task snapshots in [subagent-topology.ts](../../apps/desktop/src/lib/subagent-topology.ts#L181) and metrics derivation in [subagent-metrics-provider.tsx](https://github.com/JorkeyLiu/pi-desktop/blob/main/apps/desktop/src/lib/subagent-metrics-provider.tsx#L41). The one-second clock in [SubagentTaskCard.tsx](https://github.com/JorkeyLiu/pi-desktop/blob/main/apps/desktop/src/features/chat/transcript/SubagentTaskCard.tsx#L152) only refreshes elapsed time locally and cannot update stale counts. FIFO queuing is separate again, since a handler that costs more than its arrival interval accumulates backlog that every later event waits behind.

Additional upstream wait may exist before emission at the sidecar stdio boundary, during session input hydration, or in IPC transit. The probe clock starts at emission, so none of that upstream time is measured here.

### Running projection, warm remerge, and idle state

After materialization the store folds child rows under `Task` cards by projection. See
[session-runtime.ts](../../apps/desktop/src/stores/runtime/session-runtime.ts#L305) and the rule against stripping
live child rows on scoped reads at
[session-runtime.ts](../../apps/desktop/src/stores/runtime/session-runtime.ts#L309). Warm remerge on return is
therefore a cache and projection cost, distinct from active streaming cost where unrelated entries merge every delta.
Background sessions add retained memory and cache pressure without driving frame gaps while a light session is active.

Evidence limits remain explicit. Host stage sums overlap. Scoped IPC was stubbed to zero reads while steady. Synthetic
small texts understate markdown and tool rendering. Built CSS may lag source. Unrelated uncommitted changes rode
along. No phase measured a truly idle heavy session or a long persistent freeze, so no stall here is isolated to one
layer alone.

## Diagnosis

1. Ingest scales with total retained rows in the active session.
2. History routing redoes work for entries whose identities merely appear in the live array.
3. Presence testing via `subagentHistoryLiveIds` versus `subagentHistoryTouchesLive` never tests whether an entry changed.
4. Reads scale with payload bytes and hidden child rows, so latest-N pages stay large.
5. Deletion reloads everything after the host operation at [transcript-slice.ts](../../apps/desktop/src/stores/slices/transcript-slice.ts#L433) and [transcript-slice.ts](../../apps/desktop/src/stores/slices/transcript-slice.ts#L507) through the uncapped path at [session-runtime.ts](../../apps/desktop/src/stores/runtime/session-runtime.ts#L359).
6. Whole-file rewrite and reindex remain at the storage layer.
7. Foreground stalls follow the active session because its store drives projection and ingest.
8. Synchronous lifecycle bursts multiply that fanout without any paint opportunity in between, as the one-run burst probe shows.
9. When per-event handler cost exceeds the arrival interval, FIFO backlog grows monotonically and card freshness lags by the full queue wait, which matches reported minutes-scale staleness after long laggy streams.

## Prescription

Each step is a vertical deliverable with acceptance and rollback before the next step starts.

### P0 Lock the workload and instrument the seams

Reconstruct representative workloads from existing harnesses, including a synchronous lifecycle burst workload shaped like the one-run probe. Add spans for input to paint, long tasks, bytes and memory, queue depth,
and lock hold time, plus a delete span from menu open to durable confirmation and a burst span counting envelopes reduced per chain. Deliverable is a repeatable workload with named spans. Add per-session sequence tracing with a generation counter and stage timestamps from emission through preload delivery, handler entry, store convergence, DOM update, and paint, plus monitors for oldest queued event age and queued bytes. Acceptance is the same workload running across host and renderer harnesses, with burst envelope counts, dirty-chain counts, and per-envelope fanout recorded, and an independent-clock soak of 30 to 60 minutes at a measured sustainable rate showing no growing lag. Rollback removes instrumentation only, with no behavior depending on it.

### P1 Route ingest by change set

Replace presence routing with session and chain subscriptions. Maintain reverse membership for nested and resumed
chains, and separate topology invalidation from settlement invalidation. Reduce envelopes in order per chain before any derived work runs, then coalesce derived notifications for dirty chains into one bounded UI update under a scheduling budget, including during lifecycle bursts. Never drop or reorder lifecycle, tool, error, or usage events, and never alter durable barriers. Fall back to a generation scoped rebuild when
routing cannot prove safety, and prove equivalence with differential tests against full rebuilds. Narrow stop,
continue, and steer to metadata reads with credential, permission, and fence checks intact. Acceptance is zero
unrelated merges per delta in the twelve-entry probe, unchanged final content and order after burst reduction, restored interactivity during bursts, and no unrelated fanout in multi-chain or repeated same-chain bursts. Add bounded end-to-end flow control from producer to UI with backpressure applied before the renderer queue builds, alongside the derived batching above. Durable events are never lost, terminal and error semantics converge, and catch-up completes within one second after the reference burst. Acceptance measures actual DOM and paint plus working controls, with emitted snapshot to visible card p95 at or under 250 ms and no growing lag under a sustainable rate in the long soak. Rollback reverts to full ingest behind the generation path.

### P2 Make deletion bounded

Remove the uncapped post-delete reload. The host returns an authoritative change for the deleted scope, the renderer
applies it to the current viewport, and a bounded reconcile follows. Keep eligibility indexed in the host with
revalidation at commit time, and preserve fence ordering, agent dispose, revision handling, compaction states, and
errors. A logical hide never counts as a delete. Current anchors are
[transcript-slice.ts](../../apps/desktop/src/stores/slices/transcript-slice.ts#L47),
[transcript-slice.ts](../../apps/desktop/src/stores/slices/transcript-slice.ts#L513), and
[session-runtime.ts](../../apps/desktop/src/stores/runtime/session-runtime.ts#L359). Acceptance is the delete budgets
below. Rollback restores the prior reload path with its cost disclosed.

### P3 Split hot live data from paged history

Keep per-chain hot live rows apart from paged history with incremental summaries, and collapse hidden-tab work to
summary updates. Enforce physical byte and row budgets before deserialization, carry an explicit continuation cursor,
and evict under a byte budget with a declared lifecycle. Nothing drops silently, and ordering, search, export, and
context assembly keep reading canonical rows. Acceptance is flat page cost as child rows grow at fixed bytes. Rollback
widens budgets without changing canonical rows or ordering.

### P4 Decide storage only by ADR

Remaining rewrite and reindex cost needs a host-owned transactional segmented storage design or an equivalent
recoverable design behind explicit ADR approval. Gates cover old data in the new build, new data in the prior build,
crash during segment swap, torn writes, physical space reclamation without a full rewrite, and rollback without data
loss. Acceptance is a recorded approval with compatibility evidence. Rollback keeps the prior layout readable until
migration commits. No storage change starts from this report alone.

## Proposed budgets

Targets for a named reference setup, proposed and not achieved.

| Interaction | Budget |
| --- | --- |
| User input to visible paint | p95 at or under 100 ms |
| Steady controlled frame gap | p95 at or under 20 ms |
| Emitted snapshot to visible card | p95 at or under 250 ms |
| Catch-up after reference burst | at or under 1 s, with no growing lag at a sustainable rate |
| Unrelated merges per delta | 0 |
| Delete menu open | p95 at or under 100 ms |
| Confirmed durable single-turn delete | p95 at or under 500 ms, subject to scope |

Multi-turn and revision scopes need their own budget statements before implementation.

## Test matrix and workload reconstruction

Test every step at one times and two times exemplar rows, with payload bytes varied independently from row count.
Cover concurrency, tab counts at 0, 1, and 12, tab switching, light switches, warm return, cold open, idle periods,
sustained bursts, synchronous lifecycle bursts across dirty chains, and a 30 to 60 minute independent-clock soak at a measured sustainable rate plus a separate overload arm, with enough samples for stable p95 values and actual DOM, paint, and control checks. Future suites must prove these paths end to end, and
experiments here never substitute for suite results.

Rebuild host workloads from existing transcript fixtures through
[sessions.rs](https://github.com/JorkeyLiu/pi-desktop/blob/main/crates/host-core/src/sessions.rs#L2137), seeding top count, child count, and bytes per row
independently. Rebuild renderer workloads from existing component test store seeding, with a heavy active session plus
a light session, true same-chain deltas, and per-entry merge counts. Record source revision, dirty state, runtime
version, viewport, fixture counts, wire bytes, and raw bytes beside every result. Use no temporary links into private
data.

## Invariants and open decisions

Preserve canonical host ownership, data safety across crash and rollback, ordering, search, export, context assembly,
and permission plus fence checks on narrowed reads. Never weaken sandbox or credential boundaries for speed, and never
substitute hiding rows for deleting them.

Open decisions needing owners are byte budget and page size, continuation semantics for oversized rows, eviction
lifecycle, whether segmented storage proceeds to an ADR draft, and reference hardware for the budgets.

## Subagent live ingest: registered publications route by changed rows only

The synchronous subagent ingest now derives chain membership from the
session-message snapshot owner's 64-row blocks: a publication whose changed
rows provably cannot move a chain's membership is routed as a delta over
those rows alone, against the canonical index over the entry's held context
widened through snapshot tool positions. Routing asks each entry only
whether the changed-row candidate ids name it through its own identity
fields and held context, so no entry is re-indexed from its held rows per
publication. The live-tail overgrowth check answers from page and held
lengths (the pages' disjoint id directory when ranges overlap) and runs
only when the routed rows actually grew the tail, and the pending set is
patched by id through the snapshot positions instead of reconciling the
whole held set. Anything
the snapshots cannot prove — activation, unregistered or duplicate-id
arrays, a shrunk window, or a structurally moving row — keeps the
conservative full path, so behavior is unchanged. Operation-count evidence
lives in `apps/desktop/test/subagent-history-ingest-bounds.test.mjs`.

## Delivered-scope addendum (current, narrow)

Delivered and measured (evidence in `heavy-session-validation.md` /
`heavy-session-product-validation.md`): P0 instrumentation for the
producer→renderer slice; P1 change-set subagent ingest routing, the
canonical session-message snapshot/index and bounded relevant-row owners,
and the terminal-UI commit witness. The most recent production addition,
the append-index lineage in `session-transcript-updates.ts` (one grow-only
id/tool index per straight-line append lineage, bounded published views,
forks on insert/replacement/duplicate-id/branched-prefix instead of
mutating a predecessor), is implemented and measured current-only in
Electron (short L3 runs; see the validation document). No established
old-vs-new pair exists: the narrowed interface makes the HEAD snapshot
incompatible with the new callers, so the prepared single-file-overlay
comparison is not claimable. It removes the per-append
index-map copy only. Still O(N) per structural edit: the snapshot block
list copy (`snapshot.blocks.slice()`) and, in the projection owner, the
entry/part/item array copies (`previous.entries.slice()`,
`parts`/`items` slices). P2 (bounded deletion), P3 (hot/cold history
split), and P4 (storage ADR) remain not done, with no delivery evidence
claimed here.

## Closure addendum (2026-09-27, current increment)

This addendum closes the current implementation increment only. It is
not a release verdict and does not complete P2, P3, or P4.

Candidate under test: HEAD `91b01285247d45c2437f49a9854c227d2cb5253e`
on `jorkey/integration`, base `origin/main`
`e98d83a05f7ed048a1d54611e169dca450b59579`, uncommitted candidate delta
(116 dirty entries at measurement; source/output snapshot verified
identical before and after the runs — only the dirty-entry count has
since moved (this docs closure plus concurrent sibling work), with
all measured source and output hashes unchanged). Key hashes:
`session-transcript-updates.ts` `e57d578f…` (20,230 B), runner
`0417f667…`, config `59ffe855…`, producer `41e74498…`, fixture
`49fe4437…`, renderer `1171befb…`, recorder `2ba92199…`;
heavy-session bundle `d9d8c92a…` identical in both short arms;
built CSS `index-CONzOuzE.css` `7bd7fb3e…`.

Changed internal interface and producer identity: the transcript
update owner's published positions view is narrowed to a bounded
`ToolMessagePositions` surface — no `Array` proxy and no forged
iterators; ordinary append positions and the tool index no longer
copy per append. The batch tool-message migration was true
red→green: `ordinary appends preserve retained snapshots and copies
of the positions index do not grow with history` failed before the
fix (18 pass / 1 fail) and passes after. The benchmark producer's
delegation identity is fixed to mint-once (real delegates do not
re-mint per snapshot); the frozen oracle was rebased at that repair,
fixture row content unchanged, chain metadata additive only.

Complexity, honestly bounded: ordinary append positions/tool index
carry no per-append N copy. Remaining O(N) work is unchanged:
`snapshot.blocks.slice()` copies O(N/64) block references per
structural edit, and caller/projection array copies remain O(N)
(entry/part/item slices in the projection owner). There is no
whole-pipeline constant-time claim. `getTranscriptProjection`
operation counters report input lengths (rows passed in), not rows
actually visited, and must not be quoted as rows-visited proof.

Verification evidence (val logs, 2026-09-27): typecheck clean;
lint clean; `pnpm build:js` complete; focused suites green —
session-transcript-updates 7/7, runtime updates 23/23, producer
model 17/17, recorder model 11/11, terminal-UI 7/7, single-file
overlay 5/5, product model-cap 10/10, heavy-session failure paths
15/15, transcript-event workload 11 scenarios ok. Desktop suite:
5,507 tests, 5,496 pass, 11 fail — 9 match the prior baseline by
anchored inspector report (6 listed plus three outdated source-text
assertions); 2 are not established-baseline (sibling main-session
self-handoff, short install timeout gap). Those failures are
unrelated to this increment and were not edited here.

Product functional vs component performance: the full-product
agent-organization E2E (`E2E-AGENT-ORGANIZATION-product`) returned
PASS with 19 scenario results ok, provenance HEAD
`91b01285…` / base `e98d83a…`. That is functional evidence on the
real AppShell path, not performance evidence. Within it,
`S8-DOCK-CONTROL` segments were stop-leaf PASS and stop-branch
PASS, but steer-leaf is **NOT RUN** (leaf transcript Composer steer
surface absent in the real DOM — a UI contract gap), and S9's
draft-persistence segment is likewise not run. Do not summarize
this as "all scenarios passed" without the NOT RUN segments.
Component performance remains the separate producer→renderer slice
in the validation document: current-only short L3 runs pass both
provisional budgets (card p95 159 ms text / 182 ms lifecycle vs
250 ms; terminal-UI 145/107 ms vs 500 ms) while frame gaps fail the
proposed 20 ms steady frame budget (p95 45.2/60.3 ms) — budget
passes and frame-budget failures are both preserved as data.
There is no established old-vs-new overlay pair and no long soak
under the corrected producer; the legacy-churn owner 15-minute run
and the 300MB product run are not comparable substitutes.

Remaining blockers: projection/window ownership for the remaining
O(N) copies needs a judgment decision before any further hotspot
work (not automatic); P2 deletion, P3 hot/cold history, and P4
storage remain not done; `pnpm docs:check` retains one unrelated
pre-existing failure (`adr/0356-main-session-auto-self-handoff.md`
missing from the ADR index — not edited here).
## Closure addendum (2026-12-23, final candidate)

This addendum closes the snapshot-collections/projection increment. It
supersedes the 2026-09-27 addendum's "measured current-only" state for
the projection owner; it does not complete P2, P3, or P4, and it is not
a release verdict.

Delivered since the previous addendum: the retained transcript
collections are now one immutable persistent primitive
(`apps/desktop/src/lib/snapshot-collections.ts`, sha256 `308f8e25…`,
17,403 B): an implicit treap indexed sequence plus an ordered-key map
over the same node shape, with path-copying updates, an O(1) `range`
view (root + bounds), and bulk cold builders that create each node
exactly once (linear cold build; cold sorted bulk for the map). The
projection owner (`transcript-projection.ts`, `dcd74fbc…`, 40,929 B)
and the four-commit scroll window (`useTranscriptScroll.ts`,
`ab953e51…`) sit on these collections. There is **no production test
hook**: copy bounds are proven by operation-count tests
(`snapshot-collections.test.mjs`,
`transcript-history-window-materialization.test.mjs`,
`transcript-projection-copy-bounds.test.mjs`), not by instrumentation
shipped in the product.

Bounded traversal, as realized counts (not expectations): a bounded
tail/history range view over a 10,000-row projection previously visited
10,000 rows (RED); it now visits only the window plus the descent path
(bound `WINDOW * 4 + 128`). A mixed transition — a mid-history prefix
replacement plus a tail append reaching the projection as one update —
previously re-read 10,800 ids (RED); it is now a single transition
built on the existing immutable blocks, visiting only the changed path
plus expected O(log n) path-copy nodes, with the prior lifecycle safety
gates (kind/toolCallId/progressText checks) preserved. Cold bulk builds
are linear in the number of nodes created; the tests assert realized
node counts at fixed sizes.

Honesty bound on the treap: priorities are deterministic (splitmix of
position / FNV-1a of key), so path length is **expected** O(log n), not
a worst-case guarantee. An input whose priorities aligned badly would
degenerate toward O(n); no current input does (priorities derive only
from positions and session keys), and the copy-bound tests pin realized
counts instead of relying on the expectation.

Still O(N) per structural edit, unchanged by this increment: the
source block list (`snapshot.blocks.slice()` in
`session-transcript-updates.ts`, one 64-row block reference per block)
and the plain-array paths in `session-transcript.ts`
(`messages.slice()` / `normalized.slice()`), plus turn-internal copies
in the projection owner (`parts.slice()` per changed turn, and the
corresponding `items` inside a changed part). Per-edit cost is now
O(blocks + changed-turn parts) + expected-O(log n) treap path; there
is still no whole-pipeline constant-time claim, and projection
operation counters report input lengths (rows passed in), not rows
visited.

Short measurement, final candidate (component slice only;
`heavy-session-validation.md`, "Final candidate short measurement
(perf3)"): each arm is ~22 MB fixture JSON, 20,001 rows, 166
dispatches, 12 cached tabs, 800 events / 10 s at 80/s, seed 20260901,
n=1 per arm. The six harness hashes (runner `0417f667…`, config
`59ffe855…`, producer `41e74498…`, fixture `49fe4437…`, renderer
`1171befb…`, recorder `2ba92199…`) are identical between the perf2 and
perf3 arms; the candidate delta is only the snapshot-collections
helper and the projection. perf2 lifecycle **FAIL is preserved**: exit
2, card p95 555 ms (>250 ms budget), frames p95 199.8 ms. perf3: card
p95 178 ms (text) / 172 ms (lifecycle), both PASS; terminal-UI
122/192 ms PASS; drain 23/110 ms PASS; frames p95 48.5/56.7 ms still
exceed the proposed 20 ms steady frame budget (recorded as actual, not
pass). Same harness and fixture make the pair directionally
comparable only — n=1 per arm carries **no statistical assurance**, and
a second paired run is required before quoting any delta as
established. These runs are L3-rows (~22 MB), producer→renderer in
isolation: no 300 MB, no long soak, and no full Runtime→Host claim
follows from them.

Provenance: HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a`, dirty
tree, helper `308f8e25…`, projection `dcd74fbc…`, scroll hook
`ab953e51…`; both perf3 arms carry the identical 372-file source
manifest; source hashes identical before and after the runs. The
earlier "runtime `e305c410…` not found" note was a wrong-path search:
`e305c410700b…` (412,714 B) is the sha256 of
`packages/agent-runtime/src/runtime.ts`, not of any live-voice
`runtime.ts`. That file is not loaded by the renderer component slice
and does not appear in its 372-file manifest, so it neither gates nor
is proven by this measurement; no provenance assertion rests on it.

Validation (latest, `validation-v3-115534` under `$PI_SCRATCH_DIR`;
this supersedes the stale 5,507-test summary in the 2026-09-27
addendum, which described the previous candidate and must not be
propagated): full desktop suite 5,532 tests, 5,522 pass, 10 fail —
1 is the production-scanner bound test, which passes isolated
(`scanner-rerun.log`, flaky under full-suite parallelism), 2 match a
HEAD baseline statically, and 7 are baseline candidates not proven
against this candidate. Targeted suite 181/181 pass; `pnpm build:js`,
desktop typecheck, and `pnpm lint` pass; transcript-event workload
11 scenarios ok; agent-organization product E2E PASS (19 scenarios);
heavy-session failure-paths 15/15, recorder-model 11/11, heavy-session
models 35/35, product model 54/54.

Next boundary, in order: (1) the remaining source-array/block copies
and turn-internal part/item copies above; (2) a long run under the
corrected mint-once producer composed with the final candidate (no
corrected-producer long soak exists yet; the legacy-churn owner
15-minute run is not that evidence). P2 (bounded deletion), P3
(hot/cold history), and P4 (storage ADR) remain **not done**.

## P1.5 decision addendum (2026-12-23, full-product sustained load)

Evidence: `heavy-session-product-validation.md`, final sustained
runs. Initial-heavy (20,001 rows / ~300MB / 166 dispatches / 12 tabs /
12 workers, planned 600s): FAIL — 2 turns completed, turn 3 ended in
product `CONTEXT_TOO_LARGE` (cumulative per-turn tokens 211,938; the
170,544/195,772 figures are likewise cumulative per-turn totals, not
single-request sizes); writes in windows 0-9, then ~472s post-error
stall inside the old harness wait (total actual 1,055.4s is not active
streaming time). Grow-live control (small start, same rate/payload):
PASS with complete coverage. Renderer heap readings were constant and
coarsely quantized in both runs, so no memory-stability inference is
made. The 20,751ms tab-probe p95 is an undecomposed total
(stable-click wait + click + panel-mount wait) and is not attributed
to any single phase. Harness correction applied after those runs
(fail-fast terminal-error detection + bounded tab-probe decomposition;
revised runner `b9902937…` / sustained `9100100c…`, focused tests
89/89, full suite NOT RUN after the revision; original result JSONs
unmodified). Baseline attribution (validation report `9adb66db`):
the 9 full-suite failures are HEAD identity/overlay/static baseline
items; the production-scanner test passes isolated; the full suite
is NOT green at baseline.

Decision: P1.5 evidence confirms the absence of a per-session bound
on the product path (context admission fails closed only after
history-driven growth; no bounded renderer working set was observed
to protect interaction probes). It does NOT causally attribute the
20,751ms tab delay, and it does not prove P3. No ADR is recorded by
this note and no frozen architecture rule is altered; the contract
below is a proposal requiring user-visible recovery-behavior review
before implementation.

### Proposed P3 contract (not implemented)

- Ownership: the Host owns the full durable history. The Runtime
  context is independent of renderer materialization. The renderer
  holds a bounded, recoverable working set; its limits are undecided
  and must be set by measurement, not assumed here.
- Separation: main/live state is separate from the historical reader
  and from compact delegation state. Inactive tabs stay lightweight
  and re-read on activation instead of retaining materialized sets.
- Coherence: reads are pinned to an immutable coherent revision with
  an explicit cursor. Search, reference, and revision restore read
  at pinned revisions. Late events merge by identity/order, never by
  position guesses; eviction happens only at declared safe boundaries
  (outside pinned reads and live tails).
- Single truth: no second mutable truth is introduced; canonical
  rows and ordering stay Host-owned. No immediate collection or
  storage rewrite is proposed by this contract (storage remains the
  P4 ADR decision).

### Next decisive experiment

Same history shape, concurrency, exposure rotation, and payload rate
with ONE variable changed at a time: 300MB seed vs small seed,
holding workers/tabs/pacing constant, with early terminal errors
fail-fast (revised harness). Required before claiming P3 proven:
tab sub-times (resolve/click/mount), Task-card freshness measured
with a stable independent identity, and live row/byte observability
beyond quantized heap. No time-percentage budget is set here.
 
### Controlled bytes-pair addendum (2026-12-23, n=1 per arm)

The decisive experiment above was run as a same-source pair
(22 MB vs 300 MB seed at fixed 20,001 rows / 166 dispatches /
identical last-12 tab ids; full evidence in
`heavy-session-product-validation.md`, "Controlled history-bytes
pair"). Findings: both arms completed 2 turns and hit
`CONTEXT_TOO_LARGE` on turn 3 at the identical request
(483,699 B / 1,065 messages; cumulative root input tokens
170,544 → 195,772 → 211,938 in both), because task-flow rebuild
projects both seeds to the same 936-message / 66,194-token
context. Active-window freshness, frame, and input distributions
overlap; only preparation-side costs scale clearly with bytes
(seed 4 s vs 133 s, load 0.6 s vs 3.4 s), plus single-sample
tab-remainder tails in the 300 MB arm (click+mount still
undecomposed; never an end-to-end stall claim). Renderer heap
was constant/quantized in both arms and proves nothing.

What remains confounded: the rebuild gate erases the byte
variable before the live phase, so this pair cannot separate a
byte-scaled renderer working set from byte-invariant projected
context; n=1 cannot carry causal magnitudes. The working-set
mechanism is therefore **not demonstrated** by this pair — it
rests on unbounded-ownership code evidence only. Two harness
facts also qualify the run: the revised fail-fast did not fire
on the real path (flat `status.isRunning` read vs the real
`{status:{…}}` envelope; both arms burned the full 600 s wait),
and click/mount sub-times remain NOT MEASURED. Decision forks
(no P3 implementation, no ADR change here): (a) fix the
fail-fast seam unwrap and rerun the pair only if a
byte-sensitive live phase can be kept pre-rebuild or
rebuild-disabled by design; (b) measure the retained working
set directly (live row/byte observability beyond quantized
heap, Task-card freshness with a stable identity) before
claiming any byte→interaction mechanism; (c) otherwise close
P1.5 as "absence of a per-session bound on code evidence,
context admission fails closed" and treat P3 as still requiring
the user-visible recovery review proposed above.

### Correction addendum: fail-fast fixed live + tab phases (2026-12-23)

The fail-fast caveat in the addendum above is now corrected and
proven; the addendum's pair numbers stand unchanged. The harness
reads the real `{status:{…}}` envelope through one unwrap at the
`driver.agentStatus` seam (`unwrapAgentStatus`), `waitTurn` is a
single poll loop (the first-worker wait is a deadline inside it,
not a gate in front of it), and a fast turn that starts and ends
between polls is still detected via the `currentTurnId` change
from the pre-prompt baseline. Live proof (context-admission route,
no rebuild, zero model requests): `CONTEXT_TOO_LARGE` terminal
error thrown with `sustainedTerminalError` preserved in ~5 s of
loop time, vs 600 s timeouts in the pair. Full evidence in
`heavy-session-product-validation.md`, "Correction: fail-fast
terminal detection + tab-phase diagnostic".

Tab phases are now decomposed at the helper's explicit seams
(expand / stable-wait / pointer call / panel wait). In the single
short 22 MB diagnostic none of the prior >10 s delays reproduced
(phase maxima ≤142 ms, n=1): the phase cause of those earlier
delays is **UNKNOWN**, not identified. No mechanism claim is made
from this window.

Byte-pair semantics, corrected: the pair controls **disk bytes,
not the current loaded hot set**. Identical post-rebuild
checkpoints (936 messages / 66,194 tokens) in both arms mean the
pair is not a direct renderer-scale assay and cannot separate
byte-scaled hot-set cost from byte-invariant projected context.
Physical preparation-path costs still scale with bytes (seed
import 4 s vs 133 s, cold load 0.6 s vs 3.4 s); matching
checkpoints do not erase those.

P3 conclusion, bounded: keep the recoverable-working-set design
direction, but **do not start implementation** until (a) loaded
rows/bytes are directly observable on the live phase (beyond
quantized heap and disk bytes), and (b) the recovery invariants
(what is evicted, what must survive, and the user-visible recovery
review) are pinned. No mechanism (byte→stall, phase-of-delay) is
claimed absent that evidence.

---

## Update: serial diagnostic evidence and smallest P3 fork proposal

New evidence from the 120 s representative run (see
`heavy-session-product-validation.md`, "Serial real-product diagnostic
pass"): the renderer working set is windowed (~1.4k active rows, 12
projection entries, ~117 visible at end) against a 20,001-row / 22.9 MB
native disk corpus — disk size is not the renderer hot set, and alias rows
(active = retained = cache) must not be summed as unique. Working-set total
bytes remain NOT MEASURED (tail-8 UTF-16 units are not a byte estimator);
Host queue/store/paint durations and the context gauge remain separately
NOT MEASURED / not independently validated.

Smallest credible P3 fork (proposal for the maintainer to decide; not a
product decision made here):

1. Late tab-open identity switch: after workers complete, opening another
   worker's tab did not switch the already-open panel identity within the
   bounded wait (30 s identity timeouts; tabSwitch p95 37,895 ms vs 500 ms
   budget; worker1 terminal check failed against a panel stuck on worker
   12). Early rotation probes were identity-ready at p95 1,586 ms. Decide
   whether this is product routing (dock/task-card open path when rows are
   gone) or harness-path limitation before any fix.
2. Only if (1) is addressed: two 3.2 s slow-fresh task-card receipts
   (HVW05/HVW06 segment 3) against a typical 18–49 ms fresh range, during
   rotation churn — investigate as a tail-latency question, not a median
   regression.

Missing metrics (Host durations, context-gauge validation, working-set
bytes) stay separate items; none is inferred from the others.

---

## Closeout correction: P3 fork downgraded to unresolved questions

The fork proposal above is corrected by the final review of the same
evidence (see `heavy-session-product-validation.md`, "Final closeout
correction"; Stage B artifacts preserved unaltered):

- The two ~3.2 s card values are observed-after-gap **upper bounds**
  (receipts before an away+guard excursion; first eligible sample just
  after the guard), not delayed-DOM evidence. Receipt→DOM exact latency is
  NOT EVALUABLE with the bounded sampler; the gate now fails closed
  (inconclusive) with `basis: "upper-bound"`. The 4 stale-uncovered cells
  are missing progress evidence, not a proven product defect.
- The late tab-open identity stall (old panel identity unchanged within
  30 s) remains unresolved between harness path and product routing; there
  is no click-handler acknowledgement. Do not repair routes on this
  evidence alone.
- Working-set counts (1,296→1,412 active over one short turn; aliases never
  summed; bytes NOT MEASURED) do not prove eviction or a byte-scaled hot
  set. `sustainedCoverage: "complete"` covers host-poll/duration only, not
  sample completeness (beginning+middle in window 0, one end-window miss).

Minimal boundary before any P3 implementation: first obtain real
loaded-live growth over a longer live phase and a target click
acknowledgement for late tab opens. No persistent collection is justified
by the current evidence, and P3 is not proved.

---

## Latest addendum: counted copies, projectedChildCount, corrected click helper, latest one-run FAIL (2026-12-23)

This addendum updates the current state only; prior addenda and their
numbers stand as historical evidence. It adds no new technical
conclusion beyond the facts below, completes no P2/P3/P4 item, and is
not a release verdict. Full evidence: `heavy-session-product-validation.md`,
"Latest update: counted-copy baseline, corrected click helper, one-run
built candidate".

- Tested source: HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a`,
  manifest-aligned built candidate; only the helper drifts
  (`scripts/e2e/agent-organization-ui.mjs` and
  `scripts/e2e/agent-organization-click-diagnostic.test.mjs`) are
  current.
- Base: `origin/main` merge-base
  `e98d83a05f7ed048a1d54611e169dca450b59579`.
- E2E suites: one sustained heavy-session product run (card + click
  diagnostics, working-set probe; 20,001 rows / 166 dispatches /
  12 workers). No repeat run.
- Result: correctness FAIL + performance FAIL. `tabSwitchP95`
  32,223 ms vs 500 ms FAIL; `receiptToVisibleP95` 75/250 pass;
  `inputFeedbackP95` 51/100 pass. 11 click records: receipts
  target 9 / none 2 / other 0; visible target-panel-open 2 /
  other-panel 8 / timeout 1. Qualifications: dock entries lack
  `messageId`, so null-expected `other-panel` is not proof of
  mismatch; worker 9/10 card targets were correct and the panel
  opened; worker 11 captured zero events despite `realClickIn`
  completing with no `runError` (unexplained); terminal worker 1
  fails before a stable target (no click), so `worker1PanelTerminal`
  is still false. No React handler invocation is proven by capture.
  Workers' DONE/tokens persisted; run processes disposed.
- Environment: darwin-arm64, Node v24.12.0, isolated temp profile,
  loopback fixture only; main `94199205…`, renderer `92684e0e…`,
  host `c360eed0…`; build/source 249/249 artifact identities proven,
  during-run source drift empty.

Counted baseline (operation counts at 1k/4k/16k, structural edits):
source-array copies O(N) and block-list copies O(N/64) remain —
e.g. text-replacement copies 1,000/4,000/16,000 source refs and
16/63/250 block refs; mixed copies 2,004/8,004/32,004 source refs
(`apps/desktop/test/transcript-loaded-history-growth-diagnostic.test.mjs:60`).
The snapshot `projectedChildCount` change
(`apps/desktop/src/lib/session-transcript-updates.ts:41`, consumers at
`session-runtime.ts:255` and `session-transcript.ts:479`) makes cache
scans zero on the registered path at every size; that zero is marked
as structural proof (exact count decides, no scan runs), not a timing
claim. Residual source copies above remain the open O(N) / O(N/64)
work; no whole-pipeline bound is claimed.

Click helper: previous-worker evidence was a stable `hv-task-1`
delivered to `hv-task-12` because the resolver scrolled during each
poll (`scripts/e2e/agent-organization-ui.mjs:66`). The helper now
settles, then takes no-scroll identity+rect measurements, binds
before the final verify, and a verify mismatch prevents pointer
delivery (`realClickIn`, `:305`; settle `:314`, bind `:339`, verify
`:344`, pointer `:372`). Click qualification, stated plainly: dock
`other-panel` rows with null expected identity are not mismatch
proof; worker 11's zero captured events remain unexplained; terminal
worker 1 remains false before any click. Activity/working-set rows
(13 samples, clean) are recorded without numeric cause attribution.

Observation limits (retained explicitly): only 11 of the rotation +
terminal click records were captured (worker-8 record missing) — no
all-click coverage is claimed; the failed representative run's
artifacts directory is empty with no screenshots — no screenshot
evidence is claimed. Zero captured events is not a proven OS/input
failure; the next bounded question is input-driver / window / page
lifecycle, with no attribution yet. No further runs in this update.

No docs changes since the prior closeout aside from this addendum and
the matching validation section.

---

## Latest append: click-record completeness fix in migrated worktree (NOT RERUN)

This addendum updates only the diagnostic-record interpretation; it
completes no P-item and adds no new performance conclusion. Matching
append: `heavy-session-product-validation.md`, "Latest append:
click-record completeness fix in migrated worktree (NOT RERUN)".

- Location: independent worktree `pi-desktop-heavy-session` (branch
  `jorkey/fix/heavy-session-20260927`) only; main checkout untouched.
  `git status --porcelain -uall` = 119 entries vs `git status --short`
  = 117 (untracked collapsing); not a deletion signal, and no
  inherited drift was observed or touched in this update.
- Blind spot: the opt-in click diagnostic silently discarded events
  >30 s after install and beyond the retained 24 events, and reported
  a missing/failed record as receipt `none`. Worker 11's historical
  `eventCount: 0` therefore **cannot** distinguish non-delivery from
  non-recording and stays indeterminate; zero captured events was
  never proof of an OS/input failure.
- Fix (harness only, `agent-organization-ui.mjs`): the existing
  in-page record counts every seen event first, then drops by reason
  into saturating scalars (`droppedExpired`, `droppedOverCapacity`,
  `droppedUnarmed`; retained bound still 24, no event bodies beyond
  it), stamps install/bind times and the bound messageId on the same
  record, and the assessment adds `evidenceCompleteness`
  (`complete`/`partial`/`indeterminate`) plus `evidenceReasons`.
  Install failure, missing record, or failed/mismatched bind yield
  receipt `indeterminate`, never `none`. Real-mouse click path,
  original assertions and budgets unchanged; arming remains in the
  existing `beforePointer` before the final no-scroll verify, with
  no new await between verify and input; cleanup still runs in
  `finally` on success/failure/timeout paths.
- Verification: `node --check` (both scripts) PASS;
  `node --test scripts/e2e/agent-organization-click-diagnostic.test.mjs`
  27/27 PASS (18 pre-existing incl. realClickIn/final-verify
  regressions, 9 new completeness regressions: expiry, over-capacity,
  unarmed-before-bind, saturation, clean-complete, bind/missing/
  install indeterminate, lost-record, finally-cleanup). No Electron,
  Desktop build, Rust, or full-suite run for this fix.
- **NOT RERUN**: no new product run; historical numbers stand as-is.
  Worker 11 remains unattributable until a future opted-in run yields
  a `complete`/`partial` record for it.

No other docs changes in this update beyond this append and the
matching validation append.

Latest addendum: Stage B worktree sustained run (single run, FAIL —
no product change, no rerun)

Appendix detail: `heavy-session-product-validation.md`, "Latest
append: Stage B worktree sustained run (single run, FAIL — no
rerun, no product change)".

- Location/provenance: independent worktree `pi-desktop-heavy-session`
  only (worktree branch `jorkey/fix/heavy-session-20260927`). The
  main (source) checkout `~/workspace/repos/pi-desktop`
  is on branch `jorkey/integration`; at the time of this run both
  checkouts were at the same HEAD
  `2b30d91d806a2228031eed3e2f710e5ba0ccc18a` (unchanged through the
  run in the worktree, ignored retained), was already clean at
  precheck/postrun and untouched by this run and this docs update.
  The original 119 items (68 modified + 51 untracked) live
  in the worktree (117 `status --short` entries after untracked
  collapsing) and remain recoverable from stash
  `5bb9aa7394e1ba21f98d2072f5f56326f71deebe` =
  `refs/backup/heavy-session-main-2b30d91d806a`.
- Candidate builds: JS from current worktree source (main
  `94199205…`, renderer `92684e0e…`); independent Host debug, no
  debuginfo, sha256
  `b899459289ea945ac850be607c01816716fea7115560ede4be052f45e7d0a393`
  — an explicitly new candidate, **not** an old-Host speed
  comparison.
- Single sustained run: 22 MB / 20,001 rows / 166 dispatches /
  12 workers / 12 tabs / 120 s; elapsed 237,470 ms, exit 1,
  correctness FAIL, performance FAIL, coverage `complete`.
  Result: `$PI_SCRATCH_DIR/stageBWorktreeCompleteness1/result.json`.
  All 12 workers DONE with tokens persisted; usage persisted ==
  emitted == 522,824. Sole correctness failure:
  `worker1PanelTerminal = false` — terminal Worker 1 was never
  clickable (outside viewport), so that click was never issued
  (no delivery), not a delivered-click failure. Tab-switch p95
  32,250 ms (FAIL); input p95 77 ms. Body receipt p95 112 ms is
  inconclusive (17 eligible, 1 uncovered); task-card upper bound
  is not evaluable and must never be reported as pass/fail.
  Working set 1,296 → 1,412 active / 100 → 117 visible — renderer
  window, not full-disk history.
- Click evidence (14 records, all `complete`, drops 0, all labels
  present, Worker 1 rotation duplicated once): Worker 11 task-card
  `expected = bound = hv-task-11`, installed/cleaned/armed true,
  seen 0 / stored 0. Hence this round's "no event arrived at this
  document's capture listener" was not a recording-filter
  artifact; CDP delivery, target window/page, and browser hit
  processing remain unknown, and this does not prove a routing or
  React handler error. Dock records (`expected = null`, receipt
  `target`, `other-panel`) are a different observation kind and
  must not be conflated with the task-card record; unchanged
  pre/post panel state on a dock record likewise does not prove a
  handler error.
- Evidence/hygiene: failed artifacts directory is empty — no
  screenshots claimed; retained evidence is the result JSON plus
  the preserved profile root (`pi-heavy-product-e2e-4gtWD4` under
  session scratch `tmp/`). No-screenshot is an explicit remaining
  evidence gap; no unmeasured OS state is blamed. Pre/post source
  + artifact fingerprints: no drift; processes cleaned; source
  clean. Checks this round: click-diagnostic/node tests 27/27,
  JS build, `node --check` PASS.
- **NOT RUN**: full desktop suite, complete agent-organization
  suite, long soak. This FAIL does not overwrite historical
  results. Next step is bounded to the input protocol → document
  gap (delivery, target/window lifecycle, hit processing); no
  product refactor and no rerun-to-green from this addendum.

No other docs changes in this update beyond this append and the
matching validation append.

---

## Addendum: current candidate (finalHeavy4 / scaling / cap300) — what remediation now rests on

Append-only. The bounded findings above are not rewritten; this addendum
records what the finalHeavy2, finalHeavy4, `heavy-scaling-20261223234828`,
and cap300 receipts change for remediation, and what they do not.

### What is now evidenced

- Candidate diff `d6585f0e14f96ada6454c89b59664161b1abd6d272c33b61ad818555020deda1`
  on HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a` (branch
  `jorkey/fix/heavy-session-20260927`), pre/post identical in finalHeavy4
  (144 entries) and cap300 (`source-identity-pre.json`, `match: true`).
  Host `b899459289ea…`, renderer `f6cb80189a478…`.
- finalHeavy2 (pre-fix diff `e7e72a61…`): 22 MB sustained STRICT PASS —
  receipt→visible p95 58/250 ms, tab switch 371/500 ms, input 35/100 ms,
  4 turns over 986,316 ms actual. Its sole agent-organization failure
  (`SO-PROJECT-SWITCH`, `settings-project-option` never clickable, 18/19)
  is preserved in its run record; finalHeavy4's rendered 19/19 PASS is the
  current reading for that surface, not an erasure.
- finalHeavy4 gates: `build:js`, typecheck, and lint (164 files) PASS.
  Focused edit/image 112/112, agent-organization helpers 87/87, receipt
  suites 24/24, rendered scroll-race and touch-chain PASS,
  agent-organization rendered 19/19 PASS.
- Scaling matrix (`heavy-scaling-20261223234828`, bundle `d884ddc090df…`,
  input hash identical pre/post, n=1 per arm): effective card p95 flat
  across 2,163 / 5,163 / 17,163 rows — 139/141/147 ms (`l3-text`) and
  129/124/139 ms (`l3-lifecycle`), uncovered 0 throughout.
- cap300 (`cap300-20261224004601/result.json`): STRICT 300 MB / 15 min PASS
  on the frozen finalHeavy4 source — seed 125,429 ms, load 3,054 ms,
  sustained actual 1,003,554 ms, 4 turns; budgets 54/250, 425/500, 32/100
  ms; working set active 1,296→2,060 (+800 Host messages) over 20,001 disk
  rows; frames p95 15.8 ms, max 3,293.7 ms.

### Fixes this addendum relies on

- Runtime receipt race fix (receipt 24/24, delivered-once case).
- Bounded edit read: uncapped body around one edit target, no live
  mutation (focused edit suites, finalHeavy4).
- Image preview mount-clear fix: invalid-request clear cannot clobber a
  same-batch preview open (focused image suites, finalHeavy4).
- Helper project-menu/toast fix: repro iteration 4 failed overlapping the
  trigger (`repro-switch-fixed.log`); fixed repro `ok: true` over 6
  iterations (`repro-switch-fixed2.log`), corroborated by finalHeavy4
  agent-organization 19/19.

### What remediation must still carry

- **Source copies remain.** O(N) source-array copies and O(N/64) block
  copies stay in source (counted baseline in
  `heavy-session-product-validation.md`; cache scans zero via
  `projectedChildCount`). The flat frontend p95 above is a separate,
  frontend-only result and does not retire this remediation item.
- **300 MB is native disk bytes, not renderer residency.** The renderer
  working set stayed a ~1,296→2,060-row window against 20,001 disk rows;
  working-set bytes were not measured.
- **Seed shape differs from the original.** Uniform seed max 37 children
  per parent vs the original's max 939 records across the chain — 939 is
  records across the chain, not 939-deep nesting.
- **Transcript E2E remains red** (exit 1) at the known stale overflow
  baseline (`CONTEXT_TOO_LARGE 1077172 > 1000000`,
  `context-overflow-recovery.cjs:123`, phase `invalid`; stale per
  ADR 0355). Preview E2E runs exit 1 at the same baseline; only the
  focused suites above are green.
- **Exact task-card latency inconclusive** in finalHeavy2, finalHeavy4,
  and cap300 (upper-bound classification only; cap300: 39 fresh / 297
  unmeasured-not-visible of 336 cells).
- **Real-bridge stop intercept indeterminate** (S8: intercept-unavailable,
  `proven: false`) despite passing surrounding segments.
- **Persistence latency NOT MEASURED** in any run above; flat quantized
  heap readings (72.2 MB in finalHeavy2, identical 435 MB in cap300) are
  not leak proof.

Prior failures and the closeout corrections above stand unchanged. This
addendum does not mark the task ready to ship.

---

## Addendum: skew contrast — MAIN span-expansion accounting; decision pending

Append-only and concise; authoritative record:
`heavy-session-product-validation.md` ("Skew contrast: uniform vs
skewed-chain seed", 2026-12-24). Evidence:
`$PI_SCRATCH_DIR/skewContrast-20261224011907/{uniform,skewed}/result.json`
(diff `32fb694e…`, HEAD `2b30d91d…`; product binaries unchanged from
cap300 — `94199205…` / `f6cb8018…` / `b8994592…`; only four harness files
gained `--seed-history-shape`, default `uniform` byte-golden, 119 tests
PASS).

What remediation now rests on:

- Same 20,001 rows / 300 MB in both arms; skew redistributes the last
  chain to 939 child rows (3 × 313) vs uniform max 111 (3 × 37) — records
  across a chain, not nesting depth.
- Exact accounting, no missing load: first-probe activeMessages
  1,296 vs 2,089 = Host MAIN 100 counted top-level + 1,196 / 1,989
  physical child-span expansion (delta 793, present at load). The earlier
  "absent load" inference from DOM rows is retracted in the authoritative
  section. Intentional code: `crates/host-core/src/transcripts/scope.rs:297-316`
  (deliberately no physical cap) and `crates/host-core/src/sessions.rs:2608-2630`.
  `preserveFullChildRows` only swaps same-id payloads and
  `projectChildPayloads` only redacts retained rows — neither can change
  the count; removing rows via that flag would break count/order.
- Both arms: 12/12 historical tabs opened (phase 5,074 vs 5,484 ms; last
  open 276 vs 339 ms; maxLoaded 37 vs 314, maxMounted 35 vs 34);
  correctness + coverage PASS; display p95 58 vs 71 ms; input 29 vs
  27 ms. Tab switch: uniform PASS 456 ms, skewed FAIL 507 ms vs 500
  budget over 14 aggregate samples — a 7 ms margin that cannot locate
  its event; disk pressure during the skewed run (915 MiB free) is
  context only, no causal claim. Card exact inconclusive; frame max
  2.4 s / 2.65 s unexplained. Skewed profile preserved:
  `tmp/pi-heavy-product-e2e-BhKuUW`.

Decision still open (proposed, not implemented, not user-approved, no
ADR): because cold child rows serve historical-card fallbacks
(snapshotless usage/agent-name, handleless legacy open, nested-report
dedup), either (A) add a compatible MAIN display view — bounded main
rows + authoritative per-chain run facts, delegate-body queries separate
— preserving search/edit/retry/revision/legacy behaviour and old-Host
compatibility, or (B) retain the MAIN contract and continue bounded
renderer optimizations. No root cause is endorsed from the 507 ms
reading. Prior failures stand; not ready to ship.

---

## Addendum: P3 MAIN display contract recorded as proposed ADR 0359

Documentation only; no behaviour change, no run evidence altered. The
open (A)/(B) fork above is now recorded as
[ADR 0359](../adr/0359-bounded-main-display-reads.md) with status
**Proposed** (not accepted, not implemented): an opt-in latest bounded
MAIN display read would omit cold child rows and carry per-Task-call
facts (identity, child/inline counts, run-facts presence, agent name,
nested call ids, latest child usage with operation identities) in
`historyRuns` or a sibling struct, extending ADR 0335 §11. Default
`session.get`, `session.getSummary`, and `session.getContextState` are
unchanged; body stays on demand via the existing delegation surface
(`ensureSubagentHistory` + explicit paging); stage one bounds wire and
renderer working set only (the Host may still parse the full span), and
`usage.operations[]` carries no byte bound until trimming is proven
safe. Testable completion criteria (100 MAIN rows at 100/1,000/10,000
children, full-read parity oracle, nested/legacy/unknown ids,
switch/rebuild/edit/delete/fork invariants, old-Host fallback) and the
unresolved design issues are listed in the ADR. P3 remains not done
pending an implementation decision on that record.

---

## Addendum: ADR 0359 implemented in candidate; fork and capture blockers closed (2026-12-24)

Append-only status correction. The earlier "decision pending" and
"proposed ADR 0359" labels above are superseded as current status only;
their evidence and failures stand unchanged.

- **ADR 0359 is accepted and implemented in the candidate, not shipped.**
  The caller approved the compatible contract and implementation is
  underway in the tree: the `projectChildFacts` opt-in omits eligible cold
  child rows from the bounded latest MAIN display read and carries
  `childRunFacts` on the retained `Task` rows, with response-level
  `mainDisplayProjection: "childRunFacts"` echo and display-only fencing.
  Integration and performance acceptance remain pending, so P3 is not
  closed for shipping by this status. Audit `4139d26a` PASSed within the
  `childRunFacts` / `projectChildFacts` display-only fencing scope and
  found no material production discrepancy; its exclusions stand — it did
  not rerun tests and did not review the rest of the dirty tree.
- **Fork blocker closed (test-side).** The blocker was a test error (old
  source ID), not a production fork defect. The comparison reuses the
  established `canonicalForkTranscript` seam via
  `scripts/e2e/scoped-fork-comparison.mjs`: permanent tamper tests 30/30
  plus facts tests 20/20, and the real-Host large gate PASS (evidence:
  `$PI_SCRATCH_DIR/forkfix-gate-artifacts3/scoped-history-real-host.json`;
  Host `8747fc4e…`).
- **Inline/capture blocker closed (test-side).** The inline failure was a
  fixture inherited-open disclosure causing the initial read; the valid
  same-scope/no-cursor refresh is optional behaviour, not the defect. The
  capture scene now starts from a deterministic normalized initial state
  with pagination/session fences, once-only content, and bounded
  attributed reads: focused tests 35/35 and real-UI b4 PASS (evidence:
  `$PI_SCRATCH_DIR/stage5-switchfix-20261224/b4-capture.log`; JS main
  `1db49c60…`).
- **No production files were changed by these closures.** The fork and
  capture closures are test/fixture-side; the child-facts implementation
  predates them in the candidate.
- **Operations/capacity validation is pending, not passing.** No final
  operation/capacity result is recorded here; when the concurrent
  validation against the frozen production candidate completes, its
  receipt belongs in a follow-up addendum in the product-validation doc.
  Until then this task is not marked ready to ship.

---

## Consolidated latest facts (2026-12-25; release calibration supersedes
the dev-pin record below)

### Source / base / environment anchor

| Anchor | Actual candidate |
| --- | --- |
| Source HEAD | `2b30d91d806a…` (dirty mixed worktree preserved; 189/191 status entries depending on untracked aggregation — not attributed wholesale to this task; no commits/push) |
| Base | `e98d83a0…` (`origin/main`) |
| JS main | `1db49c60…` (current JS, unchanged across dev/release/delete-fix runs) |
| Host (dev, history only) | `8747fc4e…` — dev/unoptimized+debuginfo (`$PI_SCRATCH_DIR/stage1-20261224102238/cargo-build-host.log`, `pin.txt`); no longer the candidate |
| Host (release baseline) | `959dc114…` — release [optimized], `hostbin/release-20261225114653/manifest.json` |
| Host (current, post delete-fix) | `119b0e78d14a51d32a8d62c1bae0fd6efa5a1981431ec7e7a0229f4190d34081` — `hostbin/release-delete-owned-20261225120417/`; Rust delta vs `959dc114…` is exactly `sessions.rs` (`8e1b3b39…` → `d74899c4…`) |
| Environment | darwin-arm64, Node v24.12.0; native 12 workers / 12 tabs / 20,001 rows / 300 MB seed for full300 runs; main checkout untouched |

### Release calibration — decisive latest full run

`$PI_SCRATCH_DIR/release-full300-20261225034936/result.json` (Host
`959dc114…`, JS `1db49c60…`): correctness **PASS**, performance
**FAIL** — tab-switch p95 994 ms (samples 994/180/220, n=3, budget
500); input p95 80 ms PASS (n=1); receipt→visible p95 88 ms
**INCONCLUSIVE** (17 eligible, 1 uncovered, budget 250). Operations
are diagnostic (`budgetKind: diagnostic`), not a performance gate:

- **Fork:** feedback 63 ms; authoritative 5.553 s; total 43.862 s
  including 38.026 s post-hoc proof (harness verification, not fork
  latency). Golden: 21 pages, full witness.
- **Rebuild/undo:** 35.511 s including paged proof; undo refused
  safe-budget in 0.983 s — a correct refusal, not a success.
- **Message delete:** Host-IPC 7.198 s; total 19.082 s including
  verification. Not a UI-menu timing.
- **Session delete:** authoritative 1.642 s; total 4.075 s; anchors
  verified (fork child survives, no lingering run).

Owned-process RSS peak ~2.58 GiB summed / 1.61 GiB single process.
That is **not** an all-memory bound claim (it does not bound total
retained product memory, and excludes allocator/child variance).

### Delete-ownership tiny fix (actual result; supersedes dev delete numbers)

Product change is confined to `sessions.rs`: scoped turn/after
drain/truncate now eliminates the survivor deep-clone path.
Preimage, guards, provenance, revision archive, checkpoint rewrite,
and index are unchanged; no public contract change. Tests: 59
delete + 82 scope + fmt + clippy PASS (pre-existing
`unnecessary_unwraps` warning at `sessions.rs:2727`; no full Rust
whole-suite run claimed).

Direct Host old/new comparison on identical independent physical
copies (`$PI_SCRATCH_DIR/delete-owned-validation-20261225/result-{old,new}.json`;
old = `959dc114…`, new = `119b0e78…`): 20,129 → 20,001 rows, 128
deleted; same IDs/body/order/digests, checkpoint legacy 1 in both.
Delete RPC old 4,841 ms vs new 3,991.4 ms — one run each,
directional ~17.5%, **not** a stable ratio. Host RSS peak old
1,347.3 MB vs new 1,167.7 MB. This direct-Host boundary is **not**
the Main IPC 7.198 s above and must not be compared as same-boundary.

Existing rendered delete-UI E2E on the small seed PASS (turn / after
/ revision / menu geometry / relaunch) with same JS and the new Host;
12 PNGs in `ui-evidence/` under the same scratch dir. **No 300 MB UI
claim.** Original 18-file data hashes unchanged; no own processes
left running. **Actual full300 on the new Host is NOT RUN** — only
direct-Host and small-UI evidence exist for `119b0e78…`.

### History kept (dev pin and earlier failures stand)

Dev-pin decisive run (`pagedfullproof-20261225032557/full300-ops`,
Host `8747fc4e…`): correctness PASS, performance FAIL (tab 858 ms
n=3; receipt 58 ms PASS; input 22 ms PASS); fork usable 135.976 s
incl. 108.145 s post-hoc verification (~1.52 GB reads); rebuild-undo
101.534 s incl. ~59.8 s paged checks, installed rebuild ~38.990 s
inferred (medium confidence), undo safe-refusal 2.774 s;
message-delete Host-IPC 21.897 s + 24.142 s survivor verification =
46.042 s (not UI); session-delete 2.066 s upper + 2.996 s detection
= 5.065 s. Do not invent ms precision beyond success-log upper
bounds. Superseded stages compressed: stage 6 fork timeout, stage 7
tab FAIL both arms, stage 8 harness-await timeout/later durable
completion, stage 9 seed-shape toolbar gate; stage 10 / full300-run-1
/ stage 12 interrupted by resource exhaustion (not product failure);
swap growth measured, no individual causation. Disk
cleanup/compression lossless per
`$PI_SCRATCH_DIR/disk-cleanup-20261225-manifest.txt`; no evidence
discarded. The early "release 316 MB" figures have no recovered
source hash and admit no like-for-like ratio.

Test lifecycle/F1/F2 (test-only, post-dev-run): repeated full-CDP
polls removed (seed release kept), one canonical paged rule, no
semantic shrink; header = residual pre-first legacy API invisible to
the paged reader, seed-first record proved + non-vacuous empty case;
F2 trigger from a single existing regex, not whole user text. Suites
PASS: unit 22, paged 45, ops 17, producer 11, recorder 55, sustained
67; `--check` + syntax PASS.

Organization E2E 19/19 PASS remains from **before** the tiny Rust
delete fix and was **not rerun** after it (delete tests are the
relevant gate for that change); S9 draft-persistence NOT RUN
(memory-only drafts). Its scenario label is not an overall ship
verdict.

**First-tab findings (standard 22 MB, Host `119b0e78…`, JS `1db49c60…`;
release300 correctness/perf evidence above stays separately valid).**
Run 1 (`$PI_SCRATCH_DIR/heavy-product-1798172092399/result.json`): correctness
PASS, tab first 845 ms, pre-pointer stable 655 ms, panel-ready 102 ms,
task-card/dock false. Run 2 / LAST (`$PI_SCRATCH_DIR/standard22-sig1/result.json`):
first 938 ms (dock row true, expand 447 ms), stable-wait 329 ms =
settle 39 + stable 290, pointer 49 ms, panel-wait 56 ms, panel-ready
3 ms, resolve 46 ms; one unchanged signature 538,206,454,39 ms; other
tabs 123/138 ms. Correctness PASS, receipt 131 ms PASS, input 37 ms
PASS; unchanged tab budget 500 ms still **FAIL**. The bounded trail has
8 records covering only the stable window — pre-settle/expand internal
spans are unknown. One fixed signature does **not** prove performance
is fine or driver-only: schedule/CDP-evaluate duration is unmeasured,
and the panel-ready/big-300 MB cases must not be attributed from
this. No new product fix is justified from the current records.
Tight test-only phase payload was saved (runner `e6c00a8d…`, helper
`10b37651…`, sustained `4d3e52c8…`); product JS/Host above unchanged,
before/after matched, no own processes, main clean. Current full300
on latest Rust is **NOT rerun**; direct-Host + small delete-UI remain
the relevant evidence for `119b0e78…` only.

Stop diagnostic expansion — the phase boundary is narrowed, but the
root is **not** closed/resolved. Still open: tab gate, exact
task-card latency precision, long 60-minute sustained coverage,
large-Tool growth, whole-Desktop failures (latest validation actual,
single run: lint PASS, typecheck PASS, `docs:check` PASS 88 locales /
612 pages; desktop test 5,635 total / 5,621 pass / 9 fail / 5 skip,
301,415.7 ms — log `$PI_SCRATCH_DIR/gates/desktop-test.log`), and the
remaining ~4 s physical rewrite inside delete. The 9 failures are the
exact baseline list anchored at
`docs/spec/03-runtime/24-agent-organization-acceptance.md:581-603`
(baseline `b41514e33`), across 6 files: bundle-package, oauth-retry,
plugin-action-slots (×3), empty-read, transcript-style (×2),
vendor-oauth; the current extra host key `Rebuild context here`
corresponds to the same 3 plugin-slot failures. That correspondence
is **not** a blanket all-green or ready-to-ship claim, and no new
failure is asserted. Mechanical identity held across that run: HEAD
`2b30d91d806a…`, 189 dirty entries, source-before/after diff SHA
`d5028f49…`, status SHA `c462cfea…` (JS/Host pins were not rehashed
by that validator; prior runtime pins above remain the proven ones).
Org 19/19 PASS predates the Rust
delete fix (standalone); post-fix deletion E2E remains valid.
Desktop overlay hardcodes HEAD `91b01285…` vs actual `2b30d91d806a…`
(pre-existing stale label). Stop adding features; tests/acceptance
only. Not ready to ship; overall stage closure is the user's call.
