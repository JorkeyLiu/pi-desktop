# Session delete locality: performance evidence

Status: measured results for the delete-locality change on branch
`jorkey/fix/session-delete-locality`. Numbers below are from the stated
runs only; they are not promises or budgets. Instrumented observations
are distinguished from inference, and untested conclusions are not
drawn. No schema or RPC/API contract change is made by this change.

## Versions and environment

| Item | Value |
| --- | --- |
| Tested source (pre-commit bytes) | `e8054c7013d5d8ace8cd0e09a372c7d041dc9fb6` plus the seven candidate files below, uncommitted at test time |
| Candidate verification | SHA-256 of all seven files matched the recorded candidate list (`shasum -a 256 -c`: 7/7 OK) before commit, and matched again against the committed blobs at documentation time |
| Code commit | `31338a8d99e94b1ec55575a3220f9094d3bce2af` — `perf(host-core): scope session delete work to the discarded turn` (exactly those seven files; no other code change) |
| Baseline host binary SHA-256 | `77c5f2f25cfb43c9fa64f427d0ac067ea02440b1890c2deafe45c613231a70e1` |
| Candidate host binary SHA-256 | `2fd058fe465e28c46f6a176a3148ecb449f0d9b5d74c027e56f7cbd799142d0d` |
| Renderer/main SHA-256 (all clean runs) | `038e37abcb338e884749add31196cf1b1235f22bb70b292ce7fd3bd9a59b6eed` |
| Platform | macOS Darwin arm64, Node `v24.12.0` |

Candidate files (committed blobs verified against the recorded hashes):

- `crates/host-core/src/rpc/session_mutate.rs`
- `crates/host-core/src/sessions.rs`
- `crates/host-core/src/sessions/child_storage_tests.rs`
- `crates/host-core/src/sessions/delete_locality_work_tests.rs` (new)
- `crates/host-core/src/sessions/delete_options.rs`
- `crates/host-core/src/sessions/deleted_context_checkpoint_tests.rs`
- `crates/host-core/src/transcripts.rs`

```text
Tested source: e8054c701 pre-commit bytes (7/7 SHA-256 matched), committed as 31338a8d9
Base:          e8054c7013d5d8ace8cd0e09a372c7d041dc9fb6 (baseline binary above)
E2E suites:    12 paired rendered journey runs (owned + journey fixtures);
               session-delete-cost small preset (6/6);
               transcript-delete rendered user path (PASS)
Result:        12/12 PASS exit 0; small deletion cost 6/6 PASS;
               transcript-delete PASS
Environment:   serial runs, isolated synthetic temp profile/data/project
               per run, loopback fixture provider only, no user profile,
               no real provider; per-run timeout 420 s (none hit);
               loadavg-1 preflight 3.08-6.12 (other Electron processes
               present on the host); disk free 26.0-26.1 GiB throughout
```

## What changed (scope of the measurement)

The scoped-splice delete path no longer loads whole-session ownership
to plan the turn bound. It resolves the bound with targeted point
lookups, in three phases: an off-lock light stream under a source
fence, a brief reacquisition for the targeted boundary only, then
off-lock staging; commit re-resolves and revalidates. Resequence and
checkpoint-retirement work is confined to the discarded rows.
Ambiguous ownership falls back to the existing full oracle; fence or
stamp drift retries, bounded by the existing 3-attempt mutate loop.
No schema or RPC/API contract change.

## Method and limitations

Clean paired runs (primary evidence): both host binaries were checked
to contain neither diagnostic trace string, so the 12 runs are an
uninstrumented control comparison. Order was ABBA/BAAB: owned fixture
`pc-o1..o8` (A,B,B,A,B,A,A,B), then journey fixture `pc-j1..j4`
(A,B,B,A), serial, one invocation per run, no retry after a pass.
Metrics are runner fields: trash-to-menu, confirm-to-row-gone,
confirm-to-retained-ready, and total trash-to-row-gone (primary);
opens are click-to-ready for the small (tiny) and large sessions,
never pooled.

Two fixtures, never pooled:

- **owned** — synthetic ownership: a copy of the journey golden with
  `turns` rows and `messages.turn_id` injected only (38 turns on the
  large session, 2 on the tiny; 23,406 large messages). The measured
  delete is the penultimate turn (user+assistant pair at seq
  23402-23404), followed by one last turn (seq 23404-23406).
- **journey** — the journey golden fixture as seeded (imported
  golden; no synthetic ownership injection).

Limitations: synthetic fixtures only; small samples (owned n=4/arm,
journey n=2/arm); host load was nonzero (see Environment); no
concurrent-load, memory, or host read-byte measurement is claimed.
The diagnostic trace below is a separate, instrumented binary and is
not pooled with, or substituted for, the clean control runs.

## Gates

- Host tests: `cargo test -p host-core --locked` — 1666 passed,
  0 failed, 10 ignored.
- `cargo fmt --check` clean; `cargo clippy -p host-core --all-targets`
  clean; `cargo build --release -p host-core --locked` succeeded
  (candidate binary SHA-256 above).
- Small deletion cost (`--preset=small`, candidate binary): 6/6 PASS —
  unchanged-turn (15.901 ms, 147,881 B written, retained),
  unchanged-tail (17.221 ms, 147,891 B, retained),
  unchanged-turn-compactions15 (14.765 ms, 151,848 B, retained),
  unchanged-tail-compactions15 (15.044 ms, 151,858 B, retained),
  unchanged-revision (43.982 ms, 1,223,747 B, `full-repack-fallback`),
  affected-turn (31.843 ms, 1,979 B, `affected-reclaim`).
- Rendered transcript-delete user path: PASS on the candidate binary
  (revision `deleted-current-version-2/2`).
- In all 12 clean runs, programmatically verified: actual host binary
  and hash matched the intended arm; main hash and HEAD stamp matched;
  status PASS with no errors or warnings; only the deleted pair was
  removed (1,336 message rows post-delete vs 1,338 golden; deleted ids
  and markers absent, large tail marker present; 23,420 lines and
  22,068 child-reference lines held); pack and snapshot sidecars
  unchanged across the delete and matching the manifest; restart
  reopened both sessions with the delete absent; three checkpoint
  rebuilds produced distinct hybrid marks with no model requests
  during rebuild.
- Checkpoints: **only 15 post-delete checkpoint lines were observed**
  in each of the 12 runs. The pre-delete count (18) is not directly
  recorded in the clean-run results; any 18-to-15 direction is
  inferred from the seeded plus rebuild counts, not observed, and is
  not claimed as a measurement.

Correction to an earlier trace reading: a prior blanket "all rows
unchanged" reading is **incorrect for this penultimate-pair fixture**.
Deleting the pair at seq 23402-23404 means the **two following rows**
(the last turn, seq 23404-23406) need their seq shifted. No exact
final UPDATE count is claimed from the Electron clean runs, which are
uninstrumented; the diagnostic `updated` field below is a host-trace
count from a different binary, not an Electron measurement.

## Clean paired results (12/12 PASS)

Medians (ms). "Synthetic ownership" is the owned fixture; "imported
golden" is the journey fixture. Raw values follow the tables.

| Fixture / arm | n | Trash to menu | Confirm to row-gone | Confirm to retained | Total trash to row-gone | Total to retained |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| owned (synthetic ownership) A baseline | 4 | 73.5 | 2,242 | 2,426 | 2,491.5 | 2,675.5 |
| owned (synthetic ownership) B candidate | 4 | 71.5 | 1,562 | 1,616 | 1,812 | 1,871.5 |
| journey (imported golden) A baseline | 2 | 74 | 2,126.5 | 2,222.5 | 2,375.5 | 2,471.5 |
| journey (imported golden) B candidate | 2 | 73.5 | 1,603 | 1,718 | 1,853 | 1,968 |

Secondary medians (ms; first-open small/large, first rebuild
authoritative, restart):

| Fixture / arm | Small first open | Large first open | First rebuild | Restart |
| --- | ---: | ---: | ---: | ---: |
| owned A | 76.5 | 677.5 | 1,623.5 | 2,020.5 |
| owned B | 92 | 670.5 | 1,641.5 | 1,995 |
| journey A | 91 | 673 | 1,603 | 1,976 |
| journey B | 95.5 | 667.5 | 1,644 | 2,010.5 |

Reading (bounded to these runs): total trash-to-row-gone medians were
lower on the candidate in both fixtures (owned 2,491.5 -> 1,812;
journey 2,375.5 -> 1,853), driven by confirm-to-row-gone; trash-to-menu,
opens, rebuild, and restart medians show no consistent candidate
advantage and are reported as recorded. No claim is made beyond these
synthetic, serial, single-host runs.

Raw values (ms, in run order shown):

| Run | Trash-menu | Confirm-row-gone | Confirm-retained | Total-row-gone | Total-retained | Small open | Large open | Rebuild | Restart |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pc-o1-A-base | 72 | 2,431 | 2,635 | 2,676 | 2,880 | 96 | 734 | 1,774 | 2,024 |
| pc-o2-B-cand | 96 | 1,598 | 1,616 | 1,859 | 1,877 | 103 | 672 | 1,676 | 2,038 |
| pc-o3-B-cand | 74 | 1,552 | 1,617 | 1,809 | 1,874 | 83 | 667 | 1,644 | 1,972 |
| pc-o4-A-base | 74 | 2,226 | 2,430 | 2,477 | 2,681 | 72 | 673 | 1,622 | 2,038 |
| pc-o5-B-cand | 61 | 1,504 | 1,616 | 1,757 | 1,869 | 95 | 703 | 1,639 | 1,979 |
| pc-o6-A-base | 88 | 2,168 | 2,219 | 2,429 | 2,480 | 74 | 682 | 1,625 | 1,958 |
| pc-o7-A-base | 73 | 2,258 | 2,422 | 2,506 | 2,670 | 79 | 659 | 1,501 | 2,017 |
| pc-o8-B-cand | 69 | 1,572 | 1,616 | 1,815 | 1,859 | 89 | 669 | 1,527 | 2,011 |
| pc-j1-A-base | 73 | 2,151 | 2,219 | 2,398 | 2,466 | 87 | 664 | 1,677 | 1,990 |
| pc-j2-B-cand | 73 | 1,643 | 1,822 | 1,904 | 2,083 | 94 | 652 | 1,658 | 1,997 |
| pc-j3-B-cand | 74 | 1,563 | 1,614 | 1,802 | 1,853 | 97 | 683 | 1,630 | 2,024 |
| pc-j4-A-base | 75 | 2,102 | 2,226 | 2,353 | 2,477 | 95 | 682 | 1,529 | 1,962 |

## Diagnostic trace (separate from the clean control)

One instrumented host run (`profile2` only) deleted the same
penultimate pair. This binary contains trace instrumentation and its
timings include that overhead; they are a breakdown, not a control
comparison, and are not pooled with the 12 clean runs. Total RPC
`deleteMessagesScoped`: 2,097,204 us, outcome Applied (2 discarded,
23,404 kept, 22,068 retained packed rows).

| Phase (profile2) | Duration |
| --- | ---: |
| Capture ownership join (first) | 771,099 us, 0 rows |
| Prepare light stream (23,406 rows) | 49,605 us |
| Prepare splice total | 542,639 us |
| — staging pass | 78,585 us |
| — proof lookup | 1,593 us, `proof_hit=false` |
| — strict verify (proof-miss path) | 411,179 us |
| — second rewrite of staged owner | 44,549 us |
| Commit ownership re-reads | 19,221 us + 18,837 us |
| Stored-seq check | 65,859 us |
| Survivor columns match, full scan incl. TEXT | 474,462 us (174,476,108 text bytes) |
| Resequence (seq only, never TEXT) | 129,922 us |
| DB commit | 174,547 us |

Remaining costs, as observed in this breakdown: the survivor check
still performs a **full TEXT scan**, and the **proof miss** takes the
strict-verify path (411,179 us) instead of a proof hit. Fallback and
error bounds are as in the code: ambiguous ownership falls back to
the full oracle, drift retries within the existing 3-attempt bound,
and no splice is applied on a failed revalidation. No exact final
UPDATE count is claimed from this trace either: its `updated` field
is a diagnostic counter, and the clean Electron runs do not measure
UPDATE counts.

Excluded, not performance evidence: an accidental legacy-host fixture
dry run failed at fixture side-C before any delete measurement; it is
recorded here only so it is not pooled with the runs above.

## Reproduction

```bash
cargo test -p host-core --locked
cargo fmt --check
cargo clippy -p host-core --all-targets
cargo build --release -p host-core --locked
node scripts/e2e-session-delete-cost.mjs --preset=small \
  --host-bin=target/release/pi-desktop-host-core
node scripts/e2e-transcript-delete.mjs
```

The 12-run paired journey comparison used the clean (non-trace)
baseline and candidate host binaries named above, serially, in
ABBA/BAAB order per fixture, with per-run binary/main-hash and
correctness gates as listed under Gates.
