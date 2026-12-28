# Session independence / packed child facts: performance evidence

Status: scoped host-RPC measurements for the base-to-candidate comparison
below. The numbers in this report are measurements from the stated runs, not
promises, budgets, or whole-UI latency claims. No end-to-end (E2E) success is
asserted here; E2E scenarios are a separate check.

## Versions and environment

| Item | Value |
| --- | --- |
| Base commit | `9520ccd06` — refactor(sessions): separate delegated histories and load child payloads on demand |
| Candidate commit | `3a03a7588` (measured; reachable equivalent `f8edc6253`, identical Git tree `3519886f87641a107829e1fa7423d55194c77776`) — docs(e2e): define packed child facts scenarios with hint-bind verification |
| Base host-core binary (SHA-256) | `0e59789bcb587f51626c9d74d00ecddacf7b154c456661b3a4045564dd99ec97` |
| Candidate host-core binary (SHA-256) | `d7ff511b0f64cae1f20a9d4fd91a10000997c9145150ab3728ec228026053a27` |
| Platform | macOS 15.7.3 (24G419), Darwin 24.6.0 arm64, Apple M1, 8 logical CPUs |
| Load during the ABBA run | 1-minute load average 11.35–12.10 on 8 CPUs |

Both binaries were release builds of `pi-desktop-host-core`. The machine was
loaded well above its CPU count during the ABBA run, so absolute millisecond
values below are local to that run. Percentages are descriptive of these runs
only.

## What was measured — and what was not

The probes drive a headless host-core over its JSON-RPC interface only
(`session.get`, `session.getSummary`, `session.getCompactionSource`,
`session.import`, `session.appendMessage`). There is no Electron main, no
renderer, no paint, and no provider in the loop. Nothing here is a claim
about user-visible UI latency.

Two kinds of evidence are kept separate throughout:

- **Custom scratch probes** (Python, driven over the real host RPC, synthetic
  fixtures seeded through `session.import`/`session.appendMessage`). These
  produced the numbers in §§1–5. Sample sizes are stated per probe.
- **Committed, runnable checks in this repository** (§6). These are not the
  source of §§1–5 numbers.

## 1. ABBA: first `projectChildFacts` read on the huge fixture

Protocol (custom probe): for each leg, copy the identical huge fixture fresh,
clear on-disk layout caches, start a fresh host, complete the handshake, then
issue `session.get` immediately as the first call, followed by 3 warm calls on
the same host. Leg order is ABBA (`old, new, new, old`), so each label has
2 legs. Fixture: session `paired-huge-n1` (synthetic), pack file
377,557,831 B, owner file 109,353 B, `pi.sqlite` 273,055,744 B, 180 packed
child rows behind one retained `Task` call. Request: `historyScope: {kind:
"main"}`, `messageLimit: 100`, `contentLimit: 65536`, `projectChildFacts:
true`. Every leg returned the same 6 rows and the same canonical digest
(2,146 canonical bytes; 2,184–2,185 response bytes).

| Label | First call per leg (ms) | First median (ms) | Warm median per leg (ms) | Warm median-of-medians (ms) |
| --- | --- | --- | --- | --- |
| Base (`9520ccd06`) | 1121.37, 760.30 | 940.83 | 784.42, 739.04 | 761.73 |
| Candidate (`3a03a7588`; reachable equivalent `f8edc6253`) | 435.70, 491.17 | 463.44 | 554.43, 454.87 | 504.65 |

Observed differences in this run: first call −477.39 ms (−50.7%), warm
median-of-medians −257.08 ms (−33.7%). With 2 legs per label these are small
samples under heavy machine load; treat them as directional evidence for this
fixture shape, not as expected savings elsewhere.

## 2. Cross-session: a different session's summary during compaction-source work

Protocol (custom probe): one data dir holds two genuinely different sessions:
A (`paired-bigmain-n1`, owner file 10,491,636 B) and B (`paired-small-b1`,
owner file 398 B; both share one `pi.sqlite` of 22,405,120 B). Per leg, on a
fresh copy of that same dir: warm sequentially with A `getCompactionSource`
and B `getSummary`, then 3 repetitions of "submit A compaction-source, submit
B summary 10 ms later, wait for both", recording completion order and
per-call time. ABBA order, 2 legs per label, 3 repetitions per leg
(6 measured pairs per label). B's summary completed before A's compaction
response in all 6 repetitions for both labels; what changed is how long B
took inside that window.

| Label | B summary per-leg median (ms) | B median-of-medians (ms) | A compaction-source median-of-medians (ms, context) |
| --- | --- | --- | --- |
| Base | 21.99, 18.46 | 20.23 | 73.19 |
| Candidate | 0.73, 0.83 | 0.78 | 59.05 |

Observed difference in this run: B summary 20.23 → 0.78 ms (−19.45 ms,
−96.1%). Digests for both A and B were stable within each leg and identical
across base and candidate (B response 405 B; A response 10,492,668 B).

The lock-capture boundary remains in the candidate: a compaction-source read
still performs its coherent capture (existence check plus the frozen rows,
checkpoint chain, and boundary) under the host state lock, and only the
post-capture proof/projection/serialization work runs outside it (see
`compaction_source_capture`/`compaction_source_finish` in
`crates/host-core/src/sessions.rs`). The B result above is measured under
that retained boundary; it is not evidence that capture locking was removed.

## 3. Compatibility: each binary serving the other's data

Protocol (custom probe): five synthetic cases (`small`, `med`, `many`,
`big`, `huge`; 3 warm repeats per variant). Two directions were checked with
canonical digests (SHA-256 over the sort-keys JSON of the RPC `result`):

- Candidate binary serving base-seeded templates: digests matched the stored
  base digests for every case and every variant (`legacy`, `payloads`,
  `facts`, `both`).
- Base and candidate binaries serving identical candidate-seeded copies:
  canonical digests were equal (`old_eq_new`) for every case and variant.

The only new serialized keys on candidate-written `child_ref` lines were the
additive `childFactsHint` fields. This is a digest-equality result for these
fixtures, not a proof for arbitrary corpora.

## 4. Inline (first-use) migration cost, `big` case

Protocol (custom probe): start from the legacy (schema-v1, unpacked) form of
the `big` fixture (owner file 52,551,592 B, 400 child rows inline), then time
the first resolving read, which performs the inline migration to packed
schema-v2 form, plus one follow-up read. Three pairs; each pair ran base then
candidate on its own fresh legacy copy.

| Label | Migrating read per pair (ms) | Median (ms) | Follow-up read median (ms) |
| --- | --- | --- | --- |
| Base | 460.45, 533.39, 501.89 | 501.89 | 278.66 |
| Candidate | 504.40, 551.36, 548.34 | 548.34 | 287.83 |

Observed cost in this run: +46.45 ms (+9.3%) on the one-time migrating read.
All pairs produced digests equal to each other and to the base baseline, and
all migrations completed (`migrated_ok`).

On-disk result of the candidate migration vs the base packed template for the
same fixture: owner file 239,590 B vs 173,302 B (+66,288 B of ref-line growth;
400 hints totalling 67,088 recorded hint bytes) and pack file 52,585,181 B vs
52,549,981 B (+35,200 B), i.e. +101,488 B total (+0.19% of the 52,723,283 B
combined packed size). The base migration wrote no hints.

## 5. Genuinely unhinted old v2 reads, and warmed appends (caveats)

Protocol (custom probe): the `big` and `huge` templates here are the genuine
old-format v2 fixtures — verified on disk before the run to contain zero
`childFactsHint` occurrences — unlike the candidate-seeded huge fixture in
§1. Same ABBA fresh-copy/fresh-host shape as §1 (2 legs per label, layout
caches cleared, first call plus 3 warm calls), at 1-minute load averages of
roughly 10–12 on 8 CPUs. Template facts digests matched the stored base
digests and were equal across base and candidate for both cases.

| Case | Label | First (ms, per leg) | First median (ms) | Warm median-of-medians (ms) |
| --- | --- | --- | --- | --- |
| big | Base | 256.72, 188.44 | 222.58 | 204.97 |
| big | Candidate | 404.08, 207.47 | 305.77 | 205.50 |
| huge | Base | 1091.33, 734.57 | 912.95 | 795.98 |
| huge | Candidate | 709.97, 784.16 | 747.07 | 634.08 |

The direction is inconsistent between the two cases (candidate slower on
`big` first calls, essentially equal warm; candidate faster on `huge`), with
only 2 legs per label under load. **No stable change is claimed for unhinted
reads.** What this probe does prove is the no-read-time-rewrite property: in
every leg the owner file SHA-256 was identical before and after the reads,
the pack file bytes and mtime were unchanged, and the on-disk hint count
remained 0 after reading. A candidate read of an unhinted v2 corpus does not
backfill hints; rows keep materializing through the legacy path until
rewritten by a writer path. (This is the measured form of the limitation
stated below.)

Warmed appends (same probe, separate legs): each leg appends 5 warmup rows
(excluded from timing), then three segments of identical prepared inputs —
mixed (32 pairs = 64 messages, 8,493,653 B input), small-only (64 messages,
17,984 B), large-only (32 × 256 KiB tool rows, 8,398,592 B) — timed as
segment wall totals over sequential `session.appendMessage` calls, ABBA
order, 2 legs per label.

| Segment | Messages (n) | Base total median (ms) | Candidate total median (ms) |
| --- | --- | --- | --- |
| mixed | 64 | 700.76 | 752.38 |
| small-only | 64 | 615.90 | 597.74 |
| large-only | 32 | 421.20 | 384.26 |

Directions again differ by segment, per-call medians sat around 9–10 ms for
both labels in every segment, and the runs were taken under load. These are
noisy segment totals from 2 legs per label: **no append-parity claim is made**
in either direction (neither "append is unchanged" nor a regression or an
improvement).

Equality scope for the append legs, kept distinct: in a supplementary verify
on copies (3 identical tail rows appended untimed, then the bounded MAIN
facts read), the folded `childRunFacts` were equal across all checks — base
legs, candidate legs, and the base binary reading a candidate-seeded copy.
That equality is scoped to those folded facts. The whole-result canonical
digests were *not* all equal (they differed even between the two base legs,
with identical facts and response byte counts), the owner content modulo
stripped hints was not all equal across labels (base legs equalled each
other, candidate legs equalled each other, the two groups differed), and the
persisted pack was larger on candidate legs (16,945,873 B vs 16,931,441 B;
164 stamped hints vs 0). No byte-identical-raw-records claim is made for
append output.

## 6. Committed scaling checks (separate from the custom probes above)

The numbers in §§1–5 come from the custom scratch probes. For reproducible
scaling checks from this repository tree:

Wall-clock scaling over a real isolated host (fixed parent, growing delegated
child rows/body bytes), median of `--reps` (default 3) timed selections per
projection:

```bash
cargo build -p host-core --locked
PI_DESKTOP_HOST_BIN=<path-to-built-pi-desktop-host-core> \
  node scripts/e2e-heavy-session-main-compare.mjs
# optional: --child-rows=0,100,1000 --child-body-bytes=1024,65536 \
#           --reps=3 --message-limit=100 --out=<path>
```

Verified for this report: `node scripts/e2e-heavy-session-main-compare.mjs
--dry-run` exits 0 and prints the default scenario plan (baseline
100 rows × 1,024 B; rows axis 0/100/1,000; body-bytes axis 65,536 and
1,048,576 at 100 rows).

The full harness above was also actually run earlier for **both** binaries
(separate sequential runs, not ABBA: base binary generated
2026-12-27T02:29:10Z, candidate binary 2026-12-27T03:47:01Z; default
scenarios, 3 reps per projection, fixed parent of 40 main + 3 tail rows,
`messageLimit: 100`). Facts/plain duration medians (ms) and persisted bytes:

| Scenario | Base facts | Base plain | Base persisted (B) | Candidate facts | Candidate plain | Candidate persisted (B) |
| --- | --- | --- | --- | --- | --- | --- |
| baseline (100 × 1,024 B) | 3.01 | 4.39 | 178,664 | 2.88 | 4.38 | 204,019 |
| rows-0 | 1.51 | 1.39 | 8,243 | 0.75 | 0.86 | 8,243 |
| rows-1000 | 12.39 | 28.82 | 1,717,444 | 10.52 | 23.89 | 1,970,997 |
| bytes-65536 (100 rows) | 15.06 | 54.96 | 6,630,131 | 9.60 | 38.87 | 6,655,531 |

Because the two full runs were sequential (~78 minutes apart, machine load
not recorded for them), cross-binary differences here are *not* paired ABBA
evidence in the sense of §§1–2; the within-run facts-vs-plain comparison is
the like-for-like part. Persisted bytes were identical at rows-0 and higher
on the candidate for child-bearing scenarios, consistent with stamped hint
bytes. The §1–§5 custom-probe timings were not produced by this harness.

Frame/deserialization count scaling (counts, not wall clock) in the committed
host tests — 100, 1,000 and 10,000 packed children, asserting 0 pack-frame
deserializations and exactly N frame reads (verification reads) on first and
repeat eligible reads:

```bash
cargo test -p host-core --locked \
  sessions::history_scope_tests::child_facts_optimized_scaling_omits_all_without_deserializing \
  -- --exact
```

Verified for this report: 1 passed.

## Limitations and interpretation

- **Hints save deserialization, not IO.** On an eligible read the planner
  works from layout facts, then the projected reader still reads and verifies
  every omitted frame fail-closed (pack present and not a symlink, SHA-256
  against the ref, frame id against the ref id, and the frame's
  `childFactsHintBind` against the ref's hint and identity) before folding
  the hint's facts. A mismatch is a hard error with no materializing
  fallback. The hint is evidence, not authority
  (`crates/host-core/src/transcripts/child_pack.rs`,
  `crates/host-core/src/transcripts.rs`).
- **Unhinted v2 rows are not auto-backfilled by a read.** Refs without a hint
  simply materialize and fold through the legacy path on every read. Hints
  are stamped when frames are written through the pack writer (new appends,
  rewrites, repacks, and the first-use migration measured in §4); a plain
  eligible read does not rewrite refs to add them (measured directly in §5:
  owner hash and pack bytes/mtime unchanged, hint count still 0 after
  candidate reads), so an existing unhinted v2 corpus keeps paying full
  materialization until its rows are rewritten through those paths.
- **Eligibility is narrow.** The fast path applies only to the bounded
  latest-`main` `projectChildFacts` read of a page-local, non-nested exact
  `Task` parent with hinted, single-block-category, singly-occurring rows.
  Hintless, nested, aliased (`functions.Task`/`subagent`), multi-block,
  unsupported-shape, and duplicated-id rows are served full and folded by the
  legacy path, byte-identically.
- **Small samples, loaded machine.** ABBA legs: 2 per label (also 2 per
  label per case for the unhinted reads and per append leg); cross-session:
  6 pairs per label; migration: 3 pairs. Absolute times were taken at load
  average roughly 10–12 on 8 CPUs. Re-running on a quiet machine will give
  different absolute (and possibly different relative) numbers. The
  committed-harness runs in §6 were sequential across binaries, not
  interleaved, so they carry weaker cross-binary timing weight than the
  ABBA probes.
- **Scope.** Host RPC over synthetic fixtures only. No Electron, renderer,
  paint, provider, or whole-session-open latency is claimed, and no E2E suite
  result is asserted by this report.
