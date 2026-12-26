# Snapshot sidecar format transition (Plan B) — proposal under review

Status: **proposal under review — not an ADR, not an accepted format contract, and
not authorization to change any format or code.** Verified against the
heavy-session worktree `jorkey/fix/heavy-session-20260927` at `2bc17c5d9` and the
`jorkey/integration` baseline at `113950dbf`. This document turns the
reader-first sequence sketched in
[snapshot-write-model.md](snapshot-write-model.md) (companion research note: V1
invariants, alternatives, and risks) into a reviewable transition design. It does
not repeat that note; it adds the phased enablement rules, the explicit
no-write conditions, the rollback-export boundary, and an executable acceptance
matrix. No gate in this document has been run; no measurement is claimed.

Product rules in force: the sidecar is derived state beside the transcript
(`docs/spec/03-runtime/04-data-storage.md` §4.7a area, lines 1224–1404;
[ADR 0335](../adr/0335-scoped-session-history-reads.md) lines 189–213). Anything
that changes the line shape incompatibly needs its own recorded decision before
implementation (`AGENTS.md` §§4, 10, 13). This proposal requests that decision;
it does not pre-empt it.

## 1. What Plan B is

Plan B is a *transition discipline*, independent of which candidate encoding
(decision D1, §8) is later picked:

1. **Phase 1 — compatibility reader first.** New readers resolve both the
   current whole-record schema-1 line and the candidate new shape. Writers in
   this phase still emit only whole-record schema-1 lines. A Phase-1 build is
   therefore safe to downgrade to, and an old build is safe to upgrade from:
   Phase 1 writes no byte the old build cannot read (pre-existing
   invalid-UTF-8 bytes in a file remain the old build's pre-existing
   whole-file String failure, §2 — Phase 1 neither creates nor cures them).
2. **Phase 2 — minimal writer, gated.** Only after the conditions in §4 are
   met *and recorded* may a writer emit the new shape, and then only within
   the minimal scope in §3. Under Plan B that scope is a *restriction imposed
   on whichever encoding D1 picks*, not a property of every candidate sketch:
   the companion note's delta-with-full-V1-settlement (Alt. 4) and split-kinds
   (Alt. 5) candidates keep settlement whole-record schema-1 by construction,
   while its args-reference (Alt. 2) and text-omission (Alt. 3) sketches state
   no progress-only restriction and could in principle elide on settlement
   lines too. Plan B's minimal writer nevertheless emits new-shape/elided
   lines only for progress updates; settlement is always whole-record
   schema-1 (§3). An encoding variant that elides settlement lines is outside
   this minimal scope and would need its own recorded decision.
3. **Phase 3 — rollback export (conditional downgrade safety).** Export
   materializes effective records back to whole-record schema-1 lines so a
   pre-compatibility build can open the file safely — *only if* every
   condition in §6 holds: export was actually run by a Phase-1+ build before
   the old build opens the file (new code cannot force an already-shipped
   old binary to ask for, wait for, or accept export — §2, §4.1), the
   exported file was verified against the exact old binary that will open
   it (or a harness proven equivalent in its String-level semantics, §6),
   and any invalid-UTF-8 bytes were isolated out of the downgraded file or
   caused export to fail (§6). If any condition does not hold, there is **no
   rollback guarantee**: the old build may fail to read/rewrite the file at
   all, preserve new-shape progress through its edit/rewrite, and resurrect
   it over an explicit edit when a new build reopens (§4, matrix A5). Export
   is a recorded downgrade prerequisite, not an optional cleanup and not an
   enforcement mechanism against the old binary.

Non-goals: choosing the encoding here; re-litigating byte savings (the
companion note's decision gates still apply unchanged); changing the main
transcript format, compaction records, or any IPC/RPC contract.

## 2. Evidence this design relies on (current production paths)

Only facts the transition rules depend on are listed; the full V1 model is in
the companion note. Anchors are to `2bc17c5d9` (`snapshots.rs` =
`crates/host-core/src/transcripts/snapshots.rs`).

- **The reader does not dispatch on `type`.** It deserializes
  `SnapshotLine` (`snapshots.rs:111`) and accepts own-session lines with
  `schema == SNAPSHOT_SCHEMA (1)` (`snapshots.rs:68`, `:637`). Serde ignores
  unknown fields, so a new-shape line that still parses as a `SnapshotLine`
  with `schema: 1` *would* be accepted as a whole-record overlay today. Any
  candidate encoding must be unparseable-as-V1 or carry a schema the old
  reader rejects — a delta must never masquerade as V1 (companion note,
  Risks). Phase 1 must add explicit discriminator handling; it cannot rely on
  the current parse succeeding/failing by accident.
- **Overlay is whole-record replacement onto a still-`running` base row**
  (`snapshots.rs:921`, assignment at `:940` `*record = snapshot.clone()`).
  Consequently every mixed-shape resolution rule in §5 is a reader-side
  reconstruction obligation, not a writer-side hope.
- **Acceptance is asymmetric.** `accept()` clones the existing record and
  overwrites only the tool_call block's `result` and `text`, inherits
  announce/context coordinates only when absent, keeps the stored
  handoff-checkpoint unless the incoming generation is strictly newer
  (`keep_stored`, `snapshots.rs:1304`, `:1338`, `:1348`, `:1368–1370`). The
  launch row's `args` are therefore the authority for every later line of the
  same `(callId, delegationId)` — the fact any args reference must reproduce
  (§7.1).
- **Explicit edits retire overlays through both `update_message` paths**
  (append fast path and whole-file rewrite path both end in
  `snapshots::forget`, `transcripts.rs:1501`, `:1528`, `:1600`;
  `forget` at `snapshots.rs:1292`). A mandatory `forget`/prune also removes
  an excluded *parseable unterminated tail*, so a later append cannot promote
  it back (`snapshots.rs:1148` ff., tests at
  `transcripts_snapshots_tests.rs:1622`).
- **Rewrites fold before they prune.** `plan_rewrite` compares each row
  against the original launch row: still-launch → fold the accepted overlay
  in; already-effective → nothing; neither → explicit edit, retire the entry;
  no launch row to judge → retain (`snapshots.rs:999`). Pruning runs only
  after the rewritten transcript is durable (`transcripts.rs:1404`, prune at
  `:1455`), and a prune failure there is warn-only because the transcript is
  already authoritative. `delete_tail_from` refuses a tail an overlay changes
  (`sessions.rs:5548`, check at `:5622`); session deletion discards the
  sidecar (`transcripts.rs:1927`); fork overlays the source's effective
  records and writes **no** sidecar for the child (`sessions.rs:3101`,
  `:3163` ff.).
- **Unknown-line handling is path-dependent; the builds are not equivalent.**
  Only *valid-UTF-8, non-empty* complete lines can be classified (accepted,
  foreign, newer-schema, malformed) at all. Current build: the byte-based
  reader skips invalid-UTF-8 lines as opaque bytes; the fold
  (`fold_superseded`, `snapshots.rs:842`) drops only reader-recorded ranges
  and copies every other byte verbatim — empty and invalid-UTF-8 lines
  included, never re-parsed; prune/rewrite (`rewrite_sidecar_locked`,
  `:1108`) copies valid-UTF-8 unaccepted lines and invalid-UTF-8 bytes
  verbatim (`:1216`) but *drops empty complete lines*. Old build
  (`113950dbf`): String semantics throughout — its reader uses
  `read_line(...)?` and its rewrite uses `fs::read_to_string`
  (`snapshots.rs:184` and `:355` there), so **one invalid-UTF-8 line fails
  the whole read/rewrite operation**; valid-UTF-8 unknown lines are
  preserved verbatim and empty lines are skipped (`snapshots.rs:349`
  there). Preservation by the current build therefore does **not** imply
  the old build can open the file. The old baseline also has **no
  `.snapshots.lock`** and no torn-tail fence: its `append_line` terminates a
  torn tail with a bare newline (`transcripts.rs:909`, `:922–928` here;
  same shared helper there).
- **All current-build sidecar writes are serialized** by the persistent
  `.snapshots.lock` (`snapshot_write_guard`, `snapshots.rs:729`); a mandatory
  write that cannot take it fails loudly. The old build takes no such lock,
  so the lock excludes only current-build writers from each other.
- **The torn-tail fence is classified for schema-1 only.** The reader records
  `torn_tail_accepted` only when the unterminated tail fully parses as this
  session's schema-1 line (`snapshots.rs:627–628`); the next append then
  writes ` #torn-tail-fenced` instead of promoting it (`:1433`, `:1462`).
  Every other tail gets plain termination. Phase 1 must extend this
  classification to any tail the *new* reader parses as its own session's
  new-shape line, or a Phase-2 writer can promote an unconfirmed tail into
  resolution — the exact failure the fence exists to prevent.
- **The fold drops only reader-recorded superseded ranges, for accepted
  schema-1 lines only** (`snapshots.rs:814`, `:842`; 8 MiB trigger at `:75`,
  32 MiB scan ceiling at `:82`; spec lines 1268–1275). A new-shape line whose range the reader never
  recorded is never fold-dropped; conversely a fold in a Phase-2 build must
  not drop new-shape lines by re-parsing guesses. Fold eligibility for the
  new shape is decision D5.
- **No existing mechanism constrains an old binary.** The local desktop/host
  `protocolVersion` is reported, not enforced as a refusal
  (`appGetVersion`, `apps/desktop/electron/main/ipc/app-ipc.ts:76–85`;
  `PROTOCOL_VERSION = 11`, `crates/host-core/src/state.rs:17`). Electron's
  single-instance lock is per-app/`userData`, not a data-directory format
  gate (ADR 0094). Nothing in host-core refuses to open a data directory
  written by another build. This is the load-bearing fact behind §4.

## 3. Minimal writer scope (Phase 2 ceiling)

The writer ceiling is behavioral, so it holds for every D1 encoding. It is
a Plan B scope restriction (§1.2), not a claim that every candidate sketch
already behaves this way:

- **Progress only.** New-shape lines may be emitted only for updates whose
  effective status is still `running`. The settling update and every update
  after a settlement decision is a whole-record schema-1 line, byte-for-byte
  the same emission `accept()` produces today (`snapshots.rs:1376`).
- **No new shape for a key with an unresolved dependency; source identity
  must match exactly.** If resolving a progress line requires a source (a
  referenced prior line, a launch-row value, an earlier progress line), the
  writer emits the new shape only when a line with *exactly the declared
  durable source identity* is present in the same file at append time —
  exact equality of the full identity the source line carries (session,
  `(callId, delegationId)` key, message identity, and any
  sequence/generation discriminator D1 adopts), never positional adjacency:
  "the previous line" is not an identity (companion note, Risks). No exact
  match, an ambiguous match, or a source not durably present → the writer
  emits whole-record schema-1 instead. Correspondingly, no cleanup path
  (fold, prune, rewrite, export materialization) may drop a line that a
  retained line depends on as its source: it must retain the source, or
  first materialize the dependent line to a full schema-1 record — prune
  must never break a reference/delta chain (§5, D1, D5).
- **No elision without byte-exact proof at write time** for `args` or `text`
  (§7). Semantic equality, parsed-value equality, and "can be regenerated"
  are all insufficient.
- **Same acceptance gate.** New-shape emission goes through the existing
  `accept()` checks (same id/call/delegation, base still `running`,
  checkpoint generation never backwards, settled-in-cache refusal under the
  lock at `snapshots.rs:1391` ff.). The new shape changes bytes per line,
  never which updates are accepted.
- **Same write discipline.** Append under `.snapshots.lock`, single
  `write_all` + `sync_data`, torn-tail fence extended per §2, fold only per
  D5. A writer that cannot take the lock fails loudly exactly as today.

## 4. When new writes must not be enabled (old-binary constraint)

New code cannot constrain an already-shipped old binary: it does not take
`.snapshots.lock`, does not fence torn tails, preserves unknown lines
verbatim through `forget`/prune (so new-shape progress survives an explicit
edit and resurrects when a new build reopens — companion note, Risks), and
its checkpoint monotonicity guards only its own writes. Therefore a
Phase-2 writer **must stay disabled** while any of these holds:

1. A pre-compatibility build can still open the data directory in the field
   (downgrade, side-by-side install, restored backup, second profile) **and**
   no verified rollback export (§6) has been run as the recorded prerequisite
   of that open. "Prerequisite" cannot mean enforced by the new build — the
   old build never asks, and cannot be forced to (§1.3). It can only mean: the enablement decision (D2) records that the
   residual downgrade window is accepted, with distribution evidence, or
   that a minimum-version floor outside this code (installer/updater) makes
   the window empty. Absent that record, writes stay off.
2. The exact old build that would downgrade has not passed matrix rows
   A5–A6 (§10) against the exact Phase-2 writer build. "An old build" in the
   abstract is not testable; the shipped binary is.
3. The Phase-1 reader build has not yet shipped. Enabling writes in the same
   release that introduces the reader collapses the phase that makes
   downgrade-to-reader safe, and leaves no field population of readers to
   reopen files a writer produces.
4. Rollback export (§6) is not implemented and verified. A writer without a
   tested exit is a one-way door; the export path *is* the safety boundary,
   not a follow-up.
5. Any file-level precondition is unmet at append time: torn-tail
   classification does not cover the new shape (§2), the fold could drop a
   new-shape source line (D5 unresolved), or the cache is past the 32 MiB
   tracking ceiling and the candidate encoding needs tracked ranges to be
   safe (oversized files then stay V1-only — a writer-side refusal, never a
   silent new-shape append).

If any condition becomes true again after enablement (e.g. a downgrade path
is reintroduced), the writer reverts to whole-record schema-1 emission
without a format change; already-written new-shape lines remain resolvable
by Phase-1+ readers and exportable by §6. Writer disablement must always be
safe; writer enablement is the gated direction.

## 5. Reader resolution contract for mixed files (Phase 1 behavioral spec)

Phase 1 changes resolution only; it emits nothing new. For any interleaving
of schema-1 and new-shape lines for one `(callId, delegationId)`:

- **Last accepted wins, per shape-aware acceptance.** A line counts only if
  it is a complete, valid-UTF-8, non-empty line naming this session, this
  key's message id/call/delegation, and — for the overlay step — the base
  row is still `running` (existing rule, `snapshots.rs:935`). A
  reference/delta progress line resolves **only** against a preceding line
  in the same file whose durable source identity is *exactly equal* to the
  identity the line declares (§3) and which itself resolves; "newest
  preceding state for the key" is not sufficient when the declared identity
  differs. An unresolvable new-shape line (missing/inexact source,
  malformed, foreign) is skipped like other unaccepted valid-UTF-8 lines,
  never partially applied and never guessed against a near match.
- **Settlement dominance is shape-independent.** A settled effective record
  is never reopened by later progress of either shape (existing rule,
  `snapshots.rs:1406` ff. under-lock refusal; test
  `a_settled_delegation_never_reopens`). A settlement line — whole-record
  schema-1, the only settlement shape a Plan B writer emits (§1.2, §3) —
  supersedes all earlier new-shape progress for the key regardless of order
  bookkeeping.
- **Checkpoint monotonicity crosses shapes.** The installed
  handoff-checkpoint generation never moves backwards across the whole
  resolved sequence (`keep_stored` semantics, `snapshots.rs:1338`): a
  new-shape line carrying an older generation than the resolved state does
  not regress it — the same graft-or-reject outcome the schema-1 path
  produces today, decided on the *effective* record.
- **Unknown-line preservation is path-dependent (valid-UTF-8 scope).** This
  bullet concerns *valid-UTF-8, non-empty* complete lines the build cannot
  interpret (foreign, newer-schema, malformed, fenced, unresolvable
  new-shape): skipped on read, copied byte-for-byte by fold and by prune
  (`snapshots.rs:842`, `:1108`). Empty complete lines are **not** preserved
  by prune (dropped, as today) but **are** copied verbatim by fold, which
  never re-parses. Invalid-UTF-8 bytes are never classified: skipped by the
  current reader, copied verbatim by current fold and prune (`:1216`), and
  a whole-operation failure under the old build's String paths (§2) — which
  is why export treats them separately (§6). No *current-build* cleanup
  path deletes a valid-UTF-8 line it cannot judge — with the sole existing
  exception of an excluded-key parseable tail under mandatory
  `forget`/prune, which Phase 1 extends to parseable new-shape tails of the
  excluded key only (decision D4 confirms).
- **Explicit-edit retirement covers both shapes.** `forget` and
  rewrite-prune drop *every* line for an excluded key that this build can
  attribute to the key — schema-1 today, new-shape after Phase 1 — so an
  explicit edit cannot be resurrected by either shape. Lines it cannot
  attribute are preserved (above), which is precisely why §4 forbids
  relying on an old build for this.
- **Cleanup must not break a source chain.** Before fold/prune drops any
  line, every retained line that declares it as source must be accounted
  for: retain the source, or materialize the dependent to a full schema-1
  record first (§3). Under the §5 safe default new-shape lines are never
  fold-dropped; if D5(b) later permits span-tracked fold-drop, the fold
  plan must exclude any range still referenced by a retained line, at any
  file size (including past the 32 MiB tracking ceiling, where tracking is
  released and D5(b) therefore cannot run).
- **Rewrite retention is unchanged.** A rewrite that drops the launch row
  retains the key's entries (both shapes) for a later restore
  (`snapshots.rs:999`; test `a_rewrite_that_drops_the_task_row_keeps_its_overlay_for_a_later_restore`).
  The fold-in decision still compares against the launch row byte-for-byte
  on identity and launch content; the new shape is resolved to its
  effective record *before* that comparison, never compared in encoded form.
- **Cache honesty.** The overlay cache remains derived state: eviction is a
  re-parse, never different content (spec lines 1291–1315). Superseded-range
  tracking, the 32 MiB ceiling, and fold-failure backoff keep their current
  meanings; whether new-shape ranges enter tracking is D5, and until D5
  ships the safe default is: new-shape lines are never fold-dropped and
  never counted as obsolete bytes.

## 6. Rollback export (Phase 3)

Rollback export converts one session's sidecar to a file containing only
whole-record schema-1 lines (plus verbatim *valid-UTF-8* unknown lines that
predate Plan B and were never attributable to a key; invalid-UTF-8 bytes are
handled by the isolation/failure rule below, never ridden along). Export
makes a downgrade safe **conditionally** — only when export actually ran
before the old build opens the file, verification (below) passed against the
exact old binary or a proven String-equivalent harness, and the
invalid-UTF-8 rule was satisfied. New code cannot force any of this on an
already-shipped old binary (§1.3, §4.1): an old build opened without export
may read-error, preserve and later resurrect new-shape progress, or regress
a checkpoint, and no export design changes that.

- **Materialize effective records, never transcode lines.** Each key's
  newest resolved effective record (both shapes resolved per §5) becomes one
  schema-1 line via the existing `tagged()`/`SnapshotLine` emission
  (`transcripts.rs:599`, `snapshots.rs:1376`). `args` and `text` in the
  exported line are the effective record's stored values (§7) — re-derived
  values are a failed export, not an approximation of one.
- **Same durability discipline.** Export runs under `.snapshots.lock`,
  writes a temp file, syncs, and swaps atomically; failure before the swap
  leaves the original file untouched. Unlike post-rewrite prune, export
  failure is a hard error that blocks downgrade — the warn-only exception
  (`transcripts.rs:1455`) does not apply, because here the sidecar *is* the
  thing being made safe.
- **Verify before declaring exportable — against the exact old binary.**
  After the swap, the exported file must be opened by the *exact* old binary
  that will downgrade in the field (H0, `113950dbf`) and require
  field-for-field equality of its effective records with the pre-export
  Phase-1+ effective records (including raw `text` bytes and `args`
  values), zero resolvable new-shape lines remaining for own-session keys,
  and checkpoint generation ≥ the pre-export maximum. A substitute harness
  is acceptable only if proven equivalent in the old build's String
  semantics: whole-file `read_to_string` failure on any invalid UTF-8
  (old `snapshots.rs:355`), reader `read_line(...)?` failure on invalid
  UTF-8 (old `:184`), `lines()`/`trim_end` handling, empty-line skipping,
  and verbatim retention of valid-UTF-8 unknown lines (old `:349`). Without
  that proof, "equivalent" means nothing and the exact binary is required.
  Mismatch = export failed; the pre-export file (retained until verification
  passes) is the fallback and downgrade stays blocked.
- **Unknown lines ride along only within their path semantics.**
  Valid-UTF-8, non-empty unknown lines (foreign/newer/malformed/fenced) are
  copied unchanged — the old String paths preserve them verbatim (§2).
  Empty lines follow prune semantics (dropped); export states this rather
  than claiming verbatim-for-everything. **Invalid-UTF-8 bytes must not ride
  along into the downgraded file**: the exact old binary fails whole-file
  String reads on them (§2), so an exported file containing them is not
  downgrade-safe however correct its schema-1 lines are. Export must either
  (a) *isolate* them — move the invalid byte ranges out of the downgraded
  sidecar into a separate quarantine artifact retained beside it (bytes
  preserved verbatim, never interpreted or presented as a delegation;
  rejoining them is an explicit Phase-1+ operation, never automatic), or
  (b) *fail loudly* with the original file untouched and downgrade blocked.
  Silently dropping invalid bytes is forbidden, as is silently keeping them
  in the downgraded file. (Invalid bytes were never resolvable delegation
  state — the current reader never accepts them — so isolation loses no
  accepted record; it preserves evidence without poisoning String reads.)
  An own-session new-shape line that cannot be resolved (§5) likewise makes
  export fail loudly rather than silently dropping delegation state —
  except lines for keys an explicit edit already retired, which export
  drops with the same predicate `forget` uses. Export materialization must
  also honor §5's chain rule: materializing a dependent line to schema-1
  is how its source becomes droppable; leaving a retained delta pointing
  at a dropped source is a failed export.
- **Scope is per session file.** Exporting one session says nothing about
  others; a downgrade of the whole data directory requires every session
  with new-shape lines exported and verified. Sessions never written by a
  Phase-2 writer need no export.

## 7. Exact restoration: `args` and raw `text`

### 7.1 `args`

Today the launch row is the args authority and `accept()` inherits it by
cloning the existing record (`snapshots.rs:1348`). Any reference/elision in
a candidate encoding must therefore resolve to the launch row's stored
`args` **value**, with these fallbacks to full emission (mirroring the
test-only what-if rules at `snapshot_bytes_perf_tests.rs:47–52`, which are
accounting, not a codec — no encoding is endorsed by citing them):

- changed `args`, missing `args`, or `null` `args` → full emission, and any
  reference source is reset;
- semantically-equal-but-not-byte-identical `args` → full emission (the
  stored form is the contract, not the parsed value);
- a literal user value equal to a reference marker → must round-trip as a
  literal (escaping is part of D1/D6; a marker without an escape rule is a
  rejected encoding);
- reconstruction must assert the resolved value equals the incoming value
  *as stored on the effective record the reader would have produced from
  the full line*; on any mismatch the writer emits full schema-1.

### 7.2 Raw `text`

`text` is verbatim producer bytes, not a derivable view of `result`:

- The JS producer sets `content: JSON.stringify(result)`
  (`packages/agent-runtime/src/delegation-message.ts:14`, `:64`) — insertion
  order. This build's Rust `serde_json` has no `preserve_order`, so its
  serialization is sorted-key and can differ byte-for-byte from the JS raw
  text (`snapshot_bytes_perf_tests.rs:17`).
- `accept()` takes `text` from the incoming record while separately
  rewriting `result`, including the `keep_stored` checkpoint graft
  (`snapshots.rs:1368–1369`), so stored `text` may intentionally diverge
  from the stored `result` it sits beside.
- Rule: `text` may be elided only when the writer proves, at write time,
  that the exact stored raw text bytes are reproduced by the named
  derivation from the exact stored `result` — comparing against the
  incoming raw text, not against a re-parsed/re-serialized value. JS-order
  text and graft-diverged text fall back to verbatim emission (zero saving
  is the correct outcome for those rows). Semantic equality is never
  enough. Rollback export (§6) applies the same rule from the other side:
  it copies the effective record's stored `text`; it never regenerates it.

## 8. Migration of existing files

- **Phase 1 migrates nothing.** Existing files — including oversized
  (>32 MiB) files, files with fenced lines, foreign lines, and torn tails —
  are read by the new reader with identical effective records. There is no
  rewrite-on-open, no backfill, and no new file per session.
- **Phase 2 appends to existing files** under the §3 ceiling and §4 gates.
  A file whose preconditions fail (torn-tail classification gap, tracking
  ceiling when D5 requires tracking, unresolvable source) simply keeps
  receiving schema-1 lines; mixed files are the normal case, not a
  transitional exception.
- **Forks, copies, imports, revision restores** keep today's semantics:
  fork materializes effective records into the child and writes no sidecar
  (`sessions.rs:3101`); a copied session's settled base rows win over stale
  entries (spec lines 1240–1244); a revision restore revives retained
  entries (§5). Plan B adds no copy path for the sidecar file itself, and
  any future such path must resolve effective records first — copying raw
  mixed-shape bytes under a new session id would strand every reference.

## 9. Decisions required before Phase 2 (minimal set)

Each decision needs a recorded outcome before the Phase-2 writer is built.
Recommendations are noted where current evidence points one way; none is
decided by this document.

- **D1 — Encoding family.** Options from the companion note: (a) split line
  kinds — progress as a new-shape type, settlement schema-1; (b) delta/patch
  progress with full schema-1 settlement; (c) args-reference within an
  otherwise whole-record line (with the elision scope — progress-only vs
  any line including settlement — itself part of this decision; Plan B's
  ceiling in §3 forces progress-only unless this decision explicitly goes
  beyond minimal scope, §1.2). Constraints from §2/§3/§5: whichever is
  chosen must be unparseable-as-V1 by the `113950dbf` reader (a schema it
  rejects or a shape it cannot deserialize into `SnapshotLine` with
  `schema: 1`), must carry an explicit durable source identity and resolve
  only on exact identity equality if it references anything (§3), must keep
  prune/fold from breaking a retained line's source chain (§5), and must
  define marker escaping. *This document takes no position beyond these
  constraints.*
- **D2 — Writer enablement trigger and downgrade floor.** What evidence
  satisfies §4.1 (distribution evidence that pre-compatibility builds can no
  longer open field data directories, or an updater/installer floor, or a
  recorded residual-risk acceptance)? Also: is enablement build-global or
  per-data-directory, and where is the switch inspected/recorded? *No
  mechanism exists today (§2, last bullet); inventing one is a product
  decision, not an implementation detail.*
- **D3 — Rollback-export trigger.** Export is necessarily an action in a
  Phase-1+ build *before* downgrade (an old build cannot request it).
  Options: (a) explicit operator command in the new build; (b) automatic
  export of progress-bearing keys at settlement-adjacent maintenance;
  (c) unnecessary-by-construction if D2's floor is enforced elsewhere —
  only credible with D2 evidence. The warn-only prune exception must not be
  reused here (§6).
- **D4 — Torn-tail fence extension.** Confirm: the reader classifies an
  unterminated tail as fence-worthy when it fully parses as this session's
  line *of either shape*, and mandatory `forget`/prune removes an
  excluded-key parseable tail of either shape (extending
  `snapshots.rs:627–628`, `:1148`). Evidence strongly favors yes; recorded
  confirmation still required because it changes recovery bytes.
- **D5 — Fold eligibility of new-shape lines.** Options: (a) never
  fold-drop new-shape lines and never count them as obsolete (safe default
  in §5); (b) reader-span-tracked fold-drop once Phase 1 records their
  ranges exactly as schema-1 ranges are recorded today. (b) without (a)'s
  transitional behavior would reintroduce dangling-source risk past the
  32 MiB ceiling, where tracking is released (spec lines 1268–1275).
- **D6 — `args`/`text` elision ownership.** Who proves byte-exactness (§7):
  the writer at append time against the incoming record (recommended — the
  incoming raw values exist only there), with the reader trusting the proof
  and falling back to skip-as-unknown on any mismatch. Also decides the
  marker-escape rule left open by D1.

## 10. Executable acceptance matrix

Harness: build three hosts — **H0** = old build (`113950dbf`, separate
worktree), **H1** = Phase-1 reader build (writer still V1-only), **H2** =
Phase-2 writer build. Drive only production paths (`accept` via
`append_message`, `update_message`, `write_transcript_with_compactions`,
`fork_session_through`, `delete_tail_from`, `remove_session_files`) over
real files in a temp data directory. Oracle for every row: effective records
obtained through the normal read paths, compared field-for-field against the
A1 baseline (including `args` value equality and raw `text` string
equality), plus byte-verbatim checks where stated. Existing tests named in
`crates/host-core/src/transcripts_snapshots_tests.rs` are the regression
floor and must pass unchanged on H1/H2 for every V1-only sequence; run via
`cargo test -p host-core --bin pi-desktop-host-core --locked -- <filter>`.

| # | Sequence (builds in order) | Expected | Fails if |
|---|---|---|---|
| A1 | V1 only on H1/H2: progress ×n → settlement → rewrite/fold → reopen | Identical to today's baseline; settled report survives prune (existing tests incl. `append_triggered_fold_converges…:666`) | Any field differs, or settlement lost on prune |
| A2 | File written by H0 incl. explicit edit/`forget` → read on H1 | H1 effective records == H0's, incl. edit winning over overlay | H1 applies/drops/resurrects any overlay differently |
| A3 | H2 progress (new shape) interleaved with schema-1 settlement → H1 and H2 read | Effective record == A1 baseline for same logical updates; settlement dominates earlier progress of both shapes | Any field differs; progress reopens settlement |
| A4 | Checkpoint generation rises on progress (new shape), then a late progress with older generation arrives (either shape) | Generation never regresses; `keep_stored` graft outcome matches schema-1-only run | Generation moves backwards, or `text`/`result` graft differs from baseline |
| A5 | H2 mixed file (**no export first**) → **H0** opens, edits Task row via `update_message` (both paths), rewrites/compacts → H1 reopens | *Documented hazard row — not a pass expectation* (same expectation as snapshot-write-model.md matrix row 4): H0's String rewrite preserves unknown new-shape lines, so resurrected progress overwriting the explicit edit and/or checkpoint regression on H1 reopen is the **expected** outcome; the row's pass condition is only that this hazard is demonstrated and recorded as D2 evidence blocking ungated enablement (§4.1). "Edit wins" is expected only in A6, after verified export | Row is treated as "edit must win" without export, or resurrected progress / checkpoint regression is observed after a verified export (A6) |
| A6 | H2 mixed file → rollback export (§6) → H0 read → H0 edit/rewrite → H1 reopen; variant with an invalid-UTF-8 line interleaved | Post-export H0 effective records == pre-export H1 records field-for-field (raw `text`, `args`, generation ≥ max); after H0 edit, edit wins, no resurrection on H1. Invalid-UTF-8 variant: export isolates the bytes to quarantine or fails loudly (§6) and H0 verification runs on the resulting downgraded file | Any field differs at exact-H0 verification; zero-resolvable-new-shape check fails; edit overwritten; invalid bytes copied into the downgraded file or silently dropped |
| A7 | Export failure injection (inaccessible temp/lock) | Export errors loudly, original file byte-identical, downgrade remains blocked; no warn-only swallow | Export reports success, or file partially swapped |
| A8 | Explicit edit retires a key whose newest line is new-shape (H2), via both `update_message` paths and via rewrite-prune | Overlay gone on H1/H2 reopen; `forget` failure surfaces as error, never silent success | Stale progress of either shape resurrects over the edit |
| A9 | Rewrite drops the Task row (truncation/revision switch), then restores it | Entry (both shapes) retained across the drop and folds in on restore (existing test `:532` shape) | Retained entry lost, or restored row shows launch-only content |
| A10 | `delete_tail_from` across an overlaid (new-shape) Task row; session delete of a mixed-shape session | Tail cut refused with the existing conflict; delete removes sidecar + cache, no lock-file residue/deletion | Cut proceeds under an overlay, or sidecar/lock residue survives |
| A11 | Fork a mixed-shape session at/through a settled Task; import a session whose rows carry settled Task content | Child effective records == source effective records at the fork point; child has no sidecar; no dangling reference possible in child | Child shows launch-only/partial Task record, or child inherits raw mixed bytes |
| A12 | Crash boundaries: torn new-shape tail, then (a) append by H2, (b) fold by H2, (c) prune excluding its key, (d) export | Never accepted as overlay; appended-after tail fenced per D4; excluded parseable tail removed by mandatory prune; retained tail byte-verbatim; export of retained-key tail fails loudly or excludes it per §6 predicate — matched to D4 record | Torn tail promoted by a terminating newline, or silently dropped/resolved |
| A13 | Unknown-line zoo interleaved with mixed valid lines: foreign session, schema>1, malformed, invalid UTF-8, empty, fenced | Valid-UTF-8 non-empty unknowns: skipped on read, verbatim through fold/prune/export. Empty lines: verbatim through fold, dropped by prune (§2/§5). Invalid UTF-8: skipped by current reader, verbatim through current fold/prune, whole-operation failure on H0 String paths, isolate-or-fail on export (§6). Valid keys resolve per §5 | Any path conflates these classes (e.g. claims fold/prune/export all copy everything byte-for-byte), alters a byte it should preserve, or presents unknown bytes as a delegation |
| A14 | Oversized mixed file (>32 MiB) on H2: appends, fold attempt, rewrite-prune | No fold-drop of untracked ranges and no drop of any line still declared as a retained line's source (§5 chain rule) — source retained or dependent materialized first; latest-per-key reads correct at any size; writer falls back to schema-1 where D5 precondition unmet (§4.5) | Fold/prune reclaims an untracked or still-referenced source range leaving a dangling reference, or read differs from a from-zero parse |
| A15 | Concurrent H0 + H2 writers on one data directory (unsupported deployment) | Documented outcome only: H2's lock does not exclude H0 (§2); matrix records actual divergence/loss behavior as D2 evidence. Pass = outcome matches the D2 record and no *silent* corruption claim is made | Test asserts safety the lock cannot provide, or suite hides the window |
| A16 | `args` battery: unchanged, changed, missing, `null`, semantic-equal reordered/escaped, literal marker value | Resolved `args` == launch-row stored value in all cases; only unchanged byte-identical reuses a reference (if D1c/D6 adopted); literals round-trip | Any case resolves to a wrong/missing `args`, or a literal is mistaken for a reference |
| A17 | `text` battery: JS-insertion-order text, `keep_stored`-graft-diverged text, semantically-equal reordered text, canonical-matching text | Stored `text` byte-identical to producer raw text after resolve + after export + after rewrite-fold | Any case normalizes, reorders, or regenerates `text` |
| A18 | Restart/eviction between every H2 append (cold cache each read) and past-the-ceiling cache release | Effective records identical to warm-cache reads; re-parse is content-identical | Cache state changes any resolved record |
| A19 | Settlement written by H0 in place (older-build splice) over a file with earlier H2 progress → H1 read | Settled base row wins; stale progress of either shape does not reopen (spec lines 1240–1244) | Progress resurrects over the in-place settlement |

Gate rule: Phase 2 may be enabled only when A1–A4 and A6–A19 pass on the
exact H0/H1/H2 builds that would ship, A5/A15 outcomes are recorded under
D2, and the companion note's byte-evidence gate is met on realistic captured
sidecars (synthetic fixture output alone cannot pass it). Phase 1 may ship
when A1–A4 and A8–A14, A16–A19 pass with the writer still V1-only (rows
exercising H2 execution then run against H1-as-writer producing schema-1
progress, plus hand-built mixed fixtures for resolution-only rows).

## 11. Explicitly not verified here

- No test in §10 was run; this document asserts code facts and required
  evidence only (same standing as the companion note).
- Byte savings for any candidate encoding are unmeasured on realistic
  captures; the decision gates in
  [snapshot-write-model.md](snapshot-write-model.md) still govern.
- Whether an updater/installer minimum-version floor could ever satisfy
  §4.1/D2 is asserted nowhere here — it is a distribution decision outside
  this code, listed so it cannot be assumed by accident.
