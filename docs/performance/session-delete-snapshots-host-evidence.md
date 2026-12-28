# Scoped-delete snapshot fold and empty-text projection: host evidence

Status: final host-side evidence for the scoped turn/after splice fix
that makes ordinary deletes with a genuine nonempty Task snapshot
sidecar (and sessions with an explicit-empty assistant carrier)
retain unchanged packed children instead of falling back to a full
repack. This is a separate record from
`session-independence-delete-cost-evidence.md`, which remains the
baseline/candidate record owned alongside the original harness work
and is not modified by this document.

All comparisons below are **historical, not paired measurements**:
the three sources were measured in separate runs (1 rep per case),
the harness reports for the new source were recorded without
`--baseline` (their `baseline` field is null), and single-replicate
wall times vary run to run. Bytes written and pack classifications
are the compared quantities; op times are reported as observed.

## Source identity

| Item | Value |
| --- | --- |
| Production source (final) | `0eeed0ea9a240283c18130d168818e62e1d4dea7` — fix(host-core): fold producer Task snapshots in scoped splices and unify empty-text projection (PGP-signed, signature good) |
| Production tree | `57b540e783a6b4563834e2ea44de0ce113b0cabf` |
| Base | `1ba2a8e16` — docs(performance): record exact candidate source for delete-cost evidence |
| Branch | `jorkey/fix/session-delete-snapshots` (worktree `pi-desktop-delete-snapshots`); local only, not merged or pushed |
| Prior candidate | `1bc7ad2c8` (tree `5760c652497bfe1a35341517d6653fa7fe9a86a3`) — retained-pack splice + suffix-only revision reseat. Host-identical to its docs-only child `1ba2a8e16`: `git diff 1bc7ad2c8 1ba2a8e16 -- crates/` is empty. |
| True baseline | `b73379116b484f3a60904c6cd5ee6c37b13aca47` (tree `aa320904da9a91dcb57cbc17fac54a12f030a323`), binary sha256 `a3692d2fc6043a985d2fd725e6926bd69c9d4de07b3de5e093caf36a9b680d5a` |
| Final host binary | `target/release/pi-desktop-host-core`, sha256 `5bd71d419e582cd489198c21ccf789bcb6e9364c665a9463efeea05883321edc` |

This evidence document is added by a separate docs-only commit on
top of `0eeed0ea9`; it is not part of the production tree above. The
harness reports' embedded `source` blocks record head `0eeed0ea9…`,
tree `57b540e…`, and the binary sha256 above — that is the exact
production source and binary that executed. Production host code
remains at `0eeed0ea9`.

## What changed in the production source

1. **Producer-shaped snapshot fold (splice proof).** Scoped
   turn/after splices no longer blanket-fall-back on a nonempty Task
   snapshot sidecar. `prepare_splice_discard` folds a retained
   *inline* Task launch only when `snapshots::overlay` and
   `snapshots::plan_rewrite` agree on the folded row, the row is not
   packed (`child_ref`), and `snapshot_fold_safe` proves the overlay
   is producer-shaped (only the changed tool-call block's
   `result`/`text` differ; `accept` may gain those keys, including
   `"text": null`). Decided sidecar entries are pruned after the
   swap via the proof's retain set; entries for discarded launches
   are retained for revision resurrection. Everything else — packed
   retained changed Task rows, drifted/non-producer overlays,
   plan↔overlay divergence, revision scope with a nonempty
   sidecar, dropped revision roots, `child_ref` rows in the discard
   range — falls back to the existing full rewrite.
2. **Empty-text projection unification.** `child_pack::index_text`
   now returns `Some("")` for an explicit empty text block (the
   value the UI writers store) and `None` only when no text block
   exists. Previously the rebuild projection stored `NULL` for
   explicit-empty rows, so strict survivor verification mismatched
   every imported empty carrier and forced a full repack (the
   no-sidecar tiny-G failure). Strictness is preserved: a legacy
   `NULL` over an explicit-empty row still mismatches, falls back,
   and is repaired to `Some("")` by the reseat; arbitrary `NULL`
   and `""` are never treated as equal.
3. **Light-guard deferral.** The locked light discard guard's raw
   (un-overlaid) `sessionMessage` refusal is deferred to the full
   overlaid authorization when a sidecar exists, because a
   non-producer overlay may replace that metadata. The full guard
   re-runs over effective rows and refuses identically when the
   overlay keeps the refusal ground — no check is weakened. The
   off-lock prepared/full paths already authorize overlaid rows
   (a non-fold-safe discarded overlay declines the proof and takes
   the scoped-full path).

## Host checks actually run (final source)

```text
cargo fmt --check                                            PASS
cargo clippy -p host-core --locked --all-targets             PASS (0 warnings)
cargo test -p host-core --locked -- --test-threads=2         PASS: 1502 passed, 0 failed, 10 ignored (415.92s final rerun)
```

Targeted suites within that execution (all PASS): new
`scoped_turn_delete_*` regressions (8), `splice` (4),
`child_storage` (25), `session_mutate` (11), `snapshot` (83 passed,
2 ignored in its focused run), `index_text_distinguishes`,
`rebuild_index_text_converges`, `legacy_null_over_explicit_empty`.
One full-suite failure occurred before the final rerun:
`off_lock_scoped_full_cancellation_leaves_no_temp_and_no_mutation`
— its sidecar fixture became splice-eligible under fix 1, so it no
longer reached the scoped-full gate it synchronizes on. The test
fixture was retargeted with an appended drifted (non-producer)
snapshot line, keeping its assertions identical; the test, the
`session_mutate` suite, and the full suite then passed as recorded
above.

Release build provenance (cached rerun, binary unchanged):

```text
CARGO_INCREMENTAL=0 cargo build --release -p host-core --locked
HEAD=0eeed0ea9a240283c18130d168818e62e1d4dea7  TREE=57b540e783a6b4563834e2ea44de0ce113b0cabf
status: clean (before and after)
binary sha256 before = after = 5bd71d419e582cd489198c21ccf789bcb6e9364c665a9463efeea05883321edc
log: <session scratch>/g-tiny-after/release-rebuild.log
     sha256 9f8f2331c8ec59c6b5416eb07c34832221a0713ebea824d41afa8d4e2c58762b
```

## Host E2E evidence

The focused host E2E for this change is the pair below. Neither
starts Electron, a provider, or the user's profile. **UI: NOT RUN**
for this fix — the rendered heavy-child delete journey is pending
the external combined test on the final build.

### Tiny-G host repro (no-sidecar empty carrier)

Scratch repro (fixture rows unchanged from the diagnostic original;
only provenance output was added), run against the release binary
above with harness imports from the sibling worktree:

```text
argv:      node <session scratch>/g-tiny-after/repro.mjs
binary:    sha256 5bd71d419e582cd489198c21ccf789bcb6e9364c665a9463efeea05883321edc
result:    DELETE ok (deletedIds del-g-u-mid, del-g-a-mid), 14 ms;
           children.gen0.pack retained — identical inode/size/mtime
           before and after (GEN0_RETAINED=true, exit 0)
baseline:  same repro at the pre-fix binary created children.gen1.pack
           (full repack) with the empty carrier as the sole mismatch
log:       <session scratch>/g-tiny-after/tiny-repro-rerun.log
           sha256 1fb21345d602bb89e4d5c737442b590bcf7fb78e112de77af183c7085e22c6ba
repro:     <session scratch>/g-tiny-after/repro.mjs
           sha256 600d93ca70b95699efbe788187fb45ec2490374321be8345703f7a597ab1d692
```

### Delete-cost harness (full preset, 15 compactions)

Commands as executed (exact argv recoverable from the execution
record; each report's `config` block corroborates preset, cases,
reps, compactions, and host binary, and no `--baseline` was passed,
so the reports' baseline is null — the table below is a historical
comparison across documents, not a paired harness run):

```text
node scripts/e2e-session-delete-cost.mjs --preset=full \
  --cases=unchanged-turn-compactions15,unchanged-tail-compactions15 \
  --host-bin=target/release/pi-desktop-host-core \
  --out=<session scratch>/g-tiny-after/cost-report.json

node scripts/e2e-session-delete-cost.mjs --preset=full \
  --cases=unchanged-turn,unchanged-tail,affected-turn,unchanged-revision \
  --host-bin=target/release/pi-desktop-host-core \
  --out=<session scratch>/g-tiny-after/cost-report-rest.json

node --test scripts/e2e/session-delete-cost-model.test.mjs   PASS (12/12)
```

Both reports record `source.head=0eeed0ea9…`,
`source.tree=57b540e…`, the binary sha256 above, environment
darwin/arm64/node v24.12.0, and the genuine in-fixture Task snapshot
sidecar (1,301 B before delete). Report file hashes:

```text
cost-report.json      sha256 83536ebdc1267936718207a61746b4f67c4990b44de7464162ad0af98d88e03b
cost-report-rest.json sha256 12e1a1748c20d5d8efb59bc6ccd7e4cb820f1b2c23b7eb65c1b37bdbcd054232
```

All six cases verdict `pass` (presented transcript, restart
stability, pack-hash stability), 1 rep each. Written bytes are the
harness's on-disk diff; host read bytes remain null (no counters).

| Case | b73379116 baseline | 1bc7ad2c8 candidate (= 1ba2a8e16 host) | 0eeed0ea9 final |
| --- | --- | --- | --- |
| unchanged-turn | 399,196,574 B, full repack | 399,196,574 B, `full-repack-fallback` | **3,643,886 B, `unchanged-child-set-retained`** (op 3,292.5 ms) |
| unchanged-tail | 399,196,584 B, full repack | 399,196,584 B, `full-repack-fallback` | **3,643,896 B, `unchanged-child-set-retained`** (op 2,375.0 ms) |
| unchanged-turn-compactions15 | 399,200,541 B, full repack | 399,200,541 B, `full-repack-fallback` | **3,647,853 B, `unchanged-child-set-retained`** (op 545.1 ms) |
| unchanged-tail-compactions15 | 399,200,551 B, full repack | 399,200,551 B, `full-repack-fallback` | **3,647,863 B, `unchanged-child-set-retained`** (op 532.8 ms) |
| unchanged-revision | 399,197,164 B, full repack | 399,197,164 B, `full-repack-fallback` | 399,197,164 B, `full-repack-fallback` (unchanged by design) |
| affected-turn | 1,987 B, affected-reclaim | 1,987 B, `affected-reclaim` | 1,987 B, `affected-reclaim` (unchanged) |

Note the correction this table makes explicit: 399,196,574 B is the
unchanged-turn historical figure; 399,200,541 B belongs to
unchanged-turn-compactions15.

Reading: with a genuine nonempty Task sidecar, the two plain
unchanged cases and both 15-compaction cases now retain the
395,552,688 B pack generation untouched (0 B pack created/deleted)
instead of repacking it. Revision scope keeps its deliberate
full-repack fallback. Affected-turn physical reclaim is preserved
byte-for-byte.

## Recording block (E2E evidence format)

```text
Tested source:  0eeed0ea9 (tree 57b540e783a6b4563834e2ea44de0ce113b0cabf),
                binary sha256 5bd71d419e582cd489198c21ccf789bcb6e9364c665a9463efeea05883321edc
Base:           1ba2a8e16 (host-identical to candidate 1bc7ad2c8)
E2E suites:     host-only delete-cost harness (full preset, 6 cases x 1 rep,
                incl. both 15-compaction cases) + tiny-G host repro;
                node --test scripts/e2e/session-delete-cost-model.test.mjs
Result:         PASS all cases; 4 unchanged cases changed classification
                full-repack-fallback -> unchanged-child-set-retained;
                revision and affected-turn classifications unchanged
Environment:    isolated synthetic temp data dirs per case; no Electron,
                no provider, no user profile
UI path:        NOT RUN for this fix — pending external combined test
                on the final build
```

## Appendix: paired affected-turn A/B (previous candidate vs final)

Paired host-only rerun on the `affected-turn` case only (full
preset, 6,000 bulk child rows / 65,536 B each, 15 compactions
configured in the retained reports), n=3 per arm in `ABBA+BA`
order (`A B B A B A`, runs 1-6). This is a paired comparison
against the **previous candidate, not the `b73379116` baseline**
above; historical results in this document are unchanged.

Provenance (from each report's `source` block; all six record
integration head `da88348f8d1bf21f7660eedcfeee9986ba9e73f6`,
tree `6fa4e23055656cfdc1d4db958a10ea34da420d2a`, darwin/arm64,
node v24.12.0, isolated synthetic data dir per run):

| Arm | Host binary sha256 | Runs (op ms) | Runs (menu ms) |
| --- | --- | --- | --- |
| A (previous candidate) | `8a1699faa59696973e5808ee21f1e08bfc517d281e40a5180a84882fa6d91258` | 5801.572, 5037.623, 4996.306 | 610.854, 458.181, 454.473 |
| B (final, this document) | `5bd71d419e582cd489198c21ccf789bcb6e9364c665a9463efeea05883321edc` | 5117.294, 5365.760, 5098.203 | 471.526, 453.838, 460.819 |

| Median (n=3) | A | B |
| --- | --- | --- |
| Delete op | 5037.623 ms | 5117.294 ms |
| Menu options | 458.181 ms | 460.819 ms |

All 6 cases: verdict `pass`, classification `affected-reclaim`,
395,552,688 B pack physically deleted (0 B pack created),
1,987 B written, restart `idsStable`/`packHashesStable` true.
Snapshot data is isolated/unchanged in every run: the 1,301 B
`.snapshots.jsonl` sidecar is byte-unchanged before and after;
fixture verification per run records 6,016 messages,
399,198,592 B persisted (395,552,688 B child pack). Load was
not idle (n=3 each). The earlier single-pair 9.5s -> 17.1s
observation did not reproduce in this paired series.

Reading: no stable improvement is claimed from this pair of
medians; the A and B distributions overlap (B op is ~80 ms
slower at the median, within run-to-run spread). The final
binary's value remains the physical reclaim behavior above,
identical in both arms for `affected-turn`. Host read bytes
remain null (no counters at this source).
