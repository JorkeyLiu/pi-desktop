# Task snapshot maintenance — performance evidence (`18608e49c` → `2ee70a5c9`)

Evidence record only, not a contract. Normative behavior lives in the
snapshot spec and code. All measurements are host-RPC level on one machine
with synthetic fixtures; no real profile, user transcript, rendered/Electron
UI, or production instance was used, and nothing below extrapolates to those.

## Sides, sources, and binaries

| Side | Source | Host-core binary (SHA-256, size) |
|---|---|---|
| A (baseline) | functional source `a4695614f7f0bd0bb3f40f74aa4a838aee14bf79`; recorded checkout `ff8622be1683a27c9a95e7885f3287c9e05ad9df` (docs-only after `a4695614f`) | `32d59bc42d28519bfb7e623e182a65b0a779212d22a1e6e79aebfeac9fc1e773`, 19,912,816 B |
| B (first candidate) | `18608e49c49257144d80a94a3807b37b897ac1e8` "bound Task snapshot maintenance at every size" | `c7c9f0477ba8a036ab91610a96c22a5b3f5d0855fd731fcbd9099d2938fa5a18`, 19,772,336 B |
| B (final) | `2ee70a5c96e215a94f29fcac6a374712f873d2bf` "bound snapshot fold to one publication per worker turn", over `7c744a17a` (groupcross test), over `18608e49c`, over `ff8622be1` | `82e2ccbd0627fe02c6b3e93e2be13bf19597ec07f7dd3f45686577f6cc124293`, 19,871,088 B |

Binaries were pinned and SHA-256-verified before and after every run; the
harness refuses a mismatched pin. Mid-round the checkout HEAD advanced
`2ee70a5c9` → `87b9bce23` (5 docs/spec + `scripts/README.md` files only,
verified by `git diff`); the first round files record `2ee70a5c9` and later
files `87b9bce23`, but the B binary SHA-256 above was identical in every
run, so timings and bytes are pinned to the binary, not the moving HEAD.

Baseline A provenance (functional source `a4695614f`, same binary SHA-256)
is recorded in the earlier evidence doc:
[session-independence-task-snapshot-evidence.md](session-independence-task-snapshot-evidence.md).

## Method

Scratch A/B cases (`cross200`, `cross10`, `legacy1`, plus single-run
`control10`/`control200`) ran on fresh hash-verified copies of seeded
goldens (cross golden sidecar 41,916,617 B; legacy golden 102,143,621 B),
all 32 keys, via legitimate producer traffic only. Interleave per case was
ABBA+BAAB: r1 A,B · r2 B,A · r3 B,A · r4 A,B (4 rounds/side; controls once,
A,B) — 28 case-runs, all `ok=true`. Reported append median = median of
per-run medians; p95 = median of per-run p95; max = observed range.
Quiescence was polled on sidecar size+mtime+inode (~1,009–1,013 ms every
run, both sides) and is not charged to append latency.

The repo scenario ([task-snapshot-groupcross.mjs](../../scripts/e2e/task-snapshot-groupcross.mjs))
is a separate fixed scenario (32 keys, 200 cross updates, 2 restarts) with
different pads from the scratch goldens. Its numbers are **not pooled**
with the scratch cases.

## Sidecar bytes — deterministic, identical every round and side

| Case | A bytes/lines | B bytes/lines | Live (both) | A dead | B dead | Δdead B−A |
|---|---|---|---|---|---|---|
| cross200 | 162,974,802 / 250 | 32,883,092 / 34 | 31,678,518 | 131,296,284 | 1,204,574 | −130,091,710 ×4 |
| cross10 | 48,541,672 / 60 | 32,280,781 / 33 | 31,678,510 | 16,863,162 | 602,271 | −16,260,891 ×4 |
| legacy1 | 102,745,908 / 150 | 31,678,324 / 32 | 31,678,324 | 71,067,584 | 0 | −71,067,584 ×4 |
| control10 | 6,624,738 / 11 | identical | 602,432 | 6,022,306 | 6,022,306 | 0 |
| control200 | 3,011,480 / 5 | identical | 602,440 | 2,409,040 | 2,409,040 | 0 |

Live bytes (31,678,518 B ≈ 31.68 MB here) are identical A vs B: B removes
only superseded residue. B byte counts equal the first candidate's in every
case. Do not confuse this with the repo groupcross scenario, whose live set
is 37,878,864 B (≈37.9 MB; see below) because its pads differ.

## Append latency (ms)

| Case | Side | First (med) | Median | p95 | Max range | Settle (med) |
|---|---|---|---|---|---|---|
| cross200 | A | 29 | 8 [8,8,7,8] | 9 [9,9,9,9] | 27–30 | 8 |
| cross200 | B | 30.5 | 8 [8,8,8,8] | **13 [14,13,12,13]** | 29–37 | 10.5 |
| cross10 | A | 30 | 8 [8,8,8,8] | 30 (=first) | 29–32 | 8 |
| cross10 | B | 29.5 | 8.5 [9,9,8,8] | 29.5 (=first) | 29–31 | 8 |
| legacy1 | A | 53 | 53 (n=1/run) | 53 | 49–54 | — |
| legacy1 | B | 52 | 52 | 52 | 51–54 | — |
| control10 / control200 | A, B (n=1) | 12/13, 14/11 | 10/9, 7/7 | 12/13, 14/11 | 12/13, 16/13 | 10/7, 8/7 |

**Adverse cost (clear, not noise-dismissed):** on `cross200`, B's p95 is
13 ms vs A's 9 ms. Paired per-round Δp95 (B−A) = [+5, +4, +3, +4] ms, while
paired Δmedian = [0, 0, +1, 0] ms (no median append regression >1 ms in any
case) and B's max range widens to 29–37 ms (one 37 ms in r4) vs A's 27–30.
The same +4–5 ms p95 signature was present in the first candidate
(median-of-p95 13 ms, per-run [13,13,13,13]); it persists in `2ee70a5c9`
and is not introduced by it. Cross-session comparison to the first
candidate is descriptive only (different load windows): p95 unchanged at
13 ms, median-of-medians 7.5 → 8 ms, settle 10 → 10.5 ms.

Caveats: `cross10` p95 equals the first append by construction (n=10) and
is not a tail signal; `legacy1` is a single append per run (median = p95 =
max). No other append cost is claimed.

## Gets — warm tied; cold restart tracks file size

| Case | Warm A med (range) | Warm B med | Restart-writer A med (range) | Restart-writer B med (range) | B reads A-file med | A reads B-file med |
|---|---|---|---|---|---|---|
| cross200 | 68 (66–69) | 67.5 (65–70) | 130 (124–136) | 84.5 (81–87) | 130.5 (128–142) | 78.5 (76–82) |
| cross10 | 69 (64–75) | 68.5 (65–73) | 90 (87–95) | 82.5 (79–87) | 90.5 (90–92) | 81.5 (80–83) |
| legacy1 | 68 (66–69) | 70.5 (67–76) | 109.5 (106–113) | 80.5 (80–89) | 107.5 (105–110) | 81.5 (79–91) |
| controls | 3–5 ms both | | writer 4–6 ms both | | | |

Paired restart-writer Δ(B−A): cross200 [−37, −45, −46, −55] ms;
cross10 [−16, −2, 0, −13] ms; legacy1 [−33, −26, −17, −32] ms — faster in
11/12 pairs, 1 tie. Cross-reads cost ≈ the writer's own restart: the other
binary reading a side's file pays for that file's size, so the restart gain
is attributed to the smaller bounded file, not to a faster reader. Format
is compatible both ways (correctness below).

## Repo groupcross scenario (37.9 MB live — separate scenario, not pooled)

Runner: [task-snapshot-groupcross.mjs](../../scripts/e2e/task-snapshot-groupcross.mjs)
(schema `task-snapshot-groupcross/v2`), unit tests in
[task-snapshot-groupcross.test.mjs](../../scripts/e2e/task-snapshot-groupcross.test.mjs).

```bash
node --test scripts/e2e/task-snapshot-groupcross.test.mjs
node scripts/e2e/task-snapshot-groupcross.mjs \
  --host-bin=<release pi-desktop-host-core> --out=<result.json>
```

Both sides ran the final committed v2 script. Seed live is 37,878,864 B
(phase 1); the settled final live set measured before/after restarts is
37,879,094 B (+230 B). Results (all `verdict=pass` for B, `failures=[]`):

| Run | Binary | Phase1 live / sidecar | Cross appends (n=203) med/p95/max | Bounded sidecar (before & after restarts) | Restart gets |
|---|---|---|---|---|---|
| Baseline A | `32d59bc4…` | 37,878,864 / 48,117,427 B | 7 / 9 / 27 ms | 169,178,430 B, 32 lines, dead 131,299,336 B, `timedOut=true` → **fail** | 153, 145 ms |
| First B `18608e49c` | `c7c9f047…` | same | 7 / 12 / 33 ms | 53,538,920 B, live 37,879,094 B, dead 15,659,826 < max-residue 18,939,546, `timedOut=false` | 119, 112 ms |
| Final B `2ee70a5c9` | `82e2ccbd…` | same | 8 / 13 / 33 ms | identical bounded bytes | 108, 100 ms |

Final B additionally asserts no worker stage temp/marker leftovers after
shutdown (`stageLeftoversAfterShutdown=[]`). Vs the first candidate:
+1 ms median/p95, same max and identical bounded bytes — within the noise
band; no claim is made from it. The adverse cross200 p95 cost above is the
scratch-case measurement; in this scenario B p95 (12–13 ms) also sits above
baseline A's 9 ms in the single baseline run, but n=1 per side here.

## Integrity proof

- Golden copies verified before every case and after all runs
  (`check-golden` PASS both goldens); per-case workdirs deleted by harness.
- All 28 scratch runs + groupcross: `ok=true`/`verdict=pass`, `failures=[]`,
  `parseErrors=0`; sidecar byte-stable across restarts.
- Correctness exact at warm get and both cold restarts (writer + cross-bin):
  latest status, `details.result`, handoffCheckpoint generation+summary,
  text hash, final/progress markers — for the target and all 32 keys.
  Controls also exact and byte-identical A vs B.

## Isolated rendered E2E — correctness only (no UI speed claim)

Final isolated runs against production commit `2ee70a5c9` (round base
`ff8622be1`; docs tip `87b9bce23` adds no executable change).
The harness default base is the merge-base `e98d83a05f` (`origin/main`).
Environment: isolated temp profile/data dirs, darwin-arm64, Electron
43.6.0, Node v24.12.0. No UI timing or speed claim is made from these runs.

| Suite | Result |
|---|---|
| transcript-cache | PASS — "append, middle Task snapshot, legacy cache recovery, paging, message navigation, tool result and Host restart" |
| transcript-delete (`PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1 PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT=1`) | PASS (`status: PASS`, head `87b9bce23`, host SHA-256 `82e2ccbd…`) — rendered delete paths incl. revision and Task-snapshot preservation phases completed; snapshot sidecar present and unchanged through the ordinary delete and after relaunch/restart |

Detail logs: `$PI_SCRATCH_DIR/e2e-transcript-cache-final.log` and
`$PI_SCRATCH_DIR/e2e-transcript-delete-final.log` (scratch evidence, not
reproduced in-repo beyond these outcomes).

## Earned scope and limitations

Earned, within these fixtures: deterministic bounded convergence —
131,296,284 → 1,204,574 dead bytes on cross200, 71,067,584 → 0 on legacy1,
16,863,162 → 602,271 on cross10 (≈130.1 MB / 71.1 MB / 16.3 MB removed,
every round); controls unchanged; cold-restart gets faster in 11/12 paired
comparisons (1 tie) tracking the smaller file; cross-bin format compatible.

Costs and limits: the cross200 p95 regression 9 → 13 ms (paired +3…+5 ms,
median unchanged) is real in this data and is the price recorded here; B
max range also widens (29–37 vs 27–30 ms). Performance timings are single-machine,
host-RPC only, under background load, with uniform synthetic pads — no
performance claim for real profiles, rendered UI, other machines, Windows, concurrent
writers, or >200-update shapes. Small n (4/side; controls and baseline
groupcross n=1) bounds every timing claim above to the stated distributions.
