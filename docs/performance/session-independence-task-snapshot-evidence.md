# Task snapshot preservation on scoped deletes — evidence (`6ea0439e7` → `a4695614f`)

This document records the measured evidence for preserving Task snapshot
overlays during ordinary explicit scoped (`turn`/`after`) discards, instead
of deleting the whole snapshot sidecar and materializing the overlay into
the owner file. It is an evidence record, not a contract: the normative
eligibility and fallback rules live in
`docs/spec/03-runtime/04-data-storage.md` (message-delete row); the numbers
below are measurements from one machine and synthetic fixtures only.

## Sides, sources, and exact identities

- **A (old host):** functional source `6ea0439e78efde1b467ebcaf5b78adde88335d8f`
  ("fold retained-proof digests during strict verification instead of
  rehashing at plant and commit"), preserved as a pinned release binary,
  SHA-256 `8ad48c3ae2b6f3e410e481f0ab23635ad0a2294aa495591553c4d9bda9cd19f0`
  (19,904,896 bytes). The preserved copy was built at `2a3a44fe6`, which
  differs from `6ea0439e7` only by one comment plus docs.
- **B (candidate host):** source
  `a4695614f7f0bd0bb3f40f74aa4a838aee14bf79` ("address pure-discard audit
  findings", on top of `01eff2305` "preserve Task overlays during scoped
  discard"), release binary SHA-256
  `32d59bc42d28519bfb7e623e182a65b0a779212d22a1e6e79aebfeac9fc1e773`.
  Binary hashes were re-verified before the final runs, and both goldens
  passed their `check-golden` verification before and after.
- **Superseded round (history only):** an earlier interleaved round ran B at
  `01eff2305` (binary SHA-256
  `602d9bb4d161787db69dd1cd2a5bb5554c3d818f880a543cf5761f4b1c614508`). Its raw
  samples are superseded for release claims by the final round below and
  are not quoted as B measurements here.
- **Later commits do not change the measured binary:** `d8e0affb7` is
  docs/spec reconciliation and `701acaf63` adds only the opt-in E2E session
  described at the end. The supporting host-cost run records source head
  `d8e0affb7786c26210a80af2e961b8adf88f3f92` with the same B binary SHA-256
  `32d59bc4…`.
- **Evidence sources:** the final A/B/B/A report (`FINAL-ABBA.md`) and its
  corresponding per-run JSON reports and logs from the scratch benchmark
  round, plus the earlier baseline and producer fixture records in the same
  round. No scratch paths, hosts, or raw fixture directories are reproduced
  here; the methods below are stated so the round is reproducible in
  concept from the runners' protocol.

## Fixtures (all synthetic; no user data)

Both fixtures were seeded **once, with A only**, and every case ran on a
fresh hash-verified copy of the golden; copies were deleted after each case.
Neither side was reseeded. No real profile, user transcript, or production
app instance was used, and the performance round ran at host-RPC level only;
the rendered-path evidence is recorded separately at the end of this document.

### Baseline fixture (small / large)

- Seeded through the legitimate producer path (import skeleton + ordered
  `appendMessage`): 6,016 presented rows — 6,000 packed child rows of
  65,536 body bytes each, plus ordinary rows. Session files: child pack
  395,552,688 bytes, owner 3,644,603 bytes, snapshot sidecar 1,301 bytes
  with exactly one real key (`task-0`, one line).
- **Small** uses that golden sidecar as-is. **Large** injects 92 synthetic
  lines directly into a per-case copy of the sidecar (distinct unrelated
  keys `snap-unrel-call-0..91`), giving 193,056,597 bytes / 93 keys before
  the deletes. These injected lines are direct-written records, **not**
  host-accepted snapshot lines: *large* exercises sidecar
  scan/cache/rewrite over ~184 MiB, not producer-shaped snapshot merging.
- Deletes were scoped `turn` deletes in one host process per case: round 1
  (cold) at `u-mid`, round 2 (warm, same process, no intervening
  `session.get`/`deleteMessageOptions`) at `u-anchor`; a fresh-host
  `session.get` after restart was timed separately.

### Producer fixture (legitimate 32-key sidecar)

- Seeded with **no synthetic sidecar injection**: every snapshot line was
  created by the host's snapshot-accept path from legitimate
  `session.appendMessage` same-id updates (launch → children → progress →
  settled), using production-shaped Task results (`content` as the
  JSON-stringified result, structured `toolResult`, `result.details`
  including `handoffCheckpoint` and settled `details.result`).
- 32 delegations (`task-0..31`): running launch, two small children,
  1–3 running-progress updates (300,000-char pads), then a settled rewrite
  (500,000-char pads, duplicated as result text and block text);
  `task-31` was deliberately left running at checkpoint generation 6.
  Checkpoint generations vary by `r % 4` (gen 1 / 1→2 / 1→2→3 / 5,5-repeat).
  Ordinary turns `u-before…`, `u-target…`, `u-second…`, `u-tail…`; 138
  presented rows.
- Sidecar at seed: 53,356,706 bytes, 68 lines, 32 distinct keys — **live
  31,676,770 bytes and dead (superseded) 21,679,936 bytes**. Per-key shape
  matters: `task-0..13` have one line each (dead progress lines already
  folded before the file passed the 32 MiB fold floor), while from
  `task-14` on, dead lines survive (0.60–1.81 MB/key). `task-31`: three
  running lines, live 602,221 bytes, dead 1,204,442 bytes.
- Per case (fresh copy, one host process): no `session.get`/search before
  or between deletes (cold), a `turn` delete at `u-target` (round 1), a
  warm `turn` delete at `u-second` (round 2), a fresh-copy `after` delete
  at `u-target`, and — once per host — a `revision` delete. Warm gets and
  cold restart gets were timed separately.

### Eligibility, and a correction to an earlier report

- **When preservation applies.** On the pure-discard path, a retained Task
  snapshot is preserved in place only when the overlay is producer-shaped
  (only the changed tool-call block's `result`/`text` differ), the rewrite
  plan's replacement equals the live overlay, and the retained row is
  inline; the retained raw launch bytes and the existing accepted
  `(callId, delegationId)` overlay then stay unchanged, with no fold into
  the owner and no opportunistic sidecar prune. A packed retained Task
  row, a changed/non-producer overlay, or plan/overlay divergence makes
  the splice **ineligible** and falls back to the full
  materialize/repack rewrite. `revision` deletes keep their blanket
  sidecar exclusion and materialize on both hosts. Preservation is
  therefore conditional, not universal — every byte claim below is for the
  eligible producer-shaped cases actually exercised.
- **Correction (large-fixture line count).** An earlier retained-proof
  evidence draft described the large sidecar as "184 lines of 1 MiB target
  each". That is wrong on both count and per-line size: the injection loop
  targeted ≥184 MiB (`snapTargetBytes` = 192,937,984 bytes), but each
  synthetic line embeds its 1 MiB pad **twice** (as `syntheticPad` in the
  tool result and again in that result serialized as the block `text`,
  plus JSON framing), so each line is 2,098,420–2,098,428 bytes (~2.00 MiB)
  on disk and the loop stops after **92 lines** (1,301-byte golden base +
  193,055,296 injected bytes = 193,056,597 bytes). All eight earlier large
  JSON reports record `linesAdded: 92` and `snapshotBytesAfter: 193056597`.
- **Correction (round-1 `task-0` ambiguity).** In the baseline golden, the
  sole real snapshot key, `task-0`, is a running-state snapshot later
  superseded by a settled Task rewrite in the fixture, so its removal on an
  unrelated delete could have been settled-supersede cleanup rather than
  an owner-retention defect. The unambiguous old-host cost there is the
  large-case round-1 full sidecar rewrite (193,055,296 bytes written to
  drop 1,301 bytes). The producer fixture resolves the ambiguity: even the
  live, still-running `task-31` overlay lost its sidecar identity under A.

## Method and byte scope

- **Order and pairing.** Baseline: interleaved A1·B1·B2·A2 (2 samples/side).
  Producer: A·B·B·A·B·A·A·B (4 samples/side; ABBA then BAAB), revision once
  per host. Pairing is adjacent interleaved pairs — (A1,B1), (A2,B2) for
  baseline; (A1,B1)…(A4,B4) for producer — with differences signed **B−A**.
  "Paired median" is the median of the per-pair differences (for n=2 pairs,
  the mean of the two differences); ratio is the paired-median ratio.
- **Byte scope (read carefully).** Every byte figure below is a
  *file-size/written-bytes* figure from the runner's size+hash snapshot
  diff around the timed operation (owner bytes written, sidecar bytes
  written/retained, pack identity). It is **not** device I/O: the host
  exposes no read-byte counters at this source, so no read-byte, page-cache,
  or storage-device claim is made anywhere in this document. (The
  supporting host-cost runner states the same basis explicitly: writes
  measured on disk, host read bytes null.)
- **Timing scope.** Operation times are host-RPC wall times (`opMs`;
  restart `session.get` timed separately). The round ran on one machine
  (8 cores; 1-minute load 3.3–4.9 from the desktop environment, with no
  cargo/rustc contention in the snapshots). Sample counts are small:
  baseline medians at n=2 pairs are dominated by single cold spikes and
  must be read from the raw samples, not the median.

## Results — raw samples, paired medians, concordance

### Baseline fixture (A = `6ea0439e7` host, B = `a4695614f` host)

All 8 case-runs: `verdict=pass`, failures `[]`, presented 6,012/6,012, pack
byte-identical, `childRefCount` 6,000 — on both hosts.

| op | A samples (ms) | B samples (ms) | paired median Δ (B−A) | ratio | B faster |
|---|---|---|---|---:|---:|
| small r1 cold | 1694, 651 | 656, 647 | −521 ms (−1038, −4)* | 0.69 | 2/2 |
| small r2 warm | 316, 324 | 314, 309 | −8.5 ms (−2, −15) | 0.97 | 2/2 |
| small restart get | 1854, 1461 | 1451, 1542 | −161 ms (−403, +81) | 0.92 | 1/2 |
| large r1 cold | 1064, 2175 | 747, 750 | −871 ms (−317, −1425)* | 0.52 | 2/2 |
| large r2 warm | 396, 401 | 317, 310 | −85 ms (−79, −91) | 0.79 | 2/2 |
| large restart get | 1612, 1787 | 1602, 1653 | −72 ms (−10, −134) | 0.96 | 2/2 |

\* n=2 pairs: the paired median is the mean of two differences and is
dominated by one A-side cold spike (small A1 1694 vs A2 651; large A2 2175
vs A1 1064). Direction is 2/2 B-faster; magnitudes are unreliable — quote
the raw samples, not the median, for baseline r1.

File effects (deterministic, identical across samples):

- **A:** small sidecar 1,301 bytes → ABSENT (`task-0` removed); large r1
  rewrote 196,699,182 bytes dropping `task-0` (→ 193,055,296 bytes); owner
  written 3,643,886 / 3,643,493 bytes per round.
- **B:** sidecar untouched (small 1,301 bytes; large 193,056,597 bytes /
  93 keys, hash+mtime identical); owner written only
  3,644,218 / 3,643,825 bytes. No >64 MiB-cache regression on large r2:
  B 310–317 ms vs A 396–401 ms.

### Producer fixture (53,356,706-byte sidecar, 32 keys)

All 18 case-runs `pass`, failures `[]`, golden copies hash-identical, pack
identical on `turn`/`after`.

| op | A samples (ms, n=4) | B samples (ms, n=4) | paired median Δ (B−A) | ratio | B faster |
|---|---|---|---|---:|---:|
| turn r1 cold | 136, 135, 132, 131 | 48, 51, 50, 48 | −83.5 ms | 0.372 | 4/4 |
| turn r2 warm | 227, 224, 228, 226 | 22, 25, 19, 18 | −206.5 ms | 0.090 | 4/4 |
| after | 151, 137, 136, 136 | 47, 51, 49, 47 | −88 ms | 0.353 | 4/4 |
| warm get (main) | 83, 81, 81, 81 | 66, 62, 65, 64 | −17 ms | 0.79 | 4/4 |
| **cold restart get (main)** | 80, 81, 79, 79 | 96, 100, 103, 86 | **+17.5 ms (+16, +19, +24, +7)** | **1.22** | **0/4** |
| cold restart get (after case) | 80, 81, 78, 80 | 93, 91, 92, 96 | +13.5 ms | ~1.17 | 0/4 |
| revision (n=1) | 154 | 148 | −6 ms (n=1, no claim) | — | — |

File effects:

- **A:** sidecar → ABSENT, 32/32 keys removed; owner written
  31,738,863 / 31,738,438 bytes (`turn` r1/r2; `after` 31,738,438 bytes).
- **B:** sidecar retained byte-identical (hash + inode + mtime; 68 lines,
  live/dead unchanged), including after restart; owner written only
  114,003 / 113,578 bytes (`turn` r1/r2; `after` 113,578 bytes).
- **Revision is unchanged by design:** A and B are identical here (sidecar
  ABSENT, 31,825,497 bytes written, pack gen0→gen1, same deletedIds /
  presence / search). The −6 ms is n=1 and makes no claim.

Concordance: effective before→warm and before→restart diffs are `[]`, and
title, presence sets, restart-search maps, SQLite titles, and `task-31`
(running, gen 6, text hash) each have exactly **one distinct value across
all 8 runs per case** — A and B outcomes are identical scope-for-scope.
Raw owner bytes differ *by design*: A materializes settled/progress state
into the owner; B leaves the raw launch rows and retains the overlay in
the sidecar. Search: ordinary markers follow scope on both hosts;
`FINALMARK-r5` / progress markers are 0→0 on **both** hosts because SQLite
Task text is NULL (pre-existing on A as well) — not scored against B.

### Live vs superseded trade-off (the cold-get cost)

B's pure-discard path retains the **entire** sidecar byte-identically —
including the 21,679,936 bytes of dead (superseded) lines, ~41% of the
producer sidecar — with no fold or prune on this path. A instead
materializes only the live overlay (31,676,770 bytes) into the owner and
deletes the sidecar file (and its dead bytes) outright. The measured
consequence on the producer fixture is a consistent cold-restart cost for
B: **+17.5 ms paired-median cold `session.get` (pairs +16, +19, +24, +7;
ratio 1.22; 0/4 B-faster)**, and +13.5 ms in the `after` case — plausibly
the cost of reading/applying the 53 MB overlay (live + dead) at boot
instead of a materialized owner. Warm gets move the other way (−17 ms
paired median, 4/4 B-faster), and the baseline fixture shows no consistent
restart cost (small 1/2 B-faster; large −72 ms median). Whether retaining
dead bytes until a later fold is worth avoiding a 31.7 MB owner rewrite
per unrelated delete is a product trade-off; this document records both
sides and claims neither as a universal win.

## Supporting gates (as reported)

- **Rust gates at `a4695614f`:** host-core test suite **1,538 passed,
  10 ignored**; `cargo clippy` clean; `cargo fmt --check` clean; release
  build (`target/release/pi-desktop-host-core`, the B binary above) clean.
- **Host small-preset cost run (6/6 pass):** the final small-preset
  `session-delete-cost` run against the B binary (source head `d8e0affb7`,
  same binary SHA-256 `32d59bc4…`) passes all six cases — `unchanged-turn`
  (17.6 ms, 147,881 bytes written), `unchanged-tail` (16.6 ms, 147,891),
  `unchanged-turn-compactions15` (16.7 ms, 151,848),
  `unchanged-tail-compactions15` (15.7 ms, 151,858), `unchanged-revision`
  (43.1 ms, classified `full-repack-fallback`), and `affected-turn`
  (31.4 ms, 1,979 bytes written) — with the 1,301-byte snapshot sidecar
  recorded unchanged on the unchanged/affected cases. Byte figures here
  have the same scope as above (on-disk write diffs; host read bytes null).

## Boundaries

- Synthetic fixtures only, one machine. The performance rounds above are
  host-RPC level; the rendered-path runs at the end are correctness
  evidence for sessions G and H only and make **no UI-speed claim**.
  Timings in either part are not first-delete or end-user speed claims.
- Baseline timing medians at n=2 pairs are spike-dominated (quote raw
  samples for r1); producer timings are n=4 pairs. Byte effects are the
  deterministic, repeat-identical part of the evidence.
- Byte figures are runner file-size/write diffs, not device I/O and not
  read bytes (see byte scope above).
- Preservation applies only to eligible pure-discard cases (producer-shaped
  overlay over a retained inline Task launch, plan equals live overlay);
  all other shapes take the existing materialize/repack fallback, and
  `revision` is byte-for-byte unchanged from A.
- Retained dead (superseded) sidecar bytes are kept on this path; their
  cold-read cost is the +17.5 ms figure above, not hidden.

## Rendered-path E2E — transcript delete, sessions G and H

The rendered Electron check is session H in
`scripts/e2e-transcript-delete.mjs` (added in `701acaf63`): it seeds a
real running Task launch plus producer-shaped progress/settled rewrites
through `session.appendMessage` so a snapshot sidecar is pre-present
before launch, deletes an ordinary turn through the rendered UI, and
asserts the sidecar survives exactly (SHA-256 + inode + size) and the
settled report still presents through a fresh public `session.get`
after restart. Session G is the pre-existing independent heavy-child
phase in the same runner; the two opt-ins compose. Three preserved runs
from 2026-12-28 (logs retained with the benchmark round) exercised it:[^ui-env]

```bash
# B, snapshot only (session H):
PI_DESKTOP_HOST_BIN=target/release/pi-desktop-host-core \
PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1 \
PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT=1 \
  node scripts/e2e-transcript-delete.mjs
# B combined (sessions G+H) adds one flag:
# PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=393216000
# A snapshot uses the same flags with only the PI_DESKTOP_HOST_BIN
# value pointed at the pinned pre-fix binary instead of the release build.
```

**Tested source vs. base.** Each preserved `RESULT` records head
`701acaf63ce533b31475aabe3d5b34c4c3fad386` against base
`e98d83a05f7ed048a1d54611e169dca450b59579` (`origin/main`) — the
runner's own bookkeeping for the checkout it launched from. The
*executable* content those runs prove is narrower and is identified by
hash: the B host binary is the `a4695614f` release build (SHA-256
`32d59bc42d28519bfb7e623e182a65b0a779212d22a1e6e79aebfeac9fc1e773`),
the runner script is the `701acaf63` version (SHA-256
`d8a3297e903a0a31d39c2d14ac609cd24e826deabbdf12b6079e8f70bb4924ad`),
and the built main/renderer entry points record SHA-256
`715556486a667fd94041ec1991fcfb684d2c578d90164537ca2e38fa31f1ff41` /
`f51608b1cbb85b4de0d84ce6db4630ecc8e9d0e9c1e097f9dd56e89bc56bc0b0`.[^ui-tree]
Environment for the B runs: Node v24.12.0, platform `darwin-arm64`, the
repository's own Electron build, in an isolated synthetic profile/data
tree (no real profile, provider, or user desktop instance).

| Run | Host | Outcome | Session H ordinary-turn delete | Sidecar after the delete |
|---|---|---|---|---|
| B snapshot | `a4695614f` release (`32d59bc4…`) | `PASS` | rendered click flow completed (cancel probe preserved the turn, then **Delete** confirmed); `deleteMs` 617 | exists, unchanged: 9,714 B, inode 266571142, SHA-256 `546e8e0d09856f64a4e129aab078da4db3e13507eaefc27845edee1f041414f3` |
| B combined | `a4695614f` release (`32d59bc4…`) | `PASS` | same flow; `deleteMs` 607 | exists, unchanged: 9,714 B, inode 266571885, SHA-256 `d9b1fffae244d5d31e24918e5463b706005ac52e06c4b7e679ca2cf11613bf28` |
| A snapshot | pre-fix host (`8ad48c3a…`, see Sides above) | `FAIL` (expected red) | same rendered flow reached the confirm click; `deleteMs` 611 | **absent** (`exists: false`) — the run's one failing assertion[^ui-a] |

For B, session-H identity and presentation held at every recorded
checkpoint: the sidecar recorded at seeding, before the delete, after
the delete, in the canonical transcript, and after restart is the same
file (same size, inode, and SHA-256 in each run). The canonical and
restart-presented ids are `[del-h-u1, del-h-a1, del-h-task-row,
del-h-child-1, del-h-u3, del-h-a3]` — the deleted ordinary turn
(`del-h-u2`/`del-h-a2`) is gone, the keep turn, the Task row and its
child, and the later turn remain — and the relaunched render was
checked.[^ui-report] The A run differs in the host binary: its session-H
sidecar existed before the delete (9,714 B, inode 266571522) and was
absent immediately after the confirmed ordinary delete, which is
exactly the pre-fix behaviour the assertions encode.

Session G ran only in the combined B run, independently of H (its own
seeded session, its own assertions): 393,216,000 synthetic child bytes
(6,000 rows × 65,536 bytes) with a rendered `turn` delete of
`del-g-u-mid`. Its wall time was **2,550 ms including opening the
session (671 ms), i.e. 1,879 ms excluding the open** — the remaining
stages being trigger click 51 ms, menu-geometry wait 253 ms, menu-item
click 10 ms, confirmation wait 2 ms, confirm click 13 ms, and
row-gone wait 1,550 ms — and the row was gone. This is a single-run
correctness/composition result with no A-side G comparator in this
round, so **no speedup claim** is made for G; the stage times include
rendered polling and real input, and are recorded as observed.

[^ui-env]: The preserved B `RESULT` records the resolved host binary as
    the checkout's `target/release/pi-desktop-host-core` with the
    SHA-256 above, which is the explicit-release value passed via
    `PI_DESKTOP_HOST_BIN` (the runner's fallback candidates are debug
    builds, so a release binary is only ever used when set explicitly).
    The A `RESULT` is a failure record and carries no host-binary
    fields; its host is identified by the pinned pre-fix binary SHA-256
    from the Sides section above. The revision flag matters to the run's bookkeeping:
    with `PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1` the runner fails
    rather than skips when a revision family cannot be established;
    in all three runs the revision families were established and the
    `2 / 2` pager phase passed before session H was reached.

[^ui-tree]: Between `a4695614f` and `701acaf63` the only changes are
    docs/spec files (`d8e0affb7`) and `scripts/e2e-transcript-delete.mjs`
    itself (`701acaf63`); no host, main, or renderer source differs, so
    identifying the tested host by its `a4695614f` binary hash and the
    tested runner by its `701acaf63` file hash describes the executable
    tree that ran. The B results also record a clean tracked diff
    (`worktreeDiffSha256` is the empty-diff hash in both B runs), with
    one untracked status entry present by the later combined run; no
    claim is made about that entry.

[^ui-a]: The A failure is
    `AssertionError: session H: snapshot sidecar still exists after an
    ordinary turn delete`, raised after the rendered delete had
    completed (`confirmClicked: "Delete"`, `deleteMs` 611). It
    establishes that the snapshot **file** was removed/materialized by
    the old host. It does **not** establish that the settled report was
    lost to the user: the run stopped at that assertion before any
    restart or report-presentation check, and the host-RPC round above
    shows the old host preserving the effective view by materializing
    the overlay into the owner. No lost-report claim is made for A.

[^ui-report]: The settled-report check (Task row still `completed`
    with the settled-report marker text) is an assertion inside the
    runner, executed through a fresh public `session.get` after
    restart; its passing is part of each B run's overall `PASS`. The
    preserved `RESULT` records the supporting fields — presented ids,
    `renderedChecked: true` after relaunch, and sidecar identity at
    seeding / post-delete / canonical / final — rather than the marker
    text itself. Report timing fields in the preserved results
    (`getAfterRestartMs` 0–1 ms on this small fixture) are a small
    synthetic session's round-trip only and support no speed claim.
