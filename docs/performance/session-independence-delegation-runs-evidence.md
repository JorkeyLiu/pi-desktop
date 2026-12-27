# Session independence / delegation runs: performance evidence

Status: scoped headless host-RPC measurements on synthetic fixtures. The
numbers below are from the stated runs only. No end-to-end (E2E) result, and
no whole-UI or session-open latency claim, is asserted here.

## Versions

| Item | Value |
| --- | --- |
| Candidate commit | `737bd30686c4a139a5c0553c4f03aa336acb1b32` — fix(host-core): replace covered-child refs with one ordered digest per call |
| Candidate host binary (SHA-256) | `bc8a5c3862fa8953f74b5628c31a086c3167994e0802a3fb97e8f34244700aa4` |
| Predecessor commit | `48f86586d7e6374e9c25926204d2a727a8fa012a` — docs(performance): link measured candidate to reachable equivalent (ancestor of the candidate, 18 commits behind it; it records the predecessor packed-child-facts candidate) |
| ABBA old-leg host binary (SHA-256) | `d7ff511b0f64cae1f20a9d4fd91a10000997c9145150ab3728ec228026053a27` (predecessor binary; the ABBA new leg is the candidate binary above) |

## Three evidence kinds — kept separate

1. **22k, same binary (candidate only).** One synthetic session with
   23,406 rows (1,338 parent + 22,068 delegated child rows, 40 runs,
   16,384 B body per child row) was migrated from native schema-v1 to
   schema-v2 by a predecessor (`48f86586d`-era) host, then measured with the
   candidate binary only, on fresh host processes (`boot1`, fresh restart
   after migration; `boot2`, second restart). "Legacy" here means the
   `facts` projection **without** `delegationRuns` on that same candidate
   binary; "optimized" means `facts-delegation` / `runtime-delegation`
   with the opt-in on the same binary. This is a within-binary comparison,
   not candidate-vs-predecessor. **No full/unoptimized runtime oracle was
   run at this size** (it would move the whole ~362 MB child payload), so
   no 22k runtime saving versus a full read is measured below.
2. **ABBA, 100 rows, old vs new binaries.** The committed harness (below)
   ran one producer scenario (100 child rows × 4,096 B, 2 runs) in order
   old, new, new, old (A1, B1, B2, A2), 2 timed reps per leg on a reopened
   host process. Here the old binary's `*-delegation` requests are
   `fallback` (requested but unmarked — the old path), and the new binary's
   are `optimized`.
3. **Committed checks (§ Reproducing).** The harness above and the host
   tests are runnable from this tree. They are the source of (2)'s numbers
   and independently verify (1)-related behavior; the 22k numbers in (1)
   come from a scratch Python probe over the real `session.get` RPC that
   is **not** committed as code (setup described below).

## 1. 22k on the candidate binary

### Setup and fixtures

Streaming native v1 fixture (no row array, no append seeding), cleared
layout sidecars, only the canonical owner + child pack present at reuse.
Two variants differing only in distinct `Read` target paths per delegated
run: the low variant's configuration label says 64, but the generated
fixture actually contains **32 distinct paths per call** (the label is not
the fixture); the high variant contains **275–276 distinct paths per run**
(276 `Read` rows in a 552-child run, 275 in a 551-child run). Requests:
`messageLimit: 100`, 3 reps per projection per boot. `durationMsFirst` is
rep 0 on the fresh process; `durationMsWarmedMedian` is the median of reps
2–3 only (n = 2, noisy). Response bytes are raw NDJSON line lengths.
Peak RSS is a sampled `ps` peak of the host child (approximate).

Checks that passed in both variants and both boots: message count 23,406;
owner schema 2 with 1,338 message lines and 22,068 `child_ref` lines;
`facts` and `facts-delegation` canonical digests equal; runtime opt-in
retains exactly one final assistant per run (40 children, 40 history
entries); digests stable across restart; scoped recovery of the last run
(`messageLimit: 5`) returns its 5 rows.

### Results (ms)

| Fixture | Boot | `facts` first / warmed median | `facts-delegation` first / warmed median | `runtime-delegation` first / warmed median |
| --- | --- | --- | --- | --- |
| Low (32 distinct/call) | boot1 | 554.62 / 301.04 | 572.03 / 4.97 | 1,743.22 / 31.58 |
| Low | boot2 | 492.67 / 303.27 | 9.18 / 8.64 | 173.36 / 36.90 |
| High (275–276 distinct/run) | boot1 | 573.77 / 365.58 | 693.14 / 4.55 | 1,600.23 / 26.59 |
| High | boot2 | 467.43 / 240.49 | 6.95 / 17.10 | 263.64 / 42.63 |

Response sizes (median): `facts` 61,449–61,450 B (100 rows, 0 children)
and `facts-delegation` 61,471–61,472 B in both fixtures — the opt-in adds
~22 B of marker and returns the identical page. `runtime-delegation`
returns 1,378 rows (1,338 parent + 40 final assistants) at 1,044,890 B
(low) / 1,244,238 B (high). Scoped recovery (single call per boot):
10.11 / 15.18 ms (low) and 11.76 / 19.39 ms (high), 135,743 / 135,745 B,
5 rows. Peak sampled RSS per boot: 53.6–76.1 MiB.

### Storage scope at 22k

Canonical storage did not change across boots: owner `.jsonl`
13,723,026 B (low) / 13,733,562 B (high) and children pack
370,354,101 B / 370,366,765 B, same sizes and SHA-256 after boot1 and
boot2. The files that appear after boot1, and are byte-stable at boot2,
are outside that canonical pair: a regenerated layout sidecar
(8,717,860 B low / 8,718,089 B high) and the delegation-runs snapshot +
head (728,968 B = 728,527 + 441 low; 928,316 B = 927,875 + 441 high — the
high-distinct fixture's snapshot is ~199 KB larger). So the measured
storage delta of the opt-in at this size is those sidecars; it is not a
rewrite of the canonical owner or pack. (Probe-wide free-disk deltas in
the raw reports are not session storage and are not used here.)

## 2. ABBA at 100 rows (old vs new binary)

Per-projection summary; "median-of-medians" is the median of the two legs'
medians, and first/warmed are reported separately because with 2 reps the
overall median mixes the first (snapshot-building) rep with warmed reps.
All timed reps run before any oracle read, so rep 0 is each projection's
first opt-in on the reopened process.

| Projection | Old (`fallback` where applicable) first / warmed / median (ms) | New (`optimized`) first / warmed / median (ms) | Returned (old → new) |
| --- | --- | --- | --- |
| `facts` | 4.81 / 3.15 / 3.98 | 5.02 / 3.17 / 4.09 | 12,950 B, 47 rows → same |
| `facts-delegation` | 3.18 / 3.87 / 3.52 | 26.59 / 1.98 / 14.28 | 12,950 B → 12,972 B, 47 rows |
| `runtime` | 6.40 / 6.75 / 6.57 | 5.91 / 6.54 / 6.23 | 249,533 B, 147 rows → same |
| `runtime-delegation` | 6.09 / 6.51 / 6.30 | 2.09 / 2.04 / 2.06 | 249,533 B, 147 rows, 100 children → 22,500 B, 49 rows, 2 children |

Reading: non-opted projections are unchanged within noise. The new
`facts-delegation` first rep (26.04 / 27.14 ms per leg) pays the one-time
snapshot build on the reopened process; warmed reps are ~2 ms. New
`runtime-delegation` is faster and returns ~11× fewer bytes at this size,
but note the old leg is the fallback/full path, so this row measures
optimized-vs-fallback at 100 rows — not a regression or gain for the plain
`runtime` projection, which is unchanged. Equivalence in the new legs:
main surface equal; runtime opt-in judged under its intentional-omission
contract (structure + final assistant per run retained, 98 ordinary
children omitted, history metadata validated against the full oracle,
scoped recovery returns the omitted rows in full). A fallback leg is
never judged equivalent.

Storage scope here is defined by the harness's persisted-bytes accounting
(owner + snapshots companion + referenced child packs; stale packs
excluded, reported separately): 522,598 B in both old and new legs,
identical. Delegation-runs storage is **outside** that total: none for
the old binary; 11,731 / 11,733 B (head 430 / 432 + snap 11,301 + tail 0)
materialized by the new binary after the projections.

## Remaining costs (measured, not removed)

- **First opt-in per process still builds the snapshot.** 22k boot1
  `facts-delegation` first rep is 572.03 ms (low) / 693.14 ms (high);
  boot2 first rep, reusing the snapshot, is 9.18 / 6.95 ms. ABBA shows
  the same shape at 100 rows (~26 ms first, ~2 ms warmed).
- **First runtime opt-in is not warmed by `facts`.** At 22k the first
  `runtime-delegation` after the facts reps costs 1,743.22 / 1,600.23 ms
  (boot1) and 173.36 / 263.64 ms (boot2), versus warmed medians of
  26.59–42.63 ms. Whatever warms the main-surface opt-in does not remove
  the first runtime opt-in cost.
- **Non-opted reads keep their cost.** Legacy `facts` on the candidate
  binary still warms at 240.49–365.58 ms at 22k; the saving exists only
  on the opt-in path.
- **Runtime opt-in responses are still large at 22k.** 1,044,890 B (low)
  / 1,244,238 B (high) for 1,378 rows including 40 history entries. The
  byte saving versus a full read is measured only at 100 rows (§2);
  at 22k no full-runtime comparison was run.
- **Sidecars are regenerated/written.** Layout sidecar ~8.7 MB and the
  delegation snapshot (0.73 MB low / 0.93 MB high at 22k; ~11.7 KB at
  100 rows) are new on-disk work of the opt-in path and of layout caching.

## Limitations

- Synthetic fixtures only (fixed-size assistant/`Read` child bodies);
  headless `session.get`/`session.import`/`session.appendMessage` RPC
  only — no Electron, renderer, provider, or user-visible latency.
- Small samples under heavy machine load: 22k has 3 reps per projection
  (warmed median over 2 reps); ABBA has 2 reps per leg, 2 legs per label.
  Absolute milliseconds are local to these runs; re-running will differ.
- The 22k probe is a scratch script, not committed code. Its setup:
  stream a schema-v1 fixture of the stated shape, migrate it with a
  predecessor host, clear layout sidecars, then drive fresh host
  processes over `session.get` recording first/warmed timings, canonical
  digests, response bytes, sampled RSS, and a file inventory before/after
  each boot. The low fixture's "64" label does not match its generated
  32-distinct-paths content (see §1); treat labels as untrusted.
- Distinct-target coverage is the two points measured (32 per call;
  275–276 per run), not a sweep.

## Reproducing (committed in this tree)

Small producer scenario (the ABBA §2 shape; verified exit 0 against a
candidate build in this tree — its numbers are not the §2 numbers):

```bash
cargo build -p host-core --locked
PI_DESKTOP_HOST_BIN=<path-to-built-pi-desktop-host-core> \
  node scripts/e2e-heavy-session-main-compare.mjs \
  --runs=2 --base-child-rows=100 --base-child-body-bytes=4096 \
  --child-rows=100 --child-body-bytes=4096 \
  --fixture=producer --reps=2 --out=<report.json>
# plan only, no host: same command with --dry-run instead of the run
```

Host tests covering the delegation-runs path and the digest-per-call
reuse (verified at the candidate commit: 30 passed; scaling test 1 passed):

```bash
cargo test -p host-core --locked delegation_runs_
cargo test -p host-core --locked \
  child_facts_optimized_scaling_omits_all_without_deserializing -- --exact \
  sessions::history_scope_tests::child_facts_optimized_scaling_omits_all_without_deserializing
```
