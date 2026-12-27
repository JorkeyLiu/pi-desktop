# Session operation isolation: performance evidence

Status: scoped headless host-RPC measurements on one synthetic fixture.
No Electron, renderer, provider, or whole-UI timing was measured, and no
UI latency claim is made here. "Display" below means only the
renderer-shaped `session.get` parameters sent over host RPC.

## Versions

| Leg | Commit | Host binary SHA-256 |
| --- | --- | --- |
| Old | `c5492eb4b02143dce110afee3cca5fee8078294b` | `dc048f7f220e5f5a8c65e33bc67dc76c6f8e533ea1e86e9e509c9cf407aace41` |
| New | `d3d1b894c3aa043064783c017ab123df695c81f4` (on `cd589ef02`) | `9fef5864d352504f3d8366b1f2806b6e45fdd0668b46ab7e9398fc868036aa61` |

The new leg isolates opted-in `delegationRuns` reads in two admission
stages: a per-session gate (one heavy finish per session) acquired
before the shared global semaphore (4 heavy finishes). Both series
below used these same two binaries. Commits after `d3d1b894c` in this
tree are docs and test-only changes (`#[cfg(test)]` fold gate and its
test call sites); no production executable change is included in the
new leg.

## Method

- **Fixture (scratch, synthetic):** one heavy session A with 1,338
  parent rows + 22,068 child rows (~16 KiB per child body), 40 settled
  delegation runs; owner 13,723,026 B, child pack 370,354,101 B. Each
  replicate used a fresh clone with A's delegation-runs sidecars, layout
  sidecar, and snapshots lock cleared, and a fresh host process. Two
  small sessions were created per replicate over RPC: B_tiny (3
  messages) and B_deleg (1 completed run, 6 children). B_deleg was not
  read before the cold phase, so its first opted-in read is itself cold.
- **Modes:** `clean-runtime` — primary A runtime read
  (`runtimeProjection` + `delegationRuns`); `clean-display` — primary A
  display read (`messageLimit: 100`, main history scope,
  `projectChildFacts` + `delegationRuns`); `mixed-runtime` — runtime
  primary plus same-A competitors in the batch. Clean batches contain
  only B and unrelated ops. No `mixed-display` run is in this set.
- **Cold phase:** submit the primary, wait ~75 ms (observed batch submit
  offsets 75.8–82.6 ms, medians 77.6–80.7 ms), then submit the batch
  without awaiting the primary. For each op: duration,
  completion − primary completion, and completed-before-primary.
  A warm simultaneous batch with the same shapes follows, then
  sequential warm reads.
- **Design:** ABBA ×2 per mode (`old, new, new, old, old, new, new,
  old`), 1 replicate per invocation — n = 4 per binary per mode per
  series. Series 1 is the original 24-replicate run; Series 2 repeats
  the identical protocol (same fixture, modes, binaries, ~75 ms gap)
  the identical protocol run after Series 1 (see Load for an
  observation made between the series). The probe and its raw reports were scratch-only and are not
  committed; only aggregated numbers are recorded.
- **Peak RSS scope (read carefully):** `ps` RSS of the host process
  sampled every ~100 ms for the whole replicate (setup, cold batch,
  warm batch, warm sequential reads); the reported peak is captured
  before the post-warm plain-facts oracle in display mode. It is a
  whole-replicate peak, **not** a cold-phase or concurrency-only peak,
  and sampling can miss short transients.
- **Load:** uncontrolled in both series (no controlled-CPU claim).
  Series 1 starts recorded 1-minute load 10.6–12.4; Series 2 recorded
  6.1–8.3. After Series 1, four orphan Node test-runner processes were
  observed aggregating ~348% CPU at the moment of discovery (a
  snapshot, not measured across Series 1); they had exited before
  Series 2. Why they were present, and whether they affected any run,
  is not established here — no causal attribution is made. ABBA
  ordering limits order bias within a series, but absolute
  milliseconds remain local to these runs.

### Validity (Series 1 and Series 2: all 48 replicates pass)

10/10 checks in clean-runtime, 11/11 in clean-display and mixed-runtime:
cold == warm canonical digests for A; B_deleg cold digest == its pre-A
control; optimized marker present; runtime returns 1,378 rows with 40
history entries / 40 final children, display returns 100 rows / 0
children with digest equal to the plain-facts oracle; no A sidecars
immediately before the primary and sidecars created by it; canonical
owner/pack hashes unchanged; no cold batch errors; every batch op was
submitted during the primary's flight. Settings/list/health results
were reduced to counts/bytes in the reports.

## Results — Series 1

### Primary cold and warm durations (ms, median [range], n = 4)

| Mode | Binary | Cold primary | Warm simultaneous primary |
| --- | --- | --- | --- |
| clean-runtime | old | 1,849.9 [1,788.7–1,899.4] | 30.9 [28.0–35.2] |
| clean-runtime | new | 1,958.8 [1,899.7–2,044.2] | 36.0 [33.5–39.6] |
| clean-display | old | 792.1 [710.0–901.9] | 6.3 [4.7–6.4] |
| clean-display | new | 759.3 [732.4–893.8] | 6.9 [5.2–13.7] |
| mixed-runtime | old | 1,837.6 [1,643.1–2,233.7] | 31.4 [26.5–37.8] |
| mixed-runtime | new | 2,025.7 [1,779.9–2,491.6] | 36.9 [29.5–77.4] |

**Acknowledged cost — primary clean-runtime slowdown.** The new
binary's median cold-runtime primary is 108.9 ms slower (+5.9%). The
rounded ranges do not overlap (old 1,789–1,899 ms; new 1,900–2,044 ms,
n = 4 each), although the unrounded gap between the ranges is only
0.28 ms (old max 1,899.37 vs new min 1,899.65), so this is a consistent
median shift in a small sample, not proof of a large per-run effect.
Warm simultaneous medians are similar (30.9 vs 36.0 ms). Clean-display
cold and warm medians overlap broadly between binaries; mixed-runtime
ranges are wide and overlapping. No primary-speedup claim is made.

### Isolation of unrelated and other-session ops (cold batch)

Representative ops, median duration / median completion − primary
completion; see the text for the old binary's milliseconds-before
exceptions.

| Mode | Binary | B_tiny opted-in | B_deleg opted-in (cold for B) | `settings.get` |
| --- | --- | --- | --- | --- |
| clean-runtime | old | 1,766.6 ms / −5.7 ms | 1,797.2 ms / +25.5 ms | 1,786.8 ms / +29.8 ms |
| clean-runtime | new | 7.8 ms / −1,873.9 ms | 30.9 ms / −1,851.7 ms | 7.2 ms / −1,875.4 ms |
| clean-display | old | 711.5 ms / +1.4 ms | 732.9 ms / +21.4 ms | 733.0 ms / +21.5 ms |
| clean-display | new | 3.3 ms / −677.6 ms | 23.9 ms / −657.9 ms | 2.5 ms / −678.2 ms |

- **New, clean modes:** every batch op completed before the primary in
  every replicate — 32/32 ops in each clean mode (all B ops, B summary,
  `settings.get`, `app.health`, `session.list`, `projects.list`).
- **Old, clean modes:** ops completed essentially with the primary
  (~0 to +36 ms after it). The only "before" completions are release
  slip of a few milliseconds as the primary's response serializes:
  8/32 in clean-runtime (all −3.0…−6.6 ms) and 1/32 in clean-display
  (−0.2 ms) — not early isolation.

### Mixed-runtime ordering — do not infer overlapping heavy execution

Batch submission order after the ~75 ms gap: B_tiny opted-in, B_tiny
plain, B_deleg opted-in, **A_main opted-in**, **A_getSummary**, B_tiny
summary, settings, health, session list, projects list.

On the new binary all 40 mixed batch ops completed before the primary
(4/4 per op), but the same-A entries must be read by mechanism, not by
the before-count alone:

- `A_main_facts_deleg` (same-session opted-in) **queued behind the
  primary** in the new per-session gate: median duration 1,938.1 ms,
  completion −3.9 ms relative to the primary's completion
  (range −9.9…−3.6 ms). It did not execute its heavy fold concurrently
  with the primary; completed-before here means it finished
  immediately on release, marginally ahead of the primary's response.
- `A_getSummary` is not on the delegated `session.get` path: median
  duration 2.0 ms, completing ~1.94 s before the primary in the new
  legs (in the old legs it waited with the convoy, ~+33 ms median).

On the old binary, mixed A_main and A_getSummary completed after the
primary (0/4 before each, ~+33 ms median); the 7/40 old "before"
completions are the same few-millisecond release slip as above.

### Peak RSS (whole-replicate sampled peak; MiB, median [range], n = 4)

| Mode | Old | New |
| --- | --- | --- |
| clean-display | 59.8 [52.0–64.3] | 53.6 [48.0–58.1] |
| clean-runtime | 67.2 [55.6–70.3] | 68.3 [66.0–74.2] |
| mixed-runtime | 69.6 [56.5–73.8] | 79.1 [76.5–82.9] |

Clean ranges overlap; no RSS conclusion is drawn there. Mixed-runtime
is the exception: ranges do not overlap and the new median is
9.5 MiB higher (+13.7%) — an acknowledged Series 1 mixed-mode RSS cost, subject
to the scope caveat above (whole replicate including warm phases,
~100 ms sampling, n = 4, uncontrolled load). No leg approaches making
the ~370 MB child pack resident.

## Series 2 — identical post-cleanup rerun

Same protocol, fixture, modes, and binaries as Series 1; all 24
replicates pass the same checks. Cold / warm-simultaneous primary
medians [ranges] and whole-replicate peak RSS (MiB) in Series 2:

| Mode | Binary | Cold primary (ms) | Warm (ms) | Peak RSS (MiB) |
| --- | --- | --- | --- | --- |
| clean-display | old | 380.1 [355.1–411.8] | 2.1 | 53.5 [51.4–56.6] |
| clean-display | new | 375.7 [373.0–386.6] | 2.5 | 46.9 [42.7–58.9] |
| clean-runtime | old | 853.2 [826.5–1,039.0] | 11.2 | 55.4 [50.9–74.5] |
| clean-runtime | new | 858.6 [840.1–970.4] | 13.0 | 64.9 [40.4–68.1] |
| mixed-runtime | old | 1,391.4 [1,183.3–1,434.5] | 22.9 | 72.9 [61.6–74.4] |
| mixed-runtime | new | 1,728.1 [1,293.1–2,242.4] | 25.3 | 71.4 [42.3–81.3] |

Distinct Series 2 findings, read against Series 1:

- **Cross-session independence replicates.** New clean batches again
  complete before the primary in every replicate (32/32 per clean
  mode; median completion −778 ms for representative runtime ops,
  −297 ms for display). Old clean completions are with the primary,
  except release slip of a few ms (display 1/32 at −0.2 ms; runtime
  9/32 at −2.2…−1.5 ms). Mixed new is again 40/40 before, with
  `A_main` queued behind the primary (duration median 1,645.0 ms,
  completion −2.4 ms) and `A_getSummary` off that path (1.1 ms).
- **Clean-runtime primary slowdown does not replicate.** Series 2
  medians differ by +5.4 ms (+0.6%) with widely overlapping ranges,
  unlike the Series 1 median shift. Clean-display medians are also
  similar (+/− a few ms). Neither series supports a primary-speedup
  or a stable primary-cost claim on this evidence alone.
- **Mixed-runtime A regression (median).** The new mixed primary
  median is +336.7 ms (+24.2%) above old in Series 2, but ranges
  overlap widely (new 1,293.1–2,242.4 ms, n = 4); reported as a
  median regression in this series, not a proven separation.
- **RSS is inconsistent across series.** Every Series 2 mode/binary
  range overlaps, and the mixed ordering reverses Series 1 (Series 2
  new median 71.4 vs old 72.9 MiB, against Series 1's +9.5 MiB new
  median). With whole-replicate ~10 Hz sampling, no reliable RSS
  cost or gain conclusion is drawn from the two series.
- **Absolute times are roughly half of Series 1** (e.g. clean-runtime
  cold medians ~855 ms vs ~1,850–1,959 ms) under lower recorded load
  (6.1–8.3 vs 10.6–12.4). Load was uncontrolled in both series and
  the orphan-process observation above carries no causal certainty,
  so this difference is reported, not explained.

## Limitations

- n = 4 per binary per mode per series on one synthetic fixture shape and
  synthetic B sessions; headless host RPC only. Nothing here measures
  Electron, renderer, or user-perceived session-open latency, and the
  display mode is RPC parameters, not a UI.
- Uncontrolled machine load (above): relative completion ordering is
  the robust signal; absolute milliseconds will differ on re-run.
- Isolation is scoped to the opted-in delegated `session.get` path
  (two-stage admission). Legacy/non-opted reads, `session.getSummary`,
  and settings/health/list ops are not on that path — they were
  measured only as batch neighbours. Cross-session heavy finishes
  remain bounded by the shared global semaphore (4), so a fifth
  concurrent heavy session still queues globally; same-session heavy
  opted-ins serialize by design in the per-session gate.
- Legacy fallback (snapshot absent/stale/ineligible) is not exercised
  by this fixture: every cold primary proved the optimized marker.
  Sessions that fall back to the legacy fold keep the legacy cost;
  see [delegation-runs evidence](session-independence-delegation-runs-evidence.md).
- The scratch probe and raw reports behind the numbers above are not
  committed, by design. The committed harness below is the repeatable
  form, with a **different fixture** (defaults: 10 runs, 20,000 child
  rows × 1,024 B, 40 main rows, seeded fresh per replicate) — its
  numbers are not expected to reproduce the table above, and it records
  no RSS.

## Reproducing (committed harness, different fixture)

```bash
cargo build -p host-core --locked
PI_DESKTOP_HOST_BIN=<path-to-built-pi-desktop-host-core> \
  node scripts/e2e-cross-session-concurrency.mjs \
  --variant=clean-display,clean-runtime --reps=4 --out=<report.json>
# plan only, no host: append --dry-run
```

Add `--variant=mixed-runtime` for the mixed scenario. The harness
reports `invalid` (not a pass) when the batch does not overlap the
primary's flight, and it asserts no timing thresholds. Related
evidence: [delegation-runs evidence](session-independence-delegation-runs-evidence.md),
[heavy-session validation](heavy-session-validation.md).
