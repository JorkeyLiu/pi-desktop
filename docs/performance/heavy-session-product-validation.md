# Heavy-session product-path validation

Full-stack sibling of the heavy-session benchmark (`scripts/e2e-heavy-session.mjs`,
which drives an isolated renderer page). This suite instead runs the load through
the real built AppShell: loopback model fixture → Node agent runtime → Electron
main → preload → renderer store/DOM, with the Rust host/SQLite persisting a seeded
heavy history. It exists to validate the user-visible path (open a ~20k-row session,
run real concurrent subagents, watch a streaming worker tab) rather than the
producer pipeline in isolation.

Files:

- `scripts/e2e-heavy-session-product.mjs` — runner (see below for gates).
- `scripts/e2e/heavy-session-product-config.mjs` — `smoke`/`standard` presets.
- `scripts/e2e/heavy-session-product-model.mjs` — loopback SSE model fixture + script simulation.
- `scripts/e2e/heavy-session-product-seed.mjs` — independent deterministic
  fitted seed (see "Seed model" below). It deliberately does not reuse
  `heavy-session-fixture.ts`; that fixture remains the frontend benchmark's
  paired load shape only.
- `scripts/e2e/heavy-session-product-recorder.mjs` — preload-receipt/DOM recorder + pure latency/budget analysis.
- `scripts/e2e/heavy-session-product.test.mjs` — deterministic unit/HTTP self-test (no Electron).

## Running

```bash
pnpm test:e2e:heavy-session-product:check   # free preflight (--check): simulation + tiny seed + recorder/budget seams + provenance; never launches Electron
pnpm test:e2e:heavy-session-product:test    # node --test unit/HTTP self-test
node scripts/e2e-heavy-session-product.mjs --mode smoke --go          # small full-stack run
node scripts/e2e-heavy-session-product.mjs --mode standard --go       # 20,001 rows / 166 dispatches / 12 workers
```

A full run requires `--go`; without it the runner prints `NOT RUN` and exits 2.
Optional: `--assert-budgets`, `--json <path>`, `--artifacts <dir>`, `--keep`
(preserve the temp profile; a failed run also preserves it), plus
per-dimension overrides (`--seed-rows`, `--seed-target-bytes`, `--dispatches`,
`--cached-tabs`, `--workers`, `--rounds`, `--chunks-per-round`,
`--chunk-interval-ms`, `--seed`, `--timeout-ms`). `--history-rows` is kept as
a legacy alias for `--seed-rows` (total seed rows); `--body-bytes` is retired.

Exit codes: `0` pass (or measurement-only when budgets are not asserted),
`1` correctness failure, `2` NOT RUN without `--go`, or budget failure under
`--assert-budgets` (inconclusive gates fail closed there, exactly like over-budget).

Presets: `smoke` = 401 seed rows / 4 dispatches / 2 cached tabs / 2 workers /
2 rounds at 440,000 B JSON (never labelled L3). `standard` = 20,001 rows /
166 dispatches at 22,000,000 B JSON measured per-row (the L3-rows tier,
explicitly not the ~300 MB tier — `labelForMeasuredFixture` returns
`L3-rows`), 12 cached tabs, 12 active workers × 3 rounds, 350 ms chunk
pacing (≈7.4 s per worker, workers in parallel). The provider write rate is
*measured* from the fixture's recorded wall-clock span — it is not asserted
as a fixed number.

## Seed model (fitted aggregate, synthetic content only)

The product seed (`heavy-session-product-seed.mjs`) is fitted to the observed
real heavy-session aggregate (~19,836 rows: 1,638 main / 18,198 sub, 166
dispatches, ~82% of bytes in sub messages, ~87% in tool results). Measured
on the standard tier it produces: 20,001 rows (1,600 main = 8.0% / 18,401 sub
= 92.0%), 22,000,000 B per-row JSON (main 3,761,451 B / sub 18,238,549 B =
82.9% sub bytes), 9,603 tool rows carrying 18,001,381 B = 81.8% of bytes
(7,545 large + 1,394 small sub tool results, 498 Task + 166 TaskWait),
roles user 109 / assistant 10,289 / tool 9,603. Smoke is the same model
scaled (401 rows: 33 main / 368 sub, 440,000 B, sub bytes 81.1%, tool bytes
82.2%).

Relationships are the persisted contract, asserted by
`validateSeedRelationships`: a main assistant carrier row immediately before
each main Task/TaskWait tool row; subagent assistant->tool pairs whose
`parentToolCallId` names the segment's Task call; resume/delegation ids
chaining within a dispatch; each TaskWait naming the chain's latest
delegation; no open streaming/running rows. Biases, stated plainly: payload
text is synthetic filler allocated by class (not real tool output), the tool
mix (Read/Grep/Bash) and large/small split are deterministic stand-ins, and
the historical timeline is sequential dispatch blocks with ordinary main
turns interleaved — not true wall-clock concurrency. Live concurrency comes
from the runner's own workers after seeding. No claim of an identical
distribution is made.

The superseded shape (the frontend benchmark fixture at the same row count:
19,503 main / 498 sub rows, sub bytes 0.67%, tool bytes 1.6%) fails these
distribution and relationship checks; the unit tests pin both directions.

## Contract under test

Two reusable agent definitions only, created and selected through the normal
Settings/composer UI (`agent-organization-ui.mjs` seams): root `hv-root`
(nexus, no direct tools) and worker `hv-worker` (`Read` only), both on the
loopback fixture model. No product flags, no permission bypasses, no direct
store writes.

1. Seed: history is imported through the public Host `session.import`
   (`taskflow-harness.seedSession`), with the fixture's open-ended tail
   normalized to completed historical records (no phantom running ledger).
   Positive activity comes only from the real runtime afterwards.
2. Root turns: one real `Task` per worker (dispatched one at a time on each
   started receipt), then `TaskWait`, then a final text listing every
   `HVWnn-DONE` report.
3. Each worker, per round: paced text chunks (unique `HVWnnRrCcc` tokens) plus
   one real `Read` of the fixture project's own `hv-note.md` in the same
   streaming response; after the configured rounds it stops with a final text
   carrying its DONE marker and the note marker.
4. User path on the real AppShell page: open the seeded session, open
   historical subagent tabs through the real dock/cards and keep them cached,
   start the 12-worker run, open a streaming worker's right-hand tab, sample
   that visible panel, type while load is in flight, switch to another worker
   tab and back, then converge and check terminal state.

Correctness (separate from performance budgets): exact root final text;
per-worker DONE + every expected token present in the persisted Host session;
note marker read once per worker-round; visible worker panel reaches its DONE
terminal text; zero error rows, zero uncaught driver exceptions, zero fixture
failures; persisted usage equals the fixture's emitted usage when rows carry
usage (otherwise reported `not-measured`, not silently passed).

## Measurement honesty

- Segments: fixture provider write → preload receipt (origin envelope `ts` is
  claimed only on an *exact* cumulative-length match; otherwise `unknown`) →
  receipt → DOM commit. DOM timestamps are rAF-sample commits, not paint.
- A chunk is `exact` only when exactly one receipt's cumulative content ends
  with that chunk's token; coalesced receipts map to the first receipt reaching
  the cumulative length and their envelope split stays null. Raw terminal text
  and usage are never dropped; only intermediate coalesced states may be
  conservatively covered by a later same-entity receipt.
- Only chunks written while that worker's panel was mounted/observed are
  `eligible`; hidden unmounted tabs are not required to update the DOM.
  Ineligible samples are reported but excluded from latency stats — an
  all-ineligible or partially-uncovered eligible set makes the budget gate
  `inconclusive`, never green.
- Exact JSON/content bytes and row counts of the seed are measured before
  import. Live renderer store row counts are **NOT MEASURED** (no production
  test hook is injected to fake them); DOM counts at load/end are probed in
  the page instead.
- The expected values (tokens, DONE markers, usage) come from the fixture's
  own emitted writes, not from re-running production fold functions as oracle.
- Event-class discipline for any card-visibility aggregate (frontend paired
  runs): `cardVisible` observations split by event class and clock —
  paired3's 627 = 487 delta-token observations + 140 snapshot observations.
  The aggregate NEW p95 (9708ms) is driven by delta token observation
  timing, not per-card snapshot latency; the snapshot-class effective p95
  was 442ms. Never reuse the aggregate p95 as a per-Task-card delay.

## Isolation & provenance

HOME/USERPROFILE, the Electron profile, workspace, and TMPDIR all point at a
per-run temp root under the session scratch; the production config and the
user's real sessions are never read or written. On failure the runner keeps
JSON + screenshot + DOM diagnostic in the artifacts dir and cleans up
processes; on success the temp profile is removed unless `--keep`.

Every run records provenance: git head/base and main/renderer/host SHA-256
(the bundled host binary resolved by the harness — currently the just-built
`target/debug` binary, sha256 `3315d270…`), plus SHA-256 and byte size of
every file under `out/main`, `out/preload`, `out/renderer`, the fixture
config, and the measured seed. Scope/source/base/environment are in each
result JSON.

## Historical tabs: root cause and identity contract

Direct evidence from the preserved standard failure
(`$PI_SCRATCH_DIR/heavy-product-v2/standard-artifacts/`, session
`856c20d1-…e5`) and the fitted-seed smoke:

- The cards were there: the failure DOM tail shows `Chain 165 audit`
  cards (all three resume segments, Completed/explorer) rendered in the
  transcript, and at load the mounted window held 33 task cards. This was
  never a missing-card problem.
- The click identity was wrong twice over. The chain *title* is shared by
  all three segments of a chain (the card resolves the chain's original
  description), so title matching is ambiguous by construction; and the
  shared title helper clicks the first text match, then only waits for
  `[data-testid="subagent-transcript-tab"]` to resolve — any panel, not
  this chain's. In smoke, tail-first clicks on Chains 3/2/1 dispatched
  but their panels never proved identity (30s each, `waitResolved`
  timeout), while Chain 0 resolved in 422ms.
- The driver loop made it fatal: it walked chains tail-first over all
  166, swallowed each failure, and sought 12 successes — worst case
  166 × 30s ≈ 83min against a 20-minute watchdog, so the run died in this
  phase having recorded nothing (attempts were only persisted at loop
  exit; they are now recorded live).
Fix (runner-side only; no production or shared-helper change, no new
testids): targets are the **last** `cachedTabs` seed chains in seed order
(standard: chains 154..165), selected by segment-0 Task call id — the
card's public identity (`data-message-id` on `.subagent-task`,
`SubagentTaskCard.tsx:211`). First-chains selection is certainly
unmounted: the transcript mounts a trailing window at load (15-row first
commit, ≥60-row steady window over the newest 100-row loaded page), so
early chains can never be clicked. When a target card is not mounted,
the runner brings it in through the product's own public paging: real
CDP wheel travel (`driver.realWheel`) on the
`[data-scroll-owner="transcript"]` scroller to the top band
(scrollTop ≤ 120px), which escalates window-grow (+40 rows) then
older-page load (100 rows) — see
`scripts/e2e/heavy-session-product-historical.mjs`. Progress is measured
on observable window metrics (head task id, mounted task count,
scrollHeight); two at-top rounds with no progress fail with the full
navigation trail. Clicking keeps the shared discipline (present,
enabled, title span equals, center hit-test, rect stable across two
polls), uses a real CDP click (`driver.realClick`), and verifies panel
identity primarily by `is-panel-open` (stable chain identity; panel
text title only auxiliary). No store access, no DOM fabrication, no
windowing bypass, no substitution on failure: the first failure throws
with navigation + identity evidence. Deadlines: 300s phase, 45s per
target. Historical opens are not counted in the live `tabSwitch`
budget.

Status: implemented and boundary-tested (fake driver at the
evaluate/realWheel/realClick seam; real selection/navigation/progress
logic; unit tests 19/19; `--check` PASS both modes), then run once per
mode under Electron (2026-12-23, exclusive slot):

- **smoke — FAIL at first target** (`heavy-product-v3/smoke.log`, exit 1):
  Chain 2's card was present/enabled/hit-testable with the expected
  title and the real click landed, but no subagent panel mounted within
  the 45s per-target budget (`panelPresent:false`, no driver
  exceptions). Stopped at the first target; Chain 3 not attempted.
- **standard — historical phase PASS 12/12, then FAIL at rebuild**
  (`heavy-product-v3/standard.log`, exit 1): Chain 154 was brought into
  the window by 1 navigation round / 20 wheel ticks (1279ms); all 12
  chains opened with basis `card-is-panel-open`; phase elapsed 2490ms.
  The run then failed at the seed context-rebuild gate: the product
  emitted `compaction_end ok:false` with
  `CONTEXT_COMPACTION_FAILED` ("Context rebuild could not reduce the
  transcript below the safe model budget", zero fixture requests), so
  no checkpoint installed and the checkpoint wait timed out. Prompt and
  12-worker phases were **NOT RUN** in this attempt. No rerun: both
  modes were single attempts and the rebuild failure is deterministic
  product-side evidence, retained for a separate decision.

v4 (2026-12-23, single attempt per mode, artifacts
`heavy-product-1797956401752` smoke / `heavy-product-1797956470422`
standard): the runner re-asserts the existing shared `closeSettings`
seam immediately before the historical phase, and failures now carry
click-context diagnostics (hit element, settings visibility, dock
rows) plus a panel timeline. Smoke failed at the same first target
with the Settings hypothesis refuted by measurement: Chain 2's card
was present/enabled, the real click hit `span.subagent-task-role`
inside the card button (`hitOk:true`), settings were never visible
in 1491 polls (`settingsVisible:false` throughout; the retained
settings plate in the failure DOM is mounted-but-hidden), and no
panel ever mounted (`sawPanelPresent:false`). Correctness FAIL;
coverage 0/2; no budgets evaluated. The smoke seed is byte-identical
before/after the prose cap below (cap non-binding at 9,112B), so this
failure is not seed-budget related; no forced click, retry, or
substitution was added.

Seed prose budget (standard): the v3 rebuild failure traced to main
user/assistant prose retained verbatim by task-flow rebuild (previously
528,840B over 936 rows, above the fixture model's safe budget). Main
prose is now capped at 96,000B (`MAIN_PROSE_BUDGET_BYTES`, ~27k tokens
at the runtime's ~3.5B/token estimate against the 111,616-token hard
limit); measured standard main prose is 95,472B, and the freed bytes
ride main tool results instead. Totals are invariant: 20,001 rows,
22,000,000B fixture JSON, main row share 0.080, sub byte share 0.829,
tool byte share 0.838 (was 0.818), sub large/small 7,545/1,394,
zero relationship errors. The rebuild gate now fails fast on
`compaction_end ok:false` (recorded with events + persisted
checkpoint state) instead of waiting out the 240s checkpoint timeout.
Standard v4: historical PASS 12/12 again (Chain 154: 1 round, 10
wheel ticks, 938ms, `card-is-panel-open`); rebuild **accepted**
(`{accepted:true}`), `compaction_end ok:true` with checkpoint
`94ec40c2-1fbb-488e-9863-1df15a142df9` (task_flow, through
`heavy-product-20260901-tail`, 664 delegations dropped, 936 messages
projected, context 951,084 → 66,194 tokens estimated), and the
persisted session checkpoint id equals the mark id (1 record) — the
prose cap closed the v3 rebuild failure. Zero fixture requests during
rebuild. The prompt phase then ran but did not settle: root issued
6,318 fixture requests (6,278 root / 40 worker) still
`waiting-model` at failure, and the run stopped on `timeout waiting
for session … detail settled`. Correctness FAIL (12 workers never
converged); coverage historical 12/12, prompt workers incomplete;
budgets not evaluated (no PASS claimed from any exit code). No rerun:
single attempts per the run contract; the worker-convergence failure
is retained for a separate decision.

v5 smoke diagnosis (single targeted rerun after the press-moment
contract fix in the historical module — a fresh hit-test snapshot
immediately before the CDP press, clicking only at that rect):
`rectDriftPx=0`, press hit `span.subagent-task-role`, settings never
visible, 1560 polls with no panel, zero driver exceptions. Coordinate
drift is refuted. Code trace: the role span is inside the card
`<button>` (`SubagentTaskCard.tsx:214-222,310-315`), so a descendant
hit bubbles to `onClick`; `disabled=false` proves `canOpen` true at
the press render; `openSubagentTab` commits visible work-panel state
only when the session is the active, non-selection-pending, local
session (`work-panel-slice.ts:300-304,324,337-339,397-404`), and the
panel testid renders whenever the active tab is a subagent tab
(`WorkPanel.tsx:1175-1183`). Smoke Chain 2 and standard Chain 154
seed identities are structurally identical (same builder:
`delegationId` in Task result details, segment-0 call id as
`parentToolCallId` root, explorer agent). The press therefore either
did not invoke the handler despite a verified descendant hit, or the
store retained the tab invisibly behind its selection gate; the
public-DOM harness cannot distinguish these without store-state
observation, so smoke attempts stop here pending a parent decision
(component-level drive of the real card, or store-state evidence).

v6 diagnostic closure (passive capture + parked-mouse proof): a
one-off read-only diagnostic run (same smoke seed, real CDP click,
public navigation; passive document capture only, no callbacks
replaced, no state written; scratch script
`diag-smoke-click.mjs`, result `diag-smoke-result.json`) recorded the
actual mouse event target at the verified card center as a prose
`p` inside an assistant turn fragment (`inCardButton:false`) — the
click handler was never invoked, refuting the store-gate hypotheses.
The parked-mouse verification run then exposed the mechanism
directly: after the snapshot's `scrollIntoView` centered the card
(rect y=400, scrollTop=1383), no-scroll reads under the parked mouse
showed the transcript's follow-tail pin restored the scroller to the
bottom (scrollTop=2670=max, card rect y=-887, hit test failing). A
programmatic `scrollIntoView` is not a user scroll gesture, so it
does not release follow; the snapshot was re-centering the card at
every measure, masking the re-pin and making its own stability proof
vacuous. Standard was unaffected because its navigation wheels to
the top band (real gestures release follow and the window/page
commits anchor there). Minimal harness fix, pending parent decision:
navigation success must require the card in-viewport under a
no-scroll read (wheel-positioning with small bursts), never
`scrollIntoView` centering; the parked-mouse no-scroll stability
proof added in v6 stays as the click gate (it now fails fast with
the true position instead of clicking prose). No production defect
indicated: tail-follow re-pinning after programmatic scroll is
intended live-session behavior. Diagnostic environment only; no
latency/budget claim from these runs.
Electron slot released; no production code changed.

Implemented (public-wheel navigation; production untouched): the
historical probe/snapshot are pure reads (no programmatic scroll);
navigation positions the card with real wheel gestures in
quarter-viewport bursts and requires the card center inside a band
(top..80% of the scroller, full height when already pinned to the
bottom) before the parked-mouse no-scroll stability proof and the
real press. Root cause of the first standard attempt under this fix
(v7, FAIL): an overlap-based in-viewport test accepted a card whose
bottom edge peeked above the composer overlay (center ~771 under
`div.composer-right`, hit-test false), so the click gate burned its
full wait — the center-in-band rule above is the correction.
Boundary unit test: mounted-but-offscreen target is wheel-positioned
and clicked at its true center while a simulated follow-tail
pin-back defeats the old centering snapshot (20/20 harness tests).

Smoke v7 (`heavy-product-1797957620207`, exit 0): correctness PASS
(root final, both workers DONE, usage persisted == emitted,
0 error rows/exceptions/fixture failures); historical 2/2 open.
Budgets are measurement-only (chunk receipt-to-visible p95 2312ms
with 4/8 exact coverage; exact provider-tail segments
provider→envelope p95 2ms, envelope→receipt p95 20ms) — exit 0 is
not a budget PASS.

Standard v8 (`heavy-product-1797957770143`, exit 1, single attempt
after the band fix): historical 12/12 real tabs opened
(Chain154–165, identity basis `card-is-panel-open`, 4660ms total);
real rebuild accepted (`compaction_end ok:true`, persisted
checkpoint `61f56510-d3cc-4d05-a39a-1a97f2efc516`, 1 record,
0 fixture requests during rebuild, 13027ms); prompt completed —
root final, all 12 workers DONE with tokens persisted, note-marker
reports present, worker-1 panel terminal, usage persisted ==
emitted (127902 == 127902, 64 rows), 0 renderer exceptions,
0 fixture failures. The run still FAILs the correctness gate on
`errorRows = 1` (runner counts `status/toolStatus === "error"` over
the whole Host detail, seeded rows included; the stored artifact
does not record which row). Consistent with the fixed model's
capacity design (activity cap 10 < 12 workers ⇒ at least one real
Task capacity rejection that the root learns from and completes
anyway — fixture failures and exceptions are both 0), but this
attribution is not proven by the stored row identity; do not treat
the run as correctness PASS or re-run to chase it without a
decision on (a) exempting capacity-rejection rows / counting only
post-seed rows and (b) recording error-row identity. Budgets
(separate from correctness, measurement-only): tabSwitch n=3
111/114/665ms, input 63ms (n=1), drain 10094ms; chunks total 228,
eligible 34, exact 36, observed-visible 17, uncovered-eligible 17 —
receipt-to-visible p95 10736ms is driven by coalesced/delta
attribution (exact segments: provider→envelope p95 9ms,
envelope→receipt p95 37ms); per the paired3 caliber note above,
never read the aggregate receipt-to-visible figure as per-card
latency. Environment: isolated temp HOME/profile, loopback fixture
only, no paid API; host `target/debug/pi-desktop-host-core` per run
provenance; production source frozen, Electron slot released.

Acceptance-contract revision (post-v8, code+tests only; no Electron run
yet): the v8 figures above keep their historical FAIL, but three
calibers are explicitly invalidated/limited and must not be reused —
(1) `errorRows = 1` stored no row identity and the profile was deleted
by the finally cleanup because the run did not throw, so the exact row
is unrecoverable (v8 is not retroactively PASS); (2) `drainMs` measured
last-write → driver finalize (Host-stability + 1s receipt-stability +
tab/input driving), so the 1000ms budget was structurally unreachable
and the value is not event-consumption latency — the gate is retired,
the settle duration remains only as `settlePhaseMs` stage cost, and
stream receipt catch-up (`streamReceiptCatchUpMs`, provider writes →
renderer preload receipts, complete-sequence only) replaces it as an
ungated measurement not comparable to old drain values; (3) chunk
eligibility used first-open time, so 34 eligible / 17 uncovered cannot
judge hidden-panel frame loss. New contract: every error-status row is
persisted with identity/tool/args/scope (seed|live)/status/error
snippet and classified — exactly one live Task admission rejection may
be expected (run worker + later successful dispatch for the same
worker + DONE + learned once), everything else fails; eligibility
follows real panel exposure intervals recorded by the tab-opening
owner (raw intervals, receipts, visible map, and per-token
write/receipt/visible times are stored for recomputation); any
correctness/coverage/budget FAIL or INCONCLUSIVE preserves the temp
profile path in the result (processes still stopped in finally). The
recorder measures subagent-panel text tokens only — Task-card snapshot
timing is NOT MEASURED by it. Boundary tests cover learn-once vs
unknown/seed errors, closed-panel ineligibility, finalize-invariant
catch-up, drain-gate retirement, and retention-on-verdict (25/25).

Standard v9 under the revised contract (`heavy-product-1797959751215`,
exit 0 in measurement mode, single attempt; pre-gates 35/35 tests +
self-check PASS; host sha256 `3315d270…` and main bundle before ==
after; HEAD `91b0128…`): **correctness PASS** — root final, all 12
workers DONE with tokens persisted, note-marker reports, worker-1
panel terminal, usage persisted == emitted (127902, 64 rows),
0 exceptions/fixture failures. Historical 12/12 (Chain154–165).
Rebuild accepted with persisted checkpoint
`72f7531a-6a76-4715-ae1d-662d5adb04b9` (1 record, 0 fixture requests,
24869ms). The single error row is now fully identified in-result:
index 20023, live `Task` (toolCallId `hv-task-11`, args "Heavy
worker 11"), canonical runtime capacity text ("10 delegations are
already doing work…"), classified `expected-admission-rejection`
(learned once; same worker later dispatched successfully and finished
DONE); unexpected errors 0. Budgets (separate from correctness, no
--assert-budgets so exit 0 is not a budget PASS): receipt-to-visible
p95 10860ms FAIL vs 250 (eligible 19, uncovered 0 — coalesced
attribution; exact segments provider→envelope p95 6ms,
envelope→receipt p95 43ms; coverage: only HVW01 had a sustained
exposed panel, `workersWithEligibleObserved=[HVW01]`); tab-switch p95
526ms FAIL vs 500 (n=3); input feedback 61ms PASS vs 100.
`streamReceiptCatchUpMs` 251 (complete sequence; provider→renderer
receipts scope only). `settlePhaseMs` 10294 is stage cost, not gated.
Because budgets are non-pass, the temp profile is PRESERVED
(`preservedTempRoot` in result; verified on disk) and raw receipts
(942), visible map, and exposure intervals are stored in the result
for recomputation. Task-card snapshot timing remains NOT MEASURED by
this recorder; DOM token times are commit times, not paint. This PASS
covers this run's correctness and measurement gates only — not
release-ready; full-byte ~300MB and 60min soak remain undone.
Electron slot released; production frozen throughout.

Attribution correction (post-v9): the v9 receipt-to-visible p95
(10860ms) is INVALID — cumulative-length matching cross-attributed
same-length rounds (e.g. HVW01R4C00 to round 1's receipt). The
recorder now attributes by message identity (first stream receipt
whose deltaText contains the unique token; content-only first
appearance = coalesced upper bound; ancestor/root quotes and
other-worker messages never match; receipts after DOM-visible are
rejected; unattributed stays missing/uncovered). Offline replay of
v9 raw (independent artifact, v9 result untouched):
`$PI_SCRATCH_DIR/heavy-product-v9-corrected/corrected-analysis.json`
— 19 eligible all exact, values R1C00 495ms, R1C01 124ms, rest
24–51ms (the old −17ms becomes +26ms), p95 495ms. 29/29 unit tests.

Standard v10 under the corrected recorder (`heavy-product-1797960176246`,
exit 1, single attempt; host/main hashes before == after): attribution
confirmed live (228/228 exact, eligible 19 observed 19 uncovered 0,
receipt-to-visible p95 498ms — FAIL vs 250 on small-n, same R1C00
effect; tab-switch 487ms PASS ≤500 n=3; input 87ms PASS ≤100;
catch-up 326ms complete). Historical 12/12; rebuild accepted
(checkpoint `42a0786d-abd3-4a4c-84c9-2a3992e39ee9`, 0 fixture
requests); the one error row again classified
expected-admission-rejection (hv-task-11). Correctness FAILs solely
on `worker1PanelTerminal`: the best-effort terminal DOM panel
observation did not include HVW01-DONE, while persisted detail has
root final + all 12 DONE markers/tokens + note reports true. Not
retried (single-attempt rule); profile preserved. DOM token times
remain commit times, not paint; Task-card timing NOT MEASURED.
Terminal-check diagnosis/fix (post-v10): v10's false came from the
old final branch — it always re-clicked open-by-title and read panel
text once, swallowing any helper error into "". Offline v10 data
shows HVW01-DONE had arrived (perf 47068) while HVW01 was the exposed
panel and its tokens were visibly sampled, so product freshness was
not the gap; the single-shot read raced the panel (re)open/range
reload, and nothing was stored to prove which. Fixed harness path
(hard gate retained): probe public panel state (header/ancestry/
loading/jump/scroll/tail), open only if the target is not already
identified active (note: this product's header does not carry the
worker title — v11 header was "Completed…", so identity fell back to
open-by-title and correct resource is evidenced by panel content),
click the public jump-latest button when present/not loading, and
poll real panel text to a 30s deadline. All helper errors and state
are stored structured (`phases.worker1Terminal`); nothing is
softened and persisted detail is not substituted for the DOM gate.

Standard v11 (`heavy-product-1797960416504`, exit 0, single attempt):
correctness PASS — worker1PanelTerminal true on poll 1 (55ms,
jumpClicks 0, error null; panel content HVW01 R1… shows the correct
resource), root final, 12/12 DONE/tokens/notes, usage 127902 ==
127902, unexpected errors 0 (one expected admission rejection),
historical 12/12, rebuild checkpoint `b3bc3c0f-…` (0 fixture
requests). Budgets: receipt-to-visible p95 562ms FAIL vs 250
(228 exact, eligible 19/19), tab-switch 467ms PASS, input 107ms FAIL
(n=1); catch-up 196ms complete. Profile preserved (budget non-pass).
Hashes before == after; Electron released. Scope unchanged: not
release-ready; ~300MB full-byte and 60min soak remain undone.

Smoke reporting discipline (applies to the sections below): exit 0 in
measurement mode means *correctness* passed; it is not a budget PASS.
Correctness, coverage (historical tabs opened/requested, eligible chunks
observed), and budgets (PASS/FAIL/INCONCLUSIVE per gate) are reported
separately everywhere.

## GO results (2026-12-22, HEAD `91b0128…` + uncommitted perf changes)

Source/product identity was verified before running: newest production
source edit (22:06) predates the `out/` build (22:11), crates tree clean,
host `target/debug` sha256 `3315d270…`, and a freeze snapshot (status +
hashes) was compared after the runs — unchanged. All runs are loopback-only
under `$PI_SCRATCH_DIR/heavy-product-go/`; production code was not modified.

### smoke — correctness PASS (exit 0, 14.0s; exit 0 is measurement-mode, not budget PASS)

- Seed 89 rows (fixture JSON 35,064 B, import JSON 35,154 B, content
  15,565 B); session load 113ms; historical tabs opened 2/2.
- Correctness all true: exact root final, both workers' DONE markers and
  every token persisted via Host, note marker per worker-round, worker-1
  panel terminal text, 0 error rows, 0 renderer exceptions, 0 fixture
  failures; persisted usage == emitted usage exactly (11,476 = 11,476 over
  10 run rows; root 5,818 / HVW01 2,829 / HVW02 2,829).
- Budgets (provisional, measurement mode): tabSwitch PASS (p95 355ms ≤
  500), input PASS (36ms ≤ 100), receiptToVisible INCONCLUSIVE (p95
  2,311ms but only 4 coalesced samples observed and 4 eligible uncovered),
  drain FAIL (4,140ms > 1,000ms). Exact-mapping segments are 1–2ms
  (provider→envelope, envelope→receipt); the 2.3s receipt→visible values
  come only from coalesced attributions, so treat that number as an upper
  bound under the current mapping, not a paint claim. Frames p95 16.1ms,
  0 long tasks. Provider write rate measured 9.76 writes/s over 2,450ms.
- Result: `heavy-product-go/smoke-final-result.json`.

### smoke (fitted seed) — correctness PASS (exit 0, 105.3s; exit 0 ≠ budget PASS)

Re-run with the independent fitted seed (401 rows; session
`0d3b8d31-7b9d-4eff-a20e-b08ff1558e58`, seed import 1,999ms, load 155ms):
correctness all true (exact root final; both workers' DONE + every token
persisted; note marker per round; worker-1 panel terminal; 0 error rows /
exceptions / fixture failures; persisted usage == emitted == 14,671 over
10 run rows). Historical tabs: 1 of 2 requested opened (`Chain 0 audit`);
the three tail-first attempts each exhausted their 30s title-resolution
budget and are recorded per-attempt in the result — opening more than was
opened is not claimed. Budgets (measurement mode, not asserted): tabSwitch
PASS p95 331ms, input PASS 34ms, receiptToVisible INCONCLUSIVE (p95
2,318ms, 4 exact of 8 eligible, 4 uncovered), drain FAIL (4,269ms vs
1,000ms). Frames p95 18.3ms, 0 long tasks. Result:
`heavy-product-v2/smoke-result.json` (+ `smoke.log`) under
`$PI_SCRATCH_DIR/heavy-product-v2/`. Three-way reading: correctness PASS;
coverage PARTIAL (historical tabs 1/2; chunks 4 exact of 8 eligible);
budgets tabSwitch/input PASS, receiptToVisible INCONCLUSIVE, drain FAIL
(provisional, measurement mode — exit 0 does not assert them).

### standard — FAIL (exit 1, one attempt at the new seed; earlier attempts' diagnosis retracted)

**Retraction.** The three earlier standard attempts timed out, but their
recorded explanation — "rebuild installed no checkpoint within 240s; zero
compaction events" — is **invalid and withdrawn**. Those runs awaited
checkpoints without ever installing the compaction recorder
(`installCompactionRecorder` was never called), so the event stream they
observed was vacuous by construction; their failure diagnostics also called
`agentStatus()` with no session id. Whether the runtime rebuild would have
installed a checkpoint in those runs is *unknown*, not disproven. The
timeouts themselves are retained as evidence of those runs; no product
cause is claimed for them.

New attempt (fitted seed, recorder installed before any rebuild could be
requested, scoped to the real seeded session UUID
`856c20d1-7b25-4288-b630-b6649be701e5`): seed imported in 5,317ms, session
loaded (590ms; DOM: 100 `[data-message-id]` rows in the mounted window, 33
task cards), worker org parent verified ("Heavy Root"), root agent picked.
The run then stopped in the historical-tabs phase and hit the 20-minute
watchdog: it never reached the prompt, so the Rebuild-context recovery
(main bytes 3,761,451 B > 2,000,000 B threshold) was **not exercised** and
no rebuild verdict (pass or fail) exists for the product path. The now
non-vacuous diagnostics show: compaction recorder installed, zero
compaction events *before any rebuild was requested*, session-scoped
`agentStatus` = `{isRunning: false, pendingToolConfirmations: 0,
executingDelegationIds: []}`, persistent checkpoint `null` / 0 records,
zero model requests, zero renderer exceptions. The historical-tab loop
walked chains from the tail with a 30s title-resolution budget each and
recorded attempts only at loop exit (now recorded live); smoke shows the
same weakness (1 of 2 requested tabs opened; see below). Root cause and
the identity contract replacing that loop are documented under
"Historical tabs" above; the loop itself was a benchmark-driver design
error, and this paragraph's earlier "open question" framing is superseded
by that evidence. It is not evidence about rebuild or compaction. Evidence:
`heavy-product-v2/standard-artifacts/` (result.json, failure-result.json,
failure.png) under `$PI_SCRATCH_DIR`; the preserved temp profile is
`$PI_SCRATCH_DIR/tmp/pi-heavy-product-e2e-D2VcNP`. The runner's own driver
and model fixture were stopped by the watchdog path; no isolated-run
process remained afterwards. No rerun was made: a second standard run
without new evidence about tab resolution would only repeat the timeout.

### Earlier standard attempts (retained timeout evidence; diagnosis withdrawn)

1. Direct prompt: runtime refused with `CONTEXT_TOO_LARGE`, zero model
   requests — 19.3MB of main-thread content under the old 1,024 B/row seed
   shape. That observation stands (it is about the guard, not rebuild).
2. Slash `/rebuild` and (3) `agentRebuildContext` channel: no checkpoint
   was *observed* within 240s — but with no compaction recorder installed
   the observation could not have seen one. Withdrawn as rebuild evidence
   (see retraction above); preserved under `heavy-product-go/`.

### Harness fixes made during GO (all in owned files, evidence-backed)

- Absolute `--json`/`--artifacts` paths are now resolved (previously joined
  under the repo root); `pickAgentInComposer` no longer swallows failures;
  pre-prompt chip/composer state and failure diagnostics are persisted.
- Worker organization parent is set through real Settings UI (explicit
  label + condition-waited readback): delegation does not spawn without it.
- Root dispatch counting now ignores seeded historical `Task` calls for
  other agents (previously root spun on empty `TaskWait` ~9.8k times);
  regression test added.
- Persisted-usage comparison now slices off the seeded rows.
- Input probe uses the panel-typing pattern (driver exposes no
  `typeInComposer`).
- Fitted-seed slice: independent product seed with distribution/
  relationship contracts (12/12 self-tests), compaction recorder installed
  before any checkpoint wait and scoped to the real seeded session,
  session-scoped failure diagnostics (status, events, receipts, durable
  checkpoint), live historical-attempt recording, and temp-profile
  preservation on failure/watchdog. No production code changed.

## Final-index product standard (n=1, frozen candidate)

One standard run after light pre-checks (product 30/30, model 10/10,
recorder 7/7, `--check` PASS; hostSha `3315d270…`):
`node scripts/e2e-heavy-session-product.mjs --mode standard --go
--json $PI_SCRATCH_DIR/final-index-perf/product-result/product.json
--artifacts $PI_SCRATCH_DIR/final-index-perf/product-result/artifacts`.
Note: an accidental smoke-mode invocation (`--go` without `--mode`,
401 rows/2 workers) preceded it due to operator error; preserved
separately as `product-smoke-accidental.json` and NOT counted as the
standard measurement.

- Tested source HEAD `91b01285247d45c2437f49a9854c227d2cb5253e`
  (provenance base `origin/main` e98d83a0…); main `62162747…`,
  renderer `2670b093…`, host `3315d270…`, all identical pre/post;
  env darwin-arm64, Node v24.12.0, temp-isolated HOME/profile/dataDir.
  Elapsed 71,254ms. Config: standard tier 20,001 rows / 166
  dispatches / 12 workers / 3 rounds (现场 cap applied by runner).
- Correctness: status PASS — root final text true, all 12 worker done
  markers + persisted tokens true, note-marker reports true,
  worker1 panel terminal true, usage persisted=emitted=127,902,
  0 unexpected error rows, 0 renderer exceptions.
- Exact mapping: 228/228 chunks exact-matched; eligible 19,
  observedVisible 19, uncoveredEligible 0. Exposure scope is limited:
  only HVW01/HVW02 had eligible observed chunks, so receipt→visible
  statistics cover that exposed subset, not all 12 workers.
- receipt→visible (n=19): p50 37ms, **p95 440ms > 250ms budget FAIL**,
  max 440ms. providerWrite→envelopeTs p95 171ms; envelopeTs→receipt
  p95 238ms / max 394ms (n=228).
- tabSwitchP95 354ms (budget 500 PASS, eligible 3);
  inputFeedbackP95 48ms (budget 100 PASS, eligible 1).
- Scope: end-to-end here means production emission → renderer receipt
  / DOM observation. Task-card timing: NOT MEASURED. Paint:
  NOT MEASURED. Comparison vs prior generations is n=1 same-seed,
  not strictly paired; the frontend fixture (~95% plain root rows)
  differs from this real seed (~92% child rows), so the index
  relevant-view result cannot claim all real child history is
  N-independent.

## Card-isolation candidate product standard (n=1)

Pre-checks (light, once): product 30/30, model-cap 10/10, recorder
7/7, `--check` PASS. Formal run:
`node scripts/e2e-heavy-session-product.mjs --mode standard --go
--json $PI_SCRATCH_DIR/final-card-isolation/product-result/product.json
--artifacts $PI_SCRATCH_DIR/final-card-isolation/product-result/artifacts`
exit 0, elapsed 65,655ms. Config verified in result: mode standard,
20,001 rows / 166 dispatches / 12 cached tabs / 12 workers / 3 rounds
(cap learned live in-runner, unmodified). This is the standard tier,
not the smoke tier (`--go` alone defaults to smoke — avoided here).
Provenance: head `91b01285247d…`, base `origin/main e98d83a0…`, main
`62162747…`, renderer `3a203b48…`, host `3315d270…`; source/out/host
hash set identical pre/post. Comparison vs prior candidate is n=1
same-seed, NOT strictly paired.

Correctness gates (all actual, from result JSON):
- rootFinal true; worker done markers 12/12 true; worker tokens
  persisted 12/12 true; note-marker reports true.
- usage pass: persistedTotal = emittedTotal = 127,902 (64 rows).
- errorRows 1, **unexpectedErrorRows 0**; expectedAdmissionRejections
  1 (≤1, cap-recovered: HVW11 Task at index 20023 rejected with "10
  delegations are already doing work…" then completed via wait path;
  parent TaskWait references are not counted as worker streams).
- rendererExceptions 0, fixtureFailures 0.
- worker1 terminal DOM hard gate true (panel opened by harness,
  marker HVW01-DONE present, 1 poll / 50ms).
- context rebuild checkpoint persisted: mark.id
  `9ece1254-d9af-4ca1-a8fd-ea6f9e5ff01e`, ok true, strategy task_flow.

Exact mapping / exposure:
- 228/228 chunks exact-matched (token→message identity basis);
  eligible 18, observedVisible 18, uncoveredEligible 0. Exposure is
  limited to HVW01/HVW02 (workersWithEligibleObserved) — statistics
  below cover only that exposed subset of the 228 blocks.
- receipt→visible (n=18): p50 36ms, **p95 52ms ≤250 PASS** (prior
  candidate 440ms FAIL — single-sample difference, not a stability
  proof), max 52ms.
- providerWrite→envelopeTs p95 73/max 108ms (n=228);
  envelopeTs→receipt p95 307/max 330ms (n=228); provider write span
  20,387ms at 14.32/s.
- tabSwitchP95 **545ms > 500 FAIL** (eligible 3 — very small sample;
  prior candidate 354ms pass). inputFeedbackP95 26ms ≤100 PASS
  (eligible 1, single sample — not a p95 population claim).

Scope: end-to-end = production emission → renderer receipt / DOM
observation. Task-card timing NOT MEASURED. Paint NOT MEASURED.
Artifacts dir was empty on this pass; raw per-chunk receipts are
preserved inside `product.json` (`performance.chunks` +
`chunkSummary`). Frontend fixture remains ~95% plain root rows vs
this seed ~92% child rows, so index relevant-view results cannot
claim all real child history is N-independent; remaining tool/child
rows stay conservatively related.

## Full-byte 300MB capacity diagnostic (n=1, preparation-blocked)

One attempt only, no rerun, no widened deadlines:
`node scripts/e2e-heavy-session-product.mjs --mode standard --go
--seed-target-bytes 300000000 --json $PI_SCRATCH_DIR/full-byte-l3/product.json
--artifacts $PI_SCRATCH_DIR/full-byte-l3/artifacts`, exit 1. Default
20min watchdog retained; no guard/budget/IPC timeout changed.
Tested source HEAD `91b01285247d…`, base `origin/main e98d83a0…`;
20-file source/out/host hash set identical pre/post (provider
`4f1e5c9a…`, values `3421008a…`, Card `deeb4938…`, renderer
`3a203b48…`, host `3315d270…`).

Fixture actually generated (measured in-result, not config-claimed):
20,001 rows (main 1,600 = 8.0% / sub 18,401 = 92.0%), fixture JSON
300,000,000 B, import JSON 300,020,003 B; main bytes 62,388,179
(20.8%) / sub bytes 237,611,821 (79.2%); tool rows 9,603 carrying
284,370,699 B (94.8%), subToolLarge 8,939; task rows 498, taskWait
166, dispatches 166, cachedTabs 12; main prose 95,472 B ≤ 96,000 cap
(`MAIN_PROSE_BUDGET_BYTES` scaling applied, no window growth, no
message deletion). Roles: user 109 / assistant 10,289 / tool 9,603.

Failure point: seeding phase only (`phases: {seedMs: 0}`, no
sessionLoad/tabs/rebuild/stream phases reached):
`Error: session.import: request line exceeds 64 MiB`
(host NDJSON request-line limit, via `scripts/e2e/host.mjs`).
**应用流性能 NOT RUN，测试准备未闭合** — this is a test-preparation /
host-import protocol limit, NOT a product streaming-performance
result; no cold-load/12-tab/rebuild/stream/terminal measurement
exists at 300MB from this attempt. failureDiagnostics all empty/null
(fixtureRequests 0, no session created). Preserved:
`$PI_SCRATCH_DIR/full-byte-l3/artifacts/{failure-result.json,result.json}`
(identical 51,931 B) plus preserved temp root
`tmp/pi-heavy-product-e2e-UnmHwo` (1.5M; seed streamed, not retained).
The 22MB standard results above remain unchanged by this diagnostic.

## Bounded full-byte seeding for the ~300MB tier (test harness only, P0 preparation)

Status: implementation prepared; **real-Rust small equivalence NOT RUN**
(parent-coordinated slot required; no Electron, no 300MB run in this slice).
This closes only the test-preparation seam that stopped the diagnostic
above at setup. No product code changed: the Host 64 MiB request-line guard
(`MAX_STDIN_LINE_BYTES`, `crates/host-core/src/rpc/mod.rs:169`) is not
raised, no Host API/flag/batch-append/file-import was added, and the
child-payload guard (`reject_child_payload_marked`) is exercised as-is.

Seam (existing only): `seedSession` in
`scripts/e2e/taskflow-harness.mjs` previously sent every row in one
`session.import`, which is why the 300MB attempt died with
`request line exceeds 64 MiB` before any flow was measured. The harness now
plans the request before sending:

- Budget: `SEED_IMPORT_BUDGET_BYTES = 32 MiB` for the whole JSON-RPC line
  (envelope allowance + session object + whole rows; per-row UTF-8 lengths
  summed once, exact line recomputed once for the chosen prefix — no O(N²)
  re-stringify of prefixes). Half the host line stays as margin.
- Small payloads (the current ~22MB tier and every existing E2E fixture)
  keep the original branch byte-for-byte: one `session.import` with the
  same session object and the same untouched `rows` array, zero appends.
  A unit test pins the call shape and array identity.
- Over-budget payloads split by whole messages only: the largest whole-row
  prefix fitting the budget goes in one `session.import` (preserving the
  session UUID/settings the original import created), then the remaining
  raw `UiMessage` rows append one-by-one via the existing
  `session.appendMessage`, awaited sequentially, with **no `turnId`** (the
  same `None` import carries). Rows pass through untouched; the Rust owner
  (`ui_to_record`, shared by import `records_and_texts` and append) remains
  the only converter. No JS copy of that mapping, no hand-written
  transcript files anywhere in the harness.
- A single row larger than the budget fails setup explicitly
  (`seed setup FAIL: single row at index N ...`) — never split, never
  truncated, no data dropped silently.
- Append guard/prep differences are **not** claimed equivalent: append runs
  `model_system::validate` and `session_collaboration::prepare_append`
  (with `turnId=None` the latter only refuses a forged `sessionMessage`
  provenance; import has no such step), plus existing-ID dedupe /
  cross-session rename / announceOrder fallback in `append_record`.
  `ui_to_record` being shared does not prove those paths equal; the small
  real-Rust check below is the evidence owner for field-level equality.
- Failure diagnostics: an append failure aborts the sequence at that row
  and throws with `seedDiagnostic { sessionId, rowIndex, rowId, phase }`
  (also in the message text). The product runner records it under
  `failureDiagnostics.seed` and preserves the temp workspace as before.

Recorded seed stats (product runner `result.seed.request` /
`seed.verification`, and `seedSession` return values): strategy
(`import-only` | `import-prefix-append`), prefix count, append count,
appended count, exact import request bytes, actual maximum request bytes
(import or any single append), budget, plus bounded verification below.
Progress is available to drivers via `onProgress` per appended row.

Bounded verification (no new whole-history bottleneck): the post-seed
`session.get` full read was replaced with `session.get { messageLimit: 1 }`,
whose summary carries `messageCount` (the row asserts equality with the
seeded count), plus the native transcript file size
(`<dataDir>/sessions/<sessionId>.jsonl`, and `<sessionId>.jsonl.layout`
when the host derived one — recorded as size evidence only, never parsed
here; absent below the host's derivation threshold is reported as `null`).
Verification caliber is therefore: **count + native bytes**, not a
full-content readback. Full live correctness at 300MB still needs the
existing bounded page/parent-history reads if a future slice wants it;
response size is never again the seeding bottleneck by construction.
The final-12-worker / usage / DOM hard gates are untouched.

Tests prepared in this slice:

- `scripts/e2e/taskflow-harness-seed-plan.test.mjs` (light Node, fake host
  call): RED first (missing exports), then GREEN — budget constants,
  small-payload single-import identity, whole-row prefix/order with a tiny
  injected budget, single-row-oversize setup FAIL, empty rows, determinism
  / no input mutation, sequential appends without `turnId`, append-failure
  diagnostics + stop, bounded `messageLimit: 1` verification, product-runner
  stats wiring. 13 pass.
- `scripts/e2e/taskflow-harness-seed-rpc.test.mjs` (real Rust, two isolated
  Host profiles): **NOT RUN in this slice** (skipped by default; requires
  the parent-coordinated slot so its host processes never mix with a formal
  timed run). It compares import-all vs import-prefix+append over the same
  synthetic rows (user/assistant/tool roles, attachments, usage, Task args,
  TaskWait-style results, parentToolCallId, resume chaining): every
  non-server-stamped field must deep-equal (session `updatedAt`, host-filled
  timestamps and absolute coordinate values may differ; coordinates must
  still be strictly increasing within each read and anchors consistent).
  Any mismatch is reported as-is; no test-side normalization invents
  equality. Exact fields it cannot prove (append prep/guard semantics
  beyond these rows) stay listed as unverified in the harness comments.

Commands:

```bash
# Light Node tests (no Host, no Electron):
node --test scripts/e2e/taskflow-harness-seed-plan.test.mjs scripts/e2e/taskflow-harness-seed-rpc.test.mjs
# Real-Rust small equivalence (parent slot only):
PI_SEED_RPC_TEST=1 node --test scripts/e2e/taskflow-harness-seed-rpc.test.mjs
# Full-byte 300MB product run (parent GO only; do not run in this slice):
node scripts/e2e-heavy-session-product.mjs --mode standard --go --seed-target-bytes 300000000 --json $PI_SCRATCH_DIR/full-byte-l3/product.json --artifacts $PI_SCRATCH_DIR/full-byte-l3/artifacts
```

Expected 300MB seed shape under the 32 MiB budget: one ~32 MiB import
prefix, then ~18k sequential single-row appends (20,001 rows total).
`result.seed.request.pfixCount/appendCount/maxRequestBytes` and
`result.seed.verification.{messageCount,nativeTranscriptBytes}` in the run
JSON are the acceptance evidence; an append failure preserves
`failureDiagnostics.seed { sessionId, rowIndex, rowId }`.

## Bounded seeding addendum: module split + real-Rust small equivalence (executed)

Supersedes only the "NOT RUN" status of the small real-Rust check in the
previous section; the 300MB capacity FAIL above is unchanged and the 300MB
product run remains **not executed** in this slice.

Module boundary (behavior-preserving migration): the seeding-only logic
(32 MiB-budget planner, prefix+append driver, bounded verification) moved
from `scripts/e2e/taskflow-harness.mjs` into the test-only responsibility
module `scripts/e2e/session-seed.mjs` (203 lines). The shared harness keeps
only `seedSession`'s provider/settings/workspace wiring and thin calls into
that module; no re-export shim was left behind and the public
`seedSession` API/return shape is unchanged. Pure tests now import
`session-seed.mjs` directly; a source guard pins the boundary (planner
implementation must not reappear in the harness) plus the previous
small-payload guarantees (same session object, same rows array identity,
zero appends), byte budget, ordering, and failure diagnostics. Light Node
result after migration: 14 pass / 1 skipped (the gated RPC test).

Real-Rust small equivalence — executed once in a parent-released slot
(`PI_SEED_RPC_TEST=1 node --test scripts/e2e/taskflow-harness-seed-rpc.test.mjs`,
host binary sha256 prefix `3315d270…` unchanged pre/post, HEAD
`91b012852…`, two isolated Host profiles, no Electron, no 300MB):

- import-all: strategy `import-only`, prefix 7, appended 0, request
  2,214 B, `messageCount` 7, session `updatedAt` preserved from input
  (`2026-01-01T00:00:00.000Z`), `announceOrder` all null,
  `canonicalCoord` 1..7.
- prefix+append: strategy `import-prefix-append`, prefix 1, appended 6
  sequentially, max request 671 B, `messageCount` 7, session `updatedAt`
  server-stamped to append time (`2026-12-22T19:40:08.765Z`),
  `announceOrder` null then host-fallback 2..7, `canonicalCoord` 1..7.
- Field verdict: every non-server-stamped message field deep-equals
  between the two reads — role/content/IDs, tool name/callId/status,
  toolArgs (incl. Task `resume`), toolResult/details (incl. delegation
  ids and usage), `parentToolCallId`, `agentName`, message `usage`,
  and attachments — with input-specified `createdAt` preserved on both
  paths. Allowed differences observed, exactly as scoped: session
  `updatedAt` and absolute announce-coordinate stamps (append assigns the
  fallback coordinate; canonical coords still agree 1..7 and are strictly
  increasing within each read). No fixture-validity fix was needed; no
  Rust or API change was made.

Still unverified by this small check (unchanged from the previous
section): guard/prep semantics beyond these rows (forged provenance,
modelSystem validation, dedupe/rename paths) and everything at 300MB.
Product source, built output, and the host binary were not modified by
this slice (test harness + tests + this document only).

Test wiring for the parent/README owner (not edited here):

```bash
node --test scripts/e2e/taskflow-harness-seed-plan.test.mjs scripts/e2e/taskflow-harness-seed-rpc.test.mjs
PI_SEED_RPC_TEST=1 node --test scripts/e2e/taskflow-harness-seed-rpc.test.mjs
```

## Full-byte 300MB bounded seeding (n=1, PASS)

Single GO with the optimized bounded seeding path (no rerun, no
deadline/guard widening):
`node scripts/e2e-heavy-session-product.mjs --mode standard --go
--seed-target-bytes 300000000 --json
$PI_SCRATCH_DIR/full-byte-l3-bounded/product.json --artifacts
$PI_SCRATCH_DIR/full-byte-l3-bounded/artifacts` (job-meta.json
records PID 51537/PGID, start 2026-12-22T22:04:33Z, default 20min
deadline; wrapper did not capture the numeric exit code — RESULT
status PASS maps to exit 0 per runner `exitCodeFor`/line 282).
Elapsed 308,101ms (seedMs 136,301; sessionLoadMs 3,213). Tested
source HEAD `91b01285247d…`, base `origin/main e98d83a0…`, diffSha
`296cdd93…`; 20-file source/out/host hash set identical pre/post
(renderer `3a203b48…`, main `62162747…`, host `3315d270…`).

Actual fixture/native proof:
- fixture JSON 300,000,000 B / import JSON 300,020,003 B; 20,001 rows
  (main 1,600=8.0% / sub 18,401=92.0%); main prose 95,472B ≤ 96,000 cap.
- Bounded strategy `import-prefix-append`: prefix 2,222 rows via
  session.import (33,466,791 B ≤ 33,554,432 budget), append 17,779
  rows, appendedCount 17,779.
- Verification via session.get summary + native transcript file size:
  messageCount 20,001 = expected, **nativeTranscriptBytes
  301,330,999**, nativeLayoutBytes 47,838. DataDir (runner temp,
  cleaned on pass): `tmp/pi-heavy-product-e2e-8pv47E/data`.

Correctness (all actual): cold load at 300MB ok; historical tabs
requested 12 / opened 12 (panel-basis); context rebuild checkpoint
actually persisted — mark.id `5da9a350-093a-45cc-9393-92e9ee82f6fc`,
ok true, beforeTokens 17,701,148 → afterTokens 66,194 (estimate);
12/12 worker done + tokens persisted; rootFinal true; notes true;
usage persisted=emitted=127,902; unexpectedErrorRows 0,
expectedAdmissionRejections 1 (cap, worker11 recovered);
worker1 terminal DOM hard gate true (1 poll/57ms); renderer
exceptions 0, fixture failures 0.

Budgets at 300MB (exposure still HVW01/HVW02 only):
- exact matched 228/228; eligible 20, observed 20, uncovered 0.
- receipt→visible p50 35ms, **p95 192ms ≤250 PASS**, max 501ms.
- tabSwitchP95 **434ms ≤500 PASS** (eligible 3).
- inputFeedbackP95 **97ms ≤100 PASS** (eligible 1, single sample —
  borderline, not a population claim).
- providerWrite→envelope p95 6ms; envelope→receipt p95 604ms (n=228).

Scope unchanged: end-to-end = production emission → renderer
receipt/DOM observation; Task-card NOT MEASURED; paint NOT MEASURED.
n=1, no stability claim. The earlier 64MiB-blocked attempt remains
recorded above; this run supersedes it as preparation evidence.

## Final candidate validation note (2026-12-23)

Latest authoritative validation for the frozen final candidate
(`validation-v3-115534` under `$PI_SCRATCH_DIR`): agent-organization
product E2E PASS, 19 scenario results ok, provenance HEAD
`2b30d91d806a2228031eed3e2f710e5ba0ccc18a`, base `origin/main`
`e98d83a0…`. S8-DOCK-CONTROL segments steer-leaf, stop-leaf, and
stop-branch all PASS in this run (`notRunSegments: []`); S9 records
draft-persistence as not run (both composers are renderer-memory only
across restart; probed and consistent). Desktop suite in the same
validation: 5,532 tests / 5,522 pass / 10 fail (1 scanner flaky passes
isolated; 2 HEAD-baseline by static match; 7 baseline candidates not
proven). This note adds functional coverage at the final HEAD only:
it makes no performance claim for the product path, and no new
300 MB or long-soak product run was executed for the final candidate.

## P1.5 sustained full-product load profile (test-only, 2026-12-23)

A duration-paced sustained profile was added to the same product-path
harness (`--mode sustained`), reusing the real local fixture SSE ->
Runtime -> Main/Host -> Renderer path. No production code changed.

Design settled and implemented:

- Repeated bounded turns (not one 10-minute turn): each turn is the proven
  root -> workers -> DONE -> root-final cycle. Turn N>1 uses trigger
  `HV-PRODUCT-TRIGGER-T<n>`, turn-scoped tokens (`HVW01T2R1C00`...), a
  `sustained turn <n>` worker brief suffix, scoped root planning (prior
  DONE reports cannot satisfy the current turn), freshened reused
  `hv-task-N`/`hv-read-N-*` call ids, and a `turn=<n>` root-final suffix.
  Turn-1 strings are byte-identical to the legacy path.
- Payload-size control `--chunk-pad-chars`: the unique token stays first
  in every chunk (freshness marker retained), filler follows. Generated
  fixture bytes are never claimed as persisted bytes.
- Bounded telemetry: per-time-window distributions/counts/coverage
  (`--window-ms`), poll snapshots (`--poll-ms`) from Host summary
  (`session.get messageLimit=1` messageCount), native `.jsonl` sizes by
  stat only, fixture cumulative counters, and renderer scalar probes
  (rAF gaps, JS heap where measurable). Receipts/writes are drained per
  poll and analyzed in grace-bounded batches; the collector never retains
  all full text and never materializes the seed during polling.
  Exposure rotates over all worker tabs on its own cadence (`--rotate-ms`)
  with a real input probe; one away/back excursion (new session, then
  select back) runs from turn 2 on or mid-run. Beginning/middle/end
  sample windows are the first/middle/last populated windows, plus a
  terminal snapshot.
- Honest scopes: renderer receipt backlog is labelled preload-receipt
  count only (`RECEIPT_BACKLOG_SCOPE`), never a full-system queue.
  Task-card freshness is **NOT MEASURED** (not inferred from panel text),
  as are paint and live store rows. Growth is actual Host/native/fixture
  deltas between baseline and terminal snapshots.
- Final stop: exercised only if a turn is still in flight at cleanup and
  the real dock Stop seam probes present; otherwise recorded as not
  exercised. No new stop behavior. (Quick smoke: not exercised, normal
  completion.)
- Source evidence: sha256 of harness sources (including UNTRACKED files,
  flagged per file) plus built assets, captured before the run and
  diffed after (`provenance.sourceDrift`); drift was empty in the smokes.
- Fail-closed: missing Host snapshots in a writes window, fixture drain
  tripwire, drain/poll errors, unfinished per-turn markers/tokens, or
  existing correctness/budget failures fail the run. Existing budgets
  and the learned-once error classification are unchanged (known
  limitation: >1 turn at over-capacity worker counts can produce one
  admission rejection per turn, which the legacy classifier reports as
  unexpected — fail-closed evidence, not relaxed here).

Exact invocations (defaults are the initial-heavy tier):

```bash
# Initial-heavy: 20,001 rows / ~300MB seed / 166 dispatches / 12 workers /
# 12 tabs / 10 min active (NOT RUN in this slice)
node scripts/e2e-heavy-session-product.mjs --mode sustained --go \
  --json "$PI_SCRATCH_DIR/p15/sustained-full.json" \
  --artifacts "$PI_SCRATCH_DIR/p15/sustained-full-artifacts"

# Small-start grow-live: seed overrides; growth is measured from the
# baseline snapshot, never from generated bytes
node scripts/e2e-heavy-session-product.mjs --mode sustained --go \
  --seed-rows 401 --seed-target-bytes 440000 --dispatches 4 \
  --cached-tabs 2 --workers 2 --sustained-ms 30000 --max-turns 2 \
  --window-ms 10000 --poll-ms 1000 --rotate-ms 250 --timeout-ms 900000 \
  --json "$PI_SCRATCH_DIR/p15/sustained-quick.json" \
  --artifacts "$PI_SCRATCH_DIR/p15/sustained-quick-artifacts"
```

Verification obtained in this slice (main checkout, HEAD
`2b30d91d806a2228031eed3e2f710e5ba0ccc18a`, isolated temp
profile/workspace, local fixture only, no installs, no live-app contact):

- `node --test` focused suite (product + model-cap + sustained +
  seed-plan): 75/75 pass. New `heavy-session-product-sustained.test.mjs`
  (21 tests) covers config caps/guards, repeated-turn identities and
  scoping, pad marker retention, eligibility, window summaries,
  fail-closed coverage, rotation, paced-loop success/abort, stop
  decision, drift diffs, and fixture trim/counters/drain.
- `--check` (legacy and sustained): PASS, no Electron launched.
- Legacy isolated smoke (`--mode smoke --go`): PASS, budgets all pass,
  source drift empty — quick/standard defaults preserved.
- Sustained quick smoke (2 workers, 2 turns, small seed): PASS.
  2/2 turns, per-turn root-final/token checks true, usage pass
  (31,380 = 31,380), rotation 7 rotations, input p95 41ms, tab p95
  213ms, receipt->visible inconclusive (n=1 observed, 4 uncovered
  eligible — reported, not hidden), away/back ok, coverage complete,
  actual growth Host +7 rows / +8,647 native bytes (baseline->terminal
  snapshots), stop not exercised (normal completion), drift empty.

Readiness: the profile is ready for the operator-approved full run
(initial-heavy defaults above). Expected growth is measured, not
targeted: Host messageCount and native transcript bytes grow by the
persisted rows/bytes of each completed turn; fixture counters track
generated writes separately. The 300MB/10-minute run was deliberately
not launched in this slice.

Observable vs absent: observable = per-window freshness distributions
for exposed chunks, frame gaps, heap where measurable, fixture
throughput, input/tab samples, Host/native growth, per-turn
correctness. Absent = Task-card freshness, paint, live store rows,
full-queue depth, heap on engines without `performance.memory`.

### Audit corrections F1-F8 (2026-12-23) — supersedes earlier sustained claims

An independent audit found the first sustained smoke's PASS/coverage
claims overstated. Corrections applied (test harness only):

- F1 Verdicts separated: `result.verdict.correctness` vs
  `result.verdict.performance` vs sustained coverage. Top-level status
  can no longer imply PASS when performance failed/was inconclusive.
  Sustained mode is strict (budgets asserted; exit 2 on
  fail/inconclusive); legacy mode keeps historical exit behavior.
- F2 Coverage split into hostPoll / samples / duration. Beginning,
  middle, and end are PLANNED windows (from planned duration/window
  size) and each must carry meaningful eligible+observed samples.
  Poll errors, missing planned windows, or a max-turns cutoff fail
  coverage; a max-turns smoke is explicitly duration-incomplete.
  Duration planned/actual/completion-reason are recorded; completed
  turn reports survive loop errors (attached to the thrown error and
  the failure-path partial summary).
- F3 Eligibility stays tied to actual panel exposure intervals.
  Rotation runs on its own `--rotate-ms` cadence with dwell longer
  than token pacing; hidden workers are never counted observed.
  Chunk analysis grace exceeds the rotation dwell so visibility can
  be observed before analysis, without manufacturing samples.
- F4 Pre-prompt Host/native baseline and post-idle/settle terminal
  snapshots; growth labelled run-total baseline->terminal.
  Persistence latency is NOT MEASURED (no exact per-row Host
  persist-timestamp join on current seams).
- F5 Bounded retention everywhere in sustained mode: per-window
  sample arrays count-capped with drop counters, snapshots capped,
  chunk rows capped, result tab/input/exposure fields reduced to
  stats/tail, and fixture retained requests stripped of
  messages/tools payloads (byte cap enforced; identity precomputed).
- F6 Scoped correctness: per-worker/turn token evidence restricted
  to structured persisted fields (agentName/parentToolCallId/tool
  description/agentId); zero structured rows fail closed. Usage must
  be an exact pass in sustained mode — NOT MEASURED cannot succeed.
- F7 Provenance now includes `scripts/e2e/wait.mjs` and
  `scripts/e2e/heavy-session-config.mjs`; after-hashes + drift are
  also captured on the failure path.
- F8 Heap trend surfaced as bounded first/last/min/max with sample
  count, or explicitly labelled NOT MEASURED when
  `performance.memory` is unavailable.

Turn completion now requires the fixture-observed root final for
that exact turn (keyed by the emitted `turn=` suffix) plus idle:
idle alone ended the root turn after dispatch while workers were
still running, which leaked delegations across turns (cap refusals,
then CONTEXT_TOO_LARGE — documented product behavior, not changed).

60s intermediate run (401-row seed, 2 workers, rounds=3,
chunks/round=6, `--chunk-interval-ms 1800`, `--sustained-ms 60000`,
`--window-ms 15000`, `--poll-ms 2000`, `--rotate-ms 6000`,
no max-turns cutoff): correctness PASS (per-turn finals/tokens,
scoped workers 16+16 rows, usage exact, 0 error rows), coverage
complete (hostPoll/samples/duration; sample windows 6/6, 6/6, 6/6
eligible/observed), 2 turns, actual loop elapsed 88.5s, growth
Host +49 rows / +82,731 native bytes (pre-prompt -> post-settle).
Performance FAIL (reported, not relaxed): receipt->visible p95
53ms PASS; tabSwitch p95 505ms vs 500ms budget FAIL; input p95
196ms vs 100ms budget FAIL. Top-level INCONCLUSIVE, exit 2.
The earlier quick-smoke "PASS / coverage complete" wording is
superseded by this section.
 Verdict-precedence correction: the intermediate run above predates the
 final verdict wiring. `sustainedRunOutcome` is now the single runner
 wiring: correctness FAIL -> FAIL/1; performance FAIL -> top-level
 FAIL, exit 2 (never INCONCLUSIVE); performance inconclusive or
 coverage incomplete -> INCONCLUSIVE/2; all pass -> PASS/0. The same
 intermediate data (correctness PASS + performance FAIL + complete
 coverage) now reports FAIL/2, not INCONCLUSIVE. A focused wiring
 test (`F1 wiring precedence` in
 `heavy-session-product-sustained.test.mjs`) covers this through the
 actual result-wiring function with real budget-check arrays.
 Budgets are unchanged (receipt->visible p95 250ms, tab switch p95
 500ms, input p95 100ms).

 Final initial-heavy sustained run (2026-12-23; test-only harness, no
 product change): 20,001-row / 300,000,000-byte seed (166 historical
 dispatches), 12 cached tabs, 12 workers, rounds=3, chunks/round=6,
 `--chunk-interval-ms 3000`, `--chunk-pad-chars 6144`,
 `--sustained-ms 600000`, `--window-ms 60000`, `--poll-ms 5000`,
 `--rotate-ms 8000`, watchdog `--timeout-ms 3600000`. Seed import
 218.8s; session load 9.1s. Result: FAIL (exit 2) — sustained turn 3
 timed out waiting for the root final because the product turn ended
 in `error` state with `CONTEXT_TOO_LARGE` (211,938 input tokens;
 turns 1-2 completed at 170,544 / 195,772). This is fail-closed
 context admission under repeated-turn growth on the 300MB session,
 reported as a product finding; no workaround was applied and the
 measurement was not rerun. Completed windows 0-17 are preserved in
 the failure result: writes in windows 0-9 (124/186/46/144/150/38/24/
 124/194/36; 0 missing chunks; eligible/observed incl. 7/8 in window
 0 and 9/9 in window 4), then zero writes from window 10 while the
 turn-3 wait ran to its timeout; duration planned 600s, actual
 1,055.4s, completionReason=error, durationComplete=false. Coverage:
 hostPoll complete (128 snapshots, 0 errors, no missing summaries);
 samples incomplete (beginning 7/8 eligible observed, middle 9/9,
 end 0 eligible — no visible samples in the stalled end window;
 hidden workers were never counted). Window trend while active:
 receipt->visible p95 within budget; input p95 spiked to 322-432ms
 in windows 4-6 vs 100ms budget; tab-switch p95 spiked to 10.2s /
 20.8s in windows 0/4 vs 500ms budget; frame-gap p95 stayed
 ~15-17ms (reported, not gated); longtasks 0-15 per active window.
 JS heap (renderer, `performance.memory`) was flat at 86.4MB across
 128 samples (first=last=min=max; coarse platform quantization, so
 read as "no measured growth", not proof of zero allocation).
 Actual run-total growth (pre-prompt baseline -> terminal snapshot):
 Host +382 messages, +5,830,327 native transcript bytes; fixture
 1,066 writes / 4,426,330 write bytes / 191 requests, 0 fixture
 failures. Away/back exercised once (ok). Stop UI not exercised
 (failure path; cleanup via driver stop). NOT MEASURED: Task-card
 freshness (no stable independent identity on current seams),
 persistence latency, paint, live store row count, full-system queue
 depth (receipt backlog is explicitly renderer-only scope).
 Provenance: head 2b30d91d, 248 built assets hashed, 12 harness
 sources hashed incl. untracked; sourceDriftOnFailure empty.
 Owned test processes exited on cleanup; the user's live app was
 untouched. Two earlier detached launch attempts died within minutes
 during seeding (tool-call process-group reaping; no measurement
 resulted) and were superseded by the screen-detached run above —
 launch mechanics, not a product result.

 Small-start grow-live control (same worker rate/payload, 401-row /
 440,000-byte seed, 2 workers, 2 tabs, `--sustained-ms 120000`,
 `--window-ms 30000`): PASS — correctness PASS, performance PASS
 (receipt p95 65ms/250, tab p95 267ms/500, input p95 99ms/100),
 coverage complete (beginning 9/9, middle 10/10, end 10/10
 eligible/observed; hostPoll 45 snapshots, 0 errors), 2 turns in
 126.8s actual. Window trend flat: writes 28/28/32/28 (+8 settle),
 exact chunks 18/20/16/20, 0 errors; frame-gap p95 ~16ms throughout.
 Warm-memory characterization: renderer heap flat at 24.5MB across
 45 samples; actual growth Host +49 messages / +648,362 native bytes
 over the run — i.e. after warm-up, sustained repeated turns from a
 small start showed no measured heap growth and no per-window
 degradation in input/tab probes. Budgets were not changed for
 either run; the initial-heavy FAIL stands as the capacity finding.

Correction and harness revision (applied after the runs above; the
original result JSONs are unmodified and remain the evidence for
those runs):

- Token basis corrected: 170,544 / 195,772 / 211,938 are CUMULATIVE
  per-turn token totals persisted on the turn rows, not single-request
  sizes. Do not quote them as one request's context size.
- Time scope corrected: fixture writes occurred in windows 0-9 only
  (the first ~600s planned span); the run's 1,055.4s actual includes
  ~472s of post-error stall (windows 10-17, zero writes) because the
  product turn errored with `CONTEXT_TOO_LARGE` in window 9, before
  any fixture root final, and the old `waitTurn` waited out its full
  root-final timeout. Duration planned 600s remains the active span;
  1,055.4s must not be read as 17.6 minutes of active streaming.
  Only 2 turns completed.
- Heap honesty corrected: renderer heap was a constant quantized
  86.4MB (initial-heavy) / 24.5MB (grow-live) across all samples.
  A constant coarse `performance.memory` reading proves nothing
  about allocation stability; no "memory stable" inference is made.
- Tab timing corrected: the 20,751ms window-0 tab p95 is the total
  tab-probe duration (stable-click wait + click + panel-mount wait
  inside the shared helper). The original run recorded no
  decomposition, so this number must not be labelled a render stall
  or attributed to any single phase. The revised harness records a
  bounded decomposition (below); the original measurement stands
  undecomposed.
- Fail-fast `waitTurn` fix (test harness only, no product change,
  no new API): sustained `waitTurn` now polls the existing public
  seams (`agentGetStatus` + bounded latest-main-page session
  detail) and throws `SUSTAINED_ROOT_TERMINAL_ERROR` promptly when
  ALL hold: session observed running this turn, now idle, no
  executing delegations, and a NEW assistant error row since the
  turn baseline. Tool error rows (expected Task capacity
  rejections the root retries) never trigger it; idle alone never
  aborts a turn; a fixture root final still wins. Completed-turn
  reports and the terminal-error detail (code/row id/index/snippet/
  currentTurnId) are preserved on the failure path.
- Tab-probe decomposition (runner-side only; the shared
  `agent-organization-ui.mjs` helper is untouched): each probe now
  records `totalMs`, the runner-side dock resolve-check `resolveMs`,
  the remainder, and a capped raw tail per window
  (`tabProbeTimings`). Click-delivery and panel-mount sub-times
  inside the helper remain NOT MEASURED and are labelled as such in
  every window summary.
- Source identities are distinct: original runs used runner
  `d489f1da…` / sustained `9d91ba17…`; the revised harness is runner
  `b9902937…` / sustained `9100100c…` / sustained tests `4e96b282…`.
  The fix was applied after the original runs and the original
  result JSONs were not modified; revised-harness behavior is
  proven by unit tests only (no big load was rerun).
- Revised-harness verification: focused suites
  (`heavy-session-product`, model-cap, sustained, seed-plan)
  89/89 pass, including deterministic terminal-error regressions
  (context-error fail-fast, genuine in-flight not aborted,
  pre-start idle not aborted, tool/seed rows ignored, loop preserves
  completed turns) and tab-probe summary bounds; `--check` PASS.
  Legacy defaults unchanged. Full suite after this revision:
  NOT RUN.
- Baseline-failure attribution (validation report `9adb66db`):
  the 9 full-suite failures are HEAD identity/overlay/static
  baseline items, not candidate-caused; the production-scanner
  bound test passes isolated (parallelism flake). The full suite
  is therefore NOT green at baseline and must not be quoted as a
  candidate regression or as a pass.
 
## Controlled history-bytes pair (P1.5, 2026-12-23, n=1 per arm)

Question: at fixed 20,001 rows / 166 historical dispatches / identical
last-12 historical tab call ids, does seed *byte* size (22 MB vs
300 MB fixture JSON) change the sustained product path? Both arms ran
the exact previous heavy workload (`--mode sustained --go
--seed-rows 20001 --dispatches 166 --cached-tabs 12 --workers 12
--rounds 3 --chunks-per-round 6 --chunk-interval-ms 3000
--chunk-pad-chars 6144 --sustained-ms 600000 --window-ms 60000
--poll-ms 5000 --rotate-ms 8000 --timeout-ms 3600000`, max-turns 0 /
duration-paced) on the same current product/harness, sequentially in
persistent screen sessions, real local SSE/Runtime/Main/Host/Renderer,
isolated profiles, loopback fixture only. Only `--seed-target-bytes`
differed (Arm L 22,000,000; Arm H 300,000,000). No rerun for better
numbers; no harness/product change between arms (both results carry
empty `sourceDriftOnFailure` for harness and built assets; HEAD
`2b30d91d…`, main `94199205…`, host `c360eed0…` identical).
`pnpm build:js` before the pair produced byte-identical assets
(aggregate `8db33e9e…` before == after); focused harness tests
89/89 and `--check` PASS before launch. The sub-16613-row sweep was
not run (it changes seed shape). Artifacts:
`$PI_SCRATCH_DIR/p15bytes/{armL,armH}/` (failure-result.json,
extract.json, run.log, exit.txt), seed plan `seedplan.json`,
freeze snapshots `freeze-{before,after}.txt`.

Measured seed parity (pre-launch plan): both 20,001 rows (main 1,600 /
sub 18,401), 166 dispatches, identical historical targets
chains 154-165 (`heavy-product-20260901-task-<n>-0`), zero
relationship errors, main prose 95,472 B in both. They differ only
where bytes are allocated: L mainBytes 3,761,451 / subBytes
18,238,549 (tool 83.8%); H mainBytes 62,388,179 / subBytes
237,611,821 (tool 94.8%, subToolLarge 8,939 vs 7,545, subToolSmall
0 vs 1,394). Both mainBytes > 2 MB, so the rebuild gate fired in
both. L imported import-only (22,020,571 B request, native
22,947,638 B); H used bounded import-prefix+append (prefix 2,222,
appended 17,779, max request 33,466,791 B, native 301,330,999 B).

Load / tabs / rebuild: seedMs L 3,954 vs H 133,065; sessionLoadMs
553 vs 3,373; historical 12/12 opened in both (elapsed 4,351 ms vs
5,270 ms; per-tab 229-1,279 ms vs 264-1,797 ms, basis
`card-is-panel-open`). Rebuild accepted in both, checkpoint
persisted, 936 projected messages, and — decisively — the *same*
projected context basis: afterTokens 66,194 in both (L before
951,084; H before 17,701,148; estimate basis). Rebuild event
duration 390 ms vs 2,974 ms.

Active windows (pre-error; writes > 0): L windows 0-6, H windows
0-7. Per-window receipt→visible p95 stayed 46-73 ms in both arms
whenever eligible samples existed; eligible/observed coverage was
complete in most active windows (L: 17/17, 8/8, 14/14, 9/9, 5/5,
7/8; H: 8/8, 15/15, 2/4, 13/13, 0 eligible in window 4, 6/6, 3/5).
Frame-gap p95 stayed ~15-16 ms in both arms in every window
(active and post-error); long tasks were few (L 1-10/active window,
H 0-11). Input p95 was mostly 86-194 ms (L) / 86-142 ms (H) active.
Tab probes decomposed (revised harness): resolve p95 stayed small
(L ≤84 ms active; H ≤44 ms except one 1,217 ms window-2 sample),
so the large totals sit in the remainder (click delivery +
panel-mount wait inside the shared helper, still NOT MEASURED
separately): L active remainder p95 507 / 165 / 344 / 11,001 /
727 / 4,536 / 64 ms; H active remainder p95 up to 21,947 ms
(window 0, n=6), 17,190 ms (windows 5/6 tails), 2,924 ms total in
window 2. These totals are never labelled an end-to-end render
stall. n=1 per arm: no causal effect magnitude is claimed from
these single samples.

Outcome (identical in both arms): 2 turns completed; turn 3 ended
in product `CONTEXT_TOO_LARGE` (first occurrence L at +385 s =
window 6, H at +437 s = window 7, from the preserved transcript
error rows). The preserved error rows are byte-identical in scope:
requestBytes 483,699, requestMessages 1,065 in both — the error is
against the same post-rebuild projected context, not against seed
bytes. Per-turn cumulative root input tokens (persisted rows,
not single-request sizes): 170,544 (turn 1) → 195,772 (turn 2) →
211,938 (turn 3 error) in *both* arms, digit for digit; live
growth likewise identical (+382 Host messages; native +5,830,240 B
L vs +5,830,273 B H; fixture 1,066 writes / 4,426,330 B / 191
requests in both). Renderer heap was constant and coarsely
quantized in both (L 72.2 MB × 157 samples; H 410.0 MB × 127
samples; first=last=min=max) — that proves nothing about
allocation stability and is not quoted as "memory stable".
Post-error windows (L 7-14, H 8-15) had zero writes and are
grouped separately from active windows above; planned 600 s
actuals (865 s / 909 s) include the post-error wait and are not
active streaming time. Away/back exercised once per arm (ok);
stop not exercised. Task-card freshness, live renderer row count,
full queue depth, and paint remain NOT MEASURED.

Harness defect found live (both arms, not fixed mid-pair): the
revised root terminal fail-fast did **not** fire on the real path.
Both arms ended on the old-shaped `timeout waiting for sustained
turn 3 root final emitted` (600 s waitFor, runner line 992), with
`sustainedTerminalError: null`, even though the terminal
CONTEXT_TOO_LARGE rows are present in the preserved transcripts.
Evidence: the driver returns the IPC envelope data
`{status: {isRunning, …}}` (both arms' failureDiagnostics
agentStatus; production handler
`apps/desktop/electron/main/ipc/agent-ipc.ts:1159` returns the
sidecar `agent.getStatus` result, consumed elsewhere as
`{status?: AgentStatus}`), while the fail-fast reads flat
`status.isRunning` (`scripts/e2e-heavy-session-product.mjs:994-995`,
`assessWaitTurn` in `heavy-session-product-sustained.mjs:438`), so
`sawRunning` never becomes true on the real seam. The unit tests
feed the flat shape, which is why 89/89 pass while the real path
misses. Fail-fast latency on the real path is therefore the full
600 s timeout in both arms; no fix was applied between arms (that
would mix source identities), and the correction belongs to a
separate harness slice (unwrap `status.status` at the seam, with a
test shaped like the real payload).

Working-set reading: this pair does **not** demonstrate that
history bytes drive the sustained interaction cost. After the
product's own task-flow rebuild, both byte sizes project to the
same 936-message / 66,194-token context, the live turns are
identical, the context error recurs at the same request, and
active-window freshness/frame/input distributions overlap. The
only clearly byte-scaled costs are preparation-side: seed import
(4 s vs 133 s), cold load (0.6 s vs 3.4 s), rebuild projection
basis (beforeTokens), and the single largest tab-remainder tails
in H (undecomposed click+mount remainder, n=1). What remains
confounded: the rebuild erases the byte variable before the live
phase (by design of the gate), so this experiment cannot separate
"renderer working set scales with retained bytes" from "projected
context is byte-invariant after rebuild"; tab tails are single
samples on one machine. The unbounded-ownership concern therefore
still rests on code evidence (full materialization/rebuild
ownership), not on a demonstrated byte→stall mechanism from this
pair. See the decision addendum in
`heavy-session-remediation.md`.

## Correction: fail-fast terminal detection + tab-phase diagnostic (2026-12-23)

Correction to the fail-fast claim at lines 1244-1275 above: that claim
was **invalid on the real path**. The pair section (lines 1370-1390)
already recorded the live defect; this slice fixes it and proves it
live. Prior pair numbers are unchanged.

Root cause (confirmed in product source): the sidecar
`agent.getStatus` returns `{status: AgentStatus}` verbatim
(`packages/agent-runtime/src/sidecar.ts`), the main handler forwards
it (`apps/desktop/electron/main/ipc/agent-ipc.ts:1159`), and the
harness `invoke` returns `result.data`, so `driver.agentStatus`
handed every observer the envelope while all observers read flat
`isRunning`. Fix (harness only, no product change): one unwrap at
the single driver seam — exported `unwrapAgentStatus` in
`scripts/e2e/taskflow-harness.mjs`, applied inside
`driver.agentStatus`. All status observers (runner
`waitForTurnIdle`, fail-fast `waitTurn`, final-stop probe, failure
diagnostics recorder, harness `waitForIdle`) flow through that seam;
no flat/enveloped union shim exists anywhere. Regression: adapter-
contract unit test with a faithful enveloped fixture entering the
real unwrap seam into `assessWaitTurn` — RED pre-fix
(`unwrapAgentStatus is not a function`; raw envelope `.isRunning`
is `undefined`, pinned in the test) → GREEN post-fix.

Two further live defects surfaced during the terminal smoke and
were fixed in the same harness slice, each labeled by its smoke
iteration (intermediate harness states, not product behavior):

1. Sequential gating: `waitTurn` awaited the first-worker-request
   wait (120 s) before the terminal watch ever ran, so a
   context-admission error (which sends no model request) burned
   the full 120 s. Fixed as ONE poll loop over the existing seams:
   the worker wait is a 120 s deadline inside the loop; the loop
   exits on root final, throws the terminal error promptly, or
   throws the worker-timeout at its deadline. (A Promise.race
   version was tried first and rejected: losing waits kept polling
   timers alive after the result was written.)
2. Missed fast turns: a context-admission turn lasts ~1.7 s in the
   product DB (`turns` row started/ended 1,659 ms apart), shorter
   than the 2 s status poll, so `sawRunning` was never observed.
   Fixed with `sawTurnStarted`: running now, or `currentTurnId`
   changed vs the pre-prompt baseline captured in `sendTurn`
   (null baseline = fresh first turn); same-id idle never counts.
   The new-assistant-error-row requirement is unchanged.

Live terminal-error smoke (isolated Electron, loopback fixture, no
paid endpoint, no manufactured DB/state): sustained mode, seed
20,001 rows at 10 MB target (measured `mainBytes` 1,230,787 — under
the 2,000,000 rebuild gate, so **no rebuild ran**; exact semantics
are a context-admission terminal error: `CONTEXT_TOO_LARGE`, zero
model requests, `fixtureRequests: 0`). Result: fail-fast threw
`SUSTAINED_ROOT_TERMINAL_ERROR` with `sustainedTerminalError`
preserved (`code=CONTEXT_TOO_LARGE`, rowId/index/currentTurnId
recorded); sustained loop `actualMs` 5,006 (planned 120,000) —
prompt exit in ~5 s of loop time vs the prior pair's 600 s
timeouts and the intermediate iterations' 120 s worker timeouts.
Process exit code 1, clean; wall 115 s including launch, seed
import, historical tabs, and cleanup. Completed-turn preservation
is **not** re-proven live on this route (`turns: []`,
`completedTurns: 0` — the error is on turn 1); it is carried by
the unchanged `runSustainedLoop` preservation code and its unit
test (`sustainedTurnReports` retained on throw).

Tab-phase diagnostic (ONE short real run, no rerun for a better
number): 22 MB / 20,001 rows / 166 dispatches / 12 workers /
12 tabs, pacing 3000 ms, pad 6144, `--sustained-ms 120000`
(max-turns unlimited). Label: **truncated diagnostic, not a
sustained PASS** — one bounded turn completed (`completedTurns: 1`,
duration actual 134,763 ms planned 120,000 including turn tail);
verdict FAIL (`worker1PanelTerminal: false`; `inputFeedbackP95Ms`
116 > 100). Phase timings were decomposed through the existing
public helper via an additive, default-off observer at explicit
seams (resolve, dock expand, stable-wait start/ready with
rect+hit-test, pointer call/done around the real CDP click,
panel wait start/found); selectors, scrolling, click stability,
and assertions are unchanged, and no evaluate-click substitutes a
real click. 17 tab probes across 3 windows; per-phase maxima over
the whole run: expand 91 ms, stableWait 142 ms, pointer 65 ms,
panelWait 79 ms; resolve max 6 ms; total max 339 ms (slowest
sample: worker 8, `dock-row-open`, rect 454x39 at 538,400,
`hitOk: true`, phases 68/142/46/79 ms). The prior >10 s tab
delays were **not reproduced** in this window, so the phase cause
of those delays remains **UNKNOWN** — every phase stayed
sub-150 ms here (n=1, single short turn). Pointer delivery inside
the CDP call and panel content identity beyond presence remain
NOT MEASURED; `totalMs` is never a render stall.

Byte-pair semantics (correction of emphasis): the controlled pair
controls **disk bytes, not the current loaded hot set**. Both arms
project to the identical post-rebuild checkpoint (936 messages /
66,194 tokens), so the pair is **not** a direct renderer-scale
assay: matching checkpoints mean the live phase cannot separate
byte-scaled hot-set cost from byte-invariant projected context.
This does not erase the physical costs that do scale with bytes on
the preparation path (seed import 4 s vs 133 s, cold load 0.6 s vs
3.4 s in the pair).

Source/base/hashes for this slice: HEAD
`2b30d91d806a2228031eed3e2f710e5ba0ccc18a`, base `origin/main`
`e98d83a05f7ed048a1d54611e169dca450b59579` (both live runs report
`sourceDrift: null`; hashes frozen before/after, identical).
Files (sha256): `taskflow-harness.mjs` `be6d7033…`,
`agent-organization-ui.mjs` `fc66f0b7…`,
`e2e-heavy-session-product.mjs` `466a9afd…`,
`heavy-session-product-sustained.mjs` `1c21683d…`,
`heavy-session-product-sustained.test.mjs` `5275686a…`.
Focused suites (`heavy-session-product`, model-cap, sustained,
seed-plan): 91/91 pass (89 prior + adapter-contract + tab-phase);
`node --check` PASS on all touched files. Full suite/build:
NOT RUN (test-harness-only change; bundle unchanged). Legacy
helper callers are unaffected (observer defaults off); a legacy
smoke run was not executed in this slice — residual risk noted,
covered by helper default-off construction plus unit tests.

---

## Serial real-product diagnostic pass: task-card freshness + working-set probe

Scope: test-harness only (`scripts/e2e-heavy-session-product.mjs`,
`scripts/e2e/heavy-session-product-{recorder,sustained,model,config,taskcard}*.mjs`,
additive title-boundary matching in `scripts/e2e/agent-organization-ui.mjs`).
No production code was changed in this pass; the built assets under test are
unchanged (see identities below). Legacy defaults are unchanged: without
`--card-diagnostic` / `--working-set-probe` the runner reports only the three
legacy budgets, card `disabled`, working-set NOT MEASURED (re-verified by a
plain legacy smoke PASS after the matcher fix).

### Diagnostic contract (opt-in)

- `--card-diagnostic --card-budget-ms <n>`: measures, per Task delegation
  segment, the receipt→DOM freshness of the subagent task card. The oracle is
  independent of production formatting: expected Turns / Tool calls are taken
  from the actual runtime `message_end` tool-result payload
  (`details.toolCalls`, bounded turns), joined on concrete
  delegation/message identity resolved from actual started receipts. Repeated
  root `hv-task-N` names across rounds are handled by pinned
  delegation/message/revision identity — names alone are never assumed unique.
  Usage is aggregated only when no per-worker join exists; it passed exactly
  in both stages. The context gauge is **not independently validated**
  (no independent per-worker context oracle) and is reported as such.
  Cells are classified fresh / same-value / hidden-not-visible / superseded /
  missing / ambiguous; no null is coerced to 0 and missing or ambiguous cells
  fail closed (inconclusive), never pass. Fixture emission→snapshot,
  envelope→preload receipt, and receipt→DOM are reported as separate seams;
  where a source clock is missing, no exact origin is invented. Host queue /
  store / paint durations remain NOT MEASURED. Eligibility requires the
  selected session active and the card mounted and visible by actual rect
  intersection; the diagnostic wheel navigation is labelled diagnostic and
  never manufactures samples for cards never exposed.
- Tab timing is identity-bound: a probe is ready only when the panel header
  matches the expected worker title (title-boundary match, so "Heavy worker 1"
  does not match "Heavy worker 12"), with loading/error/hydration status and
  loaded+mounted range recorded. Panel presence alone is NOT ready.
- `--working-set-probe`: sets `window.__PI_WORKING_SET__ = 1` via CDP before
  polling the existing scalar endpoint
  `window.__PI_DESKTOP__.getRendererWorkingSet(sessionId?)`
  (schema `renderer-working-set/v1`) and deletes the flag on normal finish and
  in the runner's finally path; pages close with the isolated Electron.
  Trust model: audited CDP main-world read of scalar counts only — no raw
  content, no HTTP Network capture for IPC, no store global installed by the
  harness. `bytes.status` is `not-measured`; tail-8 UTF-16 units/row counts
  are NOT a total byte estimator and must not be summed into bytes. Cache,
  retained-transcript, and active rows alias the same rows and must never be
  summed as unique entries.

### Stage A — short smoke diagnostic (PASS)

Command: `node scripts/e2e-heavy-session-product.mjs --mode smoke --go
--card-diagnostic --card-budget-ms 250 --working-set-probe` (isolated profile,
local SSE fixture, real runtime/Host/main/renderer). Result: exit 0,
correctness + performance PASS, elapsed 15,620 ms, source drift none.

| Budget | p95 | Budget ms | Result |
| --- | ---: | ---: | --- |
| receipt→visible | 52 | 250 | pass |
| tab switch | 393 | 500 | pass |
| input feedback | 10 | 100 | pass |
| task-card receipt→DOM | 31 | 250 | pass (eligible 6) |

Task card: measured, 6/6 cells fresh (2 workers × rounds 1–2 segments),
receipt→DOM p50 20 / p95 31 / max 31 ms; envelope→receipt p95 7 ms; dropped 0
(4 settlement-duplicate extra receipts expected); usage aggregates exact for
both workers; context not-independently-validated. Working set: 1 sample,
0 errors, identity true, `bytes.status = not-measured`; activeMessages 412,
retainedTranscriptRows 412, subagentHistory 3 entries / 184 message rows,
session cache 1 entry. New-tab check confirmed identity-bound readiness
(expected worker title + history loading/hydration), not panel presence.
Diagnostic wheel event: cards already in viewport (0 ticks), labelled
diagnostic.

### Stage B — representative 120 s evidence run (FAIL, reported not rerun)

Profile: 20,001 seed rows / 22 MB target, 166 dispatches, 12 cached tabs,
12 workers, 3 rounds × 6 chunks, chunk interval 3,000 ms, pad 6,144,
sustained 120,000 ms, poll 15,000 ms, `--card-diagnostic
--card-budget-ms 250 --working-set-probe`. This is a 120 s / 1-completed-turn
evidence run (final bounded turn overran); it is **not** a 10-minute stability
claim. Three runs were executed; runs 1–2 failed on harness defects corrected
in the single allowed correction cycle (title-substring matcher and a
terminal-poll starvation), run 3 is the frozen-source evidence:

| Budget | p95 | Budget ms | Result |
| --- | ---: | ---: | --- |
| receipt→visible | 63 | 250 | inconclusive (eligible 22, uncovered 1) |
| tab switch | 37,895 | 500 | **fail** (eligible 15) |
| input feedback | 55 | 100 | pass |
| task-card receipt→DOM | 3,207 | 250 | inconclusive (eligible 16, uncovered 4) |

Correctness: FAIL on `worker1PanelTerminal` only. All 12 workers' done
markers and tokens persisted; usage persisted 522,824 = emitted 522,824
(64 rows); root final turn 1 present; 1 expected admission rejection
classified; renderer exceptions 0; fixture failures 0. The terminal check
opened worker 1 by harness, polled 113 times over 30,232 ms, and the panel
identity stayed "Heavy worker 12" (HVW01-DONE absent from that panel).

Task card: inconclusive — 48 cells: fresh 16, unmeasured-not-visible 28,
stale-uncovered 4, ambiguous 0, failed 0. Fresh receipt→DOM latencies are
mostly 18–49 ms with two slow outliers (HVW05 segment 3: 3,175 ms; HVW06
segment 3: 3,207 ms) during rotation churn; envelope→receipt across 48
receipts p50 11 / p95 31 / max 49 ms; dropped 0; usage aggregates exact for
all 12 workers; context not validated. Cards of later workers were never
exposed by the labelled diagnostic navigation and are honestly
unmeasured-not-visible — no samples were manufactured and no gate relaxed.

Tab probes: window 0 — 11 probes all identity-ready (ready p95 1,586 ms;
presence p95 74 ms; total p95 2,062 ms). Windows 1–2 — worker 11, worker 1,
and worker 2 probes each timed out at ~30 s with the panel identity stuck on
the previously open worker while panel presence returned in 4–55 ms; worker
12 ready in 20 ms. Interpretation is bounded: late rotation opens after
workers complete do not switch the open panel identity within the bounded
wait (dock rows gone; task-card fallback click did not change the open
panel). Whether this is a product routing defect or a harness-path limit is
**not** decided by this evidence; the 30 s identity timeouts inflate the
tabSwitch p95 and starved the terminal check.

Working set: 13 samples, 0 errors, identity true in every window,
`bytes.status = not-measured`. Window 0: activeMessages 1,296→1,361,
retainedTranscriptRows identical (alias, not additive), cache rows alias the
same rows (1 entry), projection entries 10→12, visible 100→113,
subagentHistory 12 entries (messageRows last 360, observed max 1,307 spike).
Window 1: active 1,407, cache 2 entries, projection visible 116,
subagent message rows 183. Window 2: active 1,412, visible 117, subagent
message rows 185. Contrast with disk: seed 20,001 rows /
nativeTranscriptBytes 22,947,638 plus run growth 1,943,106 bytes (128 host
messages). The renderer working set is windowed (~1.4k rows); disk corpus
size is not the renderer working set, and no total bytes are inferred from
tail-8 UTF-16 units.

### Identities (Stage B run 3, frozen source, drift none during run)

- Tested source: HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a`, base
  `origin/main` merge-base `e98d83a05f7ed048a1d54611e169dca450b59579`;
  parent pre-build validation `validation463a3764` (build + 168 tests / lint /
  typecheck pass, source drift 0). Manifest
  `$PI_SCRATCH_DIR/manifest-after.json`; combined source `1e40dc09…`,
  combined built `4b9f9d5a…` (parent formula; individual key hashes below
  match exactly).
- Built assets (unchanged through Stage B): renderer index `a8c2774a…`,
  main `94199205…`, host-core `c360eed0…`.
- Harness files (sha256 prefixes, frozen before run 3): runner
  `2dab2325…`, recorder `275ebacf…`, config `ca02067c…`, model `1ade3da2…`,
  sustained `fcbdb5bc…`, taskcard `05bbc1a1…`, taskcard test `df389432…`,
  agent-organization-ui `b078cad8…`.
- Environment: macOS darwin-arm64, node v24.12.0, isolated Electron profile;
  the user's live `/Applications/PI-Desktop.app` was untouched. No
  `PI_DESKTOP_CAPTURE` env; the working-set gate used
  `window.__PI_WORKING_SET__` via CDP only.
- Results (scratch, preserved on FAIL by design):
  `$PI_SCRATCH_DIR/stageA/result.json` (PASS),
  `$PI_SCRATCH_DIR/stageA/legacy-plain.json` (plain smoke PASS),
  `$PI_SCRATCH_DIR/stageB/result{,2,3}.json` (run 3 = evidence above) with
  preserved temp roots under `$PI_SCRATCH_DIR/stageB/tmp/`.

### NOT RUN / not measured

- 10-minute sustained soak: NOT RUN (120 s / 1-turn evidence only).
- Full 19-scenario ceremony: NOT RUN (no concrete risk beyond the plain
  legacy smoke, which passed; focused harness suites 100/100 pass at final
closeout freeze — the earlier 97/97 figure described superseded hashes and
is withdrawn (see "Final closeout correction" below).)
- Rebuild after the harness-only matcher fix: NOT RUN (built-asset hashes
  proven unchanged; fix touches test harness only).
- Host queue/store/paint durations: NOT MEASURED. Context gauge: not
  independently validated. Working-set total bytes: NOT MEASURED.

---

## Final closeout correction (supersedes labels above; artifacts unaltered)

Review correction after the diagnostic pass. Stage A/B result files are
preserved exactly as recorded; only their interpretation is corrected here.

**Receipt→DOM latency is an upper bound, not an exact distribution.** The
bounded sampler cannot prove continuous selected+visible eligibility between
a receipt and the first sample observing the expected figures (away/guard
excursions, hidden intervals, and no-sample gaps are unobserved). The model
now records `receiptToDomUpperBoundMs` (receipt → first observed-expected
sample) with `receiptToDomBasis: "upper-bound"`; `receiptToDomMs` is always
null/count 0 and the `--card-budget-ms` opt-in gate is NOT EVALUABLE:
inconclusive fail-closed (never pass, never latency-fail), while a `failed`
card summary (wrong final figures / usage mismatch) still fails. "Fresh"
means the expected figures were observed at that sample — not a freshness
guarantee or bound. New focused tests cover receipt→away→late-match,
hidden→exposed, and no-sample-gap cases (upper-bound preserved, never zeroed
or silently dropped).

Corrected Stage B (run 3) readings:

- Cards: 16 fresh / 28 unmeasured-not-visible / 4 stale-uncovered of 48.
  The two ~3.2 s values (HVW05/HVW06 segment 3) are **observed-after-gap
  upper bounds**: those receipts arrived before an away+guard excursion and
  the first eligible sample came just after the guard — they are NOT direct
  evidence of delayed DOM update. The 4 stale-uncovered cells remain
  missing progress evidence, not a proven product defect. With n=16,
  nearest-rank p95 (`ceil(0.95·16)−1` = index 15) equals the max by
  construction; the reported p95 3,207 ms is that maximum upper bound.
- Tab identity: late rotation probes left the old panel identity unchanged
  within the 30 s bounded wait. This remains explicitly unresolved between
  harness path and product routing — there is no click-handler
  acknowledgement on this seam, and no route repair is claimed.
- Working set (13 samples, 0 errors, identity true): activeMessages
  1,296→1,412 (win0 1,296→1,361; win1 →1,407; win2 →1,412); projection
  entries 10→12, visible 100→117, history 9→11; subagentHistory entries 12,
  messageRows first 1,307 → end 185 (max 1,307). active = retained = cache
  rows = snapshot positions are aliases of the same rows and must never be
  summed. `sustainedCoverage: "complete"` means host-poll/duration
  completeness only — NOT visible/working-set sample completeness: the
  beginning and middle samples fall in window 0 and the end window has a
  missing sample. The 1,296→1,412 growth over this short one-turn run is a
  count observation, not eviction proof. Accepted trust: the audited
  main-world CDP scalar gate (`window.__PI_WORKING_SET__`, set before poll,
  deleted after); `bytes.status = not-measured` — no total-byte claims.
- Stage A "taskCard pass p95 31/250" above is superseded by the upper-bound
  label: the 31 ms was an n=6 nearest-rank maximum bound under the old
  field name, not an exact-latency pass.

Minimal implementation boundary (recommendation only): P3 is **not** proved
by this evidence. Before any implementation, obtain (a) real loaded-live
growth beyond this one-turn window and (b) a target click acknowledgement
for the late tab-open path. Do not add persistent collection for this.

Final verification (this closeout, current hashes):

- Tests (exact command per file: `node --test <file>`; log
  `$PI_SCRATCH_DIR/closeout-tests-final.log`): harness suites
  heavy-session-product 30/30, taskcard 23/23 (incl. 3 new upper-bound gap
  tests), sustained 37/37, model-cap 10/10 = **100/100**; related desktop
  suites renderer-working-set-diagnostics 8/8, transcript-projection 34/34,
  session-runtime-updates 23/23, renderer-review-fixes 7/7 = 72/72.
  Combined relevant: **172/172**. This supersedes the earlier "97/97"
  claim, which described superseded file hashes and is withdrawn.
- `node --check` PASS (runner, taskcard, recorder, taskcard test);
  runner `--check --mode smoke` exit 0 PASS and `--check --mode sustained`
  exit 0 PASS (logs `closeout-check-{smoke,sustained}-final.log`); the
  synthetic budget-gate now asserts the upper-bound inconclusive semantics.
- One final small opted-in Electron smoke (`--mode smoke --go
  --card-diagnostic --card-budget-ms 250 --working-set-probe`, result
  `$PI_SCRATCH_DIR/closeoutSmoke/result.json`): exit 0, correctness PASS;
  card gate `inconclusive`, basis `upper-bound`, evaluable false, upper-bound
  p95 25 ms (n=6) — the changed recording exercised live, no pass sought.
- Manifest recomputed after final test-only corrections
  (`$PI_SCRATCH_DIR/manifest-closeout.json`, established `manifest.mjs`):
  vs validation `manifest-after.json`, product source groups diffs **0**,
  builtAssets diffs **0** (no rebuild; built hashes unchanged prove it);
  relevant diffs exactly 5 harness files (runner, taskcard, taskcard test,
  recorder, agent-organization-ui). Final harness freeze (sha256):
  runner `d0548f1c…`, taskcard `f93b0795…`, taskcard test `6c25836d…`,
  recorder `7637bc09…`, config `ca02067c…`, model `1ade3da2…`,
  sustained `fcbdb5bc…`, agent-organization-ui `b078cad8…`
  (log `closeout-harness-freeze.log`).
- Base/env unchanged: HEAD `2b30d91d…`, base
  `e98d83a0…` (origin/main), darwin-arm64, node v24.12.0, isolated profile;
  live user app untouched; harness processes cleaned up. NOT RUN: 10-min
  soak, full 19-scenario ceremony, rebuild (no product change).

---

## Latest update: counted-copy baseline, corrected click helper, one-run built candidate

Docs-only update. Prior attempts and results above are preserved
unchanged as historical evidence; this section adds the latest run and
does not rewrite them. No repeat run was made for this update, and no
technical conclusion beyond the facts stated here is added.

- Tested source: HEAD `2b30d91d806a2228031eed3e2f710e5ba0ccc18a`,
  manifest-aligned built candidate; only the helper drifts
  (`scripts/e2e/agent-organization-ui.mjs` and
  `scripts/e2e/agent-organization-click-diagnostic.test.mjs`) are
  current relative to the prior closeout manifest.
- Base: `origin/main` merge-base
  `e98d83a05f7ed048a1d54611e169dca450b59579`.
- E2E suites: one sustained heavy-session product run
  (`scripts/e2e-heavy-session-product.mjs --mode sustained`, card +
  click diagnostics and working-set probe opted in; 20,001 seed rows /
  22,000,000 B target / 166 dispatches / 12 cached tabs / 12 workers).
  Focused operation-count and click-helper suites cited below are
  unit/diagnostic evidence, not this E2E run.
- Result: FAIL — correctness FAIL and performance FAIL (single attempt,
  no rerun). Budgets: `tabSwitchP95` 32,223 ms vs 500 ms FAIL;
  `receiptToVisibleP95` 75 ms vs 250 ms pass; `inputFeedbackP95`
  51 ms vs 100 ms pass.
- Environment: darwin-arm64, Node v24.12.0, isolated temp
  HOME/profile/workspace, loopback fixture model only, no paid API;
  main `94199205…`, renderer index `92684e0e…`, host `c360eed0…`;
  build/source 249/249 artifact identities proven (249 built assets
  identical before/after; during-run `sourceDrift` empty for both
  harness and built assets). Workers' DONE markers and tokens are
  persisted; the run's processes were disposed on cleanup.

### Counted copy baseline at 1k / 4k / 16k (operation counts, not wall time)

Measured end-to-end wiring
(`apps/desktop/test/transcript-loaded-history-growth-diagnostic.test.mjs:60`):
whole source-array copies are O(N), snapshot block-list copies are
O(N/64) (64-row blocks), and cache scans are now zero on the registered
path at every size:

| Scenario | n | Source-array copied (O(N)) | Block list copied (O(N/64)) | Cache scans now (preserve+marker) | Cache scans before |
| --- | ---: | ---: | ---: | --- | --- |
| text-replacement | 1,000 | 1,000 | 16 | 0+0 | 1000+1000 |
| text-replacement | 4,000 | 4,000 | 63 | 0+0 | 4000+4000 |
| text-replacement | 16,000 | 16,000 | 250 | 0+0 | 16000+16000 |
| tail-append | 1,000 | 1,000 | 16 | 0+0 | 1001+1001 |
| tail-append | 4,000 | 4,000 | 63 | 0+0 | 4001+4001 |
| tail-append | 16,000 | 16,000 | 250 | 0+0 | 16001+16001 |
| mixed | 1,000 | 2,004 | 32 | 0+0 | 1003+1003 |
| mixed | 4,000 | 8,004 | 126 | 0+0 | 4003+4003 |
| mixed | 16,000 | 32,004 | 502 | 0+0 | 16003+16003 |

Cache-scan zero is structural proof, not a timing measurement: the
immutable snapshot now carries an exact `projectedChildCount`
(`apps/desktop/src/lib/session-transcript-updates.ts:41`, built at
`:250`, maintained by delta/insert/append at `:370`, `:515`, `:563`),
and consumers read it via `snapshotHasProjectedChildRows`
(`:51`) instead of scanning — see
`apps/desktop/src/stores/runtime/session-runtime.ts:255` and
`apps/desktop/src/lib/session-transcript.ts:479`. The registered
snapshot's exact count proves presence/absence, so neither the
`preserveFullChildRows` scan nor the normalized-marker scan runs on
the measured publication (0 at every size above; the earlier
`(n+n)`-style baseline is preserved in the diagnostic header at
`transcript-loaded-history-growth-diagnostic.test.mjs:42`). Residual
source copies remain: the O(N) source-array copies and O(N/64)
block-list copies in the table above are unchanged. These pins record
the current baseline; they are not a complexity budget and not wall-time
evidence.

### Click helper: cause evidence and the corrected sequence

Cause evidence from the previous diagnostic worker: worker 1 was
stable as `hv-task-1`, but the actual delivered click landed on
`hv-task-12`, because the resolver scrolled during each poll —
`scrollIntoView` on every measurement poll shifted the virtualized
list under the sampled rect between the stable check and pointer
delivery (`scripts/e2e/agent-organization-ui.mjs:66`).

The helper now settles first, then measures without moving the page,
and binds the diagnostic before the final verify
(`realClickIn`, `scripts/e2e/agent-organization-ui.mjs:305`):

1. Settle (scrolling allowed once) until the target is found and in
   viewport (`:314`).
2. No-scroll measurement polls (`__orgNoScroll`, `:71`, `:315`): a
   poll counts only when identity *and* rect are unchanged across two
   polls (`:324`).
3. Bind (`beforePointer`, e.g. diagnostic install) runs *before* the
   final verify (`:339`), so an identity flip during the bind await is
   still caught.
4. Final no-scroll verify immediately before pointer delivery
   (`:344`): same identity and same rounded rect, else an explicit
   `verify-mismatch` failure (`:354`) and the pointer is never
   delivered. `driver.realClick` runs only after verify passes
   (`:372`).

Capture honesty is unchanged: passive capture records that pointer
events reached the document and whether the target resolved to the
stable identity; it does not prove a React `onClick` handler was
invoked (`:380`, `handlerInvoked: "not-proven-by-capture"` at `:424`).
No React handler invocation is proven by capture in the run below.

### Latest one-run click records (11) and qualifications

Receipts: target 9, none 2, other-target 0. Visible effects:
target-panel-open 2, other-panel 8, timeout 1. Qualifications, as
recorded:

- Dock entries lack a `messageId` (`expectedMessageId: null`,
  `dockRowMain: true` on the rotation records), so a null-expected
  `other-panel` reading is not proof of a mismatch.
- Worker 9 and worker 10 were task-card targets with correct identity
  (`hv-task-9` / `hv-task-10`); the panel opened for each
  (`visibleEffect: target-panel-open`).
- Worker 11 captured zero events (`eventCount: 0`, receipt `none`,
  visible `timeout`) despite `realClickIn` completing with no
  `runError`; this is recorded as unexplained.
- Terminal worker 1 fails before any stable target is reached (no
  click delivered; receipt `none`, `eventCount: 0`), and
  `worker1PanelTerminal` is still false. This remains the correctness
  FAIL; persisted DONE/tokens do not substitute for the DOM gate.
- Working-set/activity rows: 13 samples, 0 errors — clean samples,
  recorded without numeric cause attribution to the tab-switch or
  click outcomes above.

Observation limits (retained explicitly):

- Capture coverage is partial: 11 of the rotation + terminal records
  were captured; the worker-8 rotation record is missing. Do not
  claim all-click coverage from these 11 records.
- The failed representative run's artifacts directory is empty and
  holds no screenshots. Do not claim screenshot evidence for this run.
- Zero captured events is not equated with a proven OS/input failure.
  The next bounded question is input-driver / window / page
  lifecycle; no attribution is made yet, and no further runs were
  made in this update.

No other docs changes in this update beyond this section and the
matching remediation addendum in `heavy-session-remediation.md`.

---

## Latest append: click-record completeness fix in migrated worktree (NOT RERUN)

- Migration location: this update was made only in the independent
  worktree `pi-desktop-heavy-session` (branch
  `jorkey/fix/heavy-session-20260927`), not in the main checkout.
  `git status --porcelain -uall` reports 119 entries there
  (`git status --short` collapses untracked entries to 117); neither
  count indicates deleted inherited files, and no inherited drift was
  observed or touched in this update.
- Record blind spot found in the click diagnostic: events arriving
  more than 30 s after install, or beyond the retained 24-event bound,
  were silently discarded, and a missing/failed record read back as
  receipt `none`. Worker 11's `eventCount: 0` therefore cannot
  distinguish "never delivered" from "delivered but not recorded";
  that historical record remains **indeterminate**, not a proof of
  non-delivery.
- Bounded fix (test harness only, `agent-organization-ui.mjs`): the
  same in-page record now counts every seen event first, then drops
  by reason into saturating scalars (`droppedExpired`,
  `droppedOverCapacity`, `droppedUnarmed`; no event bodies beyond the
  retained 24), records install/bind timestamps and the bound
  messageId, and the assessment reports `evidenceCompleteness`
  (`complete` | `partial` | `indeterminate`) with `evidenceReasons`.
  Install failure, a missing record, or a failed/mismatched bind now
  yield receipt `indeterminate`, never `none`. The real-mouse path,
  original assertions, and budgets are unchanged; arming still runs
  via the existing `beforePointer` before the final no-scroll verify,
  and no await was added between verify and input.
- Verification: `node --check` on both scripts and
  `node --test scripts/e2e/agent-organization-click-diagnostic.test.mjs`
  pass 27/27 (including the existing realClickIn regressions). No
  Electron/Desktop/Rust/full-suite run was made for this fix.
- **NOT RERUN**: no new heavy-session product run was executed for
  this change, so no new numbers below replace the historical
  results above. Worker 11 attribution remains open until a future
  opted-in diagnostic run produces a `complete`/`partial` record.

No other docs changes in this update beyond this append and the
matching remediation addendum in `heavy-session-remediation.md`.

Latest append: Stage B worktree sustained run (single run, FAIL —
no rerun, no product change)

- Location and provenance: this run executed only in the independent
  worktree `pi-desktop-heavy-session` (worktree branch
  `jorkey/fix/heavy-session-20260927`). The main (source) checkout
  `~/workspace/repos/pi-desktop` is on branch
  `jorkey/integration`; at the time of this run both checkouts were
  at the same HEAD
  `2b30d91d806a2228031eed3e2f710e5ba0ccc18a` (unchanged through the
  run in the worktree; ignored files retained), and the main
  checkout was already clean at precheck and postrun and was not
  touched by this run or this docs update. The original 119
  main-checkout items
  (68 modified + 51 untracked) were carried into the worktree
  (117 `git status --short` entries; untracked collapsing accounts
  for the count difference) and are also recoverable from stash
  `5bb9aa7394e1ba21f98d2072f5f56326f71deebe`, mirrored by
  `refs/backup/heavy-session-main-2b30d91d806a`.
- Builds for this candidate: JS from current worktree source
  (main bundle sha256 prefix `94199205…`, renderer index prefix
  `92684e0e…`); an independently built Host debug binary with no
  debuginfo (sha256 prefix `b8994592…`, full
  `b899459289ea945ac850be607c01816716fea7115560ede4be052f45e7d0a393`)
  is an explicitly new candidate and is **not** a speed comparison
  against any earlier Host binary.
- Run (exactly one): `sustained` mode, 22 MB / 20,001 history rows,
  166 dispatches, 12 workers, 12 cached tabs, 120 s sustained.
  Result: `$PI_SCRATCH_DIR/stageBWorktreeCompleteness1/result.json`;
  elapsed 237,470 ms, exit 1, correctness **FAIL**, performance
  **FAIL**, sustained coverage `complete`.
- Correctness detail: all 12 workers reached DONE with tokens
  persisted; persisted usage total == emitted total ==
  522,824. The sole correctness failure is
  `worker1PanelTerminal = false`: the terminal Worker 1 panel
  never became clickable (control found outside the viewport), so
  the terminal click was fundamentally never issued — there was
  no delivery to assess, not a delivered-click failure.
- Performance detail: tab-switch p95 32,250 ms (budget 500 ms,
  FAIL); input p95 77 ms (budget 100 ms, PASS). Message-body
  receipt-to-visible p95 112 ms (budget 250 ms) is **inconclusive**,
  not a pass: 17 eligible chunks of 228, 1 uncovered. Task-card
  receipt-to-visible is an upper bound only and is **not
  evaluable** this round (0 directly measured receipts; the
  23-receipt upper-bound series must never be reported as a
  pass/fail latency).
- Working set (probe): active messages 1,296 → 1,412 and visible
  messages 100 → 117 across the run. This is the renderer window,
  not the full on-disk history (20,001 rows).
- Click diagnostics: all 14 click records are present with
  `evidenceCompleteness: complete` and zero drops of every kind
  (`droppedOverCapacity`/`droppedExpired`/`droppedUnarmed` all 0;
  seen == stored). All labels are present; the Worker 1 rotation
  label occurs twice (duplicate). For Worker 11
  (`rotation-worker-11`): expected == bound == `hv-task-11`,
  listener installed and cleaned up, armed before input, yet
  seen 0 / stored 0 events. Therefore, in this round the recorded
  "no event arrived at this document's capture listener" outcome
  was **not** caused by recording filtering or drops. It still
  does not identify where the chain stopped: actual CDP input
  delivery, target window/page, and browser hit-processing remain
  unobserved, so this round does **not** prove a routing or React
  handler error.
- Dock records must not be conflated with task-card records: the
  dock-row observations (including Worker 1 rotation) have
  `expected = null` / `bound = null`, receipt `target`, and a
  `other-panel` visible effect. Unchanged pre/post panel state on
  a dock record is likewise insufficient to prove a handler error.
- Evidence limits: the failed run's artifacts directory is empty —
  there are **no screenshots** from this round, and none are
  claimed. Retained evidence is the result JSON above plus the
  preserved temporary profile root recorded in it
  (`pi-heavy-product-e2e-4gtWD4` under the session scratch `tmp/`
  directory). The missing screenshots remain an open evidence gap;
  no unmeasured OS-level state is attributed as cause.
- Hygiene: pre/post source and built-asset fingerprints show no
  drift (`sourceDrift` empty), the worktree source stayed clean of
  run-induced changes, and no Electron/test-Host processes were
  left running after the run. Prechecks and build/node checks for
  this round passed: click-diagnostic tests 27/27, JS build, and
  `node --check` on the harness scripts.
- **NOT RUN** in this round: the full desktop suite, the complete
  agent-organization suite, and any long-soak run. This single
  FAIL result does not overwrite or supersede the historical
  results recorded above.
- Next step (bounded, deliberately narrow): trace the input
  protocol → document gap — CDP delivery, target window/page
  identity and window lifecycle, and browser hit processing — for
  the task-card path. No product refactor and no rerun-to-green
  are authorized by this append.

No other docs changes in this update beyond this append and the
matching remediation addendum in `heavy-session-remediation.md`.

---

## Latest append: protocol-ack to document-capture gap closed (driver fix, no product change)

Facts below were measured in the independent worktree
`pi-desktop-heavy-session` (branch `jorkey/fix/heavy-session-20260927`,
HEAD `2b30d91d806a…`; the main checkout was verified clean before and
after and was not modified). No product code changed; the fix is in
the test-only driver (`scripts/e2e/agent-organization-ui.mjs`) plus
its regression tests. No `pnpm build:js` was run (no product source
changed). Scratch probe scripts under `$PI_SCRATCH_DIR/clickprobe1/`
were temporary instrumentation, are not part of the tree, and no
production test state was left behind; the copied heavy profile used
by the probes (`clickprobe1/heavy-copy/`) was deleted after use (the
original preserved profile `pi-heavy-product-e2e-4gtWD4` remains).

Root causes (two distinct harness-side causes; neither is a product
routing/state defect):

1. Worker 11 `seen 0` — the resolved task card was **press-disabled**.
   `hv-task-11` is the admission-rejected delegation row
   (`outcome=failed`); its card button renders `disabled` because
   `canOpen` requires a `delegationId` or child rows
   (`SubagentTaskCard.tsx`, `disabled={!canOpen}`). Chromium fires
   pointer events at a disabled native button but suppresses the
   compatibility `mousedown`/`mouseup`/`click` events, so the
   capture listener correctly saw zero events. Measured live on the
   preserved heavy profile: window/document capture received
   `pointerdown`/`pointerup` at the card but zero mouse events,
   while the enabled sibling `hv-task-11-2` at the same coordinates
   recorded `seen 3` and opened its panel. The driver now (a)
   records `pressDisabled`/`ariaDisabled`/`outcome` facts in
   `__orgInfo`, (b) fails closed **before** pointer delivery at a
   press-disabled target in `realClickIn`/`clickCandidate`
   (explicit `press-disabled` ContractGap, zero pointer), and
   (c) classifies complete-evidence zero-event records at a
   press-disabled stable target as receipt `disabled-no-event`
   (never `none`, never an input failure).
2. Terminal Worker 1 never clickable — transcript **follow-bottom**
   re-pins after programmatic scrolls. Measured live:
   `scrollIntoView` placed the card at top 363 immediately, then
   within 300 ms the scroller snapped back to the tail
   (scrollTop 3730 → 4696, card top −603), and a direct
   `scrollTop` write behaved identically. A **real wheel gesture**
   is what releases follow — two ticks brought the card into view
   and it stayed. The settle phase of `realClickIn` now measures
   no-scroll first and, only while the target is out of view,
   navigates with bounded real wheel ticks at the `.thread-scroll`
   center (`wheelTickTowardInView`, direction toward the target,
   paced by the existing settle deadline; falls back to the prior
   settle scroll when no wheel seam/scroller exists). The
   no-scroll stability measurement, the final verify, and direct
   pointer delivery after verify are unchanged; no synthetic click,
   no force click, no budget change, no fixed long sleep.

Excluded hypotheses (measured, not inferred): hidden/never-shown
window input (`seen 3` on first launch), out-of-viewport coordinates
(still produce document events), viewport scale/DPR (scale 1,
DPR 1, offsets 0), capture-listener lifetime (record armed and
alive; synthetic baseline incremented the same record), target
selection (exactly two CDP pages, main + plugin-launcher, driver
binds the non-plugin main page), `preventDefault` suppression
(pointerdown arrived with `defaultPrevented=false` at window
bubble), and CDP-ack timing under a busy main thread (ack delayed
with the thread; events delivered after, all inside the existing
2 s post-wait).

Verification (tested source: worktree HEAD `2b30d91d806a…` plus the
driver diff; base `e98d83a0…` (origin/main merge-base) as recorded
by the runner provenance; env: WT `node_modules` Electron,
independent scratch Host `heavy-diag-2026/…/pi-desktop-host-core`
sha256 `b8994592…`, node v24.12.0 darwin-arm64; disk fell to
~4.9 GiB free during probes, noted as an environment risk):

- Red→green regression: `node --test
  scripts/e2e/agent-organization-click-diagnostic.test.mjs` —
  30 pass / 2 fail before the guards, **32/32 pass** after
  (includes wheel-direction, press-disabled fail-closed, and
  `disabled-no-event` receipt tests; one legacy fake's measure-call
  count was updated for the measure-first settle order, assertions
  unchanged).
- Related suites: the click-diagnostic file plus
  heavy-session-product taskcard/model-cap/sustained/product and
  taskflow seed-plan/seed-rpc tests: **146 pass / 0 fail** (147
  reported incl. the click file's file-level entry).
  `e2e-agent-organization-product.mjs --check`: PASS.
- Real-input proof on the preserved heavy DOM (probe14, scratch):
  `openSubagentTabByTitle("Heavy worker 1")` with the fixed helper
  wheel-settled, delivered a real CDP press (`mousedown/mouseup/
  click @563,233`, `stableMessageId=hv-task-1`, seen 3) and the
  panel opened `hv-task-1`; `"Heavy worker 11"` failed closed with
  `press-disabled` and no pointer delivery. Screenshots were
  captured by the probes and exist under
  `$PI_SCRATCH_DIR/clickprobe1/artifacts/` (`probe14-worker1.png`,
  `probe14-worker11.png`, plus earlier probe frames); this round
  does claim those scratch screenshots, unlike the earlier
  screenshot-less sustained round.
- Representative load (one run, smoke preset: 401 rows / 4
  dispatches / 2 workers, `--click-diagnostic --card-diagnostic`):
  **PASS**, exit 0, 25,496 ms
  (`$PI_SCRATCH_DIR/clickfix2/result.json`). Terminal Worker 1:
  receipt `target`, seen 3, `worker1PanelTerminal=true`; both
  workers DONE, usage pass. An earlier reduced 45 s sustained
  attempt failed before any rotation click on
  `CONTEXT_TOO_LARGE` (root context budget at custom
  rows/bytes — unrelated to the click gate) and was preserved as-is
  (`$PI_SCRATCH_DIR/clickfix1/artifacts/result.json`, failure
  screenshot present), not retried to green.

NOT RUN: the full 22 MB / 12-worker / 120 s sustained configuration
was not rerun in this update (disk ~4.9 GiB free and the bounded
scope); the historical Stage B FAIL numbers above stand until a
future explicitly-authorized rerun. Remaining known limits: dock
rotation records still carry `expected=null` (dock rows have no
messageId), so their `other-panel` readings remain non-probative
for identity; tab-switch p95 (32,250 ms in the historical run) is
unchanged by this driver fix and remains a separate open FAIL.

## Latest append: same-title segment selection fix + one full Stage B rerun (2026-12-23)

Test-only driver fix (no product code changed, no rebuild): in
`openSubagentTabByTitle`'s task-card branch, same-title cards are now
selected along the real dispatch relation (transcript order) — the
latest segment the product can open (its `.subagent-task-card` button
not disabled). An admission-rejected attempt (`hv-task-11`,
`data-outcome="failed"`, button disabled because no delegation was
created) stays the target and fails closed press-disabled when it is
the only match; the successful retry (`hv-task-11-2`, completed,
enabled) is selected by its actual `data-message-id` and that identity
is what the click diagnostic binds. Also retained in evidence: the
stable-ready stamp now carries `outcome`, rotation `phaseMeta` records
it, and tab-probe summaries retain a bounded `targets` tail (actual
messageId/outcome/disabled per probe). A FAIL verdict reached by
normal return now also saves the failure screenshot + bounded DOM
diagnostic (previously only the exception/watchdog paths did);
verdict and exit code unchanged. The earlier real-wheel settle fix is
unchanged.

Verification (tested source: worktree HEAD `2b30d91d806a…` plus the
driver diff; base `e98d83a0…`; env: WT Electron, scratch Host
`heavy-diag-2026/…/pi-desktop-host-core` sha256 `b8994592…`; disk
~4.9 GiB free before the run):

- Red→green: `agent-organization-click-diagnostic.test.mjs` — the
  multi-segment tests failed before (first-match press-disabled on
  `hv-task-11`) and pass after; **38/38 pass**. Related suites
  (sustained + taskcard/model-cap/product + seed plan/rpc): **153
  pass, 1 pre-existing skip, 0 fail**; both `--check` modes PASS.
- Affected smoke rerun once (shared helper changed): **PASS**,
  terminal Worker 1 receipt `target`, effect `target-panel-open`,
  bound `hv-task-1`, seen 3 (`$PI_SCRATCH_DIR/selectionSmoke1/`).

Full Stage B, executed exactly once with the original configuration
(22,000,000 seed bytes / 20,001 rows / 166 dispatches / 12 workers /
12 tabs, 120 s sustained, `--card-diagnostic --click-diagnostic
--working-set-probe`, no card budget, no assert-budget; watchdog
1200 s not extended; `$PI_SCRATCH_DIR/stageCSelection1/`):

- **FAIL** (exit 1, 178,593 ms): correctness FAIL (sustained coverage
  incomplete: end sample window had 0 eligible chunks), performance
  FAIL, sustainedCoverage `incomplete`. Source drift during the run:
  none (harness and built assets unchanged; main/renderer/Host hashes
  match the prior run).
- Correctness facts: 12/12 workers DONE with tokens persisted,
  root final present, usage pass (persisted = emitted = 522,824,
  64 rows), exactly one expected admission rejection (`hv-task-11`,
  capacity text), zero unexpected error rows, zero renderer
  exceptions, zero fixture failures.
- Rotation targets (actual): dock rows for workers 1 (×2), 2–5, 7
  (messageId null by surface design); task cards `hv-task-8`,
  `hv-task-9`, `hv-task-10` (completed, enabled, target-panel-open);
  **worker 11 → `hv-task-11-2`, outcome `completed`, disabled
  `false`, receipt `target`, effect `target-panel-open`, seen 3** —
  the rejected `hv-task-11` segment was not clicked. Worker 6 and
  worker 12 rotations did not complete a probe this run (window 0
  recorded one tab-switch error; panel exposure shows 5 → 7).
- Terminal Worker 1: receipt `target`, effect `target-panel-open`,
  bound `hv-task-1`, seen 3; `worker1PanelTerminal=true` (was false
  in the prior full run).
- Performance: tab-switch p95 **31,610 ms** (11 samples, budget 500 —
  still FAIL; dominated by worker 7's 31,610 ms dock probe whose
  measured phases sum to ~1.4 s, the remainder falling in the
  unmeasured resolve+expand+panel-wait seams, and worker 10's
  16,987 ms probe with `stableWaitMs` 16,820); input p95 **50 ms**
  (budget 100 — PASS, 11/11 samples, so input delivery is reliable
  and is not the attribution for the tab failure); receipt→visible
  p95 58 ms (budget 250 — PASS, this run eligible 6/6 covered).
- Growth: Host messages 128, native transcript 1,943,093 bytes,
  fixture writes 356 / 1,474,831 bytes (same scale as the prior run).
- Failure evidence saved by the new normal-return path:
  `artifacts/failure.png` (real screenshot) + bounded DOM diagnostic
  in `result.json` (local fixture content only).

The historical Stage B numbers above are unchanged; this run is an
additional data point, not a replacement. Input is reliable; the
remaining tab-switch p95 failure is inside the probe's unmeasured
seams (resolve/expand/no-scroll stability wait under the heavy DOM),
not pointer delivery (pointer phase p95 58 ms) and not panel
readiness (panelReady p95 5 ms where measured). Next step for that
gate is product-side: why dock/task-card targets take ~17–30 s to
become stably hit-testable in the 20k-row transcript (virtualization/
follow settling), measured on the retained preserved profile
(`tmp/pi-heavy-product-e2e-X7h2AL`), rather than further driver
selection changes.

Latest append: dock stable-identity + operation-lifecycle fix + one full Stage B rerun (stageDDockIdentity1)

- Harness/product change: dock rows now expose the model's stable row key
  as `data-dock-row-key` (`delegation:<id>` / `call:<id>`, static DOM
  attribute only). The open-by-title helper pins that key on first
  resolution; settle/stability/final-verify/capture/panel-effect all
  compare the same identity. Panel effect binds via the work-panel tab
  id (`subagent:<delegationId>`). No budget, timeout, seed, concurrency,
  or duration changed; task-card retry-segment selection and the
  worker-1 wheel fix are unchanged.
- Runner truth fixes: `panelReadyMs` is selected from
  `openResult?.panelReady === true` (was result truthiness, which made a
  30 s timeout read as ready with `panelReadyMs: null`); a
  `panelReady:false` rotation now records its probe (stamps + error) and
  throws `panel-ready-timeout:<title> tabLabel=<label>` so the rotator
  records an error sample instead of a success; helper throws likewise
  record a bounded failed probe before propagating. Settle vs stable
  phases are now split (`settleWaitMs` / `stableMs`) from existing
  stamps. Rotator stop awaits the in-flight rotation (`drain()`) on both
  success and loop-error paths.
- Tests: click-diagnostic + sustained suites green (86 pass incl. new
  dock identity/capture/panel-ready-source-guard and rotator-drain
  tests); desktop dock rendering 18 pass (new row-key assertion);
  desktop typecheck pass; `pnpm build:js` rebuilt in the worktree.
  Affected smoke (explicit worktree Electron + Host
  `b899459289ea…`): PASS, with live dock records showing bound
  delegation keys and `matchesStable` only on the bound row.
- Full Stage B rerun (exact original parameters, executed once):
  status FAIL (correctness FAIL, performance FAIL,
  sustainedCoverage incomplete). All 12 workers DONE, usage pass for
  every worker, exactly 1 expected admission rejection
  (`hv-task-11`, worker 11) with the successful retry `hv-task-11-2`
  opened by identity; worker-1 terminal panel pass. Input p95 43 ms
  (budget 100, PASS). Tab-switch p95 16,923 ms (budget 500, FAIL);
  receipt→visible p95 61 ms but inconclusive (1 uncovered eligible).
  Growth: Host messages +128, native transcript +1,943,091 bytes,
  fixture writes 356.
- Rotation evidence this run: workers 1–5 dock-opened with bound
  delegation keys, receipt target, target panel. Worker 6 never became
  clickable within the helper timeout (probe + error retained; panel
  stayed on worker 5). Worker 7 bound `delegation:a696d6d9…` and passed
  final verify, but the delivered pointer hit worker 8's dock row
  (`delegation:61116a74…`, capture `other-target`); the product opened
  exactly the row hit (panel tabLabel "Heavy worker 8"), readiness
  correctly recorded `panelReady:false` / `panelReadyMs:30048` and the
  rotation failed explicitly instead of a false success. Workers 8/9
  opened via task cards; 10/11 via task cards with identity
  (worker 11 = `hv-task-11-2`); worker 12 never became clickable and
  its error is retained (rotation drained, not dropped).
- Coverage fact (gate unchanged): beginning/middle sample windows
  meaningful (eligible 7, observed 6, uncovered 1); the end window
  (index 1) had `eligible: 0, observed: 0, uncovered: 0` — writes
  continued (108) but no chunk was eligible for observed-visible
  accounting in that window, so `meaningful:false` and
  `samples.complete:false`. Whether an end window with zero eligible
  chunks should fail the gate is a gate-semantics decision for the
  owner; this run does not relax it.
- `artifacts/failure.png` + `failure-result.json` saved by the
  normal-return FAIL path. Source evidence before/after identical
  (no drift); historical Stage B numbers above unchanged.

---

## Current candidate receipts: finalHeavy2, finalHeavy4, scaling matrix, cap300 (2026-12-23/24)

Append-only record. Earlier failures in this document (including the Stage B
tab-switch failure and the end-window coverage gap above) are preserved and
are not regraded by anything below. This section does not claim the whole
task is ready to ship.

### Candidate identity

- Tested diff `d6585f0e14f96ada6454c89b59664161b1abd6d272c33b61ad818555020deda1`
  (pre/post identical in finalHeavy4 and in cap300
  `source-identity-pre.json`, `match: true`, 144 entries), on HEAD
  `2b30d91d806a2228031eed3e2f710e5ba0ccc18a`, branch
  `jorkey/fix/heavy-session-20260927`. Host binary
  `b899459289ea945ac850be607c01816716fea7115560ede4be052f45e7d0a393`;
  renderer `f6cb80189a478…` (finalHeavy4/cap300). Base is
  `e98d83a05f7ed048a1d54611e169dca450b59579` (origin/main).
- Evidence runs: session scratch `$PI_SCRATCH_DIR/finalHeavy2-20261223225157`,
  `$PI_SCRATCH_DIR/finalHeavy4-20261224003918`,
  `$PI_SCRATCH_DIR/heavy-scaling-20261223234828`,
  `$PI_SCRATCH_DIR/cap300-20261224004601/result.json`; compact run
  identities follow the existing style of this document.

### finalHeavy2: 22 MB sustained STRICT PASS; sole agent-organization failure then

- Sustained strict gate PASS (exit 0), elapsed 1,025,821 ms, 20,001 rows,
  seed 3,857 ms, session load 513 ms. Budgets pass: receipt→visible p95
  58/250 ms (eligible 147, uncovered 0), tab switch 371/500 ms (n=22),
  input 35/100 ms (n=8). Four turns completed; sustained actual 986,316 ms
  of 900,000 ms planned (`durationComplete`).
- Same run's agent-organization suite failed only `SO-PROJECT-SWITCH`
  (18/19 scenarios pass; `settings-project-option` never became clickable;
  failure PNG/DOM retained in that run's `org-artifacts/`). That failure is
  preserved as-is; it is superseded as a *current* reading only by the
  finalHeavy4 agent-organization PASS below, not erased.
- Task-card exact latency remained inconclusive in this run: upper-bound
  classification only (336 cells: 40 fresh, 296 unmeasured/not-visible,
  uncovered eligible 0). Exact card latency is unproven here and below.
- Frames: max gap 472.2 ms. Growth: Host +800 messages, +1,251,508 native
  bytes. Heap flat at a quantized 72.2 MB across samples — a quantized flat
  reading is not leak proof. Persistence latency NOT MEASURED (no exact
  per-row Host persist-timestamp join on current seams).
- Note on identity: finalHeavy2 ran the pre-fix candidate diff `e7e72a61…`
  (pre/post identical within that run); do not attribute its numbers to
  `d6585f0e…`.

### finalHeavy4: gates green; focused suites green; transcript still red at the known overflow baseline

- Same diff `d6585f0e…` pre/post (144 entries). Gates: `build:js` PASS,
  typecheck PASS, lint PASS (Biome over 164 files plus style-token check).
- Focused edit/image suites 112/112, including: bounded target read
  preserves a body longer than any display cap, uncapped; edit opens the
  canonical body without publishing history; late switch / running /
  selection / newer-edit / abort states do not surface a stale editor; an
  invalid-request clear cannot clobber a same-batch preview open.
- Agent-organization helper suites 87/87, including traced dock stop tests
  (classified indeterminate when the intercept is unavailable; see below).
- Receipt suites 24/24 (delivery-receipt 14 + delivery-acceptance 10),
  including "keeps a report delivered once when a provider request after it
  fails" — the runtime receipt race fix.
- Rendered scroll-race and touch-chain suites PASS. Agent-organization
  rendered suite PASS 19/19 (status PASS; `SO-PROJECT-SWITCH` ok this run),
  superseding the finalHeavy2 sole failure as the current reading while
  preserving that run's failure record above.
- Transcript E2E still FAILS (exit 1) at exactly one known point: the
  context-overflow baseline `CONTEXT_TOO_LARGE 1077172 > 1000000` in
  `context-overflow-recovery.cjs:123`, phase `invalid`. Per ADR 0355 this
  overflow expectation is stale. Earlier edit/mode phases of that suite
  passed. The suite is red until that baseline is reconciled; this record
  must not be read as a transcript PASS.
- Stop intercept (S8 traces): classification **indeterminate**, reason
  intercept-unavailable, `proven: false`, although the surrounding segments
  pass. Real-bridge stop behaviour remains indeterminate on this evidence.

### Six-arm scaling matrix: flat p95 across 2,163 / 5,163 / 17,163 rows

Run `heavy-scaling-20261223234828`: six arms on the same bundle
(`d884ddc090df…`), pre/post input hash `e5580131…` identical, all exits 0,
correctness all true.

- `l3-text` (history 1,000 / 4,000 / 16,000; rows 2,163 / 5,163 / 17,163):
  effective card p95 139 / 141 / 147 ms; eligible 794, uncovered 0 per arm.
- `l3-lifecycle` (same row counts): effective card p95 129 / 124 / 139 ms;
  eligible 627, uncovered 0 per arm.

Reading: observed p95 is flat against row count in this frontend slice
(n=1 per arm; the standing caveat that ~95% of the fixture is plain root
rows still applies). This is a frontend-scaling result only; it says
nothing about the source-level copies separated below.

### cap300: strict 300 MB / 15 min PASS on the finalHeavy4 source

Run `cap300-20261224004601/result.json`: STRICT 300 MB, 15-minute gate PASS
(exit 0), elapsed 1,280,957 ms. Source frozen and matching finalHeavy4
(diff `d6585f0e…`).

- Seed: 300,000,000-byte fixture, 20,001 rows, `import-prefix-append`
  (prefix 2,222 + appended 17,779, max request 33,466,791 bytes); seed time
  125,429 ms, session load 3,054 ms, native transcript 301,330,999 bytes.
- Sustained: planned 900,000 ms, actual 1,003,554 ms, 4 turns complete.
  Budgets pass: receipt→visible p95 54/250 ms (147 eligible, 0 uncovered),
  tab switch 425/500 ms (n=22), input 32/100 ms (n=8).
- Working set: active rows 1,296 → 2,060 (65 samples, 0 errors), i.e. +800
  Host messages and +1,251,554 native bytes against 20,001 disk rows.
  Working-set bytes NOT MEASURED (explicit null, not zero).
- Task card: exact latency inconclusive (336 cells: 39 fresh, 297
  unmeasured/not-visible); upper-bound classification only.
- Frames: p95 15.8 ms, max 3,293.7 ms. Heap flat at an identical quantized
  435,000,000 bytes across 64 samples — identical quantized readings are
  not leak proof. Persistence latency NOT MEASURED. Stop attempt not
  exercised at cleanup (`exercised: false`, no turn in flight).

### Fixes recorded with this evidence

- Runtime receipt race: delivery-receipt/acceptance 24/24 in finalHeavy4,
  including the delivered-once-after-provider-failure case.
- Bounded edit read: body preserved uncapped beyond any display cap, around
  one edit target, with no live mutation of the source body (focused edit
  suites in finalHeavy4).
- Image preview mount-clear: an invalid-request clear cannot clobber a
  same-batch preview open (focused image suites, finalHeavy4). The
  preview/transcript E2E runs still exit 1 at the same known overflow
  baseline above, so no preview-E2E-green claim is made beyond the focused
  tests.
- Helper project menu / toast: iteration 4 of the switch repro failed with
  the toast overlapping the trigger and the project menu not opening; the
  fixed repro (`repro-switch-fixed2.log`) returns `ok: true` over 6
  iterations. FinalHeavy4's rendered agent-organization PASS 19/19 is the
  current reading for that surface.

### Separations that must not be collapsed

- **Source applicability ≠ frontend scaling.** The O(N) source-array copies
  and O(N/64) block copies remain in source (counted baseline recorded
  earlier in this document; cache scans are zero via `projectedChildCount`).
  Flat rendered p95 across row counts does not remove them.
- **300 MB native bytes ≠ renderer residency.** 301,330,999 native
  transcript bytes on disk coexist with a ~1,296→2,060-row active windowed
  working set against 20,001 disk rows; working-set bytes were not
  measured.
- **Seed shape ≠ original shape.** The uniform seed has max 37 children per
  parent, versus the original session's max 939 records across the whole
  chain. 939 is a records-across-chain count, not a 939-deep nesting depth.
- **Flat quantized heap ≠ no leak**, and **receipt→visible ≠ persistence
  latency** (the latter was not measured in any run above).

### Outstanding, honestly

Transcript E2E red at the known stale overflow baseline (ADR 0355); exact
task-card latency inconclusive (upper bound only); real-bridge stop
intercept indeterminate; persistence latency unmeasured. Prior failures in
this document stand. Nothing in this section marks the whole task ready to
ship.

---

## Skew contrast: uniform vs skewed-chain seed — MAIN span expansion accounted exactly (2026-12-24)

This is the latest authoritative section for the seed-shape question; it
corrects one earlier inference in this document and records the bounded
architecture decision that remains open. Prior failures above stand
unchanged; nothing here marks the task ready to ship.

### Harness change (test-side only)

Four harness files gained `--seed-history-shape` (default `uniform`).
The default shape is byte-identical to the previous golden seed (golden
smoke hash `b856059a…`; standard-shape hash `acad0fe3…`); 119 harness
tests PASS. No product builder/source was edited for these runs: main
bundle `94199205…`, renderer `f6cb8018…`, host `b8994592…` are the same
binaries as cap300. Run provenance diff `32fb694e…` differs from the
candidate diff `d6585f0e…` only by those four harness files (144 status
entries, pre/post identical; evidence:
`$PI_SCRATCH_DIR/skewContrast-20261224011907/{uniform,skewed}/result.json`).

### Seed shapes (same totals, different distribution)

Both arms: 20,001 rows (1,600 main / 18,401 sub), 300,000,000 fixture
bytes, 166 chains, last chain index 165. The skew is a redistribution,
not more data and not deeper nesting:

- `uniform`: max 111 child rows per chain (3 segments × 37); last chain
  108 (3 × 36).
- `skewed-chain`: max 939 child rows on the last chain (3 segments ×
  313); 939 is a records-across-one-chain count, not a nesting depth.

### Results (exact, from the two result.json files)

- Historical tabs: both arms opened all 12 requested chains. Phase
  elapsed 5,074 ms (uniform) vs 5,484 ms (skewed); last-chain open
  276 ms vs 339 ms. Panel samples: maxLoaded 37 vs 314, maxMounted
  35 vs 34 (27 samples each).
- Working set at first probe: activeMessages 1,296 (uniform) vs 2,089
  (skewed) — a 793-row delta present from the first actual probe, i.e.
  at load, not grown during the run.
- Budgets: receipt→visible (display) p95 58 vs 71 ms (budget 250);
  input p95 29 vs 27 ms (budget 100); tab switch p95 456 vs **507 ms
  (budget 500)** over 14 eligible samples — uniform PASS, skewed FAIL by
  7 ms. Fourteen aggregate samples cannot locate the event or attribute
  the 7 ms; no root-cause endorsement is made from this margin. The
  skewed run executed under disk pressure (915 MiB free recorded in
  `source-identity-post.json`; ~3.9 GiB measured subsequently) — recorded
  as context only, with no causal claim either way.
- Correctness PASS and sustained coverage complete in both arms. Task-
  card exact latency inconclusive in both (upper bound only). Frame-gap
  max 2,423 ms (uniform) / 2,650 ms (skewed), unexplained. The skewed
  arm's failed profile is preserved at session scratch
  `tmp/pi-heavy-product-e2e-BhKuUW` (`preservedTempRoot` in its
  result.json); do not delete it as a disposable intermediate.

### Correction: the "absent load" inference was wrong

An earlier inspector reading inferred from the ~100 DOM rows at load
that the extra rows were absent from the renderer. That inference is
retracted: DOM-mounted rows (100 uniform / 73 skewed at load) are not
the active-message count. The active counts account **exactly** against
the Host MAIN contract: a bounded MAIN page counts 100 top-level rows
and returns every physical child row inside their span, i.e.
100 + 1,196 = 1,296 (uniform) and 100 + 1,989 = 2,089 (skewed). The
793-row delta is precisely (1,989 − 1,196): the last chain's enlarged
physical span riding inside the counted page. The loaded set was never
absent; it was expanded by design.

Source proof (intentional, no physical cap):

- `crates/host-core/src/transcripts/scope.rs:297-316` —
  `main_return_indices`: counting/cursors stay defined by the top-level
  page; the return set widens to all child rows in `[lo, hi]`; the
  comment states there is deliberately NO physical cap, because capping
  would reintroduce the cold-open missing-child failure.
- `crates/host-core/src/sessions.rs:2608-2630` — MAIN counting and MAIN
  returning are separate sets; bounded pages call
  `main_return_indices_ranked` (`sessions.rs:2622`) or
  `main_return_indices` (`sessions.rs:2630`); unbounded MAIN reads keep
  the exact counting set.

Two adjacent mechanisms cannot change this count, and neither is a fix
site for it:

- `preserveFullChildRows` (`apps/desktop/src/stores/runtime/session-runtime.ts:243-246`)
  only swaps in a fuller payload for the same row id — it cannot add
  or remove rows.
- `projectChildPayloads` (flag sites
  `apps/desktop/src/stores/slices/session-slice.ts:555,721,835`) only
  redacts payloads of rows already retained; removing rows through this
  flag would break count/order semantics. Historical-panel updates
  populate the panel's own cache, not main; context rebuild does not
  reload the main row set.

### Open architecture decision (proposed, NOT implemented, NOT approved)

Why the expansion exists: the normal MAIN contract returns cold child
rows so historical Task cards can fall back to them — snapshotless
usage/agent-name derivation, handleless legacy open, and nested-report
deduplication all read those rows. Any narrowing must preserve those
fallbacks plus the unchanged requirements: search, edit, retry,
revision, and legacy-session behaviour; an old Host must keep serving
the existing contract. This is a public-contract question for the user;
no ADR records it as decided or implemented.

- **Option A — additive MAIN display view.** Add a compatible display
  read beside the existing MAIN contract: bounded main rows plus
  authoritative per-chain run facts, with delegate-body queries fetched
  separately on demand. The existing MAIN read stays untouched for old
  Hosts and for the fallback paths above.
- **Option B — retain the current MAIN contract** and continue bounded
  renderer-side optimizations only, accepting the span-expansion cost
  as the price of the cold-open fallbacks.

No option is endorsed here: the only performance delta observed is a
7 ms budget miss on 14 aggregate samples, which cannot locate its own
event. Deciding A vs B needs the user's contract call, not more
transcription of these two runs.

### Outstanding, unchanged

Transcript E2E red at the stale overflow baseline (ADR 0355); exact
task-card latency inconclusive; real-bridge stop intercept
indeterminate; persistence latency unmeasured; frame-gap maxima above
unexplained; O(N) source-array and O(N/64) block copies remain in
source. The skewed profile above is preserved evidence. Not ready to
ship.

---

## Latest append: ADR 0359 in candidate; fork and capture blockers closed (2026-12-24)

Append-only. This supersedes the "open architecture decision (proposed,
NOT implemented, NOT approved)" status above as a current-status label
only; the skew-contrast evidence and every earlier failure stand
unchanged. Nothing here marks the task ready to ship.

### ADR 0359: accepted, implemented in candidate, not shipped

The caller approved the compatible contract (option A shape) and the
implementation is underway in the candidate tree:
[ADR 0359](../adr/0359-bounded-main-display-reads.md) is now **Accepted —
implemented in candidate, not shipped**. The implemented surface is the
`projectChildFacts` opt-in on the bounded latest MAIN display read
(`projectChildFactsForRead`), `childRunFacts` carried on the retained
structural `Task` rows (`ChildRunFacts`), the response-level
`mainDisplayProjection: "childRunFacts"` echo, and display-only fencing
(projected rows rejected before persistence; mutation/model/fork paths
re-read canonical history). Integration and performance acceptance are
pending; ADR 0359's remaining open issues (inline-count granularity,
`nestedTaskCallIds` cardinality, coherence window, announce-ordered
exclusion, `contentLimit` interplay) are not closed by this status, and
`latestUsage.operations[]` still carries no byte bound.

Audit anchor: audit `4139d26a` PASSed within the `childRunFacts` /
`projectChildFacts` display-only fencing scope, with no material
production discrepancy. Exclusions, preserved: the audit did not rerun
tests, and it did not review the rest of the candidate's dirty tree. No
production files were changed by the fork/capture closures below.

### Fork blocker closed: test error (old source ID), canonical transcript reused

- Cause: a test error referencing an old source ID — not a production
  fork defect.
- Fix shape: the comparison reuses the established
  `canonicalForkTranscript` seam via
  `scripts/e2e/scoped-fork-comparison.mjs` (imported from
  `scripts/e2e/heavy-session-product-operations.mjs`) instead of a
  one-off transcript reconstruction.
- Evidence: permanent tamper tests 30/30 plus facts tests 20/20 PASS;
  real-Host large gate PASS — evidence
  `$PI_SCRATCH_DIR/forkfix-gate-artifacts3/scoped-history-real-host.json`,
  Host `8747fc4e…`.

### Inline/capture blocker closed: fixture disclosure, deterministic scene

- Cause: the inline failure was a fixture inherited-open disclosure
  causing the initial read. A same-scope/no-cursor refresh is valid
  optional behaviour and was not the defect.
- Fix shape: the capture scene now starts from a deterministic normalized
  initial state, with pagination/session fences, once-only content, and
  bounded attributed reads.
- Evidence: focused tests 35/35 PASS and real-UI b4 PASS — evidence
  `$PI_SCRATCH_DIR/stage5-switchfix-20261224/b4-capture.log`, JS main
  `1db49c60…`.

### Outstanding, honestly

Operations/capacity validation is **pending, not passing**: the final
operation/capacity results are not recorded here and must not be inferred
from the receipts above. A follow-up addendum will record them once the
concurrent validation against the frozen production candidate completes.
Integration/performance acceptance for ADR 0359 is likewise pending.
Earlier outstanding items above (transcript E2E stale overflow baseline
per ADR 0355, exact task-card latency inconclusive, real-bridge stop
intercept indeterminate, persistence latency unmeasured, source-copy
remediation items) are unchanged by this append. Not ready to ship.

---

## Consolidated latest: release calibration + delete-ownership fix (2026-12-25)

Supersedes the dev-pin consolidated record below as current; dev
numbers are kept as history, not deleted or regraded.

### Source / base / environment anchor

| Anchor | Actual candidate |
| --- | --- |
| Source HEAD | `2b30d91d806a…` (dirty mixed worktree preserved; 189/191 entries by aggregation; no commits/push; main untouched) |
| Base | `e98d83a0…` (`origin/main`) |
| JS main | `1db49c60…` (unchanged across dev / release / delete-fix runs) |
| Host dev (history) | `8747fc4e…` dev/unoptimized+debuginfo — superseded |
| Host release baseline | `959dc114…` release [optimized] (`$PI_SCRATCH_DIR/hostbin/release-20261225114653/manifest.json`) |
| Host current | `119b0e78d14a51d32a8d62c1bae0fd6efa5a1981431ec7e7a0229f4190d34081` (`hostbin/release-delete-owned-20261225120417/`); only Rust delta vs baseline is `sessions.rs` `8e1b3b39…` → `d74899c4…` |
| Environment | darwin-arm64, Node v24.12.0; 12 workers / 12 tabs / 20,001 rows / 300 MB seed |

### Release full-300 — `release-full300-20261225034936` (Host `959dc114…`)

Evidence: `$PI_SCRATCH_DIR/release-full300-20261225034936/result.json`.
Correctness **PASS**, performance **FAIL**.

| Gate | Value | Budget | Status |
| --- | --- | --- | --- |
| receipt→visible p95 | 88 ms (17 eligible, 1 uncovered) | 250 ms | **INCONCLUSIVE** |
| tab-switch p95 | 994 ms (samples 994/180/220, n=3) | 500 ms | **FAIL** |
| input-feedback p95 | 80 ms (n=1) | 100 ms | PASS |

Operations diagnostic (`budgetKind: diagnostic`), not a perf gate:

| Operation | Timing (release baseline) |
| --- | --- |
| fork | feedback 63 ms; authoritative 5.553 s; total 43.862 s incl. 38.026 s post-hoc proof; golden 21 pages, full witness |
| rebuild-undo | 35.511 s incl. paged proof; undo safe-refusal 0.983 s (not a success) |
| message-delete | Host-IPC 7.198 s; total 19.082 s incl. verification; not UI |
| session-delete | authoritative 1.642 s; total 4.075 s; anchors verified |

Owned-process RSS peak ~2.58 GiB summed / 1.61 GiB single — **not** an
all-memory bound claim.

### Delete-ownership tiny fix (`sessions.rs` only)

Scoped turn/after drain/truncate eliminating the survivor
deep-clone; preimage/guards/provenance/revision archive/checkpoint
rewrite/index unchanged; no public contract change. Tests: 59
delete + 82 scope + fmt + clippy PASS (pre-existing
`unnecessary_unwraps` at `sessions.rs:2727`; no full-Rust whole-suite
run claimed).

Direct-Host old/new on identical independent physical copies
(`$PI_SCRATCH_DIR/delete-owned-validation-20261225/result-{old,new}.json`):
20,129 → 20,001 rows (128 deleted), same IDs/body/order/digests,
checkpoint legacy 1 both arms. Delete RPC 4,841 ms (old `959dc114…`)
vs 3,991.4 ms (new `119b0e78…`) — one each, directional ~17.5%, not
stable. Host RSS peak 1,347.3 MB vs 1,167.7 MB. This boundary is
**not** Main IPC — do not compare against the 7.198 s above.

Rendered delete-UI E2E (small seed, same JS + new Host): PASS —
turn/after/revision/menu geometry/relaunch; 12 PNGs in
`ui-evidence/`. **No 300 MB UI claim. Actual full300 on the new Host
is NOT RUN.** Original 18-file data hashes unchanged.

### History and outstanding

Dev pin (`8747fc4e…`, `pagedfullproof-20261225032557/full300-ops`):
correctness PASS, performance FAIL (tab 858 n=3; receipt 58 PASS;
input 22 PASS); fork usable 135.976 incl. 108.145 post-hoc (~1.52 GB);
rebuild-undo 101.534 incl. ~59.8 checks, rebuild ~38.990 inferred,
undo refusal 2.774 s; message-delete 21.897+24.142=46.042 s (not UI);
session-delete 2.066 upper + 2.996 detection = 5.065 s. Stages 6–9
failures stand (compressed); stage 10/run-1/12 interrupted by
resources, not product failure; swap measured, no individual
causation; cleanup lossless per
`$PI_SCRATCH_DIR/disk-cleanup-20261225-manifest.txt`. Early "release
316 MB" figures: no recovered source hash, no like-for-like ratio.

Test lifecycle/F1/F2 unchanged (test-only): canonical paged rule, no
semantic shrink; unit 22 / paged 45 / ops 17 / producer 11 / recorder
55 / sustained 67 PASS; `--check` + syntax PASS.

Org E2E 19/19 PASS predates the Rust delete fix and was **not rerun**
after it; S9 draft-persistence NOT RUN (memory-only). Not a ship
verdict.

**First-tab closure (standard 22 MB, `119b0e78…`/`1db49c60…`).**
Run 1 `$PI_SCRATCH_DIR/heavy-product-1798172092399/result.json`: first
845 ms, pre-pointer stable 655 ms, panel-ready 102 ms, dock false.
LAST `$PI_SCRATCH_DIR/standard22-sig1/result.json`: first 938 ms (dock
true, expand 447), stable-wait 329 = settle 39 + stable 290, pointer
49, panel-wait 56, panel-ready 3, resolve 46 ms; unchanged signature
538,206,454,39; others 123/138 ms. Correctness PASS, receipt 131
PASS, input 37 PASS; tab budget 500 still FAIL. Trail: 8 records,
stable window only; pre-settle/expand internals unknown; one fixed
signature proves neither performance-fine nor driver-only (schedule/
CDP-evaluate unmeasured; do not attribute panel-ready/big-300 MB).
No new product fix justified. Test-only phase payload saved (runner
`e6c00a8d…`, helper `10b37651…`, sustained `4d3e52c8…`); product
unchanged, before/after matched, main clean. Latest-Rust full300:
NOT rerun (direct-Host + small UI only, as above). Release300
correctness/perf evidence remains separately valid above.

Stop diagnostic expansion; boundary narrowed, root **not** closed.
Still open: tab gate, card precision, 60-min sustained, large-Tool
growth, whole-Desktop failures (latest validation actual, single run:
lint PASS, typecheck PASS, `docs:check` PASS 88/612; desktop test
5,635/5,621/9 fail/5 skip, 301,415.7 ms,
`$PI_SCRATCH_DIR/gates/desktop-test.log`). The 9 failures match the
baseline list at
`docs/spec/03-runtime/24-agent-organization-acceptance.md:581-603`
(`b41514e33`): bundle-package, oauth-retry, plugin-action-slots ×3,
empty-read, transcript-style ×2, vendor-oauth; extra host key
`Rebuild context here` corresponds to those same 3 plugin-slot
failures — not blanket all-green/ready-to-ship, no new failure
asserted. Identity held: HEAD `2b30d91d806a…`, 189 dirty, diff SHA
`d5028f49…`, status SHA `c462cfea…`; JS/Host pins not rehashed by
that validator (prior runtime pins above stand). ~4 s delete rewrite.
post-fix deletion E2E valid. Overlay `91b01285…` stale vs
`2b30d91d806a…`. Not ready to ship; stage closure is the user's call.
Not ready to ship; stage closure is the user's call.

## P0 tab-switch timing decomposition — accurate per-sample segments (measurement-only)

Status: implemented in the heavy-session test harness only (no product,
protocol, Rust, or shared-helper change); Electron NOT RUN in this slice
(parent-coordinated). The legacy `totalMs` per tab probe, the
`tabSwitchMs` samples and the `tabSwitchP95Ms` 500 ms budget gate are
unchanged; the decomposition below is diagnostic evidence attached per
sample, never a replacement gate.

Why: a legacy sample such as 1,036 ms (expand 346 ms + stable-wait
403 ms) mixes runner/CDP resolve, harness settle/stabilization polls,
the CDP pointer round-trip, panel presence/readiness polls, and (when
opted in) a click-diagnostic post-wait. Attributing that aggregate to
the renderer or to Host latency was invalid. Each sample now partitions
into consecutive, disjoint segments between present observer stamps
(`buildTabSwitchTiming` in `scripts/e2e/heavy-session-tab-timing.mjs`):

| Segment | Clock / class | Meaning |
| --- | --- | --- |
| `runnerResolve` | node-Date.now, harness-setup-cdp | runner dock-row resolve evaluate before the helper (duplicates helper resolve) |
| `helperResolve` | node-Date.now, harness-setup-cdp | helper dock-row resolve evaluate |
| `dockExpand` | node-Date.now, harness-preparation | dock polls + header resolve + at most one real header-toggle click; sub-split NOT MEASURED (no stamps inside `clickCandidate`) |
| `settlePoll` | node-Date.now, harness-stabilization | settle condition polls (25 ms cadence); may include real wheel ticks — sub-split NOT MEASURED |
| `rectStabilization` | node-Date.now, harness-stabilization | two-identical-rect polls + final verify (+ diagnostic bind); harness rect stability, NOT paint stability |
| `pointerCdp` | node-Date.now, harness-cdp-transport | CDP realClick round-trip; browser dispatch inside is NOT MEASURED and overlaps this span |
| `diagnosticPostWait` | node-Date.now, harness-diagnostic | click-diagnostic post-wait (only when the `--click-diagnostic` opt-in is on) |
| `panelPresentPoll` | node-Date.now, renderer-visible-presence | first ANY subagent panel (25 ms polls); ~0 when a previous panel is already mounted, so it does not prove target visibility |
| `panelReadyPoll` | node-Date.now, renderer-readiness | identity-bound ready polls (100 ms cadence); true ready in (value−100 ms−eval, value] |
| `unattributedGap` | node-Date.now, unattributed | every inter-landmark remainder; never assigned to renderer/Host |

Derived per sample: `activationMs` (pointer-call → panel-ready),
`harnessPreClickMs` (start → pointer-call), `postPointerMs`,
`settlePlusStabilizationMs`, `pointerDoneToPanelFoundMs`. Segment sums
+ gaps reconstruct `totalMs` exactly when stamps are ordered; missing
or out-of-order stamps yield nulls (never 0) plus explicit
`invalidSegments`/`coverageMissing` entries.

RPC spans (scoped, test-only; actual tested capability at `254b563b6`):
around each single switch the runner installs an in-page wrapper on the
existing `window.piDesktop.invoke` bridge (delegates untouched, restores
after; channel names + durations only, never payloads) plus a
MutationObserver recording first any/target panel present and
hydration-ready marks. Install precedes `t0` and read/cleanup follow the
`totalMs` capture, so tracing cost is never inside the sample. WHEN the
bridge is writable, invoke durations are renderer `performance.now()`
deltas spanning renderer → preload → Electron main → Host and the
Host-only queue/store split inside an invoke is NOT MEASURED. That
writable-bridge path is exercised only by the vm fake-page tests. In the
real AppShell the Electron `contextBridge` object is FROZEN, wrapping
fails, and NO invoke/RPC spans are measured at all: a live sample then
reports `rpc.invokeInstalled:false`, empty spans, and at best
`rpc.coverage:"partial"` from the panel observer marks alone. Do not
claim Host spans from a live run. Placement against the activation
window (writable-bridge samples only) uses a paired-read offset bracket
(uncertainty = read round-trip width): overlaps are reported as
`proven-overlap` / `borderline` / `no-overlap`, wall time as an interval
union, and the per-call duration sum separately (concurrent calls are
not wall time). Unsettled invokes are excluded from the proven union.
Install failure ⇒ `rpc.coverage: "unavailable"` for that sample, never
implied zero RPC.

Clock domains: harness segments share the runner's node `Date.now()`;
invoke durations are page-local; panel marks are page-local converted
through the same bracket with ±uncertainty. DOM present/ready is not
visual paint.

Output: per-probe `timing` (segments, derived, landmarks, `rpc`,
`coverageMissing`) inside the existing panel-sample payloads, plus a
result-level `performance.tabSwitchTiming` summary (per-segment stats
with missing counts and mean share of total, activation coverage, and
per-channel RPC aggregates). Sustained windows carry the same per-probe
`timing` objects through the existing probe retention.

Tests (no Electron): `node --test
scripts/e2e/heavy-session-tab-timing.test.mjs` (partition sums,
activation vs pre-click, diagnostic segment, missing/out-of-order
stamps, overlap classes, vm fake-page install→invoke→read→cleanup with
error passthrough and no payload recording, runner seam/budget
preservation), plus the existing heavy-product suites and
`node scripts/e2e-heavy-session-product.mjs --check`.

How to parse a real run: in `result.json`, read
`performance.panelSamples.tabProbes[].timing` (standard) or the
sustained window probes, and
`performance.tabSwitchTiming.segments/derived/rpc` for aggregates.
Compare `activationMs` (not `totalMs`) against harness pre-click time
before attributing any switch cost to renderer or Host; check
`rpc.samples` traced vs unavailable before drawing RPC conclusions.
Electron execution remains parent-coordinated (NOT RUN here).
Electron execution remains parent-coordinated (NOT RUN here).

### Audit amendments (frozen bridge, cleanup, populations)

Electron `contextBridge` objects are typically frozen, so invoke
wrapping is opportunistic and verified: the trace record is stored
first, wrapping is attempted, and coverage is claimed only if the
assignment stuck. Under a frozen bridge a sample reports
`rpc.invokeInstalled:false` with RPC/Host spans explicitly NOT MEASURED,
while panel DOM marks (present/target/hydration-ready) remain usable —
expected live outcome in the real AppShell is therefore observer marks
with `rpc.coverage:"partial"`, not invoke spans. No isolation bypass,
no protocol change, no production code.

Cleanup resilience: the runner retries the in-page cleanup once when
the response is missing or still reports a remaining record; a double
failure is flagged per sample (`cleanup unconfirmed … may remain
installed`, `cleanedAttempts` recorded) instead of assumed restored.
Cleanup is idempotent. The panel observer is throttled to one full DOM
check per 50 ms during streaming and disconnects itself as soon as the
target panel is ready, bounding per-mutation work; ready marks carry
that ≤50 ms quantization in addition to the read-bracket uncertainty.
In-sample overhead (wrapper `performance.now()` calls, throttled DOM
checks inside the activation window) is documented per sample as
`rpc.inSampleOverhead` and is itself NOT MEASURED; install/read/cleanup
CDP cost stays outside `totalMs`.

Summary populations: every sample carries `sampleOutcome`
(`ready`/`timeout`/`error`/`unknown`). Segment and derived statistics
in `performance.tabSwitchTiming` cover success samples only;
error/timeout samples are counted under `outcomes`/`nonSuccess`, and a
timeout's readiness/activation values are truncated at the 30 s
readyCheck deadline (never true ready latency, never in a success
p95). Retention eviction at the 512-sample cap is counted
(`retainedDroppedCount`/`retainedNote`): when >0 the summary describes
the retained tail only. Parse rule adjustment: check
`tabSwitchTiming.outcomes` and `rpc.invokeInstalled` counts before
interpreting any aggregate.

Observer identity alignment (follow-up at `254b563b6`): live samples
showed the recorder `panelReady:true` in 6/6 switches while the scoped
observer left `targetReadyAtPerfMs` null — the worker name existed ONLY
in the active work-panel tab label (`.work-panel-tab.active
.work-panel-tab-label`); the panel header now carries status text and
ancestry is often absent, and the recorder's `assessPanelReady` already
counts header + ancestry + active tab label. The observer now uses the
same identity sources and the same hydration rule as the recorder
(hydration-state `ready` OR a positive `data-hydration-loaded` count,
plus not loading / no error), with two guards on label-only identity:
the digit-boundary title match (a longer title sharing the prefix, e.g.
"...worker 1" vs "...worker 12", never matches), and the mounted panel
must belong to the active tab's own surface
(`work-panel-surface-<activeTabId>`) so a matching active label cannot
credit a stale panel still mounted under an older surface. The read
script also runs one trailing forced check when the last mutation was
throttled; any mark taken there is stamped at the read instant (an
upper bound), never backdated to the unobserved transition. Covered by
vm fake-page tests of the real install/read scripts (label-only identity
under a frozen bridge, digit-prefix guard, stale-surface guard,
loaded-count hydration, trailing-on-read): `node --test
scripts/e2e/heavy-session-tab-timing.test.mjs`. Live Electron coverage
for this addition (validation v2; tested executable base `254b563b6` +
the tested diff, `git diff` SHA-256 `4442b860…`): standard
(not sustained) 22 MB and 300 MB runs, 3 tab probes each, correctness
PASS and performance FAIL (tab budget) in both — 22 MB totals
795/118/134 ms (795/500 FAIL), activation p50/p95 85/97 ms vs
pre-click 49/698 ms (first probe 698 ms pre-click vs 97 ms
activation; target-ready after pointer 19.1/18.4/33.0 ms,
uncertainty 6/1/2 ms); 300 MB totals 610/113/104 ms (610/500 FAIL),
activation 73/80 ms vs pre-click 40/530 ms (first probe 530 ms
pre-click vs 80 ms activation; target-ready 16.4/16.7/14.0 ms,
uncertainty 6/1/2 ms). RPC/invoke remains unavailable live:
`invokeInstalled:false`, `coverage:"partial"`, empty spans in 6/6
samples (frozen bridge) — observer marks only, no Host/RPC spans
claimed. No production, IPC, or helper change, and the legacy timing
and budgets are unchanged.

### Expand breakdown + visibility-observation qualification (2026-12-26 slice)

Status: implemented in the heavy-session test harness only (no product,
protocol, or Rust change); Electron NOT RUN in this slice (centrally
scheduled). Budgets unchanged (`tabSwitchP95Ms` 500,
`inputFeedbackP95Ms` 100, `receiptToVisibleP95Ms` 250), legacy
`totalMs` caliber, full durations, and raw uncovered/missed counts are
preserved; nothing is relaxed, no sample is dropped by these additions,
and no gate gained a new PASS path — the receipt gate gained fail-closed
integrity conditions only.

**Expand breakdown (`expandDock`).** `expandDock` in
`scripts/e2e/agent-organization-ui.mjs` now emits real sub-phase stamps
when an observer is threaded (the heavy runner always threads one; the
default no-observer path is behaviorally unchanged):

| Stamp | Real evidence behind it |
| --- | --- |
| `expand-dock-ready` | `waitResolved(UI.dock)` returned (dock candidate found in viewport) |
| `expand-header-resolved` | one `resolveInfo` re-read: `headerFound`, `ariaExpanded`, `headerState` (collapsed/expanded/missing), `toggleNeeded` |
| `toggle-stable-ready` | `clickCandidate`'s existing two-identical-rect gate (same rounded-rect signature, compared twice) — reused, no new layout polls inside the measured window |
| `toggle-click-call` / `toggle-click-done` | bracketing the single CDP `realClick` round-trip |
| `toggle-skipped` | header already expanded; reason `already-expanded`, zero pointer delivery |
| `expand-usable-ready` | reused header-resolve evidence only — NO new post-click `driver.evaluate` inside the timed path (comparability with the pre-breakdown caliber); after a toggle click the post-click fields are `null` (unknown), when the click was skipped the reused header state is current; `usableTabCount` is not queried here and stays `null` |

`buildExpandBreakdown` (tab-timing) derives five legs —
`dockPresentWaitMs`, `headerResolveMs`, `toggleStabilizeMs`,
`toggleClickCdpMs`, `usableCheckMs` — plus explicit intra/trailing gap
legs, so sub-legs + gaps reconstruct the aggregate `dockExpand` segment
exactly (the segment and the total partition are unchanged). Clock: the
runner's harness `node-Date.now`, same as all segments. Every leg
requires both endpoint stamps; an absent sub-step (already-expanded ⇒
no toggle click; legacy samples without sub-phases) is `null` +
`coverageMissing`, never `0`, and out-of-order stamps null the leg and
are named in `invalidSegments`. The `usableCheckMs` leg contains no
added CDP evaluate cost. None of these legs
are renderer/React/paint timing. The former one-shot post-click
re-read evaluate was removed by audit follow-up: it sat inside the
timed expand segment and inflated `dockExpand` versus the legacy
caliber; `usableCheckMs` is now the click-done -> stamp-emission gap
with reused evidence or explicit nulls. Aggregate:
`performance.tabSwitchTiming.expandBreakdown` (success-only leg stats
with missing counts, `headerStateCounts`, and `usableTabCount` stats — now always empty from `expandDock` since no query is issued there).

**Visibility observation qualification.** The recorder scans token
visibility once per rAF (`__HSP_FRAMES__` instants); on a panel switch a
token can be exposed only briefly and never land inside a scanned
window. `analyzeChunks` now stamps each chunk with
`visibilityObservation` (verdict + scan counts + the already-derived
`receiptToSwitchOutMs` + raw eventual span), computed from the same
perf clock as receipt/switch-out — no second switch-out truth:

- `observation-inconclusive-no-scan-opportunity`: receipt landed,
  panel switched away within the 250 ms deadline, and **zero** recorded
  scans fell in (receipt, switch-out]. Raw interrupted/uncovered counts
  and the eventual first-seen upper bound are kept; the receipt gate
  treats this as inconclusive evidence (listed in `integrityIssues`),
  never a measured miss and never a PASS.
- `scanned-and-missed-in-short-exposure`: ≥1 scan opportunity existed
  and the token was not in the panel text at that scan.
- `deadline-missed-scanned` requires at least one retained scan inside
  the receipt->switch-out window; a deadline miss with zero retained
  scans is `observation-inconclusive-no-scan-opportunity` (the panel
  timeline still proves the deadline, so the gate stays FAIL — the
  label just never claims a scan).
- `scanned-and-missed-continuous` / `observed-visible` /
  `deadline-missed-scanned`: the corresponding measured cases;
  `unknown-no-frame-evidence` when no frames were supplied (never
  inferred), `unknown-missing-receipt-clock` when the receipt clock is
  absent.

Standard/sustained parity: the standard final analysis now passes the
same strict evidence as sustained (retrieved `__HSP_PANEL_SAMPLES__`
timeline, worker titles, and `__HSP_FRAMES__`; the away excursion is
sustained-only, so standard passes `awayIntervals: []` by construction,
recorded here rather than silently omitted). Sustained accumulates
frame stamps across drains (bounded 20,000 ring) so its verdicts use
the same evidence. Sustained panel-sample retention is now a counted
ring (drop-oldest, `panelSamplesDropped`) instead of freeze-at-2048,
which could silently freeze identity/follow proof at an early segment.

Audit follow-ups (same slice, red/green tests):
- Frame-stamp expiry is counted (`frameStampsDropped` +
  `framesTruncatedBeforePerfMs` horizon passed to analysis). When the
  horizon reaches a chunk's receipt, its retained scan count is
  reported unknown (`scansInWindowKnown: false`,
  `frameRetentionTruncatedInWindow: true`); only rows still unresolved
  at analysis/settlement read inconclusive from this — expiry of
  already-settled stamps is normal bounded retention and never gates
  by itself. Late settlement refreshes the provisional verdict via the
  shared `visibilityObservationFor` helper (chunk row and accumulator
  stamp, incl. scan counts), never leaving the stale provisional label.
- Panel-timeline proof loss is counted in BOTH modes: sustained sums
  cumulative in-page `panelDroppedTotal` deltas plus runner ring drops;
  standard reads `__HSP_PANEL_DROPPED__` at finalize. Any loss gates
  the receipt gate inconclusive (both modes) via `clockIntegrity`.
- Standard strict switching keeps the comparable original
  exposure-only denominator/gate as a guard (`exposureOnlyBaseline` +
  per-chunk `legacyExposureOnly`): a strict-reclassified short scanned
  switch is reported (`scanned-and-missed-in-short-exposure`), never
  proof of success, and no new PASS path exists — baseline uncovered
  blocks PASS inconclusive, a baseline p95 over budget FAILs.

**Gate integrity (no new PASS).** A chunk with no receipt clock can no
longer exit as `observation-interrupted` via switch-out arithmetic
(it stays continuous-uncovered; with proven delivery only-on-revisit
it stays `revisit-upper-bound`). `evaluateBudgets` receipt gate now
fails closed (inconclusive, with `integrityIssues`) when the summary
has no `clockIntegrity`, when counted rows lack known receipt clocks,
when chunk-row retention truncated rows (`truncatedRows`, sustained
`droppedChunkRows`), when panel-timeline proof was dropped in-page or
runner-side (`panelDroppedInPage`/`panelDroppedRunner`, both modes),
when the standard exposure-only baseline guard is uncovered, or when
no-scan-opportunity rows are present (incl. frame-retention-truncated
and zero-scan deadline rows). Proven deadline misses (`missed > 0`, or
baseline p95 over budget with no baseline uncovered) stay FAIL ahead
of every inconclusive integrity condition.
The p95 value is still reported as evidence; legacy raw counts
(eligible/uncovered/missed/interrupted) are unchanged.

Known non-measurements carried forward: CDP transport before trusted
event creation, the Host-only split inside an invoke, visual paint
(DOM-current text presence is an upper-bound proxy), and the true
ready instant inside the 100 ms readiness poll.

How to parse a real run: per-probe
`performance.panelSamples.tabProbes[].timing.expandBreakdown` (standard)
or sustained window probes for the expand legs; `performance.chunks[]`
(standard) rows carry `visibilityObservation` per token;
`performance.chunkSummary.visibilityObservation` /
`clockIntegrity` and `budgetChecks[receiptToVisibleP95Ms].integrityIssues`
for the diagnosis; sustained
`performance.sustained.visibilityObservation` mirrors the counts.

Tests (no Electron): failing-baseline-first additions in
`heavy-session-tab-timing.test.mjs` (expand legs sum, already-expanded
nulls, legacy missing, out-of-order, summary),
`heavy-session-product.test.mjs` (no-scan inconclusive,
scanned-and-missed, unknown evidence, deadline-kept, gate integrity,
missing-receipt never interrupted, audit F1/F2/F5/F6 panel-loss +
frame-retention + baseline-guard + runner seam), and
`agent-organization-click-diagnostic.test.mjs` (dock-branch seam:
staged phases, stable sig reuse, skip reason, single toggle delivery,
no post-click `usableTabCount` evaluate in the timed path); plus the
sustained late-settlement verdict-refresh test (accumulator stamps,
incl. counts) in `heavy-session-product.test.mjs`.
Electron product runs remain centrally scheduled (NOT RUN here).

### Bounded target timing: trusted click -> target present / ready (diagnostic only)

Status: implemented in the heavy-session test harness only
(`scripts/e2e/heavy-session-tab-timing.mjs`,
`scripts/e2e-heavy-session-product.mjs`); no product, renderer, helper,
protocol, or Rust change; no new CDP call and no new hot-path
instrumentation. Budgets and the full 500 ms timer are untouched:
legacy `totalMs`, the `tabSwitchMs` samples, and the
`tabSwitchP95Ms` 500 ms gate keep their exact existing caliber, and
nothing here gates.

What it reports: `assessTargetTiming` derives two perf-domain spans
from the SAME scoped trace the runner already installs around each
switch (no added evaluate, no added listener): from the accepted
trusted target click (the `assessTabTrace` dispatch identity —
`isTrusted`, inside pointerCall->pointerDone within the bracket, at
the verified stable-ready press point; a dock header-toggle click
never anchors it) to the observer's existing
`targetPresentAtPerfMs` / `targetReadyAtPerfMs` marks:

- `clickToTargetPresentMs` — trusted click -> target DOM presence;
- `clickToTargetReadyMs` — trusted click -> target hydration ready.

Both are reported independently of the full journey (they exclude
resolve/expand/settle/stabilization and the panel polls). Neither
span is a React commit nor a paint instant: they are DOM
presence/hydration marks, carrying the observer's existing ≤50 ms
throttle quantization plus the paired-read bracket uncertainty
(carried per sample as `uncertaintyMs`; the delta itself is
same-clock perf-domain).

Rejections (null + `rejectedReasons`, never clamped, never zero):
pre-click stamps — a target mark stamped before the accepted click
(pre-activated panel already mounted at install) — including any
existing negative click-anchored ready derived value, rejected at
source in `assessTabTrace` (null leg + `missing[]` reason; raw marks
retained as evidence, dispatch coverage/verdict never `measured` off
it; pointerDone-anchored `panelMarks.*AfterPointerMs` negatives only
mean the mark landed between click and pointer-done and are not click
rejections);
missing accepted click/read/observer marks; and unconfirmed cleanup
(`dispatch.cleanupConfirmed !== true` — the trace may still be
installed, so its stamps are not a sealed measurement). An
out-of-order present/ready pair rejects both spans.

Aggregation: `performance.tabSwitchTiming.targetTiming` covers
SUCCESS (`ready`) samples only, with per-leg missing counts,
`nonSuccessExcluded`, `rejectedSamples` + `rejectionKindCounts`
(pre-click-stamp / negative-derived / missing-* / unconfirmed-cleanup
/ out-of-order-marks), and a split by actual click surface
(`byClickSurface.dock` vs `.card`) taken from the verified helper
phases (`stable-ready` surface label `dock-row-open:*` vs
`task-card-open:*`, classified by `classifyTabClickSurface`; title
text is never retained). Unknown surfaces are counted under
`byClickSurface.unknown` / `surfaceMissing`, never merged into a real
surface. Timeout/error samples never enter these stats, so an invalid
timeout sample cannot pollute a success p95.

How to parse a real run: per-sample fields live at
`performance.panelSamples.tabProbes[].timing.rpc.targetTiming`
(standard) or the sustained window probes' `timing.rpc.targetTiming`,
plus `tabProbes[].clickSurface`; aggregates live at
`performance.tabSwitchTiming.targetTiming`.
Caveats: DOM marks are not paint/React-commit; the 50 ms observer
throttle and read bracket bound precision; pre-activated panels
measure nothing (rejected) rather than a fast click; frozen-bridge
runs still yield observer marks (dispatch/panel evidence) without
invoke spans.

Tests (no Electron): `node --test
scripts/e2e/heavy-session-tab-timing.test.mjs` (trusted click ->
present/ready, equality boundary, pre-activated + negative-derived
rejection, missing/unconfirmed/toggle-only/timeout shapes, dock vs
card classification, success-only summary with dropped/timeout
counting, runner seam/budget preservation) and
`node scripts/e2e-heavy-session-product.mjs --check`. Electron
product runs remain parent-coordinated (NOT RUN here).
