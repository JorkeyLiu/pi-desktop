# Heavy-session validation (Phase 0 benchmark slice)

Status: Phase-0 runnable baseline slice. No production code changed by this
suite. Companion diagnosis: `docs/performance/heavy-session-remediation.md`.

## Scope and boundary semantics

This suite measures exactly one slice:

```text
independent deterministic producer (isolated Electron main)
  -> Electron IPC (preload bridge, `heavy-session:event/control/ack`)
  -> renderer harness (test wrapper only)
  -> production `handleAgentEvent` + production zustand store
  -> real `ChatTranscript` + `SubagentDock` with real built CSS, fixed viewport
```

It is an **integration benchmark of that slice only**. It is explicitly
**not** full Runtime→Host E2E: there is no agent runtime, no Electron-main
production IPC surface, no Rust host-core, no SQLite, and no provider in the
loop. Every stage outside the slice above is **NOT MEASURED** by this suite:
runtime/sidecar emission cost, host-core persistence/serialization,
cross-process scheduling before main, real paint time, cold open, delete
path, and multi-hour soak stability. Results here must not be quoted as
full-chain or long-soak evidence.

The renderer consumes events through normal production scheduling. The
harness records timings around the production handler; it never calls
`flushSync` per event and never re-implements production event handling.

## Load presets and the L3-rows honesty label

The reference heavy session is ~20k rows / ~300MB / 166 dispatches / 12
cached tabs. Row count, byte size, dispatch count, cached-tab count, delta
size, concurrency, rate, event count, duration, mix, and seed are
parameterized separately (`--history-rows --body-bytes --dispatches
--cached-tabs --delta-bytes --concurrency --rate --events --duration-ms
--mix --seed`). Presets:

| Preset | History rows | Dispatches | Cached tabs | Body bytes/row | Delta bytes | Events / duration | Mix (delta/task-start/task-snapshot/child-end) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `quick` | 1,200 | 8 | 4 | 512 | 64 | 200 / 2.5s | 98/0/1/1 |
| `light` | 165 | 1 | 1 | 512 | 64 | 800 / 10s | 98/0/1/1 |
| `l3-text` | 18,838 (+1,163 chain rows = 20,001 total) | 166 | 12 | 1,024 | 128 | 800 / 10s | 98/0/1/1 |
| `l3-lifecycle` | same | 166 | 12 | 1,024 | 128 | 800 / 10s | 60/0/20/20 |

The measured label is computed from the actual fixture, not the preset
name: `L3` requires ≥19,000 rows, ≥160 dispatches, **and** ≥250MB measured
fixture JSON. The L3 presets above measure ~22.2MB fixture JSON
(19.3MB row content), so they are labelled **`L3-rows`** — row/dispatch
scale at the exemplar, byte scale far below it. Never quote an `L3-rows`
run as full L3. The fixture keeps a single in-memory copy (cached tabs
reference the same row objects) and refuses estimated history content
above 256MB; the harness must not generate multiple ~300MB copies.

Each run's JSON reports the fixture's actual shape: rows, dispatches,
cached tabs/rows, body bytes per history row, content bytes, and
per-row JSON bytes (`fixtureStats`).

## Clocks and stages

Every event carries a sequence number and an `emittedWallMs` stamped with
`Date.now()` in Electron main at `webContents.send` (same-host wall clock).
Renderer stamps use the same wall clock; a 7-ping calibration estimates
the same-host offset (median renderer−main, spread reported as
uncertainty; observed ≤4ms). Stages per event kind: emitted→handler
(offset-corrected), handler duration (single-renderer `performance.now()`
around production `handleAgentEvent`), handler→store (zustand
messages-identity commit; the production frame batcher may coalesce),
emitted→store, and emitted→DOM-visible.

**DOM-visible is a paint proxy, not paint.** It is the `Date.now()` of the
first rAF sample whose row `textContent` contains the event predicate.
rAF is not proof of a presented frame. Final state is additionally
evidenced by a `capturePage` PNG of the real viewport. Neither is labelled
as measured paint time anywhere in the output.

Also recorded: IPC queue depth and oldest-event age from heartbeats,
rAF frame gaps, `PerformanceObserver` longtasks, memory samples, process
memory info, pre/mid/post input-responsiveness probes (focus + synthetic
input dispatch on a probe textarea; not full keystroke→paint), and drain
time after sending stops (terminal `agent_end` handled + store stamped for
all events).

## Correctness vs performance, budgets, exit codes

Correctness and performance are evaluated and reported separately.
Correctness gates message loss and terminal consistency: no missing seq,
tail FNV-1a hash/length equals the producer's independent expectation,
historical snapshot turns in the store equal producer intent, last task
card mounted with its description, last delta token present in tail DOM
after a bounded (5s, mandatory) DOM catch-up poll, dock cleared after
`agent_end`, no renderer errors. A bounded catch-up wait exists because
the store commit can precede the final React render/virtualized window;
timeout still fails.

Provisional budgets (explicitly provisional, not agreed SLOs): card
DOM-visible p95 ≤ 250ms, terminal-final ≤ 500ms, drain ≤ 1s. Default
**measurement mode** preserves over-budget results and exits 0 when
correctness passes. `--assert-budgets` makes budget exceedance exit 2.
Exit codes: `0` correctness pass (and budgets pass if asserted),
`1` correctness failure / lost message / terminal inconsistency /
timeout / disconnect, `2` budget failure under `--assert-budgets` (or
main watchdog). Load and assertions are never lowered to hide a failure.

## Commands

```bash
pnpm test:e2e:heavy-session:check                 # config/env/CSS validation, no Electron launch
node scripts/e2e-heavy-session.mjs --mode quick --json <path>
node scripts/e2e-heavy-session.mjs --mode light --json <path>
node scripts/e2e-heavy-session.mjs --mode l3-text --json <path>
node scripts/e2e-heavy-session.mjs --mode l3-lifecycle --json <path>
node scripts/e2e-heavy-session.mjs --mode l3-lifecycle --assert-budgets --json <path>  # exits 2 on current baseline
```

Runs use an isolated temp Electron profile under `$PI_SCRATCH_DIR`, no
paid API, no connection to a running Desktop instance, and no
`verify:ui:*`. Long soaks are expressible via `--duration-ms`/`--events`.
At preparation time no soak had run for this slice; the prepared 15-minute
configuration was later executed twice (preserved exit-2 run and owner-source
exit-0 run — see the final sections of this document). 60-minute and 4–8h
soaks remain **not run** (see NOT MEASURED below). A main-process
failure exits non-interactively with a structured result line + `app.exit(1)`
(never an Electron error dialog), and the runner reaps the child.

### Opt-in fixed target pool (`--target-dispatches N`, default 0 = legacy)

Legacy selection spreads snapshot/child-end touches over every live
Task (up to `max(4, concurrency) * 4` historical latest calls), so the
12 cached scopes absorb only ~7% of scope traffic — useless as a
long-soak cache-growth baseline. The opt-in fixes that WITHOUT touching
the 166-dispatch history: with `--target-dispatches N` (0 < N <=
`--dispatches`), snapshot/child-end events pick only among the first N
fixture chains (their historical latest calls), reusing existing
fixture metadata — no new ID system, no private-state injection, no
fixture rewrite.

Terms — do not reconflate: **C** = `--target-dispatches` (target pool
size), **D** = `--dispatches` (total history dispatches, 166 in the
L3 presets, unchanged). The long arm is C=10 against D=166 with
`cachedTabs=12`, so every touch lands on a cached scope whose renderer
history then grows real child rows.

Honesty bounds (stated, not implied): this is renderer-only
cache-growth pressure on LEGACY fixture scopes. It is NOT 10 real
concurrent Runtimes, and it does NOT prove historical inactive states
ended normally — fixture segment states stay exactly as authored
(seg0/1 `completed`, seg2 `running`, entries `finalized`). Results
report the pool `scopeIds`, `touchedScopeIds`, per-scope
snapshot/child-end counts, `cacheHitRatio` (touches to the first
`cachedTabs` scopes / all scope touches), and from the existing public
store `subagentHistory[sessionId][tabKey].messages.length` per scope
plus the maximum over cached scopes (`renderer.targetCacheGrowth`).
Nothing is fabricated: a scope with no store entry reports null.

task-start is a DIFFERENT growth axis (new cards/scopes), so fixed-pool
mode REQUIRES `--mix task-start=0`: both the CLI config and the
producer throw on the incompatible combination instead of silently
excluding new tasks while claiming coverage. New-task growth remains
measurable only in legacy/target=0 runs.

Default mode (N=0/unset) is byte-identical to legacy: the frozen
payload-stream SHA-256 oracles still pass (3/3), and the producer
still spends exactly one RNG call per snapshot/child-end pick.

Targeted precheck (quick fixture, lifecycle mix, rotation 5,
600 events @300/s, C=2/cachedTabs=4): ok=true, 157 scope touches ALL
inside the 2-scope pool (`cacheHitRatio=1`; per-scope 30 snapshots +
42 child-ends and 37 + 48), cached history grew 3 -> 45 / 51 messages
(maxCachedHistoryEntries=51), strict first-post-publish eligibility
intact (378 visibility decisions, 24 not-exposed exemptions,
domUncovered=0), every generated snapshot (2/2 final per call) and
child-end (90/90 content/usage/parent/status) store-verified.

### Turns count formatting (>1000) differential

The card renders chain-level Turns via the production count formatter
(`formatCount` = `Intl.NumberFormat(language)` default grouping; en
fixture => comma grouping, e.g. `1,234`). The producer oracle formats
with `Intl.NumberFormat("en-US")`. A pure Node differential against
an INDEPENDENT manual-grouping oracle (plus fresh `en`/`en-US`
formatters) at 999/1000/1049/1050/9999/10000/10500/999999/1000000 —
forced through the producer with synthetic segment baselines — shows
exact agreement at every boundary, so NO format fix was needed and
the default oracles remain byte-identical (reachable default values
are ungrouped). The harness oracle stays an independent test model;
no production formatter was copied and no production display changed.

Arithmetic honesty: with REAL fixture baselines (7+8) and one snapshot
replacing seg2 with `100 + counter % 800`, the chain sum caps at 914 —
it can never cross 1000 in the long arm (taskStart=0, historical
latest calls only). The >1000 differential above is synthetic-only.
A real snapshot-only UI precheck (no rotation/unload masking, 120
snapshots, C=1) confirms the card stays in DOM (44 directly observed
+ same-entity supersession covering the rest, domUncovered=0) with
actual max Turns 234 — no crossing claimed, no samples dropped, no
budget touched.

### Profile bundle artifact (`HEAVY_SESSION_PROFILE_PATH`)

When the operator requests a CPU profile, the runner now also copies
the EXACT `renderer.js` bundle built for that run beside the profile
(`<profilePath>.renderer-bundle.js`) and records
`result.profileBundle {path, sha256, bytes}`; `sha256` equals
`result.bundleSha256` (verified in the targeted precheck above). The
copy comes from the executed temp bundle — never rebuilt or
relabelled. Without a profile request nothing extra is saved
(`profileBundle: null`). Old profiles saved before this fix carry no
bundle; their anonymous hotspots remain Unknown and are NOT
backfilled.

### Observer self-interference audit (pre-GO) + pending-index bound

Hot paths were audited at source before GO. The store subscriber was
already incremental (cursor `lastStoreStampedSeq` -> `lastHandledSeq`,
each seq visited once). Two paths were NOT bounded by completion and
were fixed minimally, inside the existing records owner
(`heavy-session-recorder-model.mjs`, no new store/clock/loop):

1. DOM sampler / visibility decider re-touched already-decided
   pending records on every frame/commit. In an unmounted history
   window the pending set approximates total history, so observer
   work grew with T. Both now run over the model's
   `createPendingIndex`: a record enters once (predicate registered)
   and leaves once (stamped / not-exposed), decided records are never
   re-decided, deferred/unknown records stay pending by design. The
   renderer's `records` map still retains EVERY record verbatim for
   finalize.
2. The finalize drain gate re-scanned `[...records.values()]` every
   25ms poll. Replaced by an O(1) `unstampedCount` (+1 at registration
   for non-exempt kinds, -1 at first subscriber stamp; turn-start/
   turn-end/terminal exempt exactly as before).

Unit proof counts TOUCHES, not wall time: 72k completed + 1 pending ->
a touch pass visits exactly 1 record (recorder-model tests).

Earliest-evidence rule (recorder model, single supersession owner):
snapshot predicates are literals and the producer turns counter wraps
(%800), so a seq's literal can reappear long after replacement. The
effective/coverage basis is now the EARLIEST valid same-entity
evidence: a strictly earlier later-seq observation outranks a late
raw direct stamp (raw time retained in `domWallMs`/
`rawDirectDomWallMs`, counted only in `domRawObserved`); the
attributed bound is the earliest-wall later-seq observation (suffix
minimum, O(n log n)); ties keep direct. The effective partition
(direct XOR superseded XOR not-exposed XOR missing) counts every
eligible record exactly once. No values changed, no samples dropped,
no gate relaxed; strict A/C/D evidence cases still pass.

Retained memory remains LINEAR (per-event records + frames + 1s
memory samples over the whole run) — normal and expected. Work is
now bounded: per-frame/per-commit observer work tracks the LIVE
pending set only, not completed history.

### Final 15-minute long run (prepared here; executed later — see final sections)

```bash
node scripts/e2e-heavy-session.mjs --mode l3-lifecycle \
  --target-dispatches 10 --cached-tabs 12 --main-message-deltas 500 \
  --delta-bytes 128 --events 72000 --duration-ms 900000 --rate 80
```

--check passes for this exact configuration. Runnable: YES as
configured (72000 < 200k memory-warning threshold; watchdog scales
with events/rate/duration). Memory shape is LINEAR and retained:
renderer keeps per-event records + frames + 1s memory samples for the
whole run; producer keeps the open segment (<= 500 x 128 = 64,000
chars) + ledgers. Result transport uses the result file (multi-MB
safe). Source/`out/` were not modified by this preparation; at preparation
time the run waited for an explicit parent GO. It has since been executed
(see the final sections below).

### Opt-in main-message rotation (`--main-message-deltas N`, default 0)

Default mode (no flag) is the legacy single-tail stream and is
byte-identical to the pre-rotation producer (payload-stream SHA-256
oracle pinned in `scripts/heavy-session-producer-model.test.mjs`). With
`--main-message-deltas N > 0`, after N main deltas on the current
assistant segment the producer completes it through the real lifecycle —
`message_end` (full bounded segment content, `status: complete`) →
`turn_end` → synthetic user follow-up `message_start` → `turn_start`
(`heavy-turn-<k>`) → `message_start` (next assistant row
`<sessionId>-hs-main-<k>`) — all through the same envelope→IPC→
production `handleAgentEvent` path, consuming consecutive global seqs
at the configured rate. Task/child streams, history, the 12 cached tabs
and concurrency are untouched; no history is reset and no concurrent
stream is paused. At stop, `beginFinish()` completes the open segment
(`message_end` + `turn_end`) so drain never loses a boundary. The
renderer verifies EVERY segment (full-content FNV-1a hash + length,
completion status, usage, store order) from the producer's segment
ledger (`expected.mainMessages`), and DOM-samples each segment's
bounded row by its own row id — no global scan of accumulated history.
Segment body cap = `N × deltaBytes`; an empty final segment (stop
exactly on a boundary) is store-verified with DOM n/a. DOM stamps remain
DOM-commit (rAF proxy), not paint; this is a render-only slice, not a
full product soak. Missing DOM coverage stays fail/inconclusive and
budgets (250/500/1000ms) are unchanged.

History-window eligibility (rotation mode only, strict time contract):
at 15min scale the run mints ~86 main segments plus ~172 new root rows
(user follow-ups + assistant starts), which push historical Task cards
out of the ~60-row mounted window. A horizon precheck (150 segments,
quick fixture) proved the failure mode: 150/150 segments
store-verified and all main-row DOM predicates observed live, but 3
historical task-snapshot seqs (655/904/935) stayed uncovered with
`rowPresentAtFinalize: false` (store indexes 1204–1218 vs mounted window
from ~1497), making the budget inconclusive for purely virtualization
reasons.

CORRECTION (parent review): the first fix stamped exemptions at
FINALIZE time from the row's final window position. That violates the
time contract — a card that was visible-but-stale when its state first
published and only later scrolled out would be retroactively exempted,
masking exactly the staleness defect this benchmark exists to catch.
That mechanism is deleted; pre-fix artifacts' passes are NOT strict
exposure evidence. Settled rule: eligibility is decided ONCE at the
record's first effective post-publish UI observation. The eligibility
generation/owner/position is bound to the POST-HANDLER completion
snapshot (captured after `handleAgentEvent` returns successfully, on
the synchronously landed messages write — or, for frame-batched
events, at the post-completion store write that proves landing), NEVER
to the first in-handler `set`: a handler may write metadata fields
before its own message data lands, and that early generation does not
represent the event's data. `storeWallMs` latency semantics are
unchanged (first commit carrying the seq). A UI commit older than the
completion generation (or a different owner lineage, or an uncaptured
record) is not an effective observation: the decision is deferred
untouched, never guessed. Handler exceptions never capture.
The harness `Surface` component's `useLayoutEffect` reads the snapshot of
the exact array the real UI just committed and decides, per pending
record: mounted → exposed (stays pending; text missing ⇒ missing
forever); absent with owner match, uiGeneration >= storeGeneration,
position unchanged since store capture, strictly before that commit's
mounted frontier → `not-exposed-history-window` (structured
`visibilityEvidence` v1 saved; record leaves the pending DOM queue,
full record retained); anything unknown (generation/owner/position/
frontier) → stays eligible/missing. The recorder model
(`validateHistoryWindowEvidence`) is the single consumer of this
evidence; the budget evaluator performs no eligibility subtraction of
its own. Default mode never decides (byte-oracle unchanged).

Strict horizon verification (same parameters, post-handler binding):
the same 3 seqs are exempted with decision-time proof — seq 655
storeGen==uiGen==472, pos 1211 < frontier 1360; seq 904 654==654,
1204<1423; seq 935 677==677, 1218<1429 (under first-write capture these
bound 465/641/663: the difference is exactly the early in-handler
writes consumed before each event's data landed). 738 records decided
exposed, 0 unknown, 150/150 segments fully store-verified
(hash/status/usage/order), budget pass with eligible 453 = observed
450 + strictly exempt 3, uncovered 0. A visible-but-stale record
(test A) and early-generation/handler-failed evidence (test E/C) stay
hard-missing forever; missing is never weakened.
No scroll-back is forced; no production UI/store field was added.

Result transport: multi-MB results (long rotation runs) exceeded the
single stdout line (truncated at ~852KB by `app.quit()`); the Electron
main now writes `heavy-session-result.json` beside its temp `main.cjs`
and prints a short marker, with the legacy stdout line as fallback.

`mainMessages[].completed` semantics: `completed` means the segment
received terminal `message_end` on the wire. Default mode's single
segment is `completed: false` — accurate, not stale: the legacy stream
never sends `message_end` for the fixture tail and its store row remains
`status: "streaming"` after `agent_end` (observed in default quick
`mainMessageChecks`). The field is new with the segment ledger; no
pre-existing field is redefined, and default wire bytes/hash oracle are
unchanged (producer-model tests 9/9).

Long-run shape (bounded multi-turn, for parent-approved execution —
NOT run here): 15min @80/s ≈ 72,000 source events (boundary events
included in seq/rate accounting); e.g.
`--mode l3-lifecycle --main-message-deltas 500 --delta-bytes 128
--events 72000 --duration-ms 900000 --rate 80`. Per-segment body cap =
64,000 chars. Retained memory: the renderer keeps one small record per
seq plus `frames[]` timestamps and 1s memory samples for the whole run
(72k records ≈ tens of MB; the config warns above 200k events), and the
producer keeps the open segment body (≤ cap) plus per-segment ledger
rows — completed segment bodies are not retained by the producer.
Choose `--drain-timeout-ms` generously for the final full-history
render sweep at 20k rows.

## Baseline results (production code unmodified)

Tested source: HEAD `91b01285247d45c2437f49a9854c227d2cb5253e` on
`jorkey/integration`; dirty delta at run time = this harness's new files
only (production `apps/`/`packages/` untouched). Runner source hash
(sha256, `scripts/e2e-heavy-session.mjs`):
`939d84f1d6ff196f80272d56ba12ebd5068cb3ec94352c695acf334e27d9e18c`.
Built CSS: `apps/desktop/out/renderer/assets/index-Eel2_Uqi.css`
(541,780 bytes, sha256 `0be62322…e91d`; note built CSS can lag `src/styles`
if the tree was not rebuilt). Environment: macOS darwin/arm64, Apple M1,
16GB RAM, Node v24.12.0 (runner) / 24.20.0 (Electron), Electron 43.6.0,
viewport 1600×1000, calibration offset ≤1ms, spread ≤4ms. Machine JSON and
screenshots were written under the run's `$PI_SCRATCH_DIR`
(`heavy-quick-baseline.json`, `heavy-l3-text-baseline.json`,
`heavy-l3-lifecycle-baseline.json`); each JSON embeds testedSource/head+
dirty, base, per-file source hashes, environment, load, clocks, and both
evaluation blocks.

| Run | Label / fixture JSON | Card DOM-visible p50/p95/p99/max (ms) | Drain | Terminal-final | Queue max depth / oldest age | Input probe mid (2nd rAF) |
| --- | --- | --- | --- | --- | --- | --- |
| `quick` (200 ev) | quick / 0.79MB, 1,257 rows | 23 / 30 / 42 / 53 | 23ms | 44ms | 0 / 0ms | 19.4ms |
| `l3-text` (800 ev) | L3-rows / 22.17MB, 20,001 rows | 226 / 2,557 / 2,979 / 3,080 | 163ms | 299ms | 19 / 225ms | 50.4ms |
| `l3-lifecycle` (800 ev) | L3-rows / 22.17MB, 20,001 rows | 45,797 / 50,334 / 50,802 / 50,858 | 40,798ms | 40,940ms | 650 / 39,064ms | 300.8ms |

All three runs: correctness PASS (exit 0 in measurement mode). Budget
evaluation: quick passes all provisional budgets; l3-text fails only card
p95 (2,557ms > 250ms); l3-lifecycle fails all three by large margins.
Instrumentation counters on l3-lifecycle attribute the backlog inside the
renderer: `subagentTranscriptIndex` 5,005 calls / 86.4M rows / 16,062ms,
`getTranscriptProjection` 630 calls / 3,041ms, `collectDockSubagents`
315 calls / 2,325ms. Frame gaps on l3-lifecycle: p50 152ms / p95 224ms,
317 longtasks. These are baseline measurements of unmodified production
code, preserved deliberately — they are the remediation targets, not
harness defects. (An earlier harness bug — main config not passing
`mix/seed/deltaBytes` to the producer, surfacing as an Electron error
dialog — was fixed in the harness only; the three runs above are from the
fixed harness at the hash cited here.)

## Failure-path verification

`scripts/heavy-session-failure-paths.test.mjs`
(`pnpm test:e2e:heavy-session:failure-paths`, real CLI/Electron entries, no
implementation mirroring):

- `--check --mode light` passes the producer probe (constructs the real
  producer, generates events + terminal) before any window opens; malformed
  `--mix` (sum ≠ 100) and unknown `--inject-fault` values are rejected
  non-zero with structured `HEAVY_SESSION_CHECK` output, pre-Electron.
- Electron main fault injection (`--inject-fault interval-throw |
  unhandled-rejection | hang-ready`, harness-only, default `none`): each
  exits non-zero within seconds with a structured `HEAVY_SESSION_RESULT`
  failure (never an Electron dialog — the main global handlers convert
  throws/rejections to `app.exit(1)`), the JSON artifact carries
  `failures`, and the temp profile dir is reaped (no leftover test child).
  `hang-ready` proves the ready-timeout path: withholding the renderer
  config past `--startup-timeout-ms` fails structured instead of hanging.
  The runner's overall killer (SIGKILL at startup+duration+events/rate+
  drain+300s) remains the last-resort reap.
- Child-exit-without-result now writes enriched structured JSON (child exit
  code, output tail, fault, temp path) and a summary line carrying
  `failures` — never a bare `no result line` with no evidence.
- Budget exit logic is a pure exported decision (`exitCodeFor`) verified
  against fixed JSON shapes: over-budget + `--assert-budgets` ⇒ 2;
  measurement mode ⇒ 0; correctness failure ⇒ 1; under-budget asserted ⇒ 0.

Result: 8/8 tests pass (~7s). A normal `--mode quick` run after these
changes still exits 0 (card p95 29ms), confirming the default path is
unchanged.

### Hash comparability vs the baseline above

These closeout changes touched only failure handling in the runner
(`scripts/e2e-heavy-session.mjs`, sha256 now
`95174c025e0e5b09a2821ffdb0e52cc809f2b5a245ebfed711024a78a0c27d33`, vs
baseline `939d84f1…`). The measurement-bearing files are byte-identical to
the baseline hashes: `heavy-session-producer.cjs`, `heavy-session-config.mjs`,
`heavy-session-fixture.ts`, `heavy-session-renderer.tsx` (all SAME). Load
generation, event mix, clocks, and stage definitions did not change, so the
baseline numbers remain comparable; post-remediation reruns will simply
record the new runner hash in their JSON `sourceHashes`. (Any future change
to the measurement files themselves invalidates direct comparison and
requires a new source-based baseline build.)

## Audit follow-up F2/F3/F4 (harness only, production untouched)

An independent audit found three harness-honesty defects; fixed here without
touching production code (`apps/`/`packages/`/`crates/` unchanged by this
round). No L3/heavy rerun was done in this round (serial post-P1 measurement
is scheduled separately); only quick/check/fault self-tests were run.

### F2 — final-state oracle now covers every generated event

- The producer records **every** child-end it actually generates
  (`generatedChildEnds`: seq, childId, parentCallId, token, exact wire
  content, exact usage snapshot-copy — the recorded oracle must not alias
  the wire object, or downstream mutation rewrites the oracle; found by the
  `corrupt-child-usage` self-test on first run). `expectedFinalState()`
  surfaces them as `childEnds`.
- The renderer finalize verifies, against real production store public
  state (not by recomputing with the producer's own logic): for each
  expected child-end — row exists by childId, content exact, usage
  `{inputTokens, outputTokens, totalTokens}` exact, `parentToolCallId`, and
  status complete (`renderer.childChecks {expectedCount, okCount, sample,
  failures}`). Quick mode: 2/2 child-ends exact.
- Snapshot expectations now cover **every** snapshot actually generated,
  including `hs-task` calls created by the run itself (the previous
  `-hs-task-` exclusion is removed): final `turns` **and** `toolCalls` per
  call are checked in the store tool result.
- Self-tests prove deliberate loss is caught: `--inject-fault
  drop-child-end|corrupt-child-usage|drop-hs-snapshot` (quick mode, mixed
  `delta=60,task-start=10,task-snapshot=20,child-end=10`, 200 events,
  `--drain-timeout-ms 8000`) each exit non-zero with the specific store
  failure (`child-end row missing in store` / `usage mismatch` /
  `snapshot mismatch for …-hs-task-N: store turns=…`).

### F3 — DOM budget gate is fail-closed on coverage

- The card DOM-visible p95 is no longer a conditional statistic over only
  the observed samples. The renderer assigns supersession conservatively:
  an unobserved eligible delta/task-snapshot event is covered only by the
  **first later observed event on the same entity (rowId) with a greater
  seq**, whose observation time is a conservative upper bound for when the
  earlier state was superseded (task-start is never superseded; the
  terminal proves nothing about intermediates). Stage stats now report
  `domEligible` (denominator), `domObserved`, `domSupersededCovered`,
  `domUncovered` (+ bounded `domUncoveredSample` with reasons),
  `emittedToDomVisibleMs` (observed-only, the baseline common basis) and
  `emittedToEffectiveDomVisibleMs` (observed + superseded bounds, the gate
  basis). No fixed sleeps, no event picking, no terminal-as-proof.
- `evaluateBudgets` passes the card gate **only** when coverage is complete
  (`eligible > 0 && uncovered === 0`) and the effective p95 is within the
  provisional budget. Incomplete coverage, zero eligible events, or a
  missing stage ⇒ `status: "inconclusive"`, `pass: null`, `valueMs: null`
  (observed-only and effective p95s are still reported for measurement).
  `exitCodeFor` treats inconclusive like failure under `--assert-budgets`
  (exit 2); measurement mode still exits 0 on correctness-OK and preserves
  the data. Terminal/drain entries follow the same null⇒inconclusive rule.
- Quick-mode evidence: eligible 198, observed 196, superseded-covered 0,
  uncovered 2 ⇒ gate inconclusive (`valueMs: null`), while the
  observed-only/effective p95 (29ms) remains recorded for measurement.
  `--assert-budgets` on such a run exits 2 — correct fail-closed behaviour,
  not a green.

### F4 — provenance from the real bundle (esbuild metafile)

- The hand-maintained `SEAM_FILES` list is superseded as the primary
  provenance source by a generated source manifest: esbuild `metafile`
  inputs of the actual bundle built for the run, filtered to workspace
  files (node_modules excluded — the stated bound), plus explicit harness
  entries loaded outside esbuild (runner, config, producer, fixture,
  failure-paths test) and the built CSS identity. Each entry carries
  sha256 + bytes; emitted as `sourceManifest {generatedFrom, fileCount,
  files}` in every result JSON (quick run: 366 files). The legacy
  `sourceHashes` (SEAM list) are retained for backward compatibility.
  `--check` emits the explicit-only manifest (`sourceManifest(null)`).
  A build failure now writes a minimal machine-readable JSON
  (`stage: "build"`, error, config/fault context, testedSource/base,
  SEAM hashes, explicit manifest) instead of a bare stderr line.

### Comparability vs the retained baseline

The pre-remediation baseline JSONs are **retained untouched** and their
sha256 re-verified after this round (quick
`fcc758f2e3c18951…`, l3-text `91326f9d8aed46c8…`, l3-lifecycle
`a1c9a057377c55eb…` — full hashes in this file's baseline section). This
round changed the measurement/observation files themselves (producer
child-end recording + usage snapshot-copy, renderer supersession/coverage
accounting + child/snapshot store checks, runner manifest/fail-closed
gate), so current hashes differ from baseline **by design**: runner
`5433668b5af4a4eb…`, producer `cf9d77985a06f5dd…`, renderer
`c1e1bb2c19555bb0…`, failure-paths test `1c641d628a8bb29f…` (full values in
result JSONs / `git diff`).

`emittedToDomVisibleMs` keeps the baseline's observed-only basis, so that
statistic remains common-basis comparable. The **gate** basis changed
(effective + completeness requirement): the baseline p95 was
observed-only conditional and cannot prove gate compliance under the new
semantics — old and new gate verdicts are **not directly comparable**;
compare the common-basis observed p95, and treat any baseline-era
"pass" reading as superseded by the fail-closed rule. Post-P1 serial
reruns must use this harness version and record `sourceManifest`.

### Self-test results this round

- Fast segment (`--check` light/malformed/fault-name, producer unit incl.
  F2 recording assertions, budget evaluator incl. incomplete/zero/missing
  coverage ⇒ inconclusive): pass.
- F2 fault segment (`drop-child-end`, `drop-hs-snapshot`, then
  `corrupt-child-usage` after the oracle-aliasing fix): pass, each non-zero
  with its specific store failure.
- Original fault segment (`interval-throw`, `unhandled-rejection`,
  `hang-ready`) + F3 quick coverage reporting: pass.
- Quick measurement rerun (`heavy-quick-f2f3.json`): correctness OK,
  exit 0 (measurement mode), childChecks 2/2, card gate inconclusive
  (eligible 198 / uncovered 2), `sourceManifest` 366 files.
- `--check --mode light`: exit 0, explicit-only manifest present.

### Diagnostic doc link repair (build blocker)

`pnpm build:js` failed in the docs build: VitePress reported 11 dead links
in `docs/performance/heavy-session-remediation.md` (the Phase-0 diagnosis
doc: `../../apps|crates/…` source links escaping the docs root; all targets
exist). Those exact 11 links (WorkPanel ×2, snapshots.rs, transcripts.rs
×3, sessions.rs ×3, subagent-metrics-provider.tsx, SubagentTaskCard.tsx)
now use absolute GitHub source URLs
(`https://github.com/JorkeyLiu/pi-desktop/blob/main/<path>#L<line>`, remote
verified via `git remote -v`), preserving line anchors and body text. No
global `ignoreDeadLinks` change. Verification: `pnpm --filter
@pi-desktop/docs build` passes (`build complete`, exit 0; log in scratch
`validation/docs-build-after-linkfix.log`). The full `pnpm build:js` was
not rerun by this round (production is being modified concurrently by
another implementer; the docs-only build is the lowest sufficient check
for this link change).

## Uncovered-snapshot root cause (quick/light inconclusive) + old-vs-new comparable runs

Full failure suite on the pre-overlay final source: **13/13 pass**
(40.6s, `node --test scripts/heavy-session-failure-paths.test.mjs`).
Quick measurement exit 0 / `--assert-budgets` exit 2 (gate inconclusive,
correctness OK). Light measurement exit 0, same gate state. A fast
regression segment was rerun after the overlay edits below (6/6 pass).

### The 2 uncovered quick events, identified

Quick (eligible 198 = 196 delta + 2 task-snapshot): uncovered **seq 33 and
seq 49, both `task-snapshot`, both entity
`heavy-session-20260901-task-1-2`**, reason "no later observed DOM state
for entity proves supersession". Light shows the identical pattern
(5 uncovered snapshots, seq 33/49/250/344/355, sole entity
`…-task-0-2`). A diagnostic quick run with a snapshot-heavy mix
(41 snapshots) observed **0/41** snapshots — including on `hs-task`
entities created by the run — while store snapshot checks pass
(final store turns/toolCalls match the producer exactly, e.g. 101/201).

New harness diagnostic `renderer.pendingDomDiagnostics` (finalize-time,
never feeds the gate) proves the mechanism: the entity's row **is
mounted** (`rowPresentAtFinalize: true`, `[data-message-id]` keyed by
`message.id === callId === rowId` — entity identity/naming is correct),
but its rendered text is
`Chain 1 auditStoppedexplorerTurns 116 · Tool calls 220 · Context 40K · Spent 10.3K`
while the snapshot predicates are `Turns 100` / `Turns 101`. In the
snapshot-heavy run, sibling segments of one chain render **identical
chain-total figures** (e.g. Turns 657 · Tool calls 1,161 on three
different cards of chain 0). Root cause: production intentionally
renders **chain-fold metrics**, not the segment's own snapshot figures
(`SubagentTaskCard.tsx:161-164`: `chainMetrics.get(toolCallId) ??
parseSubagentMetrics(payload)`; formatted by `subagent-ui-metrics.ts`).
The producer's `Turns <snapshotTurns>` predicate therefore describes a
value the card surface never states for chain-covered calls — a
predicate/association mismatch in the harness, not an entity-identity
error and not missing rendering (store ingestion is proven; the row is
present with chain-total figures).

Disposition (gate **not** weakened): snapshot figures for chain-covered
entities are not DOM-provable by text predicate without either
recomputing the production fold in the producer (oracle independence
lost) or change-attribution stamping (unsound under coalescing/sibling
chain updates — could stamp optimistic bounds). So the fail-closed
inconclusive stands: **no denominator shrink, no cherry-picked visible
sample**. Green-path reality: the gate *can* pass — a snapshot-free
diagnostic mix (`delta=98,child-end=2`, quick) gave eligible 196 =
observed 196, gate `pass`, effective p95 30ms — but the shipped
quick/light presets (1% task-snapshot) **cannot** pass the card gate
until a sound snapshot proof path is designed. That redesign is a
follow-up decision, explicitly not smuggled into this round.
Separately observed (not fixed here): snapshot-heavy mixes also trip
the harness `lastTaskDom` description check for continuation cards
(`hs-task-196` mounted, description not visible) — same chain-title
association family; default quick/light do not exercise it.

### Correction: chain-sum test reference model (supersedes the disposition above)

The disposition "cannot pass until a sound snapshot proof path is
designed" is superseded by a measurement-bug fix in the harness only
(no production change). The producer now carries a small test reference
model derived solely from fixture-known values: the fixture exports per
chain its segment baselines (turns 7/8/9 captured from the same
expressions placed on the rows) and its chain title (segment 0's
description `Chain <n> audit`). The producer keeps, per chain root, the
latest reported turns per segment call (seeded from those baselines;
hs segments start unreported = 0); a snapshot replaces its segment
entry and the DOM predicate becomes the chain sum
(`Turns <grouped sum>`, `Intl.NumberFormat("en-US")`). Envelope and
store figures stay segment-level (101/201-style store checks unchanged).
Child ends do not move the Turns figure: this run's snapshots always
carry context+usage. The model never imports/calls the production fold
and never reads DOM output — expected values come from fixture/producer
inputs only. The same contract fixes `lastTaskDom`: the card title is
the chain's earliest description and Turns is the chain sum at
finalize (`expected.lastTask.chainTitle` / `chainTurns`); the visibility
check itself (mounted + known title/description visible) is retained.

Two further same-family predicate fixes, both fixture-known:

- Supersession entity for `task-snapshot` is now the **chain root**,
  not the rowId: sibling cards render the identical chain-sum figure,
  so a later observed snapshot on any card of the chain proves (with a
  conservative upper bound, entity+seq ordered) that earlier seqs on
  sibling cards were replaced in DOM. Denominators do not shrink;
  task-start still cannot be superseded.
- `task-start` predicates accept either fixture-known string — the
  card's own description (`HS<n> audit`) or its chain title — seen at
  any sample. A final uniform sampling sweep at finalize stamps rows
  mounted only during drain/catch-up at that honest (late) wall time;
  text must actually be present, terminal alone proves nothing.

Results with the fixed predicates (same machine, measurement mode;
quick/light/hs-mix are smoke scales, not performance verdicts):

- quick: eligible 198, observed 198, superseded 0, **uncovered 0**;
  gate pass, effective DOM-visible p95 53ms (provisional 250ms budget).
- light (800 events): eligible 794, observed 794, **uncovered 0**;
  gate pass, p95 82ms (an earlier same-code light run measured 636ms —
  single-run variance under concurrent load; neither run is a verdict).
- snapshot-heavy hs-mix (`delta=34,task-start=33,task-snapshot=33`,
  120 events): eligible 120, observed 116, superseded-covered 4,
  **uncovered 0**; gate pass, p95 116ms; `lastTaskDom` mounted +
  description/title visible + chain Turns visible.
- Failure suite: **14/14 pass**, including a unit regression proving
  the chain-sum predicate (baselines 7+8, segment 100→`Turns 115`,
  101→`Turns 116`, envelope stays 100/101) and a tightened coverage
  test requiring quick `domUncovered === 0` and a non-inconclusive gate.
  The 13 pre-existing fault assertions (drop-child-end,
  corrupt-child-usage, drop-hs-snapshot, evaluator fail-closed, …) are
  unchanged and still pass. DOM p95 figures from before this fix are
  **not comparable** to post-fix figures (different predicate basis);
  baseline JSONs are untouched.

### Same-algorithm old-vs-new comparable runs (`--overlay-head`)

Prepared and verified at quick scale (final serial/heavy runs await the
separate go-ahead; no L3 pressure this round). `--overlay-head`
(harness-only) bundles the two P1 files from `git show HEAD:<path>`
(`91b01285247d…`) via an esbuild `onLoad` plugin **in the temporary
scratch bundle only** — no worktree switch, no production flag, no
second install; all other inputs are the current tree (verified:
`git diff --name-only HEAD` over `apps/ packages/ crates/` lists exactly
those two files). Identity discipline: result JSON carries
`sourceOverlay {mode:"old-head", head, files:[{path, sha256, bytes}]}`
and `bundleSha256` (hash of the built `renderer.js`); `sourceManifest`
entries for the two paths are **corrected to the overlay hashes** (with
an explicit `generatedFrom` note) so the manifest never claims the
worktree hash for an old-source bundle. `--check --overlay-head`
validates the overlay before any window.

Quick pair just run (same seed/mix/harness/observation algorithm):
new bundle `e60177b5…` vs old-head bundle `d4c6dfd3…`; both correctness
OK, both manifests 366 files differing **only** in the two overlaid
paths (new: `fb6264dd…`/`edc77168…` worktree; old: `3e677a0e…` /
`abb8c280…` = `git show HEAD:`, also byte-identical to the other
implementer's `$PI_SCRATCH_DIR/head-baseline/head/` scratch copies,
re-verified). Both gates inconclusive (same 2 uncovered snapshots);
single-run quick p95s (new 80ms / old 62ms observed-only) are
smoke-scale noise, **not** a performance verdict — the serial
multi-run comparison is the separate pending step.

### Preliminary paired OLD-vs-NEW set (single group, n=1 per arm — not a stable verdict)

Current set (paired3, formal frozen-source comparison; paired1/paired2
artifacts untouched, paired2 numbers superseded — paired2 predated the
app-store/UI-notification runtime and latest subagent-index):
one serial group, n=1/arm, no retries, budgets preserved as failures.
HEAD `91b012852`, branch `jorkey/integration`; production hashes verified
identical before and after every run. Modified (6): Tab `92d38bb0…`,
history `fb6264dd…`, index `57ae45a5…`, ui-metrics `a6da4d09…`,
app-store `7bda44de…`, runtime `edc77168…`; newOnly (1, untracked):
`stores/runtime/ui-notification-runtime.ts` `66feda92…`
(`headSha256: null`). Runner `scripts/e2e-heavy-session.mjs` `7c9638a0…`;
CSS `index-Eel2_Uqi.css` `0be62322…` (same as paired1/paired2). Same
harness/seed `20260901`, rate 80/s, 800 events, 10s every arm.
OLD = `--overlay-head`: enumerated 6 modified == covered 6 (HEAD hashes
Tab `0d0c4d6e…`, history `3e677a0e…`, index `c2745d43…`, ui-metrics
`3f33f09d…`, app-store `a8b27bc5…`, runtime `abb8c280…`), bundle
`1dc97039…`; NEW bundle `84b51194…`; `overlayBundleCheck pass=true` both
OLD arms: loadedInBundle = 5 (history/index/ui-metrics/app-store/
runtime, all HEAD-overlaid), Tab only in `notLoadedInBundle` — NOT
EXERCISED (WorkPanel unmounted here, never force-loaded),
`newOnlyLoadedInBundle=[]`, `newOnlyOldAbsentNotLoaded=
[ui-notification-runtime.ts]`, `uncoveredDelta=[]`. Fixture actual:
20,001 rows (18,838 x 1,024 B history), 166 dispatches, 12 cached tabs,
fixture JSON 22,170,721 B, content 19,297,084 B — L3-rows, not the
full-byte ~300 MB L3. Same-seed expected-final identical OLD vs NEW per
arm (801 received/handled, terminal handled, drained, childChecks 6/6
text, 173/173 lifecycle, failures empty). Artifacts
`$PI_SCRATCH_DIR/paired3/{l3text,l3life}-{old,new}.{json,log,png}` +
raw diagnostic profile; profiler env unset for all normal runs.

| arm | emit-handler p95 | handler p95 (max) | emit-store p95 | DOM obs/eff p95 (coverage) | terminal | drain | queue depth/age | frame gap p95 (max) | longtasks (max) | heap max |
|---|---|---|---|---|---|---|---|---|---|---|
| L3-text OLD | 515ms | — (165.5ms) | 539ms | 4711/4711ms (794/794) | 309ms PASS | 168ms PASS | 59/732ms | 193.4ms (436.5) | 79 (376ms) | 124.9MiB |
| L3-text NEW | 110ms | — (12.8ms) | 161ms | 1555/1555ms (793+1sup/794) | 283ms PASS | 60ms PASS | 29/140ms | 54.5ms (254.6) | 16 (212ms) | 124.9MiB |
| L3-life OLD | 38,434ms | 60.3ms (129.6ms) | 38,443ms | 51010/51010ms (627/627) | 41,739ms FAIL | 41,553ms FAIL | 650/39,835ms | 244.9ms (439.3) | 315 (421ms) | 117.3MiB |
| L3-life NEW | 252ms | 4.4ms (24.3ms) | 266ms | 9731/9708ms (617+10sup/627) | 427ms PASS | 137ms PASS | 18/224ms | 175ms (202.8) | 76 (169ms) | 104.0MiB |

Correctness OK on all four (ok=true, failures empty); budgets separate
and failures preserved (provisional card 250 / terminal 500 / drain
1000ms): card-DOM fails in all four arms; L3-life OLD fails all three
gates; L3-life NEW and both L3-text arms pass terminal/drain only.
Superseded events use conservative effective bounds (life NEW 10
superseded: observed 9731 vs effective 9708 reported separately).
DOM-visible is an rAF paint proxy — real paint NOT measured; queue
age/depth and frame/longtask figures are sampler-visible bounds.
Counters (calls/rows/ms): text OLD index 0/not-instrumented (HEAD
module predates the counter export — not zero work), projection
260/5,201,022/331.8, dock 130/-/1161.2, titles 6/2988/26, chainMetrics
12/13971/54.9; text NEW index 316/5,821,498/887, projection
547/10,942,069/331.4, dock 274/-/668.3, titles 5/2490/20.5,
chainMetrics 11/12809/30.4. Lifecycle OLD index 0/not-instrumented,
projection 630/12,656,384/3216.7, dock 315/-/2277.8, titles
141/70218/344.3, chainMetrics 314/392572/863.3; lifecycle NEW index
689/8,339,059/1620, projection 158/3,174,405/1302.8, dock 80/-/242.8,
titles 69/34362/122.5, chainMetrics 77/96480/165.1. Reading (n=1/arm,
not a release verdict): OLD-to-NEW improves every stage in both
arms (life emit-handler 38,434→252ms, queue 650/39,835ms→18/224ms,
terminal/drain pass in NEW) yet card-DOM remains 1.6s text / 9.7s
life — budget unmet. Paired1/paired2 comparisons are not same-scope;
within-group (paired3) comparison only.

Diagnostic (separate, not mixed): one NEW L3-life profile run
(`paired3/l3life-new-diag.json`, raw `l3life-new-profile.json` saved
unanalysed per instruction); diag card p95 5085ms / terminal 382ms /
drain 139ms. No hotspot analysis is claimed from this file in paired3.

### Residual-CPU diagnostic profiles (evidence only, not a root-cause verdict)

Method: env-gated (`HEAVY_SESSION_PROFILE_PATH`, default off/inert)
CDP sampling Profiler at 5,000µs in renderer (`webContents.debugger`)
and Electron main (`node:inspector`), emit→finalAck window, one NEW-source
run per L3-rows arm. Diagnostic timings are **not** mixed with paired
measurement conclusions: text diag handler p95 138ms / DOM 2927ms vs
paired NEW 151/3214ms; lifecycle diag 20,792/32,290ms, drain 22,863ms vs
paired 20,272/31,678/22,251ms — same scale, so observer distortion at
this sampling rate is indistinguishable from run variance (it cannot
prove zero overhead on a quieter system). Artifacts:
`$PI_SCRATCH_DIR/profile1/{l3text,l3life}-profile.json` (565,793 /
799,410 B; renderer+main in one file, `errors: []`), `analysis.json`;
runner hash changed to `26206d15…` by this switch (paired runs used
`cda1d39c…`; inert when env unset). Renderer samples: text 2,076 over
~10.6s, lifecycle 5,710 over ~33.4s. Main process: 98–99.5% idle in both
arms (producer/IPC send is not the bottleneck; no main/DOM comparison
is attempted from these profiles).

Where renderer self time sits (top self functions; totals are
inclusive-by-label and double-count recursion, so self is the ranking):

- Both arms: `formatCompactTokens` (`subagent-ui-metrics.ts:174`, new
  `Intl.NumberFormat` per call `:176`) and `formatCount` (`:165`, same
  pattern `:167`) dominate self time — text ×174/×144 (8.4%/6.9% of
  samples), lifecycle ×744/×611 (13.0%/10.7%) — reached via
  `figurePart → subagentMetricsParts (:102)` from `SubagentDockRow`
  (text) and `SubagentTaskCard` (lifecycle) during synchronous React
  root work (`performWorkOnRoot/renderRootSync/workLoopSync` totals
  ~1,125/2,076 text, ~4,000/5,710 lifecycle samples pass through).
- Transcript/dock derivation: `collectDockSubagents`
  (`subagent-dock-model.ts:154`, via `useSubagentDock.ts:54` memo) and
  index internals `orderedCallsOf` (`subagent-index.ts:356`),
  `latestCallId`, `chainCallIds` (`subagent-transcript.ts:54`) appear
  in both self tops and stacks (text ×38/×97/×77/×31; lifecycle
  ×226/×121/×76), under `SubagentDock` renders. Counters corroborate
  call volume (lifecycle index 1,377 calls / 13.5M rows).
- React commit traversal (`commitMutationEffectsOnFiber`,
  `recursivelyTraverseMutationEffects`, `commitLayoutEffectOnFiber`,
  `updateProperties/commitHostUpdate`, i18n `translate/fixedT`) is a
  visible self cluster in both arms; GC self 2.6% (text) / 5.4%
  (lifecycle). Harness sampler/finalize self ≤0.2% and expected-model
  code does not appear in renderer tops — the sampler is not dragging
  either arm measurably. Blink layout/paint is not separable from
  these JS profiles (no Tracing capture); totals by label are not
  additive across nested frames.

Q2 (text handler p95 151ms vs DOM-visible 3214ms): the harness runs
with `smoothStreaming: false` (`heavy-session-renderer.tsx:159`), while
production default is on (`SettingsPage.tsx:478` `!== false`), so smooth
streaming gating cannot explain this harness gap. Evidence instead
points to frame starvation: only 236 rAF frames in the paired text run
(diag run 267), frame-gap p95 120ms, longtasks >50ms = 40–70, and the
profile stacks show synchronous root renders (flushSync path) occupying
the renderer — DOM-visible stamps can only land on sampler frames, and
store→DOM elapsed (p95 ~3.0s of the 3.2s) is spent waiting for those
frames/renders, not in handler/store stages (151/158ms). A Tracing
capture would be needed to split layout/paint inside that span; not
collected here.

Q3 (lifecycle queue): main is ~99.5% idle while renderer queue depth
peaks 550–675 with oldest age 21–40s and received==800 early — events
are emitted/sent promptly and accumulate because the renderer HANDLES
them slowly (handler totals are dominated by the synchronous render
stacks above; sampler self ≤0.2%). The backlog is product-path handling
cost in this harness slice, not test sampling drag; the queue drains
only after emission ends (depth 0 at final sample). This is evidence,
not a root-cause ruling on which product change to make.

## NOT MEASURED / gaps

- Runtime→main→host→renderer full chain, host-core/SQLite persistence cost.
- Real paint/presentation timing (DOM-visible here is an rAF paint proxy;
  `capturePage` evidences final state only).
- Full-byte L3 (~300MB). Current L3 presets are L3-rows (~22MB fixture).
- Multi-hour soak (no 4h evidence in this slice), cold open, delete path,
  restart/recovery, multi-window, non-macOS platforms.
- `light` preset was not baseline-run in this slice (quick + both L3 arms
  only); run it before quoting light-arm numbers. (Correction above:
  light has since been run post-fix — eligible 794, uncovered 0.)
- Task-snapshot DOM predicates now use the chain-sum reference model
  (see correction above); pre-fix DOM p95 figures are not comparable.
  Any remaining unobserved eligible event still fails the gate closed
  (inconclusive), never silently dropped.

## Overlay enumeration is now dynamic (no hand-maintained file list)

`--overlay-head` no longer hardcodes the two P1 files. The runner now
enumerates the production-source delta against HEAD dynamically from the
same git source that defines "new" (`git diff --name-status HEAD` plus
untracked listing, under `apps/desktop/src` and `packages/<pkg>/src`, test
dirs/files excluded) and classifies it:
- **modified** (tracked M): HEAD version exists — overlaid from HEAD,
  enumerated == covered asserted in `sourceOverlay.coverage`. Every
  loaded modified source must be HEAD-overlaid.
- **added/newOnly** (staged A or untracked): no HEAD version exists.
  Recorded in `sourceOverlay.newOnly` with `headSha256: null` + worktree
  hash; nothing is forged. Lawful only when the old graph never loads
  the file (HEAD app-store does not import a future helper yet):
  post-build disposition `newOnlyOldAbsentNotLoaded`. If the old bundle
  actually loads a newOnly module, the baseline is polluted by new code
  and verification fails closed (`newOnlyLoadedInBundle`, non-zero).
- **unsupported** (D/R/C/T/...): explicitly not handled — structured
  failure, never silently misclassified.
`crates/` delta is recorded excluded (Rust not in this esbuild graph).
Post-build, `overlayBundleCheck` judges coverage on the actual metafile
intersection only (pass = no uncovered modified delta AND no loaded
newOnly). NEW builds need no overlay bookkeeping: every metafile input
enters `sourceManifest` with its worktree hash. Observation/event
algorithms unchanged; producer/renderer untouched.

Verified at paired3 freeze (HEAD `91b012852`): 6 modified files —
Tab (HEAD `0d0c4d6e…`, worktree `92d38bb0…`), history
(`3e677a0e…`/`fb6264dd…`), index (`c2745d43…`/`57ae45a5…`),
ui-metrics (`3f33f09d…`/`a6da4d09…`), app-store
(`a8b27bc5…`/`7bda44de…`), runtime (`abb8c280…`/`edc77168…`) —
plus 1 newOnly untracked helper `ui-notification-runtime.ts`
(`66feda92…`, `headSha256: null`). Paired3 OLD bundles:
enumerated 6 == covered 6, 5 loaded HEAD-overlaid, Tab
`notLoadedInBundle` NOT EXERCISED, helper
`newOnlyOldAbsentNotLoaded`, `pass=true`. NewOnly semantics remain
verified by pure tests (`classifyOverlayDelta` /
`overlayBundleVerify` in `scripts/heavy-session-failure-paths.test.mjs`);
dynamic enumeration needs no list update and the post-build metafile
check remains the arbiter of loaded-vs-absent. Formal paired3 results
are in the paired-set section above.

## Per-event recorder attribution (post-paired3, harness only)

The finalize-time reduction over the renderer's existing in-memory per-event
records now lives in one pure owner,
`scripts/e2e/heavy-session-recorder-model.mjs`
(`summarizeHeavySessionRecords`), imported by
`scripts/e2e/heavy-session-renderer.tsx`. No new sampler, no second record
state, no production change, no load/clock/budget change: the renderer still
stamps emitted (main `webContents.send`), handler entry/exit (now also
`handlerEndWallMs`/`handlerEndPerfMs` at handler exit), zustand store commit,
and the first rAF sample showing the predicate; the model only attributes
and structures those stamps at finalize.

Future result JSONs carry, under `renderer.stages`:

- `events[]` — one reviewable row per seq (ascending): `seq`, `kind`,
  `category` (`delta-text` / `task-snapshot` / `task-start` / `terminal` /
  `child-end`), `rowId`, `entityId`, the raw stage clocks
  (`emittedWallMs`, `handlerWallMs`, `handlerPerfMs`, `handlerEndWallMs`,
  `handlerEndPerfMs`, `handlerDurationMs`, `storeWallMs`, `storePerfMs`,
  `domWallMs`, `domPerfMs`), derived offset-corrected splits
  (`emittedToHandlerMs`, `handlerToStoreMs`, `emittedToStoreMs`,
  `storeToDomVisibleMs`, `emittedToDomVisibleMs`,
  `emittedToEffectiveDomVisibleMs`), and the DOM observation class:
  `direct` (itself observed), `superseded` (never observed; proven by the
  later same-entity observation named in `supersededBySeq` /
  `supersededDomWallMs`), `missing` (eligible, unobserved, unproven), or
  `not-eligible` (no DOM predicate). For `superseded` rows the effective
  latency is an **upper bound only** (`effectiveBasis:
  "superseded-upper-bound"`; aggregate field
  `emittedToSupersededUpperBoundMs`); it is never that seq's own observed
  latency. `storeToDomVisibleMs` (direct rows) separates store-commit ->
  first-showing-sample lag from handler/store cost, but the DOM stamp is
  itself rAF-sampled, so a large value still cannot by itself split
  "React had not committed the text" from "the sampler frame was starved" —
  join with the frame-gap/longtask aggregates before claiming either.
- `byKind` / `byCategory` — the existing stage summaries split per kind and
  per category (delta text stream, task snapshot, task start, terminal are
  separate; e.g. a delta-driven aggregate p95 is visible as such instead of
  being read as a card figure).
- `cardVisible` — retained name/fields for backward compatibility, aliased
  as `cardVisibleAggregate`. It pools delta + task-start + task-snapshot
  across **all** rows/entities: a mixed-kind aggregate over many cards,
  **not a per-card (per-row/per-entity) latency**. Quote per-card behaviour
  only from `events[]` filtered by `rowId`/`entityId`.
- `notes` — machine-carried statements of the aggregate/superseded/proxy
  semantics above.

Gates are unchanged: every existing aggregate field keeps its basis
(`emittedToDomVisibleMs` observed-only, `emittedToEffectiveDomVisibleMs`
observed + superseded bounds), missing coverage still makes the card gate
`inconclusive` (fail-closed, never relaxed), and DOM-visible remains an rAF
paint proxy — real paint is still **NOT MEASURED**. The new fields are
additive (`storeToDomVisibleMs`, `emittedToSupersededUpperBoundMs`,
`byCategory`, `events`, `notes`, handler-exit stamps).

Comparability discipline: the formal paired3 JSONs predate per-event output
(they carry aggregates only; e.g. NEW lifecycle `cardVisible` eligible 627 =
delta 487 + task-snapshot 140, effective p95 9,708ms delta-driven, 10
superseded with no by-seq proof in the artifact). Those files stay byte-
identical and must not be re-read through the new fields; their 10
superseded events cannot be retroactively attributed. Only future runs
produce `events[]`, and paired comparisons must use runs from the same
harness generation.

Still to verify (next runs, not this change): whether the lifecycle
store->DOM lag tracks rAF frame starvation (frame gaps/longtasks vs
per-event `storeToDomVisibleMs`/`domPerfMs`) or genuine late DOM commit;
per-entity supersession chains for the superseded minority; and any
snapshot-vs-delta split of the remaining card-DOM budget failure. Pure
model verification (no Electron):
`pnpm test:e2e:heavy-session:recorder-model` (7 tests: direct clock
attribution, superseded upper bound + proving seq, task-start/earlier-
observation missing cases, not-eligible terminal/child-end, aggregate vs
category split, input purity).

## Recorder-model validation run (quick, isolated Electron)

Tested source: HEAD `91b01285247d45c2437f49a9854c227d2cb5253e` (branch
`jorkey/integration`) plus the uncommitted performance tree; no build,
`apps/desktop/out` untouched. Base: same HEAD (dirty list in run JSON
`testedSource`). Env: darwin-arm64, Apple M1, 8 CPUs, 16GB, runner Node
`v24.12.0`, isolated Electron 43.6.0 temp profile in session scratch
(no user Desktop/host-core/provider).

Results (exit 0, once each, no retries):
- Model tests (recorder-model + product + model-cap): 37/37 pass (867ms),
  matching expected 7+20+10 in total.
- `e2e-heavy-session.mjs --check`: ok:true, producer probe delta x4, terminalSeq 5.
- `e2e-heavy-session-product.mjs --check`: PASS (all checks ok; no GO run).
- `e2e-heavy-session.mjs --mode quick --json <scratch>/recorder-validation/quick.json`:
  ok:true, budgetFail:false, failures []. Artifact+log at
  `$PI_SCRATCH_DIR/recorder-validation/quick.json`/`quick.log`; paired3 untouched.

Field verification (`renderer.stages`): events[] 201 rows, seq 1..201 unique
ascending, no dups. Recount delta-text 196/task-snapshot 2/child-end 2/terminal 1
matches `byCategory.count` exactly. Observations: direct 198, not-eligible 3
(child-end 71,184; terminal 201), superseded 0, missing 0 — `supersededBySeq`/
`supersededDomWallMs` present on all rows but all null; superseded/missing paths
proven only by model tests, not exercised here. All 198 direct rows have
emitted/handler/handlerEnd/store/dom clocks (0 nulls); calibration offset 0ms
(spread 5ms). Coverage complete: eligible 198 = observed 198, uncovered 0,
coverage 1. `cardVisibleAggregate` == legacy `cardVisible` (count 198, p95 44ms),
consistent with split (196+2 eligible; child-end/terminal not-eligible, DOM null).
Provisional budgets pass (effective): cardP95 44/250ms, terminalFinal 94/500ms,
drain 2/1000ms (quick does not assert). Own Electron+temp profile cleaned up.

Still unverified: superseded/missing in real Electron, standard/l3/soak tiers,
product Electron run, real paint. This validates observation structure only,
not a performance improvement.

## L3-lifecycle diagnostic sample (new recorder, single run)

Purpose: timeline evidence for the unexplained NEW lifecycle delta DOM
tail. This is a **new diagnostic sample with the per-event recorder**,
not a retroactive fill of old paired3 (different recorder generation)
and not evidence of a code performance gain. No OLD rerun, no soak.
Command (once, parameters/budgets/clocks unchanged):
`node scripts/e2e-heavy-session.mjs --mode l3-lifecycle --json
$PI_SCRATCH_DIR/recorder-validation/l3-lifecycle.json` — exit 0,
`ok:true`, but `budgetFail:true` (see below). Raw JSON/log/screenshot
preserved in scratch (`l3-lifecycle.json` 932KB, `l3-lifecycle.log`,
`heavy-session-l3-lifecycle-20260901-1797958085294.png`).

Provenance: HEAD `91b01285247d45c2437f49a9854c227d2cb5253e`, base same
HEAD, dirty tree as recorded in JSON; env darwin-arm64/Apple M1/16GB,
Node v24.12.0, isolated Electron 43.6.0. Fixture: label `L3-rows`,
20,001 rows (18,838 history), 166 dispatches, 12 cached tabs, 800 events
/10s, seed 20260901, mix 60/0/20/20. Source/out hashes identical
before vs after (out aggregate sha256 prefix `ca33d7cc...`, 248 files).

Coverage (`renderer.stages`): events 801, seq 1..801 unique ascending.
delta-text 487 all direct; task-snapshot 140 = 131 direct + 9 superseded
(every `supersededBySeq` is a later same-entity row whose domWallMs equals
`supersededDomWallMs`); missing 0; child-end 173 + terminal 1 not-eligible.
Eligible 627 = observed 618 + superseded-covered 9, uncovered 0, coverage 1.
`byCategory` recount matches; `cardVisibleAggregate` == `cardVisible`
(count 627, observed p95 6278ms, effective p95 6265ms). Budgets
(provisional): cardDomVisibleP95 **FAIL 6265/250ms**, terminalFinal
465/500ms pass, drain 186/1000ms pass. By category effective/observed
p95: delta-text 6371ms, task-snapshot 548ms.

Slowest delta (direct; clocks relative to min emittedWallMs, ms):
seq188 emit2343 hand2427 store2430 dom9216 e2h81 h2s3 s2dom6786 e2dom6870;
seq189 2356/2437/2437/9216 78/0/6779/6857; seq190 2367/2437/2437/9216
67/0/6779/6846; seq191 2379/2437/2437/9216 55/0/6779/6834; seq192
2391/2437/2437/9216 43/0/6779/6822. All five are tail-entity rows sharing
dom stamp 9216; their emitted->store spans are 43..84ms.
Slowest snapshot (direct): seq459 emit5734 hand6050 store6051 dom6359
e2h313 h2s1 s2dom308 e2dom622; seq542 6772/7148/7151/7362 373/3/211/587;
seq534 6662/6925/6925/7240 260/0/315/575; seq543 6787/7151/7155/7362
361/4/207/572; seq474 5935/6278/6284/6504 340/6/220/566 (seq473 is
superseded, effective upper bound 566ms via seq482). Calibration offset
3ms (spread 4ms). Raw epoch clocks are in the JSON events.

DOM same-stamp clustering (raw stamps only): 618 direct rows use just
71 distinct domWallMs values; 590 rows share a stamp with another row
(histogram of cluster sizes: 1x28, 2x27, 3x5, 4x6, 6x1, 7x1, 42x1,
109x1, 333x1). Largest cluster: domRel 9216, n=333, seq 188..720,
emitted 2343..8989, store 2430..9120, e2dom 224..6870 — this stamp is
before emitEnd (9987) and drainedAt (10176), so on raw timestamps it is
not a finalize-time batch. Next: domRel 2449 n=109 (seq 2..186) and
domRel 10092 n=42 (seq 722..787). Rows stamped after drainedAt: only 8
(10178: snapshot seq791,795; 10361: delta seq789,790,793,794,797,800).
No root cause is inferred from these stamps. Own Electron released
(no pi-heavy-session process/temp profile remains).

## Final candidate record (2026-12-22, validation subagent)

Base `91b01285247d45c2437f49a9854c227d2cb5253e`; env Node v24.12.0 /
pnpm 12.8.1 / Darwin arm64. Candidate production hashes (start=end):
`useTranscriptScroll.ts 0502e2bac2aafb2c4a9549cf7b3ce73ab1a3b2de319408eff2e488072d2673b2`
(whole-projection `useDeferredValue` removed), `subagent-ui-metrics.ts a6da4d09…`,
`SubagentTranscriptTab.tsx 92d38bb0…`, `subagent-history.ts fb6264dd…`,
`subagent-history-runtime.ts edc77168…`, `app-store.ts 7bda44de…`,
`ui-notification-runtime.ts 66feda92…`, `subagent-index.ts 57ae45a5…`.
Post-build artifacts: `out/main/index.js 62162747…`, `out/preload/index.cjs ec8f9dab…`,
`out/renderer/index.html d7199b28…`, host `target/debug/pi-desktop-host-core 3315d270…`
(`cargo build -p host-core --locked` evidence from the prior round; Rust unchanged).

Results (actually executed, logs in the validation scratch `final-scroll-*`):

- `pnpm build:js` — PASS (exit 0).
- `pnpm --filter @pi-desktop/desktop typecheck` — PASS (exit 0).
- `pnpm lint` — PASS (exit 0; biome checked 154 files, style tokens OK).
- `pnpm --filter @pi-desktop/desktop test` — 5478 tests, 5469 pass, 9 fail:
  exactly the previously attributed baseline 9 (split sidecar, token UA,
  plugin bar x3, empty-read, stopping-turn, minimap, OAuth catalog). No new
  failures; the new regression
  `a UI publish shows the new body and status in the same commit, with no deferred projection behind it`
  passes. Remaining baseline failures are unchanged by this candidate.
- `node scripts/e2e-transcript-render.mjs` — FAIL (exit 1) at the turn-process
  probe assertion `mode changes update mounted history`
  (`scripts/e2e/turn-process.tsx:401`): after `flushSync` sets
  `thinkingDisplayMode: "detailed"`, `.thinking` is not rendered in mounted
  history. This differs from the previously attributed Taskflow context-overflow
  baseline failure and is recorded unresolved (possible relation to the
  projection-publish change); no retry or assertion change was made.
- `pnpm test:e2e:transcript-event-workload` — PASS (exit 0): `ok:true`,
  11 scenarios, invariants all true, errors [].
- `node scripts/e2e-agent-organization-product.mjs` — PASS (exit 0):
  **19/19 cases** (real built Renderer+Preload+Main+NodeRuntime+Rust host,
  temporary HOME/profile/dataDir; readiness gate passed without FORCE).
  The earlier headless 82-check `e2e-subagents` suite is a protocol-level
  suite and is not Product E2E.

Not measured this round: heavy-session budgets (parent session runs that
separately after this validation releases exclusivity). No `verify:ui:*`,
no install, no commit/push.

## Final-candidate frontend pressure (n=1 per mode, new recorder)

Single serial run per mode, no retries/cherry-picking, no OLD rerun, no
soak: `node scripts/e2e-heavy-session.mjs --mode l3-text --json
$PI_SCRATCH_DIR/final-projection-perf/l3-text.json`, then `--mode
l3-lifecycle` (`.../l3-lifecycle.json`). Defaults unchanged (20,001 rows
/22MB fixture JSON, 166 dispatches, 12 tabs, 800 events/10s, seed
20260901, budgets/clocks unchanged). Both exit 0, `ok:true`.
Artifacts: JSON+log+screenshot per mode in that scratch dir
(`analysis.txt` + pre/post freeze snapshots alongside).

Identity: HEAD `91b01285247d45c2437f49a9854c227d2cb5253e`, base same HEAD;
hook `useTranscriptScroll.ts` sha256 `0502e2ba...`; renderer
`index.html` `d7199b28...`, entry `index-C22ZXrxC.js` `64a5486a...`,
run `bundleSha256` `20151cc5...`, out aggregate (248 files) `e9f2a317...`
(pre-fix candidate was `734a8a99...`/`ca33d7cc...`). Source/out hashes
identical before vs after both runs. Env: darwin-arm64/M1/16GB, Node
v24.12.0, isolated Electron 43.6.0. This is **not** the paired3 run:
paired3 OLD/NEW are aggregate-only references, and the pre-fix NEW
lifecycle (`recorder-validation/l3-lifecycle.json`) differs in source
(hook/bundle above). All comparisons n=1/arm. `cardVisibleAggregate`
is a mixed pool, not per-card; per-category values are given.

| L3-text (p95 unless noted) | paired3 OLD | paired3 NEW | candidate |
|---|---|---|---|
| emit->handler | 515 | 110 | 91 |
| emit->store | 539 | 161 | 110 |
| DOM obs/eff (max) | 4711/4711 | 1555/1555 | 175/175 (230) |
| frame gap p95/max | 193.4/436.5 | 54.5/254.6 | 46.1/120 |
| queue depth/age | 59/732 | 29/140 | 6/64 |
| terminal/drain | 309P/168P | 283P/60P | 203P/60P |

| L3-lifecycle (p95 unless noted) | paired3 OLD | paired3 NEW | pre-fix NEW | candidate |
|---|---|---|---|---|
| emit->handler | 38434 | 252 | 282 | 188 |
| emit->store | 38443 | 266 | 316 | 213 |
| DOM obs/eff (max) | 51010/51010 | 9731/9708 | 6278/6265 (6870) | 345/345 (398) |
| frame gap p95/max | 244.9/439.3 | 175/202.8 | 181.6/273.7 | 126.1/145.3 |
| queue depth/age | 650/39835 | 18/224 | 27/321 | 16/195 |
| terminal/drain | 41739F/41553F | 427P/137P | 465P/186P | 367P/174P |

Coverage/correctness (candidate): both modes received/handled 801/801,
seq unique, terminalHandled+drained true, tail hash==expectedHash,
snapshotChecks all ok (text 3, lifecycle 12), childChecks 6/6 and 173/173.
Text: eligible 794=observed 794, superseded 0, coverage 1; delta p95
175/max 230, snapshot p95 160. Lifecycle: eligible 627=observed 619+
superseded-covered 8, uncovered 0, coverage 1 (no INCONCLUSIVE);
superseded upper bound count 8, p95/max 331/331 (pre-fix 9, 566/566);
delta p95 350/max 398, snapshot p95 320/eff-max 333, store->DOM p95 148
(pre-fix delta store->DOM p95 6226). Budgets (provisional, unchanged):
text all PASS (card 175/250); lifecycle card **FAIL 345/250 retained**,
terminal/drain PASS.

Tail rows (raw, this run only): lifecycle delta direct max e2dom 398ms,
>1000ms count 0 (pre-fix: max 6870, >1000ms 360, >3000ms 191, >6000ms 45);
text delta max 230ms, >1000ms count 0. Slowest candidate lifecycle
delta: seq218/219 e2dom 398/386 (same dom stamp, cluster rel3111 n=14);
seq347 379. Same-stamp clusters shrank in this sample: lifecycle 105
distinct dom stamps, largest n=14 (pre-fix 71 stamps, largest n=333);
text 285 stamps, largest n=9. Whether the earlier 6-9s tail is
generally eliminated cannot be proven from n=1: **unknown** beyond
this run. Own Electron processes/temp profiles released after each run.

## Unified freeze record (2026-12-22, validation subagent)

Base `91b01285247d45c2437f49a9854c227d2cb5253e`; env Node v24.12.0 /
pnpm 12.8.1 / Darwin arm64. Production hashes start=end, incl.
`subagent-index-snapshot.ts 29618e9c…` (218 lines, new single owner),
`subagent-index.ts 3e02a237…`, `subagent-index-incremental.ts f8e39d7e…`,
`transcript-projection.ts 76a6f296…`, `useTranscriptScroll.ts 0502e2ba…`
(unchanged single-clock hook), `useSubagentDock.ts c592856a…`,
`SubagentTranscriptTab.tsx 83dff4b7…`, plus the prior frozen
`subagent-ui-metrics`/`subagent-history`/`-runtime`/`app-store`/
`ui-notification-runtime` hashes. Post-build artifacts frozen:
`out/main/index.js 62162747…`, `out/preload/index.cjs ec8f9dab…`,
`out/renderer/index.html a928d5a5…` (reflects new index/projection code),
host `3315d270…` (reused; Rust unchanged). Logs: validation scratch
`final-snapshot-*`.

- `pnpm build:js` — PASS (exit 0).
- `pnpm --filter @pi-desktop/desktop typecheck` — PASS (exit 0).
- `pnpm lint` — PASS (exit 0).
- `pnpm --filter @pi-desktop/desktop test` — 5489 tests, 5479 pass,
  10 fail: the attributed baseline 9 (split sidecar, token UA, plugin bar x3,
  empty-read, stopping-turn, minimap, OAuth catalog) plus one new unknown,
  `a remote MCP tool can run longer than the connection timeout`
  (`plugin-mcp.test.mjs:381`, `mcp initialize timed out after 20ms` at
  `plugin-mcp.ts:836` under full-suite load; not retried, not reclassified).
  The 11 new index/projection tests are inside the 5479 passes.
- `node scripts/e2e-transcript-render.mjs` — FAIL (exit 1) only at the known
  context-overflow baseline (`phase:"invalid"`, CONTEXT_TOO_LARGE,
  `context-overflow-recovery.cjs:123`, previously HEAD-overlay attributed);
  the earlier `mode changes update mounted history` failure no longer occurs.
- `pnpm test:e2e:transcript-event-workload` — PASS (exit 0): ok:true,
  11 scenarios, invariants all true.
- `node scripts/e2e-agent-organization-product.mjs` — PASS (exit 0):
  19/19 cases, readiness gate passed without FORCE, isolated temp HOME.

Not run: heavy perf / product-standard (parent runs separately after this
validation releases the Electron/build slot). No fresh failures were fixed
or reclassified in this round.

### plugin-mcp 20 ms timeout note (solo rerun, 2026-12-22)

`node --test test/plugin-mcp.test.mjs` (cwd `apps/desktop`, single run):
31/31 pass, incl. `a remote MCP tool can run longer than the connection
timeout` (93 ms). The full-run failure (`mcp initialize timed out after 20ms`,
`plugin-mcp.ts:836`) did not reproduce solo. `plugin-mcp.ts` and the test
file are sha256-identical to HEAD `91b01285`, and neither imports the
renderer canonical modules (transcript-projection / subagent index /
useTranscriptScroll). Recorded as: full-parallel timing risk not reproduced;
no new-source regression evidence. The 20 ms budget was not changed.

## Unified freeze, mechanical gates only (2026-12-22, intermediate)

Candidate adds `relevantRowsIncremental` derived view in the canonical
snapshot owner (`subagent-index-snapshot.ts 786a1ab5…`, 288 lines;
`subagent-index.ts 34004b99…`, `transcript-projection.ts 76a6f296…` unchanged
from the prior freeze, hook still `0502e2ba…`). Post-build artifacts:
main `62162747…`, preload `ec8f9dab…`, renderer index `2670b093…`,
host `3315d270…` (reused). Logs: validation scratch `final-index-*`.

- `pnpm build:js` PASS; desktop typecheck PASS; `pnpm lint` PASS.
- Desktop full test: 5492 tests, 5483 pass, 9 fail = attributed baseline 9
  only. The MCP 20 ms case passed inside the full run this time.
- `test:e2e:transcript-event-workload`: PASS (11 scenarios, invariants true).
- `e2e-agent-organization-product`: PASS 19/19.
- `node scripts/e2e-transcript-render.mjs`: the edit-probe failure
  `message edit did not open` was classified as a harness fixed-frame
  wait, not a product/index regression: scratch frame measurement showed
  the six edit opens publishing in 1-2 painted frames (first measured
  open needed 2, above the original 1-frame budget at the
  `editAndResend` site), varying run to run on identical code.
  `scripts/e2e/transcript-edit.tsx` now waits on the actual published
  editor/chip/prompt condition (`untilPublished`, one finite deadline)
  at every open/submit/cancel/preview/stage/resend step with all
  original assertions kept. Rerun reaches only the known
  context-overflow baseline scenario, before which every edit scenario
  passes; the script still exits 1 on that baseline alone.

Frontend l3-text/l3-lifecycle and product-standard measurements were NOT
RUN in this segment (parent resumes after the intermediate report).

## Final-index frontend pressure (n=1 per mode, frozen candidate)

Serial exclusive run, no retries/cherry-picking, no soak, not strictly
paired with prior generations (same seed, different recorder/source):
`node scripts/e2e-heavy-session.mjs --mode l3-text --json
$PI_SCRATCH_DIR/final-index-perf/l3-text.json`, then `--mode
l3-lifecycle` (`.../l3-lifecycle.json`). Canonical prior invocation
(no `--assert-budgets`); defaults unchanged (20,001 rows / 22MB fixture
JSON, 166 dispatches, 12 tabs, 800 events/10s, seed 20260901). Both
exit 0 with `ok:true` (correctness holds; measurement mode). Tested
source HEAD `91b01285247d45c2437f49a9854c227d2cb5253e`, base same HEAD;
production/out/host hashes identical pre/post (snapshot `786a1ab5…`,
projection `76a6f296…`, renderer `2670b093…`, host `3315d270…`); env
darwin-arm64/Apple M1/16GB, Node v24.12.0, Electron 43.6.0. Caveat:
frontend fixture root rows are ~95% plain vs real product seed ~92%
child rows; the index relevant-view result cannot claim all real child
history is N-independent — remaining tool/child rows stay conservatively
related.

### l3-text — provisional budgets PASS

- Input probes toSecondRaf: pre 17ms / mid 42.6ms / post 25.1ms.
- Frames: gap p95 41.1ms, max 115.3ms (346 frames). Against the 20ms
  initial frame target this is an actual exceedance, recorded as
  actual, not a pass.
- Delta (n=789): emitted→handler p95 84ms, handler p95 0.1ms,
  handler→store p95 28ms, store→DOM p95 66ms, emitted→DOM p95 161ms /
  max 210ms. Task-snapshot (n=5): handler p95 10.8ms, emitted→DOM p95
  166ms. Card-visible aggregate (n=794): emitted→DOM p95 163ms.
- Queue: maxDepthBySeq 4, maxOldestAge 48ms. Terminal final 206ms
  (budget 500 PASS), drain 69ms (budget 1000 PASS), cardDomVisibleP95
  163ms (budget 250 PASS). Coverage 794 eligible / 794 observed /
  0 uncovered. Received/handled 801/801, terminal handled, drained.
- Row counters: subagentTranscriptIndex 365 calls / 6,724,183 rows /
  154ms; getTranscriptProjection 624 / 12,482,116 / 203.9ms;
  collectDockSubagents 312 / 0 rows / 470.4ms. Snapshot checks 3/3,
  child checks 6/6.

### l3-lifecycle — card budget FAIL (correctness PASS)

- Input probes toSecondRaf: pre 15ms / mid 166.5ms / post 15.3ms.
- Frames: gap p50 92.3ms / p95 122.5ms / max 135.6ms (134 frames);
  103 longtasks >50ms, max 125ms. 20ms initial target exceeded (actual).
- Delta (n=487): emitted→handler p95 186ms, handler p95 0.1ms,
  handler→store p95 85ms, store→DOM p95 142ms, emitted→DOM p95
  345ms / max 423ms. Task-snapshot (n=140): handler p95 6.5ms,
  emitted→DOM p95 312ms. Child-end (n=173): handler p95 7.7ms.
  Card-visible aggregate p95 337ms / max 423ms.
- Queue: maxDepthBySeq 14, maxOldestAge 172ms. Terminal final 336ms
  (PASS), drain 151ms (PASS), cardDomVisibleP95 337ms > 250ms budget
  **FAIL** (`budgetFail:true`). Coverage 627 eligible / 619 observed /
  8 superseded-covered / 0 uncovered (coverage 1.0). Received/handled
  801/801, drained. Snapshot checks 12/12, child checks 173/173.
- Row counters: subagentTranscriptIndex 777 calls / 8,893,001 rows /
  1350.5ms; getTranscriptProjection 210 / 4,219,164 / 1158ms;
  collectDockSubagents 105 / 0 / 237ms.

### Conditional NEW lifecycle CPU profile (diagnostic only)

Because lifecycle exceeded the 250ms card budget, one additional
diagnostic lifecycle run was taken with
`HEAVY_SESSION_PROFILE_PATH=$PI_SCRATCH_DIR/final-index-perf/l3-lifecycle-profile.json`
(separate JSON `l3-lifecycle-profile-run.json`; diagnostic run itself
337→352ms class, not a formal timing, not cherry-picked). Renderer
self-time hotspots: anon `renderer.js` ~1218ms, GC ~620ms, `build`
~342ms, `commitHostUpdate` ~203ms, `buildTranscriptEntries` ~145ms;
main process essentially idle. This is localization evidence only; no source
change was made from it in this validation.

Not measured this round: Task-card latency and paint remain
NOT MEASURED (DOM-visible is a rAF text proxy). No 300MB/60min soak.

## P1 terminal-UI candidate mechanical/functional gate (2026-09, n=1)

Serial exclusive gate on the frozen candidate (metricsProvider reads
canonical `index(full messages).metricsByCallId` directly; metrics-values
pure structural sharing; TaskCard subscriptions/models moved outside,
inner view memoized). No source edits, no retries, no heavy timing in
this segment. Logs: `$PI_SCRATCH_DIR/final-ui-gate/` (exits.log,
build/typecheck/lint/fulltest/workload/org19/transcript-render logs,
hashes-pre/post).

- Tested source HEAD `91b01285247d45c2437f49a9854c227d2cb5253e`, base
  same HEAD, dirty tree 55 entries preserved. Env darwin-arm64, Node
  v24.12.0, pnpm 12.8.1.
- `pnpm build:js` completed (docs "build complete", artifacts fresh);
  new hashes: metrics-provider `4f1e5c9a…`, metrics `0c47cd19…`,
  metrics-values `3421008a…`, SubagentTaskCard `deeb4938…`, ToolRow
  `48fe1fa0…`; unchanged: snapshot `786a1ab5…`, projection
  `76a6f296…`, scroll hook `0502e2ba…`, index `34004b99…`.
  Products: main `62162747…`, preload `ec8f9dab…`, renderer
  `3a203b48…`, host `3315d270…`. Pre/post hash sets identical (21 files).
- Desktop typecheck exit 0; root `pnpm lint` exit 0.
- Desktop full test exit 1: 5493 tests, 5484 pass, exactly the 9 known
  baseline failures (split sidecar, token UA, plugin bar x3, empty-read,
  stopping-turn, minimap, OAuth catalog) — no new failures. The new
  metrics render-isolation test ran inside the full suite
  (`METRICS_ISOLATION_COUNTS … b:[1,1,1,2,3,3]`, green). MCP 20ms case
  passed within this full run as in the prior segment.
- `pnpm test:e2e:transcript-event-workload` exit 0 (11 scenarios,
  invariants true).
- `node scripts/e2e-agent-organization-product.mjs` exit 0, status
  PASS, 19/19 cases (full AppShell/Main/preload/NodeRuntime/RustHost
  product path; not the headless 82-item protocol suite). Provenance:
  head 91b01285…, base origin/main e98d83a0…, worktreeDiffSha256
  `40d852d6…`, main/renderer/host hashes as above.
- `node scripts/e2e-transcript-render.mjs` exit 1 at the known
  context-overflow baseline only (`runContextOverflowRecovery:123`,
  CONTEXT_TOO_LARGE 1077172 > 1000000) — same signature previously
  attributed to HEAD; edit/mode phases before it passed. No new
  failure point.

Performance re-measurement is deferred to the parent's next resumed
segment; nothing in this gate is a timing claim.

## Card-isolation candidate frontend pressure (n=1 per mode)

Serial exclusive, same seed/fixture parameters as prior generations
(20,001 rows / ~22MB / 166 dispatches / 12 tabs / 800 events / 10s,
~95% plain root rows fixture unchanged), canonical invocation without
`--assert-budgets`. Artifacts: `$PI_SCRATCH_DIR/final-card-isolation/`
(JSON/log/PNG per mode). Tested source HEAD `91b01285247d…`, base same
HEAD; 20-file source/out/host hash set identical pre/post (provider
`4f1e5c9a…`, values `3421008a…`, Card `deeb4938…`, renderer
`3a203b48…`, main `62162747…`, host `3315d270…`); env darwin-arm64 /
Apple M1 / Node v24.12.0 / Electron 43.6.0. Comparison vs prior
candidate (`final-index-perf`) is n=1 same-seed, NOT strictly paired:
a single better sample does not prove stability.

### l3-text — budgets PASS

- Probes pre/mid/post (single samples, not p95): 23.4 / 40.6 / 26.1ms.
- Frames: p95 43.6ms, max 112.7ms (358). 20ms initial target exceeded
  (actual, not claimed pass).
- Delta (n=789): emitted→handler p95 70ms, handler p95 0.1ms,
  handler→store 30ms, store→DOM 68ms, emitted→DOM p95 148/max 211ms.
  Task-snapshot (n=5): handler p95 9.7ms, emitted→DOM p95 124ms.
- Queue maxDepth 5 / oldestAge 63ms. Budgets: cardDomVisibleP95
  148/250 PASS, terminalFinal 188/500 PASS, drain 48/1000 PASS.
  Coverage 794/794 observed, 0 uncovered. 801/801 handled, drained.
- Counters: index 685 calls / 13,351,352 rows / 129.2ms; projection
  644 / 12,882,198 / 204.5ms; chainMetricsByIdentity 322 /
  6,441,099 / 28.2ms; collectDock 322 / 0 rows / 478.2ms.
  (Prior candidate card was 163ms.)

### l3-lifecycle — budgets PASS (card), frame/input actuals exceed 20ms/100ms targets

- Probes pre/mid/post: 24.3 / 105.6 / 11.8ms (single samples; mid
  exceeds 100ms — recorded actual).
- Frames: p50 52.6ms, p95 83.5ms, max 114.2ms (215 frames, 92
  longtasks >50ms). 20ms initial target exceeded (actual).
- Delta (n=487): emitted→handler p95 129ms, handler p95 0.1ms,
  handler→store 56ms, store→DOM 103ms, emitted→DOM p95 236/max
  278ms. Task-snapshot (n=140): handler p95 5.9ms, emitted→DOM p95
  226ms. Child-end (n=173): handler p95 7.6ms.
- Queue maxDepth 10 / oldestAge 120ms. Budgets: cardDomVisibleP95
  **233/250 PASS** (prior candidate 337 FAIL), terminalFinal 301/500
  PASS, drain 135/1000 PASS. Coverage 627 eligible / 622 observed /
  5 superseded / 0 uncovered. 801/801 handled, drained.
- Counters: index 964 calls / 13,727,756 rows / 1297.8ms; projection
  351 / 7,052,145 / 1539ms; chainMetrics 175 / 3,516,037 / 295.5ms;
  collectDock 176 / 0 / 360.2ms.

### Conditional lifecycle CPU profile (diagnostic only)

Triggered per contract because frame p95 (83.5ms) is still clearly
>20ms and mid input (105.6ms) >100ms, even though the configured
250ms card gate passed. One diagnostic lifecycle run with
`HEAVY_SESSION_PROFILE_PATH=$PI_SCRATCH_DIR/final-card-isolation/l3-lifecycle-profile.json`:
the profile file is complete (renderer+main, no errors) and is used
below, BUT that diagnostic run itself failed in the parent runner
(`JSON.parse` of the HEAVY_SESSION_RESULT line at
`e2e-heavy-session.mjs:1103`, SyntaxError at 589785) — recorded as a
diagnostic-run failure, not retried, and not mixed into formal
timings. Renderer self-time hotspots: anon `renderer.js` ~1321ms,
GC ~788ms, `build` ~272ms, `buildTranscriptEntries` ~159ms,
`indexProjection` ~142ms, `addUsage` ~136ms; main essentially idle.
Remaining root domain is renderer-side render/index work, consistent
with frame gaps persisting despite the card gate passing.

## Full-byte 300MB note

A one-attempt 300MB product capacity diagnostic (fixture actually
generated at 300,000,000 B JSON) was blocked at the Host
`session.import` 64MiB request-line limit during seeding — app
streaming performance NOT RUN at that tier. Details and preserved
failure artifacts: `docs/performance/heavy-session-product-validation.md`
"Full-byte 300MB capacity diagnostic". Frontend 256MiB fixture guard
unchanged; no soak performed.

## Full-byte 300MB update

The bounded-seeding 300MB product run passed preparation and
completed (native transcript 301,330,999 B verified, all correctness
gates pass, budgets pass at n=1 exposure-limited samples). Details:
`docs/performance/heavy-session-product-validation.md`
"Full-byte 300MB bounded seeding". Frontend guard/soak unchanged.

## 15min long run (`long-cache-growth-15m`): preserved result and measurement corrections

The 15-minute `long-cache-growth-15m` run exited with code **2**. Correctness passed; the card-visible p95 budget was substantively **failed** (290ms > 250ms). That result is preserved unchanged and is **not** retroactively regraded to PASS by any measurement-semantics change below. Raw long-run artifacts were not modified; the read-only analysis helper is quoted by path only: `$PI_SCRATCH_DIR/long-cache-growth-15m/analyze.py` (session scratch `~/.pi-desktop/scratch/cfb6ff91-1799-4c04-bb4f-ede5fb8c5bd5/long-cache-growth-15m/analyze.py`).

### What the old `terminalFinalMs` 5209ms actually measured (misnamed, corrected)

The old metric was `main finalAckWallMs − terminalEmittedWallMs` = 5209ms. It spans benchmark finalization, not terminal UI display: drain polling (drain settle itself was 162ms, a non-exempt store-settle cost), three rAF rounds, up to 5s of DOM catch-up (`querySelectorAll("*")` scrolled to bottom), supersession attribution, repeated full reductions, 86-segment hash/seq/snapshot/child checks, and the large final ack. The sub-interval drained→finalAck was 5045ms. The terminal event itself was consumed promptly: emitted→handler 127ms, handler duration 1.2ms. **The old 5209ms must not be read as "the user saw a 5.2s stall after the run ended," and it does not cover the exit-2 result.** Main-process JSON file serialization happens after the ack and was never part of this interval.

New semantics (harness only; wire, producer numbers, load, and threshold values unchanged):

- The old gated entry is renamed `finalizationRoundTripMs` (`finalAckWallMs − terminalEmittedWallMs`), reported as informational only (`gated: false`, `pass: null`). It is benchmark finalize cost, never terminal UI latency.
- The 500ms threshold value is unchanged and now gates a genuine terminal-UI measurement: `terminalUiMs` from validated `terminal-ui-evidence/v1` — the first React commit (harness Surface `useLayoutEffect` witness on the same running state passed to `ChatTranscript` as `isRunning`) where that state is false after the production handler consumed `agent_end`, ordered handler ≤ store ≤ commit on the renderer clock. Handler receipt alone, drain settle, and final-ack arrival are never substitutes. Missing/invalid evidence is `NOTMEASURED`/inconclusive and cannot PASS.
- Benchmark finalize cost is broken out separately via `finalizePhases` (`drainSettledWallMs`, `domCatchUpEndWallMs`, `reductionEndWallMs`, `checksEndWallMs`, `ackReadyWallMs`) plus main-side `finalizeSentWallMs`, using the existing single calibration/clock owner. No new timer framework or parallel attribution table was added.
- The terminal event has no message-body DOM predicate: it never enters the `cardVisible` denominator. Full final ack and full-record audit are retained; statistics were not reduced because the record set is large.
- For the old 15min run, terminal UI latency remains **NOT MEASURED**: no commit evidence was collected then, and finalize timing cannot proxy for it.

### Heap measurement honesty

In the 15min run all 872 heap samples were exactly 131,000,000 and `processMemory` was null. Chromium without precise memory info quantizes `performance.memory.usedJSHeapSize`, so old-run heap is **NOTMEASURED** — a constant series is never presented as a stable-heap curve. The harness main template now appends `enable-precise-memory-info` before app ready/renderer creation (no `expose-gc`, no forced GC, no production debugger). The recorder reports `NOTMEASURED` if samples are still constant/<2. At the time this was written effectiveness was not yet proven; the later owner-source 15-minute run produced 881 distinct, varying samples (`MEASURED`, see below), which does prove the switch works for that run. It does not retroactively repair the old run, whose heap stays `NOTMEASURED`.

### 15min run numbers (exact recount)

- Main message segments: 86 = 85 × 500 deltas / 64,000 B plus a final 395 deltas / 50,560 B; total 42,895 deltas / 5,490,560 B.
- Card-visible pool: 57,173 = direct 47,769 + superseded 236 + not-exposed 9,168; effective samples 48,005; missing 0. (An earlier report of 51,005 effective samples was an arithmetic error.) All-event direct is 47,940, which includes out-of-pool 86 message-end + 85 user-followup events.
- Cached-history initial values for this run were **NOT MEASURED**. Final per-scope counts ranged 1379–1513. A final `context` count of 3 must not be used to reverse-infer the `messages` starting point.
- UI frame p95 98.6ms against a 20ms target: **not met**. Main DOM p95 by 3-minute thirds: 244ms / 283ms / 336ms. Handler (child) p95 by thirds: 8.7ms / 15.4ms / 18.3ms.

### Cached-history baseline (new runs only)

New runs record, once at ready (after initialization completes, before the producer starts), the initial `messages`/`context` entry counts for each seeded cached scope (first `cachedTabs` fixture chains, read from the existing store entries): `cachedHistoryBaseline.perScope` plus `maxMessages`/`maxContext` scalars on the result. This pairs with the existing final `targetCacheGrowth` fields to bound growth from a measured starting point. No new cache, loop, or timer is introduced — one scalar read of existing entries. Old runs report null (NOT MEASURED); the field applies to new runs only.

### Scope caveats (unchanged)

The default preset (20k rows / ~22MB legacy fixture) is not a real ~92%-child session, and the fixed 10 targets are not 10 Runtimes. The long run was not rerun for these corrections.

## Owner-source 15-minute run (lineage-view candidate, legacy-churn producer)

This section finishes the owner 15-minute record honestly. It is a
**legacy-churn producer** result, not a measurement of the two changes
that landed after it: (a) the repaired producer delegation identity
(mint-once per segment, below) and (b) the append-index lineage view in
`apps/desktop/src/lib/session-transcript-updates.ts`. Neither (a) nor (b)
was in the executed bundle for this run, and this run must not be quoted
as Electron evidence for either. It remains the preserved exit-0
precedent for the same harness/load shape under the old wire identity.

Provenance (verified from the owner's own metadata in sibling scratch
`cfb6ff91-1799-4c04-bb4f-ede5fb8c5bd5/long-cache-growth-15m-owner/` —
`final-status.json`, `supervisor.status.json`, `resolved-config.json`,
`analysis-supplement.json`, `analysis.json`, `before-key-sha256.txt`,
`executed-artifacts/`; no secrets read):

- Command: `node scripts/e2e-heavy-session.mjs --mode l3-lifecycle
  --target-dispatches 10 --cached-tabs 12 --main-message-deltas 500
  --delta-bytes 128 --events 72000 --duration-ms 900000 --rate 80
  --drain-timeout-ms 300000 --assert-budgets --json <owner>/result.json`.
  Exit **0**, correctness `ok:true`, failures `[]`, duration 910,699ms
  (started `2026-12-23T00:31:42.559Z`). Slot released, temp dir removed.
- Handled/received **72,003 / 72,003** (72,000 producer events + rotation
  boundary/terminal accounting at seq 72,003), drained true. Child checks
  14,402/14,402; snapshot checks 10/10 scopes; main-message segments
  86/86 complete (85×500 deltas + final 395; segment hash match producer).
  Producer counts: delta 42,895, task-snapshot 14,278, child-end 14,402,
  message-end/turn-end 86 each, user-followup/turn-start/message-start
  85 each, terminal 1.
- Budgets (provisional, asserted): **card-DOM effective p95 241ms ≤ 250
  PASS** (eligible 57,173 = observed 47,800 + superseded-covered 205 +
  history-window-exempt 9,168, uncovered 0, coverage 1; observed-only
  p95 also 241ms) — this is the pooled `cardVisible` aggregate (delta +
  task-snapshot across entities), not a per-card latency. **Terminal-UI
  183ms ≤ 500 PASS** (`MEASURED`: emitted→handler 104ms,
  emitted→terminal-store 105ms, emitted→first idle React commit 183ms;
  handler/drain/final-ack never substituted). Drain 144ms ≤ 1000 PASS.
  `finalizationRoundTrip` 6,012ms is informational benchmark-finalize
  cost (`gated:false`), never a UI latency.
- Frame gap p95 **74.4ms** (p50 31.2ms, p99 95.2ms, max 250.2ms; 26,647
  frames) — the ~20ms initial frame target is **not met**; record the
  actual. Longtasks 3,360 (`>50ms` 3,222, max 237ms). Queue max depth 24,
  max oldest age 309ms (1,437 samples).
- DOM by thirds (`analysis.json` segments, effective p95): main-delta
  first/middle/last-third **233.9 / 246.0 / 204.0ms** — the last-third
  main-delta figure is 204ms. Handler p95 by third stays flat
  (child-end handler p95 4.7/4.9/6.2ms), i.e. no growing handler lag in
  this sample; that is a single-run observation, not a stability proof.
- Heap: `MEASURED` (precise-memory switch effective here): 881 samples,
  881 distinct values, 105,774,565–532,286,190 B (first 106,923,875 B,
  last 294,701,493 B). This proves the switch for this run only; the
  earlier exit-2 run's quantized heap stays `NOTMEASURED`.
- Cache growth (measured starting point, new in this generation):
  baseline per-scope messages/context 3/3 for all 12 cached scopes
  (`cachedHistoryBaseline`, read once at ready before the producer
  started); final targeted scopes 1,379–1,513 messages (context still 3),
  `cacheHitRatio` 1 over 28,680 touches to the 10-scope pool. The earlier
  run's "initial values NOT MEASURED" caveat does not apply here.
- Source provenance at execution (`before-key-sha256.txt`): runner
  `9bdf0acb…`, producer `58ea3996…` (**legacy per-snapshot churn
  identity**), config `59ffe855…`, recorder/renderer `1171befb…`,
  fixture `7fdf1441…` (note: the fixture file hash differs from the
  current worktree `49fe4437…` — see the identity-repair note below;
  row content is unchanged, the delta is additive chain metadata),
  `subagent-index.ts 34004b99…`, snapshot owner `786a1ab5…`, projection
  `76a6f296…`, metrics-provider `4f1e5c9a…`, history-runtime `99e63d73…`.
  `session-transcript-updates.ts` was **not** in that key set and its
  then-current bytes are not recorded there; the executed renderer
  bundle is the evidence: `bundleSha256` =
  `executed-artifacts/renderer.js` sha256 =
  `3a838f1733b9771372e5a899580d30d290519c89df0d8f26b8efc9cabdc1577d`
  (match true), executed main `51034b18…`, source manifest 370 files,
  HEAD/base `91b01285247d45c243f49a9854c227d2cb5253e`, freeze identical
  pre/post (`sourceFreezeIdentical:true`), raw result unmodified.
- Scope caveats (unchanged): L3-rows fixture (~22MB JSON, not the
  ~300MB exemplar), 10 fixed target scopes are not 10 Runtimes, legacy
  fixture scopes are not ended-normally product states, DOM-visible is
  an rAF proxy (paint NOT MEASURED). The sentence above ("the long run
  was not rerun for these corrections") is superseded for the
  terminal-UI/heap/baseline corrections by this owner run; it still
  holds for the identity/append-index changes below, which have not run.

### Stable delegation identity vs the legacy churn results

The producer's snapshot identity was repaired after the owner run to the
runtime mint-once contract (`scripts/e2e/heavy-session-producer.cjs:64-77`):
each live segment's `delegationId`/`startedAt` (and `resumedFrom` for a
continuation) is minted once — seeded from fixture segment metadata for
historical segments, minted at `task-start` for run-created segments —
and every repeated running snapshot on that call re-serializes the same
identity. The pre-fix producer minted `` `${root}-hs${seq}` `` on every
snapshot, so each snapshot looked like a brand-new segment to the
renderer index and forced a structural rebuild no real running delegate
produces. Consequences, stated plainly:

- Owner/legacy long-run and paired results under the churn identity are
  **not comparable** to post-repair runs as a like-for-like identity
  baseline: the repair removes renderer work the churn form artificially
  created. Post-repair numbers will differ for that reason alone; do not
  attribute the whole delta to any production change. Historical
  artifacts are preserved unchanged and are not rewritten or regraded.
- The frozen payload-stream SHA-256 oracle in
  `scripts/heavy-session-producer-model.test.mjs` was **rebased** at the
  repair (its comment records why; the superseded hashes are invalid and
  must never be restored to pass). The oracle now pins the repaired
  mint-once stream. Claims elsewhere in this document that the default
  stream is "byte-identical to legacy/the pre-rotation producer" describe
  the rotation opt-in's invariance under the *current* identity contract,
  not byte-identity to the pre-repair churn wire.
- Fixture impact is additive only: row content is unchanged; the fixture
  additionally exports per-chain `latestDelegation` / `latestStartedAt` /
  `latestResumedFrom` (`scripts/e2e/heavy-session-fixture.ts:46-51,192-195`)
  for the producer's historical segments. Current worktree hashes at
  preparation: producer `41e74498…` (owner run: `58ea3996…`), fixture
  `49fe4437…` (owner run: `7fdf1441…`), producer-model test `c96dd7c7…`.

### Remaining surrogate: `tool_end` snapshots vs real `message_end`

Identity is repaired; the wire **event type is still a surrogate**
(`heavy-session-producer.cjs:79-89`). A real running snapshot is emitted
as `message_end` carrying the settled Task row
(`progressSnapshotEvent` via `settledDelegationMessage`), while this
producer's `task-snapshot` kind remains a `tool_end`. The surrogate's
`details` identity fields match the runtime summary, but the event type
drives a different renderer path (`projectMessageEnd`/upsert and live
tool-start lifetime vs `completeLiveToolMessage`) and different
final-state expectations. Switching the producer to real `message_end`
snapshots is a separate bounded change, deliberately not folded into the
identity repair; no equivalence between the surrogate and the real
`message_end` path is claimed. Any post-repair timing therefore still
measures the surrogate path for snapshot events.

## Prepared short comparison: append-index delta only (NOT RUN)

Purpose: isolate the one production delta now pending measurement — the
append-index lineage view in
`apps/desktop/src/lib/session-transcript-updates.ts` (grow-only
`IdIndex`/`ToolIndex` per straight-line append lineage; bounded
`ReadonlyMap`/position-list views; forks on insert, replacement with a
changed `toolCallId`, duplicate/non-unique ids, or a branched/stale
prefix instead of mutating a published predecessor) — with **everything
else identical in both arms**: the repaired mint-once producer, the
current recorder/renderer/config/fixture, seed, mix, clocks, budgets,
and every other prior candidate production file. No HEAD-all mixing:
the before arm differs from the after arm in exactly that one file.

Status: this comparison has **not been executed** and is now
structurally **incompatible** as a production pair (narrowed
`ToolMessagePositions` API: the HEAD snapshot breaks the new
callers); see "Current-only short measurement" below. The latest
append-index and producer-identity changes have not been tested in
Electron by this preparation; no timing is claimed for them here. The
owner 15-minute run above predates both changes (legacy churn producer,
pre-lineage bundle `3a838f17…`) and is distinct from the earlier
one-attempt full-byte 300MB product short run (see
`heavy-session-product-validation.md`, "Full-byte 300MB bounded
seeding"): neither the 300MB product run nor the owner long run is
lineage evidence, and they must not be combined into a long-run proof
for the lineage.

### Runner capability check (source-verified, no launch)

The existing `--overlay-head` in `scripts/e2e-heavy-session.mjs`
does **not** isolate this delta: it dynamically enumerates *every*
modified production-source file against HEAD and overlays all of them
from `git show HEAD:<path>`. Used as-is, the "before" arm would revert
all prior candidate production files, not just
`session-transcript-updates.ts` — mixing scopes the brief forbids. Its
machinery (esbuild `onLoad` overlay plugin, `sourceOverlay` recording,
manifest hash correction, post-build `overlayBundleCheck`) is exactly
the seam reused by the now-implemented single-file mode
`--overlay-head-file <path>` (runner-only; `--check`-verified, not
Electron-measured — see below).

Bounded runner support (**implemented**, runner only; no
producer/recorder/production edit by that unit): an explicit
single-file overlay mode `--overlay-head-file <path>` (exactly one
workspace-relative production-source path under `apps/desktop/src/` or
`packages/<pkg>/src/`, `.ts`/`.tsx` runtime only; a repeated flag, a
missing value, `--overlay-head` together with it, traversal/absolute/
external paths, docs/test/script paths, and secret-shaped names all
fail closed before any window) that:

1. Takes the HEAD bytes for that one path via `git show HEAD:<path>`
   through the existing `oldHeadOverlayPlugin`/`sourceOverlay` record,
   with `mode:"old-head-single-file"`, `head:<sha>`, and
   `files:[{path, sha256, bytes, source:"git show HEAD:<path>"}]`.
2. Fails closed if the path is not a tracked HEAD production source,
   if the worktree file is byte-identical to HEAD (no delta to
   isolate), or if the post-build `overlayBundleCheck` shows the
   selected path was not consumed (`selectedConsumed:false` ⇒ the
   `overlay-verify` stage fails; a silently-equal before/after pair
   is never accepted) — the record carries
   `coverage.fullDeltaPaths`/`otherModifiedPaths` (the enumerated
   full delta minus the selection) as exclusions that are the
   identical current worktree in both arms, proven by
   `sourceManifest` comparison, never silently contained.
3. Keeps the after arm flag-free (current worktree bundle) and records
   `bundleSha256` + corrected `sourceManifest` in both arms as today.

Implementation record: the flag is implemented in
`scripts/e2e-heavy-session.mjs` (`validateSingleFileOverlayPath` /
`parseOverlaySelection` / the single-file branch of
`buildOldHeadOverlay` / `selectedConsumed` in `overlayBundleVerify`),
reusing the existing esbuild overlay plugin and manifest correction —
no second execution path, and `--overlay-head` behavior is preserved.
Focused tests `scripts/heavy-session-single-file-overlay.test.mjs`
(parser, path validation, consumed/unconsumed bundle verification, and
real-CLI `--check` records for the selected path plus fail-closed
conflict/traversal/repeat cases) pass 5/5, with the pre-existing
overlay classification regression in
`scripts/heavy-session-failure-paths.test.mjs` still green; `--check`
needs no Electron launch or build. Runner sha256 at readiness:
`0417f6679e6f53420e384954cddafe6845ddd4a7ae689714ba23582fe7606837`
(re-hash at freeze). This is readiness of the prepared command only:
the comparison itself remains **NOT RUN**, and measurement waits for
the production freeze.

### Exact arms, hashes, and serialized execution plan (after freeze)

Before source (single-file delta): `git show
HEAD:apps/desktop/src/lib/session-transcript-updates.ts` — HEAD
`91b01285247d45c2437f49a9854c227d2cb5253e`, sha256
`c525338557f8cb858c026d7fee9a41fb3e04ba0dd6095069288396a3a1b402fe`,
11,680 B (303 lines; this file was clean at HEAD before the lineage
unit, so HEAD bytes are the true pre-lineage production source).
After source (current worktree):
`apps/desktop/src/lib/session-transcript-updates.ts` sha256
`ca3f85fbd0f9d03cbe6c8ab106706ee58c728ff64ad05590894575a7bff075c4`
(21,253 B, 551 lines) at preparation; the worktree file changed again
during subsequent narrowing (not by the runner unit), so the freeze
re-hash below governs — **re-hash at freeze**; any drift invalidates
the prepared hashes and the plan must be re-recorded.
Identical in both arms (current worktree, re-hash at freeze): producer
`41e74498…`, runner `0417f667…` (including the single-file-overlay
delta; re-hash at freeze), config `59ffe855…`, renderer `1171befb…`,
recorder-model `2ba92199…`, fixture `49fe4437…`, and every other prior
candidate production file (subagent-index/snapshot/projection/history/
runtime/metrics/app-store/Tab/hook set) — proven by diffing the two
`sourceManifest` objects: exactly one path may differ
(`session-transcript-updates.ts`, HEAD hash before vs worktree hash
after). If any second path differs, the pair is invalid, not "close".

Serialized short runs (existing runner, no new framework; one Electron
slot, no retries, no cherry-picking; `--assert-budgets` off so exit 0 is
correctness-only and budget failures are preserved as data; same seed/
mix/clocks in both arms; order fixed before-arm then after-arm):

```bash
# Arm BEFORE (HEAD single-file overlay; implemented, --check-verified, not yet Electron-measured)
node scripts/e2e-heavy-session.mjs --mode l3-lifecycle \
  --overlay-head-file apps/desktop/src/lib/session-transcript-updates.ts \
  --events 800 --duration-ms 10000 --rate 80 \
  --json $PI_SCRATCH_DIR/append-index-compare/before-l3-lifecycle.json

# Arm AFTER (current worktree, no overlay flag)
node scripts/e2e-heavy-session.mjs --mode l3-lifecycle \
  --events 800 --duration-ms 10000 --rate 80 \
  --json $PI_SCRATCH_DIR/append-index-compare/after-l3-lifecycle.json
```

Pre-conditions at freeze: (1) `--check` passes for both flag forms with
the overlay record present/absent as appropriate; (2) producer-model +
recorder-model pure tests pass on the frozen tree (the re-based oracle);
(3) source/out hash snapshot taken before the pair and verified
identical after except the recorded overlay; (4) no other Electron/
heavy workload running (serial slot). Acceptance reading: correctness
must hold in both arms (handled==received, drained, store checks,
coverage complete); compare per-category emitted→handler/handler/
handler→store/store→DOM and queue/frame/longtask aggregates from
`stages.events`/`byCategory` on the common observed basis — single-run
pairs are directional, not a stability or release verdict, and a
second serial pair is required before quoting a delta as established.
DOM-visible remains an rAF proxy; the `tool_end` surrogate caveat above
applies to both arms equally. Long (15-minute) and product-path reruns
under the repaired identity + lineage are separate follow-ups, not
implied by this short pair.

### Current-only short measurement (corrected workload, 2026-09-27)

The prepared pair above is **NOT RUN and now structurally incompatible**:
the narrowed `ToolMessagePositions` API makes the HEAD snapshot of
`session-transcript-updates.ts` incompatible with the new callers, so
the single-file overlay cannot serve as a valid production "before"
arm without reverting those callers (scope mixing the plan forbids).
Do not present `--overlay-head-file` as an established comparison
command. At operator direction a **current-only** short measurement
was executed instead (judgment call, not a before/after verdict):
corrected mint-once producer, both L3 modes at 800 events / 10,000 ms /
80/s, seed 20260901, 20,001 estimated rows (18,838 history rows,
166 dispatches, 12 cached tabs, 22,170,721 fixture JSON bytes),
`--assert-budgets` on (provisional budgets unchanged: card p95
250 ms, terminal-UI 500 ms, drain 1000 ms), serialized, one attempt
each, no rerun.

Provenance (before/after snapshots identical; no drift during runs):
HEAD `91b01285247d45c2437f49a9854c227d2cb5253e` (base origin/main
`e98d83a…` per operator; 116 dirty entries, branch
`jorkey/integration`), runner `0417f667…`, config `59ffe855…`,
producer `41e74498…`, fixture `49fe4437…`, renderer `1171befb…`,
recorder `2ba92199…`, built CSS
`apps/desktop/out/renderer/assets/index-CONzOuzE.css` `7bd7fb3e…`
(newer than every `apps/desktop/src`/`packages/*/src` mtime, so no
source→artifact staleness), `session-transcript-updates.ts`
`e57d578f…` (20,230 B) in both manifests, bundle sha256
`d9d8c92a…` identical in both runs, Electron 43.6.0 / Chrome 150,
macOS arm64 (Apple M1), isolated temp profile, no user app/provider.
Artifacts: session-scratch `current-arm-20260927/` (run logs, exit
records, before/after snapshots, both JSONs, screenshots).

Results (both exit 0, correctness ok, budgets pass, handled
801/801 incl. terminal, drained):

| arm | card p95 (eff./obs.) | terminal-UI | drain | frames p95 | longtasks | heap first→max→last |
|---|---|---|---|---|---|---|
| l3-text | 159 / 159 ms (794 eligible, coverage 1.0) | 145 ms (MEASURED) | 67 ms | 45.2 ms (330 frames) | 7 (max 126 ms) | 132.4 → 278.4 → 131.3 MB |
| l3-lifecycle | 182 / 182 ms (627 eligible, 625 obs + 2 superseded-covered, coverage 1.0) | 107 ms (MEASURED) | 9 ms | 60.3 ms (273 frames) | 44 (max 140 ms) | 100.7 → 358.0 → 104.9 MB |

Per-kind stage splits (ms, p50/p95): l3-text emitted→handler — delta
48/73, task-snapshot 35/60, child-end 46/62; handler→store — delta
19/30 (frame-batcher coalescing), snapshot/child-end 1/1;
store→DOM(rAF proxy) — delta 50/70, snapshot 46/55, child-end not
applicable (0 eligible). l3-lifecycle emitted→handler — delta 58/101,
task-snapshot 58/100, child-end 57/97; handler→store — delta 2/40,
snapshot/child-end 0/1; store→DOM — delta 55/78, snapshot 53/78
(138/140 observed + 2 superseded upper bounds), child-end n/a.
Queue: max depth 5 (text) / 8 (lifecycle), max oldest age 65 / 91 ms.
Input probes to-second-rAF: pre/mid/post 24.0/49.3/19.8 ms (text),
16.8/51.2/13.0 ms (lifecycle) — mid-run probe is the only elevated
one in both. Send spans 10,003 / 10,011 ms (independent main-process
`Date.now()`); calibration offset 1 ms, spread 2–3 ms.
Source operation counters present: `getTranscriptProjection`
592 calls/11.84M rows/151.6 ms (text) and 443/8.90M/1425.8 ms
(lifecycle); `subagentTranscriptIndex` 633/12.09M/110 ms and
1086/9.30M/707.2 ms; `collectDockSubagents` 501.6 / 494.9 ms total.
These counter totals are cumulative self-time over the run, not
per-event latencies.

Scope/caveats: component path only (producer→Electron IPC→real
store+renderer; no Runtime→Host, no full-product 300MB scenario);
DOM-visible is an rAF proxy, not paint proof; the `tool_end`
surrogate caveat applies (child-end/tool positions are not
DOM-eligible here); superseded observations are conservative upper
bounds; single attempt per arm — directional only, not a stability
verdict. Comparability: comparable to prior corrected-producer
short runs on the same bases; **not comparable** to the legacy-churn
owner 15-minute run (different producer identity, duration, and
bundle) nor to the 300MB product run (different scenario): neither
may be combined with this measurement into a long-run or
before/after claim for the lineage delta.

## Final candidate short measurement (perf3, 2026-12-23)

Final frozen candidate, same corrected workload as perf2, serialized
once each with `--assert-budgets`, 800 events / 10,000 ms / 80 per
second, seed 20260901: L3-rows each arm (~22 MB fixture JSON, 20,001
rows, 166 dispatches, 12 cached tabs), n=1 per arm. The six harness
hashes are identical in both arms — runner `0417f667…`, config
`59ffe855…`, producer `41e74498…`, fixture `49fe4437…`, renderer
`1171befb…`, recorder `2ba92199…` — and the candidate delta against
perf2 is only the snapshot-collections helper
(`5a2992cb…` → `308f8e25…`, 17,403 B) and the projection
(`f99749bf…` → `dcd74fbc…`, 40,929 B); scroll hook (`ab953e51…`) and
`session-transcript-updates.ts` (`e57d578f…`) are unchanged. This is
the successor of the "Current-only short measurement" above (card
159/182 ms on the pre-snapshot-collections candidate), not a rerun of
it.

Provenance: HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a` (parallel
handoff commit preserved), dirty tree; built CSS
`index-Cwm4UOwp.css` `b9453216…` (11:56 build, newer than the newest
source, so no rebuild was needed); both arms carry the identical
372-file source manifest (bundle `6ae21dcd…`); source/input snapshots
identical before and after both runs (`SNAPSHOT_IDENTICAL`). The
earlier "runtime `e305c410…` not found" note was a wrong-path search:
`e305c410700b…` (412,714 B) is the sha256 of
`packages/agent-runtime/src/runtime.ts`. That file is not loaded by
this renderer slice and is absent from the 372-file manifest, so it
neither gates nor is proven by this measurement. Artifacts:
`$PI_SCRATCH_DIR/perf3-20260927/` (`perf3-l3-text.json`,
`perf3-l3-lifecycle.json`, logs, exit records, before/after snapshots,
`comparison.txt`) and `$PI_SCRATCH_DIR/perf2-20260927/` for the prior
arm. Temp profiles were removed after each run; no runner processes
remain.

perf2 (prior candidate; bundle `804a39ea…`, HEAD `91b01285…`, CSS
`index-BWBD1kqH.css` `819dd8c1…`), preserved complete including its
failure: l3-text exit 0, card p95 246 ms PASS. l3-lifecycle **exit 2,
budgetFail true**: card p95 **555 ms FAIL** (>250 ms), frames p95
199.8 ms, terminal-UI 458 ms PASS, drain 263 ms PASS; correctness ok,
coverage 1.0 (613 observed + 14 superseded-covered of 627 eligible).

perf3 results (both exit 0, `budgetFail: false`, correctness ok,
handled 801/801, drained, errors 0):

| arm | card p95 (eff./obs.) | terminal-UI | drain | frames p95 | coverage |
|---|---|---|---|---|---|
| l3-text | 178 / 178 ms PASS (≤250) | 122 ms PASS | 23 ms PASS | 48.5 ms | 794 eligible, 794 observed, 0 uncovered, 1.0 |
| l3-lifecycle | 172 / 171 ms PASS (≤250) | 192 ms PASS | 110 ms PASS | 56.7 ms | 627 eligible, 625 observed + 2 superseded-covered, 0 uncovered, 1.0 |

Gates perf3: main 1/1 both arms; snapshots 3/3 (text), 12/12
(lifecycle); child checks 6/6 (text), 173/173 (lifecycle); tail hash
exact both arms; tail DOM mounted + token present both arms.
`pendingDomDiagnostics`: text 0; lifecycle 2 (superseded-covered rows
present at finalize). Frames still exceed the proposed 20 ms steady
frame budget in both arms (48.5/56.7 ms p95) — recorded as actual
exceedance, not a pass. Per-kind perf3 spot values, eventual-to-DOM
p50/p95: lifecycle delta 110/176 ms (487/487), task-snapshot 94/150 ms
(138/140 observed + 2 superseded upper bounds); text delta 117/178 ms
(789/789), task-snapshot 85/115 ms (5/5). Child-end has no DOM metric
(`tool_end` surrogate, see above); superseded values are upper bounds,
never observed latencies.

Operation counters (input lengths passed in, **not** rows visited —
never quote as rows-visited proof): `getTranscriptProjection`
lifecycle 132 calls / 2,651,306 input rows / 7,602.6 ms (perf2) →
502 / 10,087,475 / 184.5 ms (perf3); text 540 / 10,801,836 / 1,108 ms →
578 / 11,561,930 / 154.5 ms. `subagentTranscriptIndex` lifecycle
625 calls / 274 ms → 1,169 / 726.8 ms; text 581 / 109.5 ms →
619 / 98.5 ms.

Comparison discipline: same runner/producer/fixture/measurement
hashes make perf2→perf3 directionally comparable, but n=1 per arm is
**not statistical proof** and gives no statistical assurance; a
second paired run is required before quoting any delta as established.
Scope is the component slice only (producer→renderer): L3-rows at
~22 MB, not the full-byte ~300 MB tier, no long soak, and no
full Runtime→Host claim. DOM-visible remains an rAF proxy, not paint.

Authoritative validation for this freeze (`validation-v3-115534`
under `$PI_SCRATCH_DIR`; supersedes the 5,507-test summary recorded
earlier in this document for the previous candidate — do not
propagate it): full desktop suite 5,532 tests / 5,522 pass / 10 fail
= 1 production-scanner test that passes isolated (`scanner-rerun.log`;
flaky under full-suite parallelism) + 2 statically matching a HEAD
baseline + 7 baseline candidates not proven against this candidate.
Targeted 181/181 pass; `pnpm build:js`, desktop typecheck, and
`pnpm lint` pass; transcript-event workload 11 scenarios ok;
agent-organization product E2E PASS (19 scenarios); heavy-session
failure-paths 15/15, recorder-model 11/11, heavy-session models 35/35,
product model 54/54.

---

## Cross-reference: working-set scalars now directly observed

The earlier P3 gate condition "(a) loaded rows/bytes directly observable on
the live phase" is now partially met by the gated scalar endpoint
(`renderer-working-set/v1`, opt-in `--working-set-probe`): loaded rows are
directly observed (~1.4k active rows windowed against a 20,001-row disk
corpus in the 120 s diagnostic run), while total bytes remain NOT MEASURED.
See `heavy-session-product-validation.md` ("Serial real-product diagnostic
pass") for the contract, Stage A/B results, and identities, and
`heavy-session-remediation.md` for the bounded P3 fork proposal. The
byte-pair caveat recorded above is unchanged: disk bytes are not the loaded
hot set.

---

## Closeout correction (working-set observability)

Final review correction: loaded rows are now directly observed via the
gated scalar endpoint (Stage B: activeMessages 1,296→1,412 over a short
one-turn run; projection entries 10→12; subagent rows 1,307→185; alias
rows active=retained=cache=snapshotPositions must not be summed), but
total bytes remain NOT MEASURED and the count growth is not eviction
proof. `sustainedCoverage: "complete"` denotes host-poll/duration
completeness only, not working-set sample completeness. Receipt→DOM card
latency is an upper bound only (exact gate NOT EVALUABLE, fail-closed).
P3 remains unproved pending real loaded-live growth and a late-tab-open
click acknowledgement. Details and corrected interpretations:
`heavy-session-product-validation.md` ("Final closeout correction"),
`heavy-session-remediation.md` ("Closeout correction").

---

## Cross-reference: finalHeavy4-equivalent frontend receipts (2026-12-23/24)

Short pointer only; the authoritative record is
`heavy-session-product-validation.md` ("Current candidate receipts:
finalHeavy2, finalHeavy4, scaling matrix, cap300") and the matching
addendum in `heavy-session-remediation.md`.

- Candidate diff `d6585f0e14f96ada6454c89b59664161b1abd6d272c33b61ad818555020deda1`
  on HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a`: finalHeavy4 gates
  (`build:js` / typecheck / lint) PASS; focused edit/image 112/112,
  helpers 87/87, receipt 24/24, rendered scroll-race/touch-chain PASS,
  agent-organization rendered 19/19 PASS. Transcript E2E remains red
  (exit 1) at the known stale overflow baseline (ADR 0355); real-bridge
  stop intercept indeterminate; exact task-card latency inconclusive
  (upper bound only).
- Scaling (`heavy-scaling-20261223234828`): effective card p95 flat across
  2,163 / 5,163 / 17,163 rows (139/141/147 ms text; 129/124/139 ms
  lifecycle; n=1 per arm). Frontend slice only — the O(N) source-array and
  O(N/64) block copies remain in source.
- cap300 (`cap300-20261224004601`): STRICT 300 MB / 15 min PASS on the
  frozen finalHeavy4 source; sustained 1,003,554 ms, budgets 54/250,
  425/500, 32/100 ms; working set 1,296→2,060 active rows vs 20,001 disk
  rows (300 MB is native disk bytes, not renderer residency; working-set
  bytes NOT MEASURED).
- Fixes evidenced: runtime receipt race (24/24), bounded edit read
  uncapped around one target with no live mutation, image preview
  mount-clear, helper project-menu/toast (fixed repro `ok: true`, 6
  iterations).
- Unchanged: persistence latency NOT MEASURED; flat quantized heap is not
  leak proof; uniform seed max 37/parent vs original max 939 records
  across the chain (not 939-deep nesting). Prior failures above stand;
  nothing here marks the task ready to ship.

---

## Cross-reference: skew contrast accounting (2026-12-24)

Pointer only; authoritative record:
`heavy-session-product-validation.md` ("Skew contrast: uniform vs
skewed-chain seed"), matching addendum in
`heavy-session-remediation.md`. Evidence:
`$PI_SCRATCH_DIR/skewContrast-20261224011907/{uniform,skewed}/result.json`
(diff `32fb694e…` — four harness files only; product binaries identical
to cap300).

- Same 20,001 rows / 300 MB both arms; skewed last chain 939 child rows
  (3 × 313) vs uniform max 111 (3 × 37) — records across a chain, not
  nesting depth. Default `--seed-history-shape uniform` keeps the seed
  byte-golden (119 harness tests PASS).
- First-probe activeMessages 1,296 vs 2,089 account exactly: Host MAIN
  100 counted top-level + 1,196 / 1,989 physical child-span expansion
  (delta 793 at load). The earlier "absent load" inference is retracted:
  `crates/host-core/src/transcripts/scope.rs:297-316` and
  `crates/host-core/src/sessions.rs:2608-2630` widen MAIN returns
  deliberately with no physical cap; `preserveFullChildRows` swaps
  same-id payloads only and `projectChildPayloads` redacts retained rows
  only — neither changes the count.
- Both arms 12/12 historical tabs opened (5,074 vs 5,484 ms; last open
  276 vs 339 ms; maxLoaded 37 vs 314, maxMounted 35 vs 34); correctness
  and coverage PASS; display 58 vs 71 ms; input 29 vs 27 ms. Tab switch
  456 PASS vs 507 FAIL (500 budget, 14 samples, 7 ms margin — cannot
  locate the event; 915 MiB disk during the skewed run is context only,
  no causal claim). Card exact inconclusive; frame max 2.4 s / 2.65 s
  unexplained. Skewed profile preserved at
  `tmp/pi-heavy-product-e2e-BhKuUW`.
- ADR 0357 (bounded MAIN display reads) is accepted and implemented in
  the candidate (`projectChildFacts` / `childRunFacts`, display-only
  fencing) — see `heavy-session-remediation.md` consolidated facts;
  shipping acceptance is still open. Prior failures stand; not ready
  to ship.
