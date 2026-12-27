# Session independence / delete cost at scale: performance evidence

Status: baseline (pre-fix) measurements plus candidate-binary results
recorded below (see "Candidate results") for local message actions on a
session carrying a large unrelated delegated-child payload, the exact
harness the comparison re-runs, and the diagnostic commit
`220832b05` (e2e timeout diagnostics only; see Versions for the final
source/tree relation and candidate binary provenance). Numbers below
are measurements from the stated runs, not promises or budgets.
Instrumented observations (timings, file diffs, classifications, pack
sizes) are distinguished from inference derived from them. No
host-read-byte claim is made anywhere in this document — no zero-read
claim either: writes are observed on-disk file diffs, unrelated
payload is reported as on-disk exposure, `hostReadBytes` is null in
both host reports, and no memory or other resource metrics are
reported. Host read/deserialize counters do not exist at the baseline
source; adding test-only counters is the host writer's scope and this
report will gain a `hostReadBytes` column only when the host actually
reports them.

## Versions and environment

| Item | Value |
| --- | --- |
| Tested source (baseline) | `b73379116b484f3a60904c6cd5ee6c37b13aca47` — docs(performance): add post-cleanup second isolation series |
| Source tree (baseline) | `aa320904da9a91dcb57cbc17fac54a12f030a323` |
| Baseline host binary SHA-256 | `a3692d2fc6043a985d2fd725e6926bd69c9d4de07b3de5e093caf36a9b680d5a` |
| Baseline binary provenance | `cargo build --release -p host-core --locked` at the clean `b73379116` tree, copied to session scratch before the implementation writer touched the tree |
| Candidate implementation commit | `1bc7ad2c856989b55f1418cecfdd72e0cfcb6f8b` (tree `5760c652497bfe1a35341517d6653fa7fe9a86a3`, parent `bccab3176d48cd1718a343cddb18a141ae125161`) — retained-pack splice and suffix-only revision reseat |
| Candidate host binary SHA-256 | `8a1699faa59696973e5808ee21f1e08bfc517d281e40a5180a84882fa6d91258` — authoritative for what executed in candidate host/UI runs |
| Diagnostic commit (HEAD before this update) | `220832b054b7c7a2d0ba51ebac6352bc0fd855f6` (tree `539b51a786a9da8d25e9caab026b82e45d414744`, parent `1ba2a8e16...`) — e2e harness diagnostics only; no host/production code change relative to the candidate commit |
| Final source/tree relation | candidate host code = `1bc7ad2c8`; `1ba2a8e16` is docs-only and `220832b05` adds only `scripts/e2e-transcript-delete.mjs` timeout diagnostics on top, so the final tree differs from the candidate commit's tree only outside host code |
| Base for comparison | baseline binary above; candidate run compared with `--baseline` (ratios are descriptive only, all n=1) |
| Platform | macOS Darwin arm64 (see JSON report `environment` block for the run's exact values) |

Note on provenance: the first full-scale run's embedded git stamp
raced the writer's first commit (`764b8ccc0`) because the runner stamps
`HEAD` at report time. The binary SHA-256 values above are
authoritative for what executed. The candidate report/UI logs likewise
embed stamp head `bccab3176...` (tree `f6e95c017b7cf12816e93efbeb7ce0d5e1414416`);
that report-time stamp alone does not prove the candidate binary's
exact code-tree build relation, and this document makes no such claim.

### Recording block (E2E evidence format)

```text
Tested source:  baseline b73379116 (tree aa320904da9a91dcb57cbc17fac54a12f030a323), binary sha256 a3692d2fc604...;
                candidate binary sha256 8a1699faa596... (authoritative — see Versions on build-tree relation);
                diagnostic HEAD 220832b054b7c7a2d0ba51ebac6352bc0fd855f6 (tree 539b51a786a9da8d25e9caab026b82e45d414744)
Base:           b73379116
E2E suites:     node scripts/e2e-session-delete-cost.mjs --preset=full (host-only);
                node --test scripts/e2e/session-delete-cost-model.test.mjs;
                node scripts/e2e-transcript-delete.mjs (rendered, opt-in heavy-child phase)
Result:         host harness PASS all 6 cases x 1 rep on both binaries (correctness, all n=1);
                pack behavior baseline = full-repack-fallback on every
                unchanged-child-set case, affected-reclaim on affected-turn;
                candidate identical classifications/written bytes (see candidate table);
                UI: baseline 393,216,000 B PASS 5.784 s; candidate 192,937,984 B PASS 3.038 s,
                393,216,000 B one PASS 14.001 s + one 30 s row-gone FAIL;
                latest 220832b05 rerun failed in session.import seeding (not a delete result)
Environment:    isolated synthetic temp data dirs per case (PI_DESKTOP_DATA_DIR + HOME overridden);
                host harness: no Electron, no provider, no user profile;
                UI runs: isolated Electron temp profile, loopback fixture provider
UI path:        scripts/e2e-transcript-delete.mjs heavy-child phase
                (PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES, PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1)
                on baseline and candidate binaries as recorded below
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
| unchanged-turn | 55.164 ms, scopes `[turn, after]` | 3,716.739 ms | 399,196,574 | `gen1` created 395,552,688 B, `gen0` deleted 395,552,688 B — full repack |
| unchanged-tail | 62.942 ms, scopes `[turn, after]` | 3,742.810 ms | 399,196,584 | full repack (same gen churn) |
| unchanged-turn-compactions15 | 14.776 ms | 10,487.457 ms | 399,200,541 | full repack (15 historical compactions present) |
| unchanged-tail-compactions15 | 11.357 ms | 3,942.087 ms | 399,200,551 | full repack |
| unchanged-revision | 336.916 ms, scopes `[revision, turn, after]` | 45,254.195 ms | 399,197,164 | full repack; revision root correctly presents version 1 after |
| affected-turn | 1,049.238 ms, scopes `[turn, after]` | 11,146.889 ms | 1,987 | `gen0` deleted 395,552,688 B, no pack created — physical reclaim already works at baseline |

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
`PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1` and
`PI_DESKTOP_HOST_BIN` pointing at the captured baseline binary
(SHA-256 `a3692d2f...`, authoritative; any embedded runner `head`
stamp is report-time HEAD, per the note in Versions):

- `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=33554432` (512 synthetic
  child rows × 65,536 B preceding the measured turn): **PASS**. The
  heavy phase (`session G`) drove the real rendered trash
  menu -> "Delete this turn" -> confirmation dialog and recorded
  `wallMs: 883` for click-to-deleted-row-rendered against 32 MiB of
  unrelated child payload on the pre-fix host; the revision phase
  recorded `deleted-current-version-2/2`.
- `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=393216000` (6,000 rows,
  375 MiB, the host-fixture scale): **PASS** — heavy phase recorded
  `wallMs: 5784` (5.784 s click-to-deleted-row-rendered) on the
  baseline binary. This full-scale point, not the 32 MiB point, is
  the like-for-like rendered comparison for the candidate 393 MB
  outcomes below; neither point is scaled from the other.

Isolation was the runner's own synthetic temp profile/data/project
tree with a loopback fixture provider; no user profile, real
provider, or `verify:ui:*` launcher was involved.

## Final comparison (recorded)

The final comparison has been run on the candidate binary recorded
below, with the same harness and flags:

```bash
node scripts/e2e-session-delete-cost.mjs --preset=full \
  --host-bin=<final binary> --baseline=<baseline report.json> \
  --out=<final report.json>
PI_DESKTOP_HOST_BIN=<final binary> \
PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1 \
PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=<scale> \
node scripts/e2e-transcript-delete.mjs
```

Measured classifications, per-case menu/op times and written bytes are
in "Candidate results" below (all n=1; ratios, where quoted, are
descriptive only), plus the rendered UI wall times from the
transcript-delete heavy phase, each with its own source/base/
environment recorded. Expectations registered before implementation
(unchanged-child-set retention where eligible, affected reclaim,
revision fallback explicitly classified) are assessed against those
measured classifications in the reading below — not asserted in
advance.

## Candidate results (post-fix host, same harness)

Candidate host binary SHA-256 (authoritative for what executed):
`8a1699faa59696973e5808ee21f1e08bfc517d281e40a5180a84882fa6d91258`.
Branch-history relation: candidate implementation commit
`1bc7ad2c856989b55f1418cecfdd72e0cfcb6f8b` (tree
`5760c652497bfe1a35341517d6653fa7fe9a86a3`, parent `bccab3176...`),
followed by docs commit `1ba2a8e16...` and diagnostic commit
`220832b05...` (tree `539b51a786a9da8d25e9caab026b82e45d414744`), which
change no host/production code relative to the candidate commit. The
candidate report and UI logs embed stamp head `bccab3176...` (tree
`f6e95c017b7cf12816e93efbeb7ce0d5e1414416`): the runner stamps `HEAD`
at report time, so that stamp alone does **not** prove the binary's
exact code-tree build relation, and no such claim is made here — the
binary SHA-256 above is the provenance of record. Same full preset,
1 rep per case (n=1), isolated temp data dirs, no Electron/provider
for the host harness.

| Case | n | Baseline menu / op (ms) | Candidate menu / op (ms) | Bytes written (both) | Classification (both) |
| --- | --- | --- | --- | --- | --- |
| unchanged-turn | 1 | 55.164 / 3,716.739 | 73.488 / 4,875.274 | 399,196,574 | `full-repack-fallback` |
| unchanged-tail | 1 | 62.942 / 3,742.810 | 54.775 / 4,788.553 | 399,196,584 | `full-repack-fallback` |
| unchanged-turn-compactions15 | 1 | 14.776 / 10,487.457 | 14.586 / 4,735.075 | 399,200,541 | `full-repack-fallback` |
| unchanged-tail-compactions15 | 1 | 11.357 / 3,942.087 | 10.558 / 5,015.551 | 399,200,551 | `full-repack-fallback` |
| unchanged-revision | 1 | 336.916 / 45,254.195 | 93.591 / 5,551.910 | 399,197,164 | `full-repack-fallback` |
| affected-turn | 1 | 1,049.238 / 11,146.889 | 1,044.072 / 9,512.130 | 1,987 | `affected-reclaim` |

Reading of the candidate host numbers (all n=1):

- Instrumented (file diffs/classifications in both reports): the
  harness fixture carries an actual Task snapshot sidecar
  (`<session>.snapshots.jsonl`, 1,301 B before the delete, deleted in
  the diff). Inference from the implementation's eligibility rule,
  consistent with those observations: the retained-pack splice is
  ineligible for any nonempty sidecar (snapshot semantics are never
  bypassed), so the unchanged cases take the off-lock full
  materialize/repack path. Their classification and written bytes are
  therefore identical to baseline; the wall-time deltas at n=1 are
  within run-to-run variance and are not claimed as improvements. What
  changes for those cases is lock placement, proven by the host-core
  barrier tests (preparation holds no AppState lock; unrelated work
  completes during a paused preparation), not bytes written.
- Instrumented: revision delete improves 45,254.195 ms -> 5,551.910 ms
  at identical written bytes (full pack republish remains, by design —
  no revision pack splice). Implementation reading (not separately
  timed inside the op): the revision commit now reseats only the
  suffix when the unchanged prefix verifies against the stored index
  rows inside the same transaction, instead of DELETE-all +
  reinsert-all with FTS re-tokenization of the whole history. Any
  prefix mismatch (drift, snapshot/live divergence, duplicate ids)
  keeps the full reseat.
- Instrumented: affected-turn physical reclaim is preserved
  (1,987 B written, `affected-reclaim`, both binaries).
- Not measured: no memory or other resource metrics are reported for
  these runs, and `hostReadBytes` is null in both reports — no
  zero-read claim is made.

### Candidate UI path (rendered, isolated Electron)

`scripts/e2e-transcript-delete.mjs` with
`PI_DESKTOP_HOST_BIN=<candidate binary>`,
`PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1`, no-provider loopback fixture,
isolated temp profile/data/project tree. Candidate binary SHA-256 is
authoritative for what executed (see Versions; the runner's embedded
`head` stamp is report-time HEAD, not binary provenance):

- `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=192937984` (2,944 synthetic
  child rows × 65,536 B ≈ 184 MiB unrelated payload, the real-world
  sidecar scale): **PASS** — heavy phase recorded `wallMs: 3038` for
  click-to-deleted-row-rendered; revision phase
  `deleted-current-version-2/2`.
- `PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=393216000` (6,000 rows,
  375 MiB, the host-fixture scale): two observed candidate outcomes,
  neither run repeated to a deterministic verdict:
  - one **PASS** — heavy phase recorded `wallMs: 14001`
    (14.001 s click-to-deleted-row-rendered);
  - one **FAIL** — the script's fixed 30 s wait for the deleted row to
    leave the rendered transcript (`performRenderedDelete`, session G
    turn delete) timed out. Instrumented observations at timeout: the
    trash menu and confirmation steps had passed, no reload/row-gone
    followed, and the host temp pack was absent/partial. Inference
    (labelled as such, not a direct instrument reading): at the 30 s
    budget the delete RPC had not yet committed; the root cause beyond
    that observation is not established by these runs, and no
    "deterministic" verdict is claimed. All other phases (A/B
    revision/C/E/F) passed in the failing run.
- Latest single rerun at diagnostic commit `220832b05` (same
  393,216,000 B scale): **FAIL earlier, during seeding** — timeout in
  `session.import` after 30,000 ms (`phases: {}` in the result), with
  only a 33,517,031 B (~33.5 MB) partial child pack present for the
  heavy session. No Electron/heavy-child phase was reached, so this
  rerun is **not evidence about the delete timeout** above; it is
  recorded only to prevent it being read as a third delete outcome.

No candidate 32 MiB UI rerun is asserted here; the 32 MiB baseline UI
point (883 ms, above) remains the only 32 MiB number.

## Reproduction

```bash
cargo build --release -p host-core --locked   # baseline binary
node --test scripts/e2e/session-delete-cost-model.test.mjs
node scripts/e2e-session-delete-cost.mjs --dry-run --preset=full
node scripts/e2e-session-delete-cost.mjs --preset=full \
  --host-bin=target/release/pi-desktop-host-core --out=delete-cost-full.json
```

## Final acceptance: session G at 393,216,000 B (HEAD 2511d2f5)

This section supersedes the unresolved verdict above for the former
candidate binary (`8a1699fa...`, candidate UI path section) at the same
393,216,000 B scale. The earlier one-PASS / one-30 s-timeout /
seed-failure observations remain in the text as history for that binary;
they are not erased and no claim is made retroactively about them.

```text
Tested source: 2511d2f5ee6dee455793400743c63d57bdea5af2
               (branch jorkey/refactor/session-independence; runner RESULT head and
               worktreeStatusEntries 0 recorded in both runs)
Base:          e98d83a05f7ed048a1d54611e169dca450b59579 (origin/main)
E2E suites:    node scripts/e2e-transcript-delete.mjs (rendered, isolated Electron),
               PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES=393216000,
               PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1, two sequential runs
               (g-final-2511-run1, g-final-2511-run2) via a guarded single-run
               script aborting on HEAD/status/host-hash/other-runner mismatch
Result:        both runs PASS, runner exit 0, one invocation each, no retry
Environment:   darwin-arm64, node v24.12.0, isolated temp HOME/TMPDIR/profile/
               data/project per run under session scratch, loopback fixture only;
               no user profile, no real provider
```

Host binary for both runs (explicit `PI_DESKTOP_HOST_BIN`):
`/Users/jorkeyliu/workspace/repos/pi-desktop-delete-snapshots/target/release/pi-desktop-host-core`,
SHA-256 `5bd71d419e582cd489198c21ccf789bcb6e9364c665a9463efeea05883321edc`.
The `0eeed0ea9...` source label for that binary is attributed to operator
confirmation and is not independently derived from the binary here. Actual
runtime exe path + SHA-256 were verified in the sampled process tree for
both the runner-spawned (seed) hosts and the Electron-spawned hosts in both
runs; every sampled host exe hashed to `5bd71d41...`. The former local
binary `8a1699faa59696973e5808ee21f1e08bfc517d281e40a5180a84882fa6d91258`
was excluded (recorded in both `meta-start.log` files) and did not execute.

Heavy phase (session G, 6,000 synthetic child rows x 65,536 B =
393,216,000 B planned):

| Run | Wall (ms) | Open | Trigger | Geometry | Item | Confirm wait | Confirm | Row gone |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| g-final-2511-run1 | 6,620 | 1,529 | 71 | 259 | 20 | 16 | 36 | 4,689 |
| g-final-2511-run2 | 2,133 | 633 | 18 | 253 | 9 | 2 | 15 | 1,202 |

Stage columns are ms (`openSession`, `deleteTriggerClick`,
`menuGeometryWait`, `menuItemClick`, `confirmationWait`, `confirmClick`,
`rowGoneWait`); the recorded stages sum to the wall time in run 1 and to
2,132 ms against a 2,133 ms wall in run 2 (a 1 ms difference in the
recorded fields; both values are reported as recorded). These
are the same measured stage fields as the earlier UI points, now on the
binary above at the full 393,216,000 B scale.

Pack retention and correctness, both runs:

- The session G `children.gen0.pack` was retained at 395,213,714 B with
  SHA-256 `9b6ebaa270d19d297cd418c5a7c0982743c74a2b4cd38ec281242315f8a5cee2`
  in both runs; its inode was unchanged within each run from first
  appearance to final pack evidence (run 1 inode 265816073, run 2 inode
  265816608; the runs use separate temp roots, so the inodes differ
  across runs). Final pack evidence lists no `gen1` pack and no leftover
  `pack.tmp` (run 2 watcher events show one transient seeding
  `pack.tmp` that was renamed away during seeding and is absent from
  the final evidence).
- Canonical G after the delete and relaunch assertions: 6,006 ids,
  comprising the 6,000 child rows plus `del-g-u-bulk`, `del-g-carrier`,
  `del-g-task-row`, `del-g-a-bulk`, `del-g-u-last`, `del-g-a-last`;
  the deleted mid user+assistant pair (`del-g-u-mid`, `del-g-a-mid`)
  is absent.
- Revision: seed feasible in both runs, pager `2 / 2`, result
  `deleted-current-version-2/2` in both runs.

Memory (sampled `ps` RSS, KiB, ~1 s polls over the whole run including
seeding and canonical verification; sampled peaks, not instantaneous
maxima, and not operation-specific):

| Sampled peak (KiB) | Run 1 | Run 2 |
| --- | --- | --- |
| Host class (sum of host-class processes in the sample) | 1,547,728 | 2,103,488 |
| Electron-spawned host process alone | 818,176 | 820,608 |
| Renderer | 325,744 | 351,232 |
| Runner | 1,578,176 | 2,013,072 |
| Combined (all classes in one sample) | 1,965,584 | 3,081,520 |

Reading of the memory numbers: these are high transient whole-run costs.
The host-class and combined peaks aggregate overlapping seed-host,
Electron-host, renderer, and runner (including canonical-verification)
activity across the entire run, so no peak is attributed to the delete
operation alone, and no memory-improvement claim is made from them.

Disk and load: load averages at run start were 10.89 / 13.25 / 17.17
(run 1) and 10.30 / 12.08 / 15.89 (run 2); the runs were sequential, the
guard aborted if another transcript-delete runner was active, and no
parallel heavy test was run by this evidence pass. Watcher disk-free
start / minimum / end-before-cleanup were 32,164,470,784 /
30,394,920,960 / 30,742,323,200 (run 1) and 32,161,447,936 /
30,391,267,328 / 30,743,371,776 (run 2) bytes; the end values above are
before temp-root cleanup. Both 1.3 GB temp roots were then removed
(cleanup logs), with no remaining own processes or runners and a clean
git status after each run. Independently checked at documentation time
(2026-12-27T23:02:21+0800), disk free was 32160653312 bytes (~32.16 GB). No real provider or
user profile was used, and this docs-only commit changes no host or
renderer code.
