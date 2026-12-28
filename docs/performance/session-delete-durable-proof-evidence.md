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
- **Heavy Electron run:** the first launch hit a handshake timeout. A
  second run over the heavy 6000 × 65,536 fixture recorded open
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
