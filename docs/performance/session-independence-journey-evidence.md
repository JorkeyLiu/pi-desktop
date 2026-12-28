# Session independence — rendered journey evidence (A `9520ccd06`, B `910e9b3ba`, C `c8a7e8ed6`)

Evidence record only, not a contract. Normative behavior lives in the
specs and code. All runs below used a synthetic fixture on disposable
copies, driven through the real built Desktop (hidden window, loopback
fixture provider, isolated profile/data/project trees). No real user
profile, transcript, provider, or running user instance was used, and
nothing below extrapolates to real users.

## Sides, sources, and binaries

| Side | Tested production source | Host-core SHA-256 | Built `main/index.js` SHA-256 |
|---|---|---|---|
| A | `9520ccd06cc4c0b8ac1cfef6fc667f08deb091c4` "refactor(sessions): separate delegated histories and load child payloads on demand" | `20ad47f75a641d2f…` | `974fc4e32a65dad6…` |
| B | `910e9b3ba92ac0b4ef4a0dee8f00984c1727dc04` "docs(performance): record Task snapshot maintenance evidence" (snapshot-maintenance candidate) | `97846b4dacb21b62…` | `715556486a667fd9…` |
| C | `c8a7e8ed6f2aff9071a98ab325e6b649df3baa22` "fix(host-core): refuse tail cuts at physical checkpoint anchors and clean staged swap temps" | `b2db5576159af143…` | `715556486a667fd9…` (identical to B) |

C was run full-tree with explicit head/host/main pins
(`cHybridHostOnly=false` in every C result). Relative to B, C changed
**both** the host-core (`crates/host-core/src/sessions.rs`,
`sessions/delete_options.rs`, `transcripts.rs`, plus tests) **and** the
agent runtime (`packages/agent-runtime/src/task-flow-rebuild.ts`, plus
tests); the built main bundle and renderer index are byte-identical to
B's in these runs. A→B is the whole earlier candidate diff, so A-vs-B
deltas are not attributed to any single mechanism here either. Full
SHA-256 pins are recorded in each result JSON's `provenance` block.

## Method and fixture shape

One fresh closed copy of the synthetic seed per run; two runs per arm,
executed serially in matched order C1, A1, B1, B2, C2, A2 as
`final-{a,b,c}-{1,2}.json` (all `status=PASS`; A/B carry one known
warning each, C none). Journey per run: launch → click tiny (baseline)
→ first selection of the large session, timed until its tail marker is
rendered **and** the correct composer is usable (benign type+clear,
never sent) → switch away/back → two manual context-panel rebuilds →
a third rebuild overlapped with a switch to tiny → rendered scoped
delete of the penultimate ordinary turn (trash → "Delete this turn"
menu → confirmation) → retained-tail + composer check → quit/relaunch
on the same copy → durable checks → one outside-timings diagnostic
turn to the loopback fixture. The scratch runner
(`session-journey/ui/runner.mjs`, result schema `session-journey-ui/1`)
writes JSON on every exit path; timing definitions below are the
runner's (`msActionToCheckpointEnd`, page-epoch delete stamps).

Seed shape (`tools-seed/manifest.json`, validated by
`tools-seed/validation.json` — 31/31 checks `ok` against a disposable
copy; golden itself never booted):

- **Main session**: 38 user turns, 669 assistant rows (longest line
  670 B — no giant assistant rows in this variant), 631 tool rows
  (Read 197, Bash 197, Edit 196, Task 40, TaskWait 1); the ~20.6 MB of
  message lines is tool-result bulk, preceded by short assistant
  progress rows.
- **Child payload**: 22,068 `child_ref` lines across 40 delegated
  runs; child pack 357,282,812 B.
- **Task snapshot sidecar**: 183,999,822 B total, of which only
  259,602 B is live (40 keys); 183,740,220 B is superseded/obsolete
  residue retained by the legacy seeding host.
- **History**: 15 synthetic hybrid compactions
  (`journey-hybrid-0`…`journey-hybrid-14`, chained) standing in for
  prior history; the newest is the seeded active checkpoint.
- A tiny 2-turn session accompanies the large one as the switch target.

Not pooled: an earlier pilot seed whose bulk sat in oversized long
assistant rows made manual rebuilds end oversized
(`persistCheckpoint` over budget) identically on A and B; that shape
was replaced by the tool-bulk variant above before these runs, and no
pilot numbers are included. A retained scratch-only pilot failure
(runner syntax bug, fixed and parse-verified before the final runs)
is likewise not counted.

## Timings — raw paired values (ms, run1 / run2 per arm)

Rebuild "click → terminal" is action → checkpoint-end event. It does
**not** include the runner's durable read-back check (`durableReadMs`,
reported separately in the JSONs: 909–2,094 ms across rebuilds 1–2) or
the post-end usable re-check (mostly ≈1.0–1.1 s; one A rebuild-1 at
2,235 ms). First-selection and delete stamps are page-epoch where
noted. Delete totals are direct raw trash-click → row-gone, including
automation click overhead (recorded separately in the JSONs: menu
128–180 ms, confirm 1–5 ms).

| Phase | A | B | C |
|---|---|---|---|
| First selection click → tail marker + usable | 1,219 / 1,402 | 1,158 / 2,391 | 1,424 / 1,296 |
| Rebuild 1 action → terminal end | 4,754 / 4,385 | 2,706 / 3,287 | 2,764 / 2,875 |
| Rebuild 2 action → terminal end | 1,940 / 1,240 | 1,175 / 1,184 | 1,249 / 1,235 |
| Rebuild 3 action → terminal end | 1,080 / 1,064 | 1,078 / 1,143 | 1,170 / 1,115 |
| Trash → menu first visible | 87 / 85 | 850 / 886 | 81 / 72 |
| Confirm click → row gone (page epoch) | 3,673 / 3,470 | 1,362 / 1,384 | 2,445 / 2,312 |
| Trash → row gone, total (page epoch) | 3,897 / 3,700 | 2,407 / 2,412 | 2,676 / 2,550 |

Notes, stated without attribution beyond the data:

- Rebuild-3 overlap was proven in all six runs: tiny was usable
  828–926 ms before the third rebuild's terminal end, while it ran.
- The delete menu appeared far sooner in C than in B (72–81 ms vs
  850–886 ms; A was also fast at 85–87 ms), but C's confirm→row-gone
  step and its trash→gone total were both slower than B's. The
  confirm-step delta is **not attributed** to any specific cause in
  this record.
- Caveats: n=2 per arm on one machine, serial runs; load average
  varied ≈4.8–7.2 and free memory was sometimes tight mid-run
  (recorded per run in `loadSamples`), so these are paired raw
  observations, not smoothed estimates. B's second first-selection
  (2,391 ms) is an outlier against its first (1,158 ms); no values
  were dropped.

## Correctness — deleted payload, integrity, sidecars

Rendered and canonical message rows agree in every arm: both deleted
ids (`u-journey-delete`, `a-journey-delete`) are absent, 1,336 message
rows remain, and the large tail marker is present in exactly one
message row.

The arms differ in what reaches the model after restart. The
outside-timings diagnostic turn (first post-restart turn to the
loopback fixture, no intervening rebuild) shows:

| Arm | Verdict | Outgoing payload (≈B) | Delete marker/text in canonical compaction rows |
|---|---|---|---|
| A (×2) | `delete-content-reintroduced` | 26,875 — marker + both deleted texts present | 3 rows (the rebuild checkpoints, whose retained tails captured the turn before the delete) |
| B (×2) | `delete-content-reintroduced` | 26,875 — marker + both deleted texts present | 3 rows (same shape) |
| C (×2) | `no-delete-content` | 9,939 — marker and texts absent, tail marker present | 0 of 15 rows; canonical file contains no delete marker/text at all |

In A/B the deleted turn survives only inside compaction records
(served/rendered rows are gone) and is reintroduced into the model
payload from the active rebuild checkpoint; in C it is gone from the
canonical file, the exposed active-checkpoint fields, and the
outgoing payload. The canonical-file scan is the primary evidence;
the runner's exposed-fields probe is corroborating (its own note
records that it covers only fields the bounded read exposes).

Integrity held in all six runs: 22,068 `child_ref` lines and 40
distinct task delegations before/after, in the canonical file.
Sidecars: in B **and** C, the child pack (357,282,812 B, SHA-256
`c729732a…`) and snapshot sidecar (183,999,822 B, SHA-256
`b53fdbb8…`) are byte-identical pre/post delete and match the
manifest — B and C are byte-identical to each other on both files. In
A, both files were absent at the post-restart check in both runs, so
no byte-identical claim is made for A; equally, no lost-child claim
is made for A, because its canonical child references and delegations
are intact (22,068 / 40, above). Nothing here contains absolute
machine paths or private data; machine paths present in the raw
JSONs are not reproduced.

## Relevant suites at C (`c8a7e8ed6`, host `b2db5576…`)

Eight relevant existing suites were run against the C production tree
before the journey; all passed. These are separate small scenarios,
not pooled with the journey numbers above:

1. `scripts/e2e-transcript-delete.mjs` — PASS (rendered delete journey)
2. `scripts/e2e-session-delete-cost.mjs --preset=small` — PASS (6 cases)
3. `scripts/e2e-taskflow-rebuild.mjs` — PASS
4. `scripts/e2e-taskflow-undo.mjs` — PASS
5. `scripts/e2e-context-lifecycle.mjs` (anchored rebuild) — PASS
6. `scripts/e2e-context-lifecycle.mjs` (queued anchored) — PASS
7. `scripts/e2e-context-lifecycle.mjs` (restart immediate) — PASS
8. `scripts/e2e-scoped-history-real-host.mjs` — `ok=true`, no defects

## Updated regression — checkpoint-covered delete (`6a7c64fc7` harness)

Commit `6a7c64fc7` adds one rendered phase (session I) to
`scripts/e2e-transcript-delete.mjs`, recorded in
`docs/spec/06-delivery/04-e2e-test-plan.md`: a small session whose
middle turn is covered by a real anchored manual rebuild that files a
**source-less** checkpoint through a later retained reply. Because the
checkpoint's anchors name surviving rows only, anchor resolution alone
cannot see the covered payload — this is the seam the earlier suites
each miss. The phase proves coverage non-vacuously before deleting
(7-entry retained tail carrying both target markers), then requires
the covering checkpoint to retire same-launch, canonically, and after
relaunch, with the first post-restart turn reaching the fixture as one
request carrying both retained turns and neither deleted marker.

- **Red (B host)**: the identical runner against a freshly built
  release host from `910e9b3ba` FAILs (exit 1) at exactly the new
  retirement assertion (`retired: false`), with the pre-delete
  coverage proof passing identically — the red isolates the host
  retirement rule, not harness setup.
- **Green (C)**: PASS (exit 0) against the `c8a7e8ed6` host
  (`b2db5576…`); retirement true at all three checks;
  `checkpointFirstTurnAfterRestart = {requestsForFirstTurn: 1,
  retainedMarkersPresent: true, deletedMarkersAbsent: true,
  interveningCompactionEnds: 0}`; the pre-existing revision and
  Task-snapshot phases also passed in the same run.

Context: `c8a7e8ed6` → `6a7c64fc7` changes only the E2E harness and
its test-plan record (2 files). There are no production executable
changes after C in this line; the journey above remains pinned to the
exact production source C, and the only later change is this new E2E
phase.

```text
Tested source:  A 9520ccd06 (host 20ad47f7…, main 974fc4e3…);
                B 910e9b3ba (host 97846b4d…, main 71555648…);
                C c8a7e8ed6 (host b2db5576…, main 71555648… = B)
Base:           B 910e9b3ba for C-vs-B; A is the pre-candidate baseline
E2E suites:     scratch session-journey runner, 2 runs/arm
                (final-{a,b,c}-{1,2}.json), tools-seed fixture;
                8 relevant suites at C (above);
                session-I regression red-on-B / green-on-C at 6a7c64fc7
Result:         journey all PASS (A/B with known compaction-row warning,
                C clean); rebuild-3 overlap proven 6/6;
                deleted payload reintroduced in A/B, absent in C;
                B/C sidecars byte-identical; session-I red/green as above
Environment:    darwin-arm64, node v24.12.0, hidden-window built Desktop,
                loopback fixture provider, disposable synthetic copies,
                no real profile/provider/user instance
```

Related records:
[session-independence-delete-cost-evidence.md](session-independence-delete-cost-evidence.md),
[session-independence-task-snapshot-maintenance-evidence.md](session-independence-task-snapshot-maintenance-evidence.md).
