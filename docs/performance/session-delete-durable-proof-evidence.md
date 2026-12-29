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
