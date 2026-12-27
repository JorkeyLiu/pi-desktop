# Session independence / delete cost at scale: performance evidence

Status: baseline (pre-fix) measurements, with candidate results recorded below (see "Candidate results") for local message actions on a
session carrying a large unrelated delegated-child payload, plus the
exact harness the final comparison re-runs. Numbers below are
measurements from the stated runs, not promises or budgets. No
host-read-byte claim is made anywhere in this document: writes are
observed on-disk file diffs, and unrelated payload is reported as
on-disk exposure. Host read/deserialize counters do not exist at the
baseline source; adding test-only counters is the host writer's scope
and this report will gain a `hostReadBytes` column only when the host
actually reports them.

## Versions and environment

| Item | Value |
| --- | --- |
| Tested source (baseline) | `b73379116b484f3a60904c6cd5ee6c37b13aca47` — docs(performance): add post-cleanup second isolation series |
| Source tree | `aa320904da9a91dcb57cbc17fac54a12f030a323` |
| Baseline host binary SHA-256 | `a3692d2fc6043a985d2fd725e6926bd69c9d4de07b3de5e093caf36a9b680d5a` |
| Baseline binary provenance | `cargo build --release -p host-core --locked` at the clean `b73379116` tree, copied to session scratch before the implementation writer touched the tree |
| Base for final comparison | same binary; final run records its own source/tree/binary SHA-256 and is compared with `--baseline` (ratios are descriptive only) |
| Platform | macOS Darwin arm64 (see JSON report `environment` block for the run's exact values) |

Note: the first full-scale run's embedded git stamp raced the writer's
first commit (`764b8ccc0`) because the runner stamps `HEAD` at report
time. The binary SHA-256 above is authoritative for what executed; the
doc records the source the binary was built from.

### Recording block (E2E evidence format)

```text
Tested source:  b73379116 (tree aa320904da9a91dcb57cbc17fac54a12f030a323), binary sha256 a3692d2fc604…
Base:           b73379116
E2E suites:     node scripts/e2e-session-delete-cost.mjs --preset=full (host-only);
                node --test scripts/e2e/session-delete-cost-model.test.mjs
Result:         host harness PASS all 6 cases x 1 rep (correctness);
                pack behavior baseline = full-repack-fallback on every
                unchanged-child-set case, affected-reclaim on affected-turn
Environment:    isolated synthetic temp data dirs per case (PI_DESKTOP_DATA_DIR + HOME overridden);
                no Electron, no provider, no user profile
UI path:        scripts/e2e-transcript-delete.mjs gained an opt-in heavy-child
                phase (PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES); baseline UI run
                PASS (see UI baseline below); final run re-runs the same flag
                with PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1 on the final host
```

## What was measured — and what was not

The harness (`scripts/e2e-session-delete-cost.mjs` + pure model
`scripts/e2e/session-delete-cost-model.mjs`) seeds one synthetic
session in producer order: an early turn, one delegated run holding
the unrelated payload (6,000 child rows × 65,536 B bodies at full
scale), a revision turn, the measured mid turn, a tail anchor and a
last turn. Per case it restores a golden-seeded data dir, optionally
appends 15 historical compaction records (`session.appendCompaction`,
legacy through-anchored shape) or builds a real two-version revision
family (`session.saveRevision`), snapshots every session file
(size + SHA-256), times `session.deleteMessageOptions` (the exact RPC
the rendered trash menu awaits) and the scoped delete
(`session.deleteMessagesScoped`), snapshots again, verifies the
presented transcript, then restarts the host and re-verifies ids and
pack hashes.

Measured: wall time (single-replicate distributions reported as-is),
actual pack/owner file writes as observed diffs (created gen sizes,
deleted gen sizes, modified owner), relevant-pack bytes before/after
via the one persisted-bytes accounting rule, and correctness
(survivors, revision root presenting version 1, restart stability).

Not measured: host read/deserialize bytes (`hostReadBytes: null` in
every report — no counters exist at baseline), Electron/render time
(separate UI phase below), and any latency under concurrent load.
The harness's own file hashing is counted separately
(`harnessHashBytesRead`, ~1.2 GB per full-scale replicate across the
before/after/restart snapshots) and is never attributed to the host.

## Fixture (full scale)

| Quantity | Value |
| --- | --- |
| Rows | 6,017 (6,000 bulk child rows in one delegated run) |
| Raw unrelated bodies | 393,216,000 B (planned) |
| Persisted total (owner + relevant pack) | 399,198,592 B |
| Relevant child pack (`gen0`) | 395,552,688 B |
| Owner file | 3,644,603 B |

## Baseline results (b73379116 binary, 1 rep per case)

| Case | Menu options | Delete op | Bytes written | Pack behavior |
| --- | --- | --- | --- | --- |
| unchanged-turn | 55.2 ms, scopes `[turn, after]` | 3,716.7 ms | 399,196,574 | `gen1` created 395,552,688 B, `gen0` deleted 395,552,688 B — full repack |
| unchanged-tail | 62.9 ms, scopes `[turn, after]` | 3,742.8 ms | 399,196,584 | full repack (same gen churn) |
| unchanged-turn-compactions15 | 14.8 ms | 10,487.5 ms | 399,200,541 | full repack (15 historical compactions present) |
| unchanged-tail-compactions15 | 11.4 ms | 3,942.1 ms | 399,200,551 | full repack |
| unchanged-revision | 336.9 ms, scopes `[revision, turn, after]` | 45,254.2 ms | 399,197,164 | full repack; revision root correctly presents version 1 after |
| affected-turn | 1,049.2 ms, scopes `[turn, after]` | 11,146.9 ms | 1,987 | `gen0` deleted 395,552,688 B, no pack created — physical reclaim already works at baseline |

Reading of the baseline:

- Every unchanged-child-set action rewrites 100% of the persisted
  bytes (399.2 MB written to delete a two-row turn) because the whole
  relevant pack is re-emitted as a new generation and the old one
  deleted. Stale pack bytes after are 0 — the cost is churn, not
  leftover garbage.
- The 15-compaction cases behave identically (full repack), so old
  compactions do not change the baseline classification; in the final
  architecture they must not change eligibility either.
- Affected-turn already reclaims physically and writes only the
  owner (1,987 B); its op time (11.1 s) is spent reading/verifying
  the frames being dropped and scanning the turn, and its menu query
  costs 1,049 ms. The final implementation must preserve the reclaim
  while keeping this cost profile no worse.
- Revision delete is the slowest baseline op (45.3 s) and also fully
  repacks; the settled architecture permits revision materialization
  to fall back, so the final number is reported, not presumed.

Small-scale shake-out (240 × 4,096 B, same binary) reproduced the
identical classifications: unchanged cases wrote 1,223,151 B against
1,225,167 B persisted; affected wrote 1,979 B and reclaimed.

## UI baseline (rendered path, b73379116 binary)

`scripts/e2e-transcript-delete.mjs` with
`PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=33554432` (512 synthetic child
rows × 65,536 B preceding the measured turn),
`PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1`, and
`PI_DESKTOP_HOST_BIN` pointing at the captured baseline binary:
**PASS**. The heavy phase (`session G`) drove the real rendered trash
menu -> "Delete this turn" -> confirmation dialog and recorded
`wallMs: 883` for click-to-deleted-row-rendered against 32 MiB of
unrelated child payload on the pre-fix host; the revision phase
recorded `deleted-current-version-2/2`. Isolation was the runner's
own synthetic temp profile/data/project tree with a loopback fixture
provider; no user profile, real provider, or `verify:ui:*` launcher
was involved. This is a 32 MiB data point only — it is not scaled up
to the 370 MiB host fixture, and the final comparison re-runs the
identical command on the final binary.

## Final comparison (pending host implementation)

Re-run on the final host binary, same flags, then compare:

```bash
node scripts/e2e-session-delete-cost.mjs --preset=full \
  --host-bin=<final binary> --baseline=<baseline report.json> \
  --out=<final report.json>
PI_DESKTOP_HOST_BIN=<final binary> \
PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1 \
PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=<scale> \
node scripts/e2e-transcript-delete.mjs
```

Settled final expectations registered before implementation (the
writer's architecture): unchanged-child-set turn/tail deletes retain
the exact referenced pack generation (no orphan/superseded frames,
fail-closed payload verification kept, no deferred GC); affected ops
reclaim physically and immediately; revision switch/materialize may
fall back and must say so via the classification. The final section
of this document records the measured classifications, medians and
ratios per case, plus the rendered UI wall time from the
transcript-delete heavy phase, with its own source/base/environment
block. No final number is asserted here in advance.

## Candidate results (post-fix host, same harness)

Tested source: `1bc7ad2c856989b55f1418cecfdd72e0cfcb6f8b` — feat(host-core): retained-pack splice and
suffix-only revision reseat for history deletes (PGP-signed).
Source tree: `5760c652497bfe1a35341517d6653fa7fe9a86a3`. The binary below was built from exactly this tree
(`cargo build --release -p host-core --locked`); this documentation-only
follow-up does not change the tree the binary was built from.
Candidate host binary SHA-256:
`8a1699faa59696973e5808ee21f1e08bfc517d281e40a5180a84882fa6d91258`
(`cargo build --release -p host-core --locked` after the baseline binary
above was captured). Same full preset, 1 rep per case, isolated temp
data dirs, no Electron/provider for the host harness.

| Case | Delete op (candidate) | Delete op (baseline) | Bytes written | Pack behavior |
| --- | --- | --- | --- | --- |
| unchanged-turn | 4,875.3 ms | 3,716.7 ms | 399,196,574 | `full-repack-fallback` |
| unchanged-tail | 4,788.6 ms | 3,742.8 ms | 399,196,584 | `full-repack-fallback` |
| unchanged-turn-compactions15 | 4,735.1 ms | 10,487.5 ms | 399,200,541 | `full-repack-fallback` |
| unchanged-tail-compactions15 | 5,015.6 ms | 3,942.1 ms | 399,200,551 | `full-repack-fallback` |
| unchanged-revision | 5,551.9 ms | 45,254.2 ms | 399,197,164 | `full-repack-fallback` |
| affected-turn | 9,512.1 ms | 11,146.9 ms | 1,987 | `affected-reclaim` |

Reading of the candidate host numbers:

- The harness fixture carries an actual Task snapshot sidecar
  (`<session>.snapshots.jsonl`, 1,301 B before the delete): by design the
  retained-pack splice is ineligible for any nonempty sidecar (snapshot
  semantics are never bypassed), so the unchanged cases take the off-lock
  full materialize/repack path. Their classification and written bytes
  are therefore identical to baseline; the wall-time deltas at 1 rep are
  within run-to-run variance and are not claimed as improvements. What
  changes for those cases is lock placement, proven by the host-core
  barrier tests (preparation holds no AppState lock; unrelated work
  completes during a paused preparation), not bytes written.
- Revision delete improves 45,254.2 ms -> 5,551.9 ms at identical
  written bytes (full pack republish remains, by design — no revision
  pack splice): the revision commit now reseats only the suffix when
  the unchanged prefix verifies against the stored index rows inside
  the same transaction, instead of DELETE-all + reinsert-all with FTS
  re-tokenization of the whole history. Any prefix mismatch (drift,
  snapshot/live divergence, duplicate ids) keeps the full reseat.
- Affected-turn physical reclaim is preserved (1,987 B written).

### Candidate UI path (rendered, isolated Electron)

`scripts/e2e-transcript-delete.mjs` with
`PI_DESKTOP_HOST_BIN=<candidate binary>`,
`PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1`:

- `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=192937984` (2,944 synthetic
  child rows × 65,536 B ≈ 184 MiB unrelated payload, the real-world
  sidecar scale): **PASS** — heavy phase recorded `wallMs: 3038` for
  click-to-deleted-row-rendered; revision phase
  `deleted-current-version-2/2`. No-provider loopback fixture, isolated
  temp profile/data/project tree.
- `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=393216000` (6,000 rows,
  375 MiB, the host-fixture scale): **FAIL (deterministic, 2/2 runs)** —
  timeout in the script's fixed 30 s wait for the deleted row to leave
  the rendered transcript (`performRenderedDelete`, session G turn
  delete). All other phases (A/B revision/C/E/F) passed; the host-only
  harness completes the same-scale delete op in ~4.9 s, so the exceeded
  budget is in the rendered reload/row-gone wait at this scale, not the
  host delete itself. This is recorded, not smoothed over: the final
  comparison at 393,216,000 B needs either a larger script wait budget
  (harness owner's call) or renderer work — it is not a host-pass claim.
  The 32 MiB baseline UI point (883 ms) remains the only like-for-like
  baseline UI number; no candidate 32 MiB rerun is asserted here.

## Reproduction

```bash
cargo build --release -p host-core --locked   # baseline binary
node --test scripts/e2e/session-delete-cost-model.test.mjs
node scripts/e2e-session-delete-cost.mjs --dry-run --preset=full
node scripts/e2e-session-delete-cost.mjs --preset=full \
  --host-bin=target/release/pi-desktop-host-core --out=delete-cost-full.json
```
