# ADR 0348: Canonical announcement ordering for scoped delegate history

- Status: Accepted for implementation
- Date: 2026-12-10
- Deciders: PI-Desktop core
- Related: [ADR 0335](0335-scoped-session-history-reads.md),
  [ADR 0340](0340-parallel-same-turn-tool-batches.md),
  [ADR 0341](0341-subagent-task-prompt-chronology.md),
  `03-runtime/01-ipc-protocol.md` §7,
  `03-runtime/04-data-storage.md` §2.1 / §4.7,
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  `04-ux/08-component-spec.md` §5.7,
  E2E-207g / E2E-207h
- Extends: the ordering and prompt-visibility clauses of ADR 0340 / ADR 0341
  with a durable canonical coordinate. The legacy physical scoped-read
  contract of ADR 0335 stays in force for every caller that does not opt in.

- Superseded in part on 2026-12-14: item 3's rank-window prompt anchor (and the
  zero-child fallback it implies) is historical. A prompt now follows a visible
  child of its turn in the one rendered projection; zero-child runs draw no
  prompt. `announceOrder`, `order`, rank cursors, and `firstChildRank` still own
  row order and paging, and the rejected-resume and coordinate-space rules stand.
- Superseded in part on 2026-12-19: the seed is no longer "durable max + 1" over
  stored stamps alone. Item 1's seed and item 2's rank key now use one effective
  coordinate, derived by one host walk over the physical rows: an unnumbered
  row is a barrier at `max(physical index + 1, previous effective + 1)` and
  resets the stamped run; a stamped run whose smallest stamp fails to clear
  the running coordinate is remapped as a whole: its distinct stamps, taken
  in ascending stamp order, chain to `max(stored stamp, previous effective
  + 1)` (ties share, large stamps keep their magnitude, raw order survives
  physical inversion), while a run that clears the barrier keeps its stored
  stamps. This repairs a
  mixed line whose stamped suffix was seeded before any stamp existed and
  therefore overlaps the legacy range, without rewriting stored stamps:
  writers mint and store in the same effective currency, so seed → append →
  reopen derives the same coordinate and the next seed is one past it. A
  compaction filed with a raw-stamp `throughCoord` is reprojected on read
  from its `throughMessageId` anchor when the line overlaps. Pure stamped and
  pure legacy lines derive the identity and are unchanged; the write-once
  stamp, the opt-in canonical read, and the no-migration rule stand.

- Superseded in part on 2026-12-20 by [ADR 0352](0352-context-causal-ordering.md):
  new output carries a structured tuple position anchored at the consumed
  input (`contextAnchor` + `announceOrder`), frozen by the runtime at
  request preparation — not a scalar position inferred from announcement
  frames. The 1024-wide turn segments, pending-delivery roll, and
  per-party comparator branches that briefly sat on top of this ADR's
  stamp were removed with it; they are recorded as rejected alternatives
  in ADR 0352, not as part of this decision. Everything else above
  stands: the write-once stamp, the seed raise, the explicit canonical
  opt-in, the effective-coordinate derivation, and the no-migration rule.

## Context

The live transcript already preserves the first-announcement order of parallel
tool calls: a preparing or running row keeps the position where it was first
announced even when another call finishes first. The durable transcript is a
physical append log. A completion event can re-stamp `createdAt`, a resumed
delegate appends into a later part of the file, and a `Task(resume)` that was
accepted but failed may produce no child row at all. Paging by physical offsets
therefore cannot reconstruct announcement order after a restart, a reload, or
a completed parallel batch, and prompt visibility tied only to a physical first
child cannot place an accepted zero-child run.

Completion order is not a substitute: it is the inverse of announcement order
for a parallel pair, and it changes when rows are replayed or rewritten.
Guessing a position from prompt text or `createdAt` would also let durable
pages contradict the order the user already saw live.

## Decision

1. **One durable coordinate, written once.** `AgentEventEnvelope` and
   `UiMessage` carry an optional positive `announceOrder`. Electron main owns
   one allocator per process, bucketed by session, and keys rows by
   `tool:<toolCallId>` or `message:<message.id>`. The first frame that announces
   a row in that process receives the next coordinate; later frames of the same
   row reuse it, and a later positive that conflicts with a stored coordinate
   never replaces it. A scoped create/open calls the additive
   `session.announceSeed({ id })` RPC only to raise the local allocator past the
   host's next coordinate; a host without that RPC is tolerated. The row
   identity map is process-local and is not restored on a main restart. A
   replay carrying an explicit positive coordinate binds that identity to the
   stored value and, when that identity was provisional, raises the counter; a
   replay without one cannot recover the identity and takes a fresh post-seed
   coordinate. Shared helpers validate
   positive safe integers and preserve an existing stamp on later events and
   transcript rewrites.

2. **Canonical host reads are explicit.** A bounded scoped `session.get` with
   `announceOrder: true` uses canonical mode only when the transcript has at
   least one stored coordinate. Host-core derives zero-based canonical ranks
   from `(announceOrder ?? physicalPosition + 1, physicalPosition)` and selects,
   pages, and echoes cursors (`messageStart`, exclusive `messageEnd`) in rank
   space, mapping back to physical rows only for the file read. The answer
   carries `order: "announce"`, and each `historyRuns` entry adds `taskRank`
   and, when selected children exist, `firstChildRank`. Physical
   `taskIndex` / `firstChildIndex` stay unchanged for legacy callers. The
   renderer sends the option only for bounded delegation reads; an unbounded
   read, a transcript without stored coordinates, or an omitted option keeps
   the exact legacy physical path and wire shape.

3. **The renderer keys off the echoed space.** A page whose `order` is
   `"announce"` sorts child rows by their one-based `announceOrder`, anchors
   prompt visibility on the run's zero-based `firstChildRank`, and falls back to
   `taskRank` for an accepted zero-child run whose window reaches that rank at
   the tail. A rejected `Task(resume)` joins no chain and draws no prompt. A
   change of coordinate space replaces the retained window instead of joining
   rank and physical cursors. In canonical mode the host's durable coordinate
   outranks an inverted live tail; in legacy mode the existing live-arrival
   overlay is unchanged. A scoped answer without `order`, or from a host that
   ignores the option, keeps the conservative whole-chain prompt fallback and
   physical paging of ADR 0341.

4. **No persisted-format or process-boundary change.** `announceOrder` is an
   optional additive field on a transcript message line and on the UI/event
   projections. A row from an older writer simply has no field. There is no
   SQLite migration, no transcript schema version bump, no plugin SDK change,
   and no change to the physical default read path. Remote and native reads do
   not send the opt-in.

## Consequences

- Within one main process, A/B rows keep their first-announcement position
  through live completion, durable refresh, resume, reload, and page changes;
  a durable page written in completion order can no longer invert them. After a
  main restart the identity map is gone: a replay carrying the stored positive
  coordinate rebinds the row, while a replay without one receives a fresh
  post-seed coordinate. The host transcript remains authoritative for durable
  ordering.
- Repeated failed resumes that were accepted keep their own run openings. A
  run that produced no child still anchors its prompt to its canonical Task
  rank at the tail; only a rejected resume is absent.
- Rank cursors are zero-based while row stamps are one-based. Mixing the two
  loses rank zero or shifts a page by one; every boundary that crosses them is
  explicit in code and tests.
- Cross-page reads continue from the rank cursor the answer echoed, so a page
  neither skips nor duplicates a row when completion order differs from
  announcement order. Changing coordinate space replaces the window instead of
  merging incomparable cursors.
- Legacy sessions, legacy hosts, and callers that omit the option keep their
  current behavior. A host that does not implement `session.announceSeed`
  leaves the allocator seeded from an empty range, which is safe because the
  first live row still starts at coordinate one.
- The host adds one rank array per scoped read and a bounded first-child rank
  map; both are linear in the selected scope, not in the whole database.
- E2E-207g keeps the existing physical scoped-window coverage.
  E2E-207h records the canonical assertions: repeated failed resumes followed
  by a successful third run, parallel completion inversion, reload, cross-page
  continuity, and old physical compatibility.

## Alternatives

- **Page by `createdAt`.** Rejected: completion re-stamps it, so the order
  changes when a row settles.
- **Re-sort by physical append order on refresh.** Rejected: that is completion
  order and visibly inverts a parallel pair after a reload.
- **Use one-based coordinates as cursors.** Rejected: the first rank would be
  indistinguishable from an absent cursor.
- **Require a schema migration.** Rejected: an optional JSONL field and a
  write-once merge preserve every existing transcript without rewriting user
  data.
