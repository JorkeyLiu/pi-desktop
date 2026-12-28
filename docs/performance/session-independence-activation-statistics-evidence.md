# Session-independence activation — statistics evidence

Status: evidence record for tested source `3883604426e1f114c235120184ef3d85eb76fbd4`
(clean tree) against baseline `905e30c8a788296af0997f7683da8851c8eae13b`.
Normative behavior lives in the specs and code; this file records what
was actually run. Journey/statistics runs were scratch-only (isolated
profile/data/project copies, loopback mock provider, serial Electron,
copies auto-deleted); the Electron E2E in §6 ran the built app against
isolated temporary directories. No real user profile, transcript,
provider, or running user instance was used.

## 1. Versions and binaries under test

Independent tree at the final pin (repository-relative paths only below):

| Arm | HEAD | Host binary SHA-256 | Main SHA-256 |
|---|---|---|---|
| Baseline | `905e30c8a788296af0997f7683da8851c8eae13b` | `b1e3d4c70f08edfa84716ca16862a135b83b923649381a64364f946487e82b78` | `715556486a667fd94041ec1991fcfb684d2c578d90164537ca2e38fa31f1ff41` |
| Final | `3883604426e1f114c235120184ef3d85eb76fbd4` (clean, porcelain 0) | `73a5893d59a91676ce37f55dcc02ac20b0b8d12d0b9eb1644eb176e0e0f23fd3` | `1c68c3e7c6abd834b55c59486eb49412705352735d06c57268dfe4474c638e9c` |

Final renderer bundle is `assets/index-DI0rT7SQ.js`
`cf788bda…` (index `d706af5c…`, see `STATS-BASELINE-905e.md` §FINAL-388).
Baseline runtime pin: `task-flow-rebuild.js` `3303f949…`.

The change between the pins is the narrow-statistics activation
(`9cd3f40e2`), the bounded-checkpoint parent-projection fast path
(`3857a870f`), and the snapshot-fold test isolation (`388360442`); see
ADR 0361 in the final tree. Intermediate runs on `905e30c8a` plus
uncommitted changes (`statsfinal-1/2`, `cleanfinal-1/2`,
`statssamplewinfinal-1`, `spyfinal-1` in the old caliber) are
superseded and are **not** headline evidence for the clean final tree.

Harness scripts for the journey/statistics runs are **not in the
repository** (`ui/runner.mjs`, `ui/runner-stats.mjs`, `spy-host.mjs`,
`probe-*.mjs`, `run-*.sh` in the scratch journey directory). Results
cited are `ui/results/*905e*.json`, `*final388*.json`,
`spy-logs/*.jsonl`, and `final-verify2/07,08` there. The Electron and
Host-boundary suites in §6 are in-repo scripts (commands in
`docs/spec/06-delivery/04-e2e-test-plan.md`, E2E-STATISTICS section).

## 2. Environment, sample, and timing caliber

- Synthetic golden seed (`tools-seed/golden`, deterministic ids/markers):
  large session expanded `messageCount=23406` (1,338 physical message
  lines + 22,068 `child_ref`), tiny session, 40 delegations.
  Timestamps are synthetic (panel “Total session time” is thousands of
  hours and proves nothing about real durations).
- The golden large session carries **no** timing-duration fields
  (0 hits for `responseDurationMs`/`providerWaitMs`/`modelStreamDurationMs`),
  so on the large panel all three timing rows are `Unavailable` and
  Generation speed is `—` in **both** arms. Large-panel milliseconds
  therefore measure paging + fold latency, not rendering valid durations.
- Clean journey runs (`SJ_CLEAN_BASELINE=1`): in-page instrumentation
  off. Stats runs: signal-based in-page waiter (~10 ms) on popover-open
  and `aria-busy="false"` + `data-usage-scope="session"`; Node polls
  every 200 ms for detection only, page stamps are authoritative.
  Click→ready is a real sidebar CDP click to in-page ready.
- Spy runs forward host stdio through a scratch spy shim and are
  heavier. **Spy `durMs` is never used as timing evidence** — it is
  queue-inflated by construction. Spy is used for request *shapes* only.
- Host was a noisy neighbour: loadavg-1m at final-run starts was
  4.97–6.57 (baseline stats run ~5.5). Comparisons are same-machine,
  same-seed, relative only. Sample sizes are small (below): baseline
  **1 run** vs final **2 runs** for the headline arms. No significance
  claim is made from n=1 vs n=2.

## 3. Verified panel arithmetic on the golden seed

Direct recount of the golden large-session file (own rows only;
the 40 `op-run-0..39` child rows at 3,000–6,900 input are child rows,
not own rows):

- 669 own usage rows, each `inputTokens=3000`, `outputTokens=1500`,
  `totalTokens=4500` → own total `669 × 4500 = 3,010,500`
  (input `2,007,000`, output `1,003,500`; panel rounds to
  `Input 2.01M Output 1M` in both arms).
- The last user row is `u-journey-final`; exactly **1** own usage row
  follows it (`a-journey-final`, 4,500). Correct “This turn” is
  therefore **4.5K**.
- Baseline panel showed “This turn” **652.5K** = `145 × 4500`.
  `652,500 − 4,500 = 648,000 = 144 × 4500`: the old 19-page fold
  added 144 earlier usage rows to the latest turn. Final panel shows
  4.5K; heading/window/provider lines are unchanged
  (`123.5K tokens left 96%`, `4.5K / 128K 4%`, `Input 2.01M Output 1M`).
  This is a correctness delta in the latest-turn selection, stated
  separate from the latency delta.

## 4. Headline A/B — same sample, baseline 1 vs final 2

### 4.1 Large-session statistics panel

| Run | Status | Open (click→open) | Complete (click→complete) | This turn |
|---|---|---|---|---|
| `stats905e-1` (baseline) | PASS | 23 ms | 11,148 ms | 652.5K |
| `statsfinal388-1` | PASS | 22 ms | 215 ms | 4.5K |
| `statsfinal388-2` | PASS | 22 ms | 216 ms | 4.5K |

Old predicted pages `19 = ceil(messageStart 18347 / 1000)` is an
**estimate computed from the window probe**, not a directly observed
count in the clean stats run. Final runs replace the pager with
**one** narrow read (see §4.4). Old complete-time is a single run;
treat the ~10.9 s delta as observed-on-this-seed, not a guaranteed
production figure.

### 4.2 Window-outside sample (extra 112-row sample)

`statssamplewin*`: 4 seeded stat rows pushed outside the live window
by 104 filler rows (112 rows, `messageStart=12`, 1 predicted page).
Panel must still fold 48 s / 3 s / 30 tokens/s / `Input 36K`.

| Run | Status | Open | Complete | Panel |
|---|---|---|---|---|
| `statssamplewin905e-3` | PASS | 26 ms | 220 ms | 48s / 3s / 30 tok/s / 36K·4.5K (identical) |
| `statssamplewinfinal388-1` | PASS | 37 ms | 230 ms | identical |

This proves the outside-window fold is unchanged by the narrow read;
it does **not** show a large-session saving (12 rows). The anchors’
“This turn 21K / no tools” artefact is expected in both arms (anchor
turn reuses stat usage without durations). The older in-window sample
`statssample905e-4` (old arm only, 30/223 ms, same panel) is context,
not a final-arm A/B.

### 4.3 Clean full journey (no spy, no instrumentation)

Baseline `clean905e-1` (1 run) vs `cleanfinal388-1/-2` (2 runs), all
PASS, integrity 22068/22068, 40/40 delegations, rebuilt-distinct:

- First selection 1150 ms → 759/734 ms; switch-back-to-large
  583 ms → 184/200 ms.
- Rebuild 1 action→end 3379 ms → 1688/1565 ms (action→start
  2198 ms → 1013/1000 ms; start→end 1181 ms → 675/565 ms).
- Rebuild 2 action→end 1248 ms → 712/613 ms.

**Negative / no-claim results (not hidden):**

- Delete: trash→row-gone 2423 ms (old) → 2580/2501 ms (final);
  confirm→row-gone 2188 ms → 2329/2260 ms. **No deletion improvement
  is claimed**; nominally slower within noise (n=1 vs n=2).
- Rebuild-3 overlap switch→tiny-ready: 28 ms (old) → 51/56 ms
  (final). Rebuild-3 start→end is mixed (547 ms old → 663/558 ms).
  Absolute values are tens of ms on samples of 1 vs 2 — insufficient
  to claim either direction.
- Restart 2118 ms → 2060/2013 ms: essentially unchanged.

Error-recovery / first-send check, both arms: deleted row absent
after restart (`deleteAbsentRendered ok=true`), post-restart
diagnostic send verdict `no-delete-content` (no delete marker/text
in outgoing), exactly 1 diagnostic model request per clean run.
The deletion failure mode did not reproduce in this synthetic
journey in either arm; this is not general proof for other paths.

### 4.4 Spy shape check (diagnostic segment vs full journey)

| Run | Journey scope | `session.getStatistics` | Legacy paging gets `{messageLimit:1000, contentLimit:256}` |
|---|---|---|---|
| `spy905e-1` (old) | **truncated**: `--stop-after-rebuild1`; status FAIL **by design only** (`errors=[]`), not a PASS | 0 | 9 observed (`messageBefore` 18347→10347) **within that truncated segment only** |
| `spyfinal388-1` (final) | full journey, PASS outright, no early stop | 1 request `{id, messageBefore:18347, boundaryMessageId}` | 0 over the full journey |

Do not present “9 → 0” as a full-journey like-for-like total: the old
count is a truncated-segment lower bound. The valid claim is narrower:
the old code had already issued 9 paging gets before the segment ended,
while the final full journey issued none and used one narrow read.
Spy durations are excluded (§2).

### 4.5 Direct host-RPC probe (`final-verify2/07,08`, order-reversed)

Fresh-copy direct host calls, 3 repeats per arm per order (07 =
old-first, 08 = new-first), identical bytes/strip-hashes:

- 1,000-row page (`before 18347`): pooled old
  `[549,512,486,519,488,519]` median **515.5 ms**; pooled new
  `[555,542,493,564,537,486]` median **539.5 ms** (+24 ms, +4.7%).
  **Physical paging itself is not faster** — the gain comes from not
  paging on the statistics path. n=6 pooled per arm; insufficient
  for a paging-speed claim in either direction.
- Warm windowed `MAIN100` repeats: pooled median old 469.5 ms →
  new 112.5 ms; first-open medians old 1112.5 ms → new 574.5 ms
  (n=2 per arm). These are probe-caliber host RPC times, not UI
  click timings, and must not be averaged with §4.1/§4.3.

## 5. What this evidence does not prove

- **Corruption-discovery boundary.** Timed runs used an intact
  synthetic transcript. The bounded-checkpoint fast path declines to
  the full read on any doubt and never vouches for a packed frame it
  did not open; pack-body corruption is found later, fail-closed, by
  a read that opens that body (ADR 0361 §5). That deferred-discovery
  boundary is a correctness argument + unit-test claim
  (e.g. corrupted-pack-never-opened, stale-anchor cases), **not**
  measured by these journey timings.
- **Old-end fallback.** Final timed runs used a host that supports
  `session.getStatistics`. Fallback to the legacy 1000/256 pager
  occurs only for explicit unsupported verdicts (older local host
  `-32601/NOT_FOUND`, remote/native `supported:false`, or the three
  named `unsupportedReason` values); every other failure surfaces,
  with no silent fallback (ADR 0361 §3). Fallback cost/behaviour was
  not exercised by the timed journey.
- Real-user sessions, remote/native ids, provider-wait rows
  (`providerWaitMs` has no persisted host field; Network row stays
  `Unavailable` on seeded rows in both arms), and production load.

## 6. Separate test evidence (not journey timings)

This round (`final-verify2/`, final binary `73a5893d…`), distinct
from the previous round’s `final-verify/` (pre-clean tree) results,
which are superseded for the 388 claim:

- `cargo build --release -p host-core --locked`: OK; `cargo fmt
  --check`: clean; `cargo clippy`: finished without errors.
- Rust suite, first full attempt (`04-cargo-test.log`):
  **1636 passed / 1 failed / 10 ignored** — failure in
  `no_growth_successful_fold_does_not_reparse_itself` (warm entry
  0 vs 1) because the global fold-cache counter was not isolated.
  Commit `388360442` adds `ScopedTestCache::install()` to that test.
  Isolated rerun (`04b-cargo-test-rerun.log`): **1637 passed /
  0 failed / 10 ignored**. The first failure is recorded, not hidden.
- Final verification also recorded: 74 snapshot tests over three
  rounds, JS tests 241, directed shared tests 129, plus lint,
  typecheck, and JS build passing. `check:locales` still reports the
  two pre-existing invalid Chinese notices
  (`03-runtime/23-nested-delegation-e2e.md`,
  `08-meta/decisions-log.md`); they are outside this change and are
  not claimed fixed here.
- Host-boundary scripts (separate layer): `09-e2e-session-statistics.log`:
  PASS (11 checks: zero-prefix,
  early-window-boundary, assistant/tool fields, clamp-and-child-filter,
  stale-anchors, null-anchor, unknown-session, invalid-params,
  child-first-no-boundary). `10-e2e-transcript-cache.log`: PASS.
  These run in the repo-tree E2E harness and are separate evidence
  from the scratch journey above; neither substitutes for the other.

### Electron E2E at the final pin (7 PASS)

Environment: darwin arm64, Node `v24.12.0`, tested source
`3883604426e1f114c235120184ef3d85eb76fbd4`, Host
`73a5893d59a91676ce37f55dcc02ac20b0b8d12d0b9eb1644eb176e0e0f23fd3`,
main `1c68c3e7…4474c638e9c`, renderer index `d706af5c…`.
Most runs record base `e98d83a0…` (`origin/main`); the scoped-history
run records its script-hardcoded base `9520ccd06…`
(`jorkey/integration`), which differs from this task’s baseline —
its PASS evidence is quoted with that caveat, not pooled.

| Suite (in-repo script) | Result |
|---|---|
| `scripts/e2e-scoped-history-real-host.mjs` (`scoped-history-real-host`) | PASS (`ok=true`, `defects=[]`; log lists 20 phases, `sourceSha256 553099c058520d83`, host prefix `73a5893d59a9`, renderer `d706af5cdbb2`, entry `index-DI0rT7SQ.js`) |
| `scripts/e2e-context-lifecycle.mjs --mode anchored-rebuild` | PASS (`E2E-CONTEXT-LIFECYCLE`) |
| `scripts/e2e-context-lifecycle.mjs --mode queued-anchored` | PASS |
| `scripts/e2e-context-lifecycle.mjs --mode restart-immediate` | PASS |
| `scripts/e2e-taskflow-rebuild.mjs` | PASS (`E2E-REBUILD-task-flow-user-path`) |
| `scripts/e2e-taskflow-undo.mjs` | PASS (`E2E-UNDO-task-flow-inverse-user-path`) |
| `scripts/e2e-transcript-delete.mjs` (includes session-I phases) | PASS (`E2E-CHAT-delete-turn-rendered-user-path`) |

The two real-Host scripts listed separately in the E2E plan
(`scripts/e2e-session-statistics.mjs`,
`scripts/e2e-transcript-cache.mjs`) are the Host-boundary PASS rows
above, not Electron runs. No Electron statistics-special scenario
(corrupt pack/checkpoint fixture, delayed/out-of-order delivery,
close/switch/unmount discard, native/remote/older-host fallback,
live-overlap merge, anchor rewrite/delete during a delayed read,
owner churn to `unstableSource`) was run as a rendered Electron
case in this round; those remain unit-covered / NOT RUN. Ordinary
Electron paths (inspector-driven journey in §4) plus the Host
boundary script are what this round actually completed.

## 7. Bottom line

On this synthetic seed and noisy host, the final tree completes the
large-session statistics panel in 215/216 ms against one baseline
run at 11,148 ms, with one narrow statistics read instead of an
estimated 19 legacy pages, and corrects “This turn” from 652.5K to
4.5K (144 × 4,500 earlier rows no longer added). The 112-row
window-outside sample folds identically in both arms. Deletion,
rebuild-overlap switch-to-tiny, restart, and raw 1,000-row paging
(515.5 → 539.5 ms median) show **no** improvement on these samples
and are reported as negative/no-claim results. Corruption-discovery
timing and old-host fallback behaviour are outside what these timed
runs exercised.
