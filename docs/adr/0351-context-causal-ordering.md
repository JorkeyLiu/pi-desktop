# ADR 0351: Context-causal ordering — rows belong to the input that was actually consumed

- Status: Accepted for implementation
- Date: 2026-12-20
- Deciders: PI-Desktop core
- Related: [ADR 0335](0335-scoped-session-history-reads.md),
  [ADR 0340](0340-parallel-same-turn-tool-batches.md),
  [ADR 0341](0341-subagent-task-prompt-chronology.md),
  [ADR 0348](0348-canonical-announcement-order.md),
  `03-runtime/01-ipc-protocol.md` §Sessions,
  `03-runtime/04-data-storage.md` §2.1,
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  `04-ux/08-component-spec.md` §5.7,
  E2E-207h, E2E-207i
- Extends: ADR 0348. The durable write-once `announceOrder` stamp, the
  `session.announceSeed` raise, the explicit canonical opt-in read, the
  effective-coordinate derivation for mixed legacy lines, and the
  no-migration rule all stand. What changes is placement of *new* output:
  a row's place is no longer only its announcement stamp; it also names the
  consumed input its generation answered.

## Context

ADR 0348 fixed a real defect: durable pages could invert parallel rows.
Its scalar stamp answers "when was this row first announced", and for many
turns that is enough. It is not enough once steering exists. A steering
message is *announced* (echoed) mid-generation but *consumed* only at the
next turn boundary, when the loop drains it into the model context. The
generation before delivery and the generation after delivery therefore
need different placements around the steering row, yet a single scalar
stamp per row cannot express "this tool row was announced after the
steering echo but belongs to the pre-delivery generation".

Three successive mechanisms tried to close that gap inside the allocator
and failed in production-shaped sequences:

- **1024-wide turn segments**: stamps minted inside a per-turn range so a
  late-announced row of the current turn stayed below rows of the next
  turn. The range bounds collided with real turn lengths, and a segment
  cannot represent delivery that happens *inside* one durable turn.
- **Pending-delivery roll**: the allocator tracked steering announced but
  not yet consumed and rolled the segment at the first frame of the next
  generation. The allocator cannot observe consumption — it sees frames,
  not the loop's request — so first-frame guessing misclassified
  generations whenever delivery, tool execution, and steering interleaved
  differently (parent/child sharing one turnId made it worse: pending was
  per-turn while steering is per-party).
- **Party-keyed comparator branches**: sorting rules that branched on
  which party a row belonged to. Live, host-read, and reloaded windows
  then compared under different rules and disagreed at the seams.

The common flaw: the allocator was asked to *guess consumption*. But the
agent runtime is the one place that knows consumption: it updates "latest
consumed input" when a real user message ends, freezes the generation's
input identity when it prepares the model request, and inherits that
freeze for the generation's tools. That identity travels on the envelope
as `contextInputId`. The allocator's job is narrower: encode structured
position faithfully, and never invent attribution it did not receive.

## Decision

1. **Authority split.** The runtime (agent loop) decides which input a
   generation consumed; the shared announcement allocator owns stamps and
   structured position; Electron main and the headless host runtime stamp
   through the same allocator contract. Neither stamp owner guesses
   consumption, and the renderer never infers it.

2. **Input identity is the allocator's existing identity string.**
   - Ordinary and steering user inputs: `message:<UiMessage.id>`.
   - A child's initial input: `tool:<parentToolCallId>` — the parent
     `Task` row's own identity, pointing at the already-emitted parent row
     (its raw stamp is that row's stamp). No synthetic prompt row is
     invented for a child.
   - Internal heartbeat / auto-resume prompts carry no registered identity;
     they follow the already-consumed input, as before.

3. **Freeze points (runtime).** Consumption advances only at a real user
   `message_end` (steering echoes do not consume; queued-but-undrained
   steering does not consume). The generation's `contextInputId` is frozen
   when the request is prepared — after pending message start/end, before
   the model request — and every tool of that generation inherits the
   frozen identity. Main and child parties freeze independently. Retry
   re-freezes from the same consumed input; it does not mint a new one.

4. **Structured position.** A row's position is the tuple
   `(contextAnchor ?? announceOrder, contextAnchor ? announceOrder : 0)`,
   compared lexicographically, with physical index as the final tiebreak.
   `contextAnchor` is the stamp of the consumed input row (for a child
   generation, the parent Task row's stamp). User/input rows carry no
   `contextAnchor` — their own stamp is their anchor (`local = 0`). Both
   components are ordinary positive integers; no spacing is reserved.
   Example: steering announced mid-G1 stamps at `s`. G1's late tool row
   stamps `t > s` but anchors at the first input `u`, so `(u, t)` sorts
   above the steering row `(s, 0)`. G2 freezes on the steering input and
   sorts at `(s, ·)`, below the steering row's own position and after G1.

5. **One comparator, no party branches.** Live rows, host-read rows, and
   reloads sort by the same tuple (`positionOf` /
   `compareMessagesByAnnouncementOrder` in `@pi-desktop/shared`). The host
   serves the identical tuple per row as `canonicalPosition` on canonical
   reads, so there is no second ordering authority: display order is the
   tuple; paging cursors and ranks remain paging metadata only.

6. **Scalar compatibility, no double authority.** `canonicalCoord`
   remains the legacy effective scalar (host per-run remap over mixed
   lines) for older clients and the seed/frontier currency. New ordering
   reads `canonicalPosition`; a row with only `canonicalCoord` maps to
   `(canonicalCoord, 0)`. The scalar never overrides a served tuple, and
   no writer persists a derived position back over stored stamps.

7. **Write-once, additive fields.** `announceOrder` and `contextAnchor`
   are optional additive integers on the transcript message line, written
   once. Host rewrites, forks, and reloads preserve them. No migration,
   no schema version bump; older versions ignore both fields.

8. **Echo vs consume.** A steering/user echo is stamped (it needs a
   display position immediately) but does not advance the consumed-input
   pointer and carries no `contextAnchor`. A `precedingAssistant` folded
   into a steering echo keeps the identity/anchor it was already bound
   to; the user envelope never strips an existing anchor.

9. **Recovery: source stamp and resolved anchor are different facts.**
   The allocator keeps two maps with different lifetimes:
   - Row coordinates (identity → stamp): a bounded process-local cache.
     Eviction is harmless because durable rows replay their stored stamp.
   - Input anchors (identity → `{source, resolved}`): never evicted —
     inputs are long-lived references. `source` is the input row's own
     stamp (used when the input row itself replays); `resolved` is the
     anchor new generations bind to. After eviction, an input row replays
     at `source`, never at a frontier value.

10. **Hydration is per-input and evidence-based; history is never
    rewritten.** A bare seed raises only the mint counter (and records
    `seedFrontier = seed − 1`); it does not fabricate identity mappings.
    Restart recovery registers only inputs that actually exist in
    history, from rows already fetched (eager, best-effort) or by a
    single by-id lookup on first need — never a whole-history walk on
    session open:
    - An input with structured evidence (its row carries a
      `contextAnchor`, or another row anchors at its raw stamp) resolves
      to its raw stamp.
    - A legacy input with rows in history but no structured evidence
      resolves to the seed frontier. Anchoring new output at its raw
      stamp would sort it above its own historical replies (e.g. legacy
      `U=10`, replies `11/12` anchorless, restart seed `13`: raw anchoring
      would place new output `(10, 13)` above `(11, 0)`/`(12, 0)`).
    - A row with no raw stamp but a served effective coordinate registers
      effective-only; its identity replays at that coordinate.
    - Era evidence is judged over the union of the fetched page and what
      the allocator already knows, never over one partial page alone. A
      page holding an input but no successor row that decides the era
      registers it **provisional** (`resolved = seedFrontier`,
      `provisional = true`): provisional is a history-compatibility state,
      not a runtime pending state — `hasInput` reports false, so the stamp
      pipelines fetch the around-window once, and a provisional anchor
      never binds a generation. The window then decides: an anchored reply
      upgrades it to the raw stamp; an anchorless first generation
      successor confirms legacy at the frontier. (Registering the frontier
      from a partial page alone is the defect that bound a live steer echo
      stamped 8 at anchor 10.) Live echoes and durable replays register
      their raw stamp immediately and are never downgraded by a later
      effective-only or partial-page restore; an effective-only coordinate
      with no registered legacy anchor never resolves to the frontier.
    - An identity with no corresponding row is not registered. Resolving
      an unregistered `contextInputId` on a seeded session throws — there
      is deliberately no ghost/frontier fallback for arbitrary ids, and
      no catch-and-degrade that masks a producer contract violation. The
      single sanctioned degrade is the legacy unseeded entry (seed RPC
      failed), which logs loudly and leaves the row unstamped for the
      host append fallback.
    - A stamp failure on either pipeline (Electron announce, headless
      turn events) is a controllable terminal protocol fault, never a
      silent frame drop: the failed frame is not emitted or persisted as
      if saved, the owning turn is settled as an observable `error` via
      the existing finalizer, that exact turn's sidecar execution is
      stopped by identity (`agent.abort`, fire-and-forget — its terminal
      frames join the claimed finalization, so nothing awaits its own
      `turn_end`), and an `error` envelope surfaces the failure. Later
      frames of the session continue; a newer turn is never stopped.

11. **No causal reconstruction for pre-anchor history.** Rows written
    before `contextAnchor` existed carry no attribution, and none is
    guessed after the fact — not from timestamps, prompt text, turn ids,
    or party. Compaction and rebuild markers keep their existing rules
    (`throughPosition` tuple-first on read-projection, legacy
    `throughCoord` compat); a tuple window replaces a scalar window,
    never merges with it.

## Consequences

- Steering sequences read causally live, after reload, and across pages:
  pre-delivery output stays above the steering row, post-delivery output
  below it, in main and child transcripts alike, under one comparator.
- A child's first generation anchors at its parent Task row, so child
  output interleaves at the Task's position rather than at page bottoms,
  without inventing a child prompt row.
- Restart on an already-consumed input (internal continuation with no new
  user row) resolves through registered history or one by-id lookup;
  a genuinely unknown identity fails loudly at stamp time instead of
  silently misplacing rows.
- Long generations cannot strand their anchor: consuming an input long
  before its row leaves the bounded coordinate cache does not matter,
  because the anchor registry is unbounded and keyed by identity, not by
  recency. No cache constant was raised to achieve this.
- Session open stays fetch-neutral: eager hydration consumes only the
  page the open already fetched; misses resolve lazily, one identity at
  a time, before the first stamp that needs them.
- Mixed legacy/new transcripts order deterministically: legacy rows keep
  effective-scalar positions, new rows carry tuples, and the frontier
  rule keeps resumed output after the legacy tail it continues.

## Alternatives

- **1024-wide turn segments.** Rejected: bounded ranges collide with real
  turn lengths, and one durable turn can contain two generations with
  different consumed inputs.
- **Allocator-observed pending delivery (first-frame roll).** Rejected:
  the allocator sees announcement frames, not consumption; guessing at
  generation start misplaces pre-delivery tools whenever steering, tool
  execution, and delivery interleave, and per-party pending state
  duplicated the loop's own knowledge in the wrong owner.
- **Per-party comparator branches.** Rejected: live, host, and reload
  orders diverged at the seams; party is provenance, not position.
- **Flatten the tuple into one scalar (e.g. anchor × k + local).**
  Rejected: requires reserving spacing that long generations exhaust,
  and reintroduces a second, lossy coordinate currency.
- **Persist derived positions / rewrite history stamps.** Rejected:
  history without causal evidence stays as written; compat is by
  resolution rule (frontier, effective-only), not by editing user data.
- **Blanket legacy frontier for any unknown identity.** Rejected: it
  would silently anchor output to the history tail for ids that never
  existed, hiding producer bugs. Registration requires an actual row.
- **Catch-and-degrade on unresolvable identities.** Rejected on seeded
  sessions: a masked anchorless row is a wrong order that looks like
  success. The unseeded-entry degrade remains for old hosts only.
- **Whole-history hydrate on open/turn start.** Rejected: session open
  must not re-read the transcript to stamp the next row; per-input
  by-id lookup covers exactly the identities new output names.
