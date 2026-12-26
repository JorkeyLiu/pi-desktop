# Renderer retention: transcript-cache byte budget

Production performance acceptance and evidence page for the renderer
session-transcript cache: what it holds, how size is estimated, when
entries are evicted, and how the formal probe proves eviction and
durable recovery.

## 1. Owner, limits, and scope

Owner (`apps/desktop/src/stores/runtime/session-runtime.ts`):
`sessionTranscriptCache: Map<string, UiMessage[]>` (LRU-ordered),
mirrored key-for-key by `sessionTranscriptCacheBytes` with a running
estimated total. Every map mutation goes through one
remember/forget pair, so the total cannot drift from held entries.

| Limit | Value | Effect |
| --- | --- | --- |
| Entry count | 20 (normal cap) | Soft only when every remaining entry is safety-protected (§3). |
| Estimated bytes | 64 MiB (`64 * 1024 * 1024`) | A few heavy sessions cannot all stay resident merely because the count fits. |

One unified trim serves both pressures (§3). The accounting covers
**only** this map. Separate references are excluded — neither counted
nor freed by cache eviction: retained panes (a separate presentation
owner, capped at 3), reading views, and subagent history. Figures
are **estimates, not heap or RSS**.

## 2. Estimator and the snapshot scalar

Estimator: `apps/desktop/src/lib/session-transcript-cache-bytes.ts`
(pure, import-free pricing leaf). It is not JSON length and not RSS.
Exact scheme: string `32 + 2 × UTF-16 code units`; number/boolean/
bigint/function/symbol `16`; null/undefined `8`; array `64 + 16` per
element slot + elements; plain object `64` + per enumerable own key
(`32 + 2 × key code units` + value); ArrayBuffer/view `64 +
byteLength`; cycle edge `16`, and cyclic computations are not
memoized. Nested tool objects (`toolArgs`, `toolResult`,
attachments, usage) are priced recursively — a heavy tool payload
costs more than its key names or largest string alone. A sub-object
shared by several rows is counted per referring row (conservative
over-count). Results are memoized in a `WeakMap` by object identity
over immutable row/nested identities, so unchanged payloads are
never re-read.

The running scalar does not live in the estimator. The existing
snapshot registry in
`apps/desktop/src/lib/session-transcript-updates.ts` maintains
`estimatedTranscriptBytes` per generation:

- seeded in the existing `buildSnapshot` indexing loop (array base
  `transcriptArrayBaseBytes(length)` + per-row estimates);
- advanced by changed rows only on delta replacement, insert, and
  append registrations — like the projected-child counts beside it.

No prior arrays are retained for this: snapshots live in a
`WeakMap` keyed by array identity, each generation carries one
scalar, and abandoned lineages stay reachable only from their own
`WeakMap` entries.

The runtime reads that scalar O(1) on the registered path
(`peekSessionMessageSnapshot(messages)?.estimatedTranscriptBytes`);
only arrays with no registered snapshot pay the one-pass fallback
`estimateTranscriptBytes` (same total by construction: shared base
formula and per-row pricing).

## 3. Unified trim, protection, and repayment

Protected = discarding could lose state no durable read can simply
re-serve: active session, session being selected
(`selectingSessionId`), running session, or any session carrying
live provenance (`liveSessionTranscripts`, including pending
optimistic rows). Retained panes are not protection (they own their
transcript reference).

`trimSessionTranscriptCache` is one loop for **both** pressures
(estimated total > 64 MiB, or size > 20): evict the oldest
unprotected entry per round until both fit. It skips
protected entries for count and byte pressure alike; both caps are
soft only in the same case — every remaining entry is
safety-protected, in which case no row is discarded to hit the
number. Trimming never clears live provenance merely to evict;
provenance settles only through durable cover, after which a later
trim repays the pin.

The caps are therefore **not absolute resident bounds**. While every
remaining entry is safety-protected — including a backlog of
live-provenance entries no durable page has covered yet — the cache
can stay beyond 64 MiB and beyond twenty entries until that
protection settles. Trimming never discards protected state merely
to hit either number, and no session that cannot be proven durable
is cleared here.

One narrow exception rolls back a pin the cache itself just added.
A background optimistic insert that found its session neither live
nor being selected, and appended exactly one row, records a claim
keyed by that exact row object (a `WeakMap`, bounded by the row's
lifetime): the session's live-provenance revision right after its
own add, the exact cached array the insert produced, and the
retained-array reference at insert time. Every
`liveSessionTranscripts` add/delete/clear — including a same-session
membership no-op — advances that session's revision stamp from one
monotonic clock. When the send/steer fails and the row is retracted,
the self-added pin is released only if all of the following still
hold: the exact object is still in the cached array, the revision
is unchanged (no intervening provenance writer, even a no-op add),
the cached array is still the insert's exact array (no cache writer,
including persisted-object replacement), and no selecting or
retained-array transition intervened. This also covers the ordinary
catch order: the caller retracts before clearing `running`, so the
pin is released while the still-running entry itself remains
protected against the trim at that moment, and is repaid by the
trim on a later publication once the run settles.

Every other case keeps the pin for the ordinary durable-cover
settlement: a preexisting live pin, an unknown or absent claim,
concurrent real writers, multiple pending optimistic rows on one
session, or any selection/retained transition. Historical live
provenance is not settled by a bounded durable page alone; the
existing selection settlement condition (not running, and the
durable page covering the live rows) is unchanged and is not
relaxed by this rollback.

Repayment on settlement, even with unchanged transcript identity:
every store publication reconsiders the trim
(`syncTranscriptProjection`), and the selection path clears live
provenance and trims at the same moment a durable page covers the
live rows. Terminal settlement alone does not drop live provenance.

## 4. Paired history and recovery

Eviction is paired: removing a transcript entry also removes its
paired history window from `sessionHistoryCache`, so a stale window
never describes an uncached array (explicit session deletion also
settles byte accounting and live provenance exactly).

Recovery goes through the existing durable bounded read and the
same cache funnel — no second transcript source — restoring exact
rows including structured tool values. The window cursor is
recovered in this order (`commitSelection` default in
`session-slice.ts`): runtime paired history → the retained pane's
own store cursor `get().sessionHistory[id]` → only then the
synthetic `{messageStart: 0, hasMoreBefore: false}` window. A
byte-evicted mirror therefore cannot invent a complete window for a
partial page; the previous partial cursor is preserved. This chain
(failed regression first, then passing) covers the
retained-preview and empty-window recovery commits as well as the
final commit, whose window comes from the durable detail response.

## 5. Semantics preserved

No persistent, protocol, or user-visible behavior change: content,
ordering, scope, and rendering are untouched; only renderer-cache
residency changes. Diagnostics remain content-free scalars; cached
arrays never leave the runtime.

## 6. Evidence

Fast suites (no Electron):

```bash
node --test apps/desktop/test/session-transcript-cache-bytes.test.mjs \
            apps/desktop/test/renderer-working-set-diagnostics.test.mjs \
            scripts/e2e/renderer-retention.test.mjs
```

Recorded targeted results at final inspection: byte suite (12
tests), script suite (26 tests), and diagnostic suite pass;
117 targeted tests pass across bootstrap, diagnostics, updates,
runtime, frame, panes, and reading suites; 64 + 81 adjacent tests
pass; 20 dock compatibility tests pass; TypeScript check exits 0;
scoped diff check exits 0. These are **targeted** results only —
not a claim that the full JS suite or formal E2E passed.

Optimistic-rollback regression pass (same tree, scoped unit
regression only — no formal E2E claim): the byte suite now carries
23 tests including self-pin release, 30 background failed-send
cycles staying within the count cap, and the conservative-retain
cases above; all 23 pass. Nine adjacent suites (switch
performance, composer send state, tool-call preparation, message
revision, stream frame commit, runtime updates, visible-history
bootstrap, transcript updates, working-set diagnostics) pass with
91 tests; the desktop TypeScript check exits 0 and Biome lint is
clean. The regression was confirmed red against the pre-fix tree
(the three pin-release tests failed) before the fix turned it
green.

Formal probe (real isolated AppShell, synthetic data only):

```bash
node scripts/e2e-renderer-retention.mjs                       # default, incl. large journey
node scripts/e2e-renderer-retention.mjs --large-sessions 10   # other valid sizes (2..19)
node scripts/e2e-renderer-retention.mjs --skip-large          # original sweep only
```

Default: unchanged 24-session sweep (12 rows each) plus the large
journey — 8 heavy sessions × 89 rows (84 tool + 5 framing) × 61,440
chars of structured tool-result text: 82,575,360 UTF-16 string
bytes (≈80 MiB class), exceeding the 64 MiB soft cap by more than
one whole heavy session, so byte eviction must drop at least one
whole heavy entry while the heavy count (8) itself is below the
20-entry normal cap. `--skip-large` runs only the original sweep;
a non-skipped undersized/oversized plan fails CLI validation.

Exact residency is proven with the requested-session seam:
`getRendererWorkingSet(sessionId)` returns only scalars — boolean
`requestedSessionIncludes` and number-or-null
`requestedSessionEstimatedBytes`, **no session IDs in the result**.
(`includesActiveSession` refers to the active session and is never
candidate evidence.) The script asserts the first heavy session
exactly: pre-revisit `false`/`null`, post-revisit `true`/
non-negative integer (fail-closed: a missing seam proves neither).

Only after that revisit — with the last tool row rendered in the
visible pane — does the probe run the bounded digest: a host read
at the switch parameters returning per-row length + SHA-256 +
marker-presence scalars. Limitation: this proves durable-payload
fidelity of the bounded host response; it does not inspect the
renderer's cached array directly (no such diagnostic exists).
Captures remain estimates/serialized sizes, not real RSS; heap
samples are directional only.

## 7. Baseline and result record

```text
Tested source:  2bc17c5d9 + uncommitted working-tree diff (final tree)
Base:           2bc17c5d9
Fast suites:    PASS (command in §6, re-run at final inspection)
Targeted:       PASS as recorded in §6 (targeted scope only)
Formal E2E:     NOT RUN — parent-owned; no pass is claimed here.
                Run §6 against the built tree that ships this cache
                and record result/source/environment before citing
                production-level byte-eviction proof.
```

## Source anchors

| Fact | Anchor |
| --- | --- |
| Estimator scheme + 64 MiB | `apps/desktop/src/lib/session-transcript-cache-bytes.ts:12-47` |
| Snapshot scalar seed/advance | `session-transcript-updates.ts:48-55,112,276-305,408-437,527-566,595-618` |
| Runtime O(1) read + fallback | `session-runtime.ts:344-362` |
| Unified protected trim | `session-runtime.ts:383-420,461-464` |
| Live-provenance revision stamps | `session-runtime.ts:280-312` |
| Optimistic claim + self-pin rollback | `session-runtime.ts:313-325,602-644,646-686`; catch order `queue-slice.ts:229,556-563` |
| Repayment | `session-runtime.ts:570-585`; `session-slice.ts:933-941` |
| Paired-history recovery chain | `session-slice.ts:589-602` |
| Requested-session scalars | `capture-rig.ts:1267-1294` (getRendererWorkingSet) |
| Formal defaults/plan/assertions | `scripts/e2e-renderer-retention.mjs:104-143,417-501` |
| Bounded digest after revisit | `scripts/e2e-renderer-retention.mjs:756-801,1012-1021` |
