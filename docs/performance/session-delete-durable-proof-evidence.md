# Durable retained-proof session-delete evidence (`a193cfb65` → `7aa928559`)

This document records the measured evidence for the durable (schema-2
sidecar) retained proof used by ordinary explicit scoped `turn`/`after`
splices (normative contract:
`docs/spec/03-runtime/04-data-storage.md` §2.1/§5, message-delete row;
decision: `docs/adr/session-storage-delegated-histories.md`,
retained-proof supplement; prior in-process-only evidence:
`docs/performance/session-independence-retained-proof-evidence.md` and
`docs/performance/session-delete-locality-evidence.md`). It is an evidence
record, not a contract: the bounds that define correctness live in the
spec, not here.

## What was tested

- **Source.** Production commit `7aa928559` on base `a193cfb65`
  (including `0e6373e40`), i.e. the durable sidecar publication, the
  owner-only checkpoint-append carry-over, and the bounded-load /
  deferred-publication fixes. Release host binary SHA-256
  `892ffc12473546cf67707cb5c536c7695a7883fec1b33b87c1a3b41f8000628f`.
- **Environment.** Darwin arm64, Electron 43.6.0, isolated synthetic
  data directories (scratch-only; no real user data).

## Host-level checks

- `cargo test` for host-core: 1697 passed, 10 ignored.
- `cargo fmt --check`, clippy, and the release JS build: passed.
- Cost-model tests: 12 passed. Repository small delete-cost scenarios:
  all six passed.

## Real-host paired driver (1200 × 327,680)

A scratch-only paired driver ran against a real host process with a
synthetic transcript of 1,200 packed child rows of 327,680 body bytes
each (packed file 393,680,688 bytes).

- The target pair was present before the delete and absent after it
  (verified by id, not assumed).
- The seed deletion was verified first; three subsequent checkpoint
  appends (owner-only writes) did **not** require reseeding — the
  proof carried over them, as designed.
- After a full host **process restart**, the delete was timed:
  **153.218 ms** for the post-restart durable-proof delete vs
  **477.524 ms** for the comparison delete in the same paired run.
  Restart verification before timing used a bounded row count plus
  file hashing (which also warms the OS page cache); this is a single
  pair, not a median.
- A further process restart confirmed the surviving ids unchanged and
  the 393,680,688-byte pack hash stable.

There are **no host read counters exposed to JS**, so this timing is
wall-clock evidence for the paired driver only. No population-level
speed promise is made for other session shapes, sizes, or machines.

## Larger and Electron runs

- **6000 × 65,536 original benchmark:** stopped during seeding
  (exit 143); no result was obtained at that size.
- **Heavy Electron run:** a pre-launch unknown seed handshake
  timed out. A second run over the heavy 6000 × 65,536 fixture recorded open
  607 ms, trigger→menu 308 ms, confirm-click→gone 1227 ms, and
  trigger→gone 1547 ms, but the suite then **FAILed at the second
  launch's CDP target**. Because JS exposes no proof-hit signal, none
  of these timings is attributed to the durable proof.
- **Standard Electron run** (with a diagnostic child-output preload,
  no heavy fixture): **PASS**, including revision paging, Task
  snapshot preservation, the first send after relaunch retaining its
  markers with the deleted row absent, and no intervening rebuild.

A dedicated rendered proof hit is therefore **not proven**: the
standard Electron run proves rendered-path correctness, and the heavy
run did not complete, but neither establishes that a specific rendered
delete took the durable-proof path rather than the strict fallback.

## Explicit limits

- Single machine, synthetic fixtures, isolated data dirs; the timed
  durable-proof comparison is one pair at 1200 × 327,680.
- No 6000-row timed result (seeding stopped; heavy Electron suite
  failed at relaunch). Do not extrapolate the 153.218 ms figure to
  that population.
- No production read-byte counters in JS: "zero retained frames read"
  on a proof hit remains pinned by host-level Rust tests with
  test-only counters, not by JS-visible telemetry.
- The proof is disposable derived state (schema-2 sidecar, unkeyed
  checksum): a missing, stale, corrupt, or mismatched sidecar falls
  back to strict per-frame verification. Body-only corruption that
  preserves length, reference, and stamp is not detected at splice
  time on a proof hit and fails closed on true read — see the spec.
  The proof is not tamper protection.
- Tail splices, legacy ids-only deletes, and `revision` deletes never
  reuse or plant the proof.

## Reproduce (high level)

1. Build the release host at `7aa928559`; confirm its SHA-256.
2. In an isolated scratch data directory, seed a synthetic transcript
   through the producer path (import skeleton + ordered appends):
   N packed child rows of B body bytes each.
3. Plant the proof with one verified strict scoped delete, then
   append owner-only checkpoint rows; do not reseed.
4. Restart the host process; verify bounded counts and file hashes.
5. Time one scoped `turn` delete of a verified-present target; then
   restart again and verify surviving ids and the pack hash.
6. For the rendered path, run the standard Electron transcript-delete
   suite in an isolated profile (revision, Task snapshot, relaunch
   send). Treat any heavy-fixture timings as unattributed unless a
   proof-hit signal is added.

## Final evidence — `ff9188771` dirty candidate (`4fe66645…`)

Tested source: the uncommitted (dirty) candidate on `ff9188771`, final
release host SHA-256
`4fe666458a5b909f8c7a7687c142c9360b55bd3517c97fd75b3c9d3bd515bba2`.
Base executable: `7aa928559`, SHA-256
`892ffc12473546cf67707cb5c536c7695a7883fec1b33b87c1a3b41f8000628f`.
Environment: Darwin arm64 (Apple M1), Node v24.12.0, sqlite3 3.43.2;
isolated synthetic data directories only. All timings below are
descriptive only (single machine, synthetic fixtures, small n); no
statistical or population-level performance claim is made.

### Rendered Electron — same harness, old–new–new–old

The rendered transcript-delete harness ran four times in the order
old, new, new, old (old = `892ffc12…`, new = `4fe66645…`). Every run
reported PASS with all 27 phases completed. The heavy fixture in each
run was 6,000 child rows × 65,536 B = 393,216,000 synthetic child
bytes. Heavy-delete timings (ms; stages are open / trigger-click /
menu-geometry wait / menu-item click / confirmation wait / confirm
click / row-gone wait):

- old run 1: wall 2162 (614 / 43 / 253 / 9 / 1 / 16 / 1226)
- new run 1: wall 2139 (617 / 40 / 254 / 13 / 2 / 14 / 1199)
- new run 2: wall 2267 (765 / 43 / 254 / 9 / 2 / 15 / 1179)
- old run 2: wall 2163 (621 / 36 / 254 / 12 / 3 / 13 / 1224)

JS exposes no proof-hit signal, so these timings are attributed to
the fixture and run only — not to a proof hit. They establish
rendered-path completion at this fixture size; the earlier heavy
Electron failure recorded above (second launch's CDP target) is
preserved as history and is not overwritten by these runs.

### Host paired probes — 128 MiB indexed TEXT

Golden: 512 assistant children × 262,144 B worded bodies (134,217,950 B
indexed TEXT). Each run plants the schema-2 proof (strict seed delete
plus three checkpoint appends), then times del1 (`u-mid`, cold),
del2 (`u-anchor`, back-to-back), and del3 (`u-rev`, first after a
restart). FINAL4 medians (range), n=3 per cell, opMs:

| Cell | del1 | del2 | del3 |
|---|---|---|---|
| old present | 138.769 (113.711–145.859) | 135.387 (109.813–163.088) | 117.715 (112.901–166.145) |
| old absent | 260.182 (253.177–260.437) | 114.277 (112.481–179.653) | 112.565 (111.524–115.276) |
| new present | 167.081 (149.782–177.121) | 28.195 (27.595–28.531) | 220.061 (190.242–223.934) |
| new absent | 266.744 (255.020–295.460) | 25.368 (25.273–29.340) | 122.571 (118.598–124.665) |

All 12 FINAL4 cells passed (pack child set retained, pack hashes
stable, deleted targets verified by id and FTS probes). Read
descriptively: new–old median deltas were present del1 +28.312,
del2 −107.192, del3 +102.346; absent del1 +6.562, del2 −88.909,
del3 +10.006 ms. Nothing in FINAL4 approaches the ~2.5 s
first-delete regression of the removed diagnostic approach below.

The counterbalanced rerun (CB; 2 paired reps per build×order, n=4
pooled per build/mode) removed FINAL4's present-first confound.
Pooled opMs medians (del1/del2/del3): old present
110.303/112.332/111.502; old absent 255.604/112.437/111.822; new
present 126.372/27.233/127.696; new absent 283.668/25.989/124.313.
Limits from CB: del1 present was faster in every pair in both orders
and both builds, but the two absent-first B0 absent del1 values are
outliers (old 666.553, new 604.695 ms vs 244.754–300.252 ms for all
other absent del1s) and are retained exactly; del2 showed no
consistent present/absent difference within either build/order; all
del3 values were 109.735–152.850 ms, the del3 paired delta flips sign
with execution order on old, and FINAL4's present-mode del3 elevation
(median 220.061) does not reproduce as a mode effect under
counterbalancing. All 16 CB cells passed.

Both modes have a proof on restart in CB: present cells (8/8) kept
the originally planted sidecar unchanged through del3, and absent
cells (8/8) had already regenerated a byte-identical sidecar during
Host B, before the restart. The del3 contrast is therefore
originally-present vs regenerated proof, not present vs absent, and
no claim is made that the host used any proof at del3 — the host
exposes no proof-use counters to JS or to this harness.

### Prior failures and limits (preserved)

- Failed diagnostic approach (`9fb96f3a…`): first deletes in each
  process took ~2.4–2.8 s in both proof modes (del1 2610.1/2539.6 ms,
  del3 2811.8/2414.6 ms), consistent with global FTS checks paid once
  per process/first delete. That global-FTS approach was removed;
  the final candidate above shows no such first-delete regression at
  this scale. Correctness was unaffected in the diagnostic run.
 - In an earlier diagnostic sequence, the heavy delete's confirm-to-gone
   measure was 3740 ms (confirmClick 12 ms + rowGoneWait 3728 ms; wall
   4668 ms). That sequence is retained as a limitation; the 3740 ms
   figure is not a final-candidate result and does not appear in the
   FINAL4/CB/Electron figures above (heavy Electron walls there were
   2139–2267 ms).
- Crash-window fault injection (death/abort between transcript
  publish and index commit) is tested in Rust host-core tests only.
  The Electron runs above exercised no crash fault injection.
- Earlier failures remain on record above: the 6000 × 65,536 seeding
  stop (exit 143), the pre-launch unknown seed handshake timeout,
  and the heavy suite failure at the second launch's CDP target.
- Known pre-existing quirk in both binaries: RPC `keptCount` equals
  DB rows − 2 at every stage; deletes were verified by ids/FTS.
  FTS integrity-check INSERT was not run (read-only measures);
  `ftsIntegrity` was skipped-readonly in the host probes.
## Follow-up performance study — baseline `b3c3260f3` vs candidate `1eabe4cb83cd…`

Scope: why a cold scoped delete is expensive at the frozen baseline,
how far a SQLite-only visibility redesign could conceivably go, and one
host-only ABBA pair (old baseline vs candidate) on the mixed heavy
fixture, plus a formal rendered Electron ABBA+BAAB comparison
(8 rounds, 4 per version). This section makes **no stable-speedup
claim** — see the host-ABBA and rendered readings below.

```text
Tested source: baseline b3c3260f3 (frozen host 4fe66645…);
               candidate release host 1eabe4cb83cd…
Base:          b3c3260f3
E2E suites:    formal rendered Electron ABBA (r1-r4) + BAAB (r5-r8),
               8 rounds, 4 per host version, all PASS (27 phases);
               host-only ABBA pair (1 pair, 4 cells, all pass);
               baseline Electron G diagnosis (2 rounds, PASS);
               SQLite transaction microbenchmark (scratch-only)
Result:        correctness checks pass in every cell/run;
               timing separation is not clean (see below)
Environment:   Darwin arm64 (Apple M1), Node v24.12.0 for the
               harness/host drivers; Python 3.13.7 with SQLite 3.50.4
               for the microbenchmark (not necessarily the shipped
               rusqlite-bundled SQLite); isolated synthetic data
               directories only, loopback fixture, no real user data
```

### Method (reproducible, high level)

1. **Baseline Electron G diagnosis (2 rounds).** Rendered
   transcript-delete journey at `b3c3260f3` with a timing-instrumented
   host (counts/durations only, no message bodies) plus an in-page
   fine probe (`performance.now()` / MutationObserver). Host timing
   lines carry no wall clock; alignment with the DOM segment is by
   call order + durations.
2. **Host ABBA (1 pair).** Byte-identical template copies per cell
   (pack SHA-256 checked against the template manifest), order
   old–new–new–old. Per cell: D1 cold `turn` delete of `u-mid` (no
   proof sidecar in the template, verified per cell), D2 same-process
   `after` delete of `u-anchor`, then a host restart and D3 `turn`
   delete of `u-rev`; counts, search assertions, and a separate
   verification process after each step. `deleteMs` is the wall time
   of `session.deleteMessagesScoped` only; `deleteMessageOptions` is
   timed separately and excluded.
3. **SQLite microbenchmark.** Verbatim subset of the v28 schema
   (trigram FTS5 external content + ai/ad/au triggers), synthetic
   shapes (below), every timed delete in
   `synchronous=FULL; BEGIN IMMEDIATE … COMMIT`, fresh DB copy per
   rep, variant order rotated per rep, medians reported. Python
   `fetchall`/`executemany` proxies the Rust loop, so within-run
   ratios are the defensible signal, not cross-run absolutes.

### Synthetic shape and its limits

The heavy fixture is 6,000 delegated-child rows × 65,536 B =
393,216,000 B of synthetic child bodies (6,016 presented messages),
but the DB and the pack see different bytes: ~3,000 assistant
children carry the full 65,536 B each in `messages.text`, while the
~3,002 tool children carry 0 B in the DB (pack-only). Hence the
mixed sample behind the ABBA pair: **196,608,196 B (187.5 MiB)
DB-searchable text** and **395,542,606 B (377.2 MiB) child pack** —
never pool DB-text scans with pack-frame reads. Bodies are synthetic
repetitive filler, so trigram FTS costs for real prose/tool/CJK text
will differ. All runs are single-machine, sequential, small-n, under
concurrent load (loadavg ≈6 on 8 cores during the G rounds; ≈10 at
the end of the microbenchmark's final run, which inflated its
large-cell absolutes ~1.5–3× vs pilots). JS exposes no proof-hit
signal: sidecar *presence* before D3 is recorded, but no D3 timing
is attributed to a proof hit, and removing the template's seed
sidecar guarantees only proof *absence* at D1, not its prior validity.

### Baseline G (Electron): where the cold delete goes

Both baseline rounds missed the proof (`packed_digest_mismatch`) and
took the strict path. Shares below use the corresponding fine DOM
confirm→row-gone segment (1181.9 / 1222.2 ms) as the denominator.
Do **not** use the diagnostic host total (1177.8 / 1212.7 ms): that
sum adds the `prep_commit_splice_total` subtotal on top of the
individual `prep_commit_*` / `commit_*` phases it subtotalises, so
it double-counts nested phases.

| Round | strict verify | survivor `columns_match` | fine DOM confirm→row-gone | strict share | columns share |
|---|---|---|---|---|---|
| G r1 | 541.0 ms | 538.7 ms | 1181.9 ms | 45.8% | 45.6% |
| G r2 | 580.6 ms | 534.1 ms | 1222.2 ms | 47.5% | 43.7% |

Together the two scans are ~91% of that DOM segment in both rounds:
strict verification re-reads/parses all 6,000 pack frames
(`meta_len_sum` 395,213,714 B in both rounds), and the survivor check then
re-reads the DB `text` column for all 6,008 physical rows and
compares/hashes every value. The host-profile sequence at the same
baseline shows the related shapes: a same-process second delete can
skip the survivor scan (`cert_valid_skip`, ~0 ms), but the first
delete after a restart with a durable proof hit still paid
`proof_match` — the same full DB-text hash, 149.0 ms — because the
in-memory certificate does not survive the restart. The remaining
fixed floor per delete (staged owner rewrite+sync, intent
write+sync, rename+dirsync, layout invalidate+reregister) is
roughly 50–65 ms even when discarding 2 tiny inline rows.

**Menu-stage misread — two different "opens".** The harness reports
trigger→menu ≈299 ms in both rounds; that is its 250 ms geometry
poll (`waitForMenuGeometry`), i.e. poll quantisation, not UI
latency. The early external probe's 11.5 / 12.1 ms stamped the menu
surface when it first mounted *hidden* (AnchoredMenu mounts
`visibility: hidden` and only reveals after measuring/positioning),
so it must never be called menu-ready. The repo fine-timing probe
instead requires the `.is-open` class — logical open after
positioning, still not first paint or a geometry pass
(`scripts/e2e/transcript-delete-fine-timing.mjs`). On that
definition the formal rounds below give trigger→menu-open ≈28.1 ms
for both versions. (Row-gone harness polling is 25 ms.)

### SQLite single-transaction study: a small upper bound, not a plan

Shapes: `smalltext` 20,000 × ~512 B text (32.0 MB DB) and `largetext`
6,000 × 16,384 B text (205.3 MB DB); delete 40 contiguous rows at the
front (suffix must move) or the tail (nothing moves); medians,
n=5 small / n=3 large. The visibility variants add a synthetic
`messages.visible` column that does not exist in v28. Final-run
medians (ms):

| Shape / position | current fast (validation part) | set-based seq, no validation | visibility flag only | flag + FTS delete | flag + FTS + dense seq restored |
|---|---|---|---|---|---|
| small front | 122.0 (27.6) | 87.5 | 1.3 | 1.3 | 90.0 |
| small tail | 29.4 (27.9) | 1.9 | 1.4 | 1.8 | 2.0 |
| large front | 171.8 (51.6) | 148.5 | 3.0 | 32.4 | 1220.9 |
| large tail | 112.4 (87.5) | 30.0 | 3.0 | 49.8 | 22.1 |

Read as an **upper bound on the index-transaction slice only**: if
readers/search accepted sequence gaps (`last_seq` = max seq, not a
count), the SQL transaction could fall to ~1–3 ms (small) / ~30 ms
(large, where deleting 40 × 16 KiB rows from FTS is the floor —
visibility-only 3.0 ms becomes 32–50 ms once FTS rows are removed).
That saving deletes the dense-sequence invariant, not just work:
restoring dense seq costs ≈ the current set-based resequencing on
smalltext (90.0 vs 87.5 ms) and measured far worse on largetext-front
(436–1221 ms across formulations; parking tombstones in the wide
table forces ~88 MB of survivor-row rewrites). At the tail, the
current cost is ~95% the survivor-validation scan — skipping it
means trusting immutability, which is exactly what the existing
proof/certificate machinery exists to make safe. For scale, the
reseat fallback (delete-all + re-insert, re-tokenizing FTS) measured
6–18 s on the large shape; any proposal must be compared against the
fast path, not reseat. Verification in every cell: visible count =
n−40, dense variants contiguous `0..n−41`, deleted token absent from
FTS (raw for current/flag+FTS, visibility-filtered for flag-only,
where raw hits = 1), `quick_check=ok`, subprocess-restart reopen ok.
File size is unchanged after delete in all variants (freelist grows;
no vacuum/checkpoint timing is included).

**Why the candidate does not adopt it now:**

- *FTS is already synchronous.* The current fast path deletes the
  obsolete range inside the same `BEGIN IMMEDIATE` /
  `synchronous=FULL` transaction, and the AFTER DELETE trigger
  removes the FTS rows atomically. A visibility flag alone leaves
  deleted text searchable in raw FTS, so correctness would depend on
  *every* read/search/snippet path filtering visibility — including
  legacy search. Manual FTS deletes measured above are never free.
- *Transaction / sequence semantics.* Dense `seq` `0..n−1` and
  `last_seq` are consumed as a count/max by `messageCount`,
  `announceSeed`, pagination/offset, revision roots, compaction
  anchors, and fork/resume. Gap-tolerant ordinals plus a new
  `visible` column are a schema-version/migration and downgrade
  decision (older builds refuse newer `user_version` profiles), not
  a local optimisation.
- *Orphan recovery.* Production scoped delete publishes the
  transcript file *before* the index transaction, guarded by the
  scoped-delete intent journal: orphan bodies are harmless, dangling
  references are fatal. A single transaction does not remove the
  pack publish/dir-sync discipline, and crash/power-loss recovery
  (vs the subprocess-restart check here) is untested at this layer.
- *Reclamation.* Hidden would not mean erased: tombstone bytes
  persist in the DB and immutable packs until a reclamation design
  exists (physical reclaim is deferred to boot-time
  `incremental_vacuum`, unmeasured here), and privacy/export/
  backup/relocation must carry or expunge them.

### Host ABBA pair (mixed fixture, 1 pair, 4 cells)

`deleteMs` below is the scoped-delete call only. RSS is sampled via
`ps` (KiB in the raw data, converted here to MiB): *pre* = median of
3 samples after options, just before the delete; *peak* = max 10 ms
poll during the delete only — a sampled lower bound that may miss
transients. All four cells: verdict pass, pack hashes stable vs the
template, counts 6016 → 6014 → 6012 → 6010, searches and final
verification pass.

| Cell | Host | D1 cold `u-mid` (del ms; RSS pre→peak MiB) | D2 same-process `u-anchor` | D3 after restart `u-rev` |
|---|---|---|---|---|
| 1 | old `b3c3260f3` | 718.3; 19.4 → 420.0 | 64.3; 422.0 → 423.8 | 582.2; 18.8 → 38.9 |
| 2 | new `1eabe4cb83cd…` | 959.4; 20.0 → 37.9 | 70.3; 43.7 → 47.3 | 285.4; 19.1 → 45.5 |
| 3 | new `1eabe4cb83cd…` | 2189.8; 20.1 → 43.7 | 300.7; 47.2 → 48.8 | 827.0; 19.7 → 46.2 |
| 4 | old `b3c3260f3` | 1533.2; 19.4 → 420.3 | 79.0; 422.0 → 423.4 | 462.1; 20.1 → 46.4 |

Pair means (ms): D1 old 1125.7 vs new 1574.6; D2 old 71.7 vs new
185.5; D3 old 522.1 vs new 556.2. **Honest reading: in this pair the
candidate's elapsed times are descriptively higher at every stage,
and drift dominates the timing signal** — wall times trend upward
across the run (cell 4 old D1 1533.2 ms exceeds cell 2 new D1
959.4 ms; cell 3 is a generally slow period, options times included),
cells run sequentially (page-cache/copy warming differ), and n=1
pair cannot attribute differences to host identity. **No stable
speedup is claimed.** What does separate consistently is D1 peak
RSS: old ≈420 MiB in both cells (and ~422 MiB retained into D2 pre)
vs new 37.9 / 43.7 MiB (D2 pre ~44–47 MiB), from similar ~19–20 MiB
pre-D1 baselines. D3 (after restart) shows no consistent timing or
RSS separation. RSS peak is a sampled lower bound, not a high-water
mark, and D3 is not attributed to a proof hit (no JS signal).

### Formal rendered Electron ABBA + BAAB (8 rounds)

Versions: A = frozen baseline host `4fe66645…` (`b3c3260f3`),
B = candidate release host `1eabe4cb83cd…`; same
`b3c3260f39ec…` tree and main bundle in every round, harness script
and fine-timing module SHA-256 verified stable start+end per round,
host SHA-256 re-verified against the rotated binary. Order:
ABBA r1–r4 (A, B, B, A), then BAAB r5–r8 (B, A, A, B) — 4 rounds per
version. Heavy fixture per round: 6,000 child rows × 65,536 B
(393,216,000 B), isolated HOME/TMPDIR, machine loaded
(loadavg-1min at round start 5.19–10.72; absolute ms are
loaded-machine values). All 8 rounds **PASS, 27 phases**, original
assertions unrelaxed.

| Round | Host | wall | open | trigger→menu-open (fine) | confirm→row DOM gone (fine) | confirm→gone (harness) | round max RSS* |
|---|---|---|---|---|---|---|---|
| r1 | A | 2461 | 620 | 24.9 | 1501.5 | 1516 | 1470.2 MiB |
| r2 | B | 2211 | 634 | 28.1 | 1250.3 | 1266 | 1788.2 MiB |
| r3 | B | 3791 | 1229 | 27.6 | 2210.9 | 2232 | 2085.9 MiB |
| r4 | A | 2223 | 622 | 28.3 | 1265.4 | 1293 | 2054.4 MiB |
| r5 | B | 2141 | 631 | 28.2 | 1197.1 | 1210 | 2086.3 MiB |
| r6 | A | 2140 | 615 | 28.4 | 1209.9 | 1224 | 2157.1 MiB |
| r7 | A | 2242 | 609 | 28.0 | 1313.4 | 1327 | 2338.8 MiB |
| r8 | B | 2253 | 712 | 28.1 | 1208.6 | 1241 | 2086.4 MiB |

\* Round max RSS is the maximum `ps` sample (250 ms poll) over
*all* host processes in the whole round — a cross-process round
peak, **not** a G-delete measurement. It must not be read as a
G-stage upper bound or as an RSS increase/decrease: sample
identity is by command-line substring, 250 ms polling can miss
transients, and stages carry no wall-clock stamps to align samples
to the confirm window. No G RSS conclusion is drawn from it.

Arithmetic, re-checked from the per-round stage fields (all 8
rounds reconcile exactly): harness trigger→menu =
trigger-click + geometry-wait; confirm→gone = confirm-click +
row-gone-wait; trigger→gone = trigger→menu + menu-item-click +
confirmation-wait + confirm→gone. Fine confirm→row-DOM-gone tracks
harness row-gone-wait within −17.4…+2.4 ms (different
clock/dispatch/poll paths, same event). `wall` is the whole heavy
segment and is not decomposed further here.

**Medians (confirm click → target row DOM gone, fine, ms):**
ABBA only — A 1383.5 (1501.5, 1265.4), B 1730.6 (1250.3, 2210.9);
BAAB only — A 1261.7 (1209.9, 1313.4), B 1202.8 (1197.1, 1208.6);
**ALL8 — A 1289.4 vs B 1229.4** (A: 1501.5, 1265.4, 1209.9, 1313.4;
B: 1250.3, 2210.9, 1197.1, 1208.6). Excluding r3, B's median would
be 1208.6 — a sensitivity figure only; r3 is retained in ALL8.
Trigger→menu-open (`.is-open`, logical open — not paint, not a
geometry pass, never "ready") medians: A 28.1 ms, B 28.1 ms, no
label difference.

**Reading — limited statistics, no stable conclusion.** n=4 per
version on a loaded machine, sequential rounds: the descriptive
ALL8 median delta (−60.0 ms for B) is well within round-to-round
spread (A alone spans 1209.9–1501.5 ms) and supports **no speedup
claim**. r3-B (open 1229 ms, confirm 2210.9 ms, trigger fine
normal at 27.6 ms) is retained as recorded; no cause is asserted
for it — load was present in every round, and correlation in one
round is not attribution. Neither median approaches 500 ms:
confirm→row-DOM-gone remains ~1.2–1.3 s on this fixture for both
versions, so any 500 ms goal is **not met** by either.

Correctness in every round: 27/27 phases PASS; after restart,
`checkpointFirstTurnAfterRestart` (1 request, retained markers
present, deleted absent, 0 intervening compaction ends),
after-relaunch and Task-snapshot phases present, canonical G ids
= 6006. The post-delete simulated model send
(`postDeleteTurn`: 1 request, 7 deleted-history markers absent,
no send-ms emitted) is an independent fixture *within the same
suite* — it checks the first send after relaunch, is not the
G delete, and carries no timing; do not pool it with the figures
above.

**Reproduce (actual entry points).** From the candidate tree, per
round in an isolated HOME/TMPDIR with `NO_PROXY=127.0.0.1,localhost`:
set `PI_DESKTOP_HOST_BIN` to the A or B host binary (verify its
SHA-256 before and after), `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=
393216000`, `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_ROW_BYTES=65536`,
`PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1`,
`PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT=1`, then run
`node scripts/e2e-transcript-delete.mjs`. Fine timing is installed
by the harness from `scripts/e2e/transcript-delete-fine-timing.mjs`
(its unit test: `pnpm test:e2e:transcript-delete:test`); rotate
A/B as ABBA then BAAB and record loadavg at round start. No real
user profile or provider is used (loopback fixture only).
