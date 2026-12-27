# ADR 0359: Bounded MAIN display reads carry per-call child facts, not cold child rows

- Status: Accepted — implemented in the current candidate; not shipped.
  The compatible contract was caller-approved and the implementation is
  underway in the candidate tree. Integration and performance acceptance
  remain pending; this record does not claim either. Operations/capacity
  validation is likewise pending, not passing.
- Date: 2026-12-24
- Deciders: PI-Desktop core
- Related: [ADR 0062](0062-bounded-subagents-behind-a-task-tool.md) ·
  [ADR 0120](0120-bounded-session-history-windows.md) ·
  [ADR 0279](0279-resumable-subagent-delegations.md) ·
  [ADR 0333](0333-durable-installed-delegation-handoff-checkpoint.md) ·
  [ADR 0335](0335-scoped-session-history-reads.md) §2, §11 ·
  [ADR 0341](0341-subagent-task-prompt-chronology.md) ·
  [ADR 0348](0348-canonical-announcement-order.md) ·
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  `04-ux/08-component-spec.md` §5.7 / §7 ·
  [heavy-session-remediation.md](../performance/heavy-session-remediation.md) P3

## Context

ADR 0335 §2 made a bounded `main` page budget top-level records only, and
§11 (as amended in the current worktree) let that latest page redact each
span child's payload to a `childPayloadSummary` marker instead of sending
its text. Both keep the page correct, but neither bounds the work: the MAIN
return set deliberately has **no physical cap** (`main_return_indices` in
`crates/host-core/src/transcripts/scope.rs` returns every child row inside
the counted page's span, so one large delegation dominates the payload;
the same exemption exists in the ranked twin). The measured consequence on
the heavy-session exemplar is recorded in the performance remediation note:
the latest 100 top-level rows carried 1,507 child rows, and the renderer
working set at load was MAIN 100 counted top-level rows plus 1,196–1,989
physical child-span rows depending on chain skew.

The span children are not decoration. Removing them outright would break
surfaces that today read cold historical facts from those rows:

- **Task-card identity and openability.** `SubagentTaskCard` can open a
  handle-less legacy run only when the delegate run reports items or
  `hasChildRows` (`delegateRowHasRunFacts`, `assistant-turns.ts`), and it
  names the delegate from child-row `agentName` when the `Task` row itself
  carries no better name.
- **Snapshotless usage fallback.** When a `Task` snapshot reports no spend,
  the chain fold (`foldChain` in `subagent-index.ts`) falls back to each
  call's latest valid child assistant usage — spend through the shared
  operation ledger and occupancy through `contextOccupancyTokens` — and
  renders its provenance as `child`. Dropping cold child usage changes
  those cards.
- **Nested structure and report dedup.** A nested delegation is a child
  `Task` row with its own descendants; chain folding keys throughput by
  `delegationId` (latest snapshot wins per delegation) and spend by
  physical operation identity, so the renderer must still be able to tell
  which nested calls exist before any child history is hydrated.
- **Inline expansion.** Expanding a card inline renders the run items the
  child rows contributed (`delegateRunItems`: tool, answer, thinking,
  steering-user). That content is body, not fact, and must remain available
  on demand — it just does not need to ride every MAIN page.

ADR 0335 §11 already established the compatibility pattern this record
extends: an opt-in field on one bounded latest `main` read, ignored
everywhere else, with absence keeping the legacy answer exactly. The
accepted next step of that pattern — omit the cold child rows from that
one page entirely and carry the per-call facts those rows were being
mined for, in the response, derived by the Host that already parses
them — is implemented in the candidate (see the status note at the end).
It is **not** a storage redesign, a new persisted truth, or a second
id space, and stage one changes nothing at rest.

## Decision

### 1. Opt-in only; the default `session.get` contract is unchanged

A renderer may send one new opt-in boolean on a bounded latest `main`
display read, under exactly the eligibility `projectChildPayloadsForRead`
already enforces (shared contract in `packages/shared/src/session-history.ts`):
literal `true`, `historyScope: { kind: "main" }`, a positive integer
`messageLimit`, and no `messageBefore`, `messageAround`, or `announceOrder`.
Every other read — older/newer pages, search targets, announce-ordered,
`delegation`, unscoped/full, model, mutation, and fork reads — never
receives the omission, and absence keeps today's answer byte-for-byte in
contract terms, including the ADR 0335 §11 redaction behaviour when that
flag is sent instead. `session.getSummary` and `session.getContextState`
are unchanged: neither gains the field, and neither is the mechanism.

When the opt-in is honoured, `messages` contains **only the counted
top-level records** of the page. Physical coordinates are untouched:
`messageStart` / `messageEnd` remain physical, `hasMoreBefore` /
`hasMoreAfter` stay computed over the top-level selection, and paging
cursors keep their meaning. No second offset space is introduced.

### 2. Per-call facts, not per-row objects

The response carries one fact record **per `Task` call in the page** —
metadata bounded by the number of delegations on the page, never by the
number of child rows. The implemented carrier is an optional
`childRunFacts` field on the retained structural `Task` row itself
(`ChildRunFacts` in `packages/shared/src/types/messages.ts`), selected by
the `projectChildFacts: true` opt-in (`projectChildFactsForRead` in
`packages/shared/src/session-history.ts`) and echoed at response level as
`mainDisplayProjection: "childRunFacts"`. It is not carried on
`historyRuns` entries. What is fixed is the content, the producer, and the
consumers:

| Field | Producer | Sole consumers it must satisfy |
| --- | --- | --- |
| `callId`, `taskMessageId`, `taskIndex` (already on `historyRuns`) | Host layout `task_calls` | Run-head visibility, tab/call aliasing |
| `delegationId` | Host structured identity (`toolResult.details.delegationId`), canonical echo as in ADR 0335 §3 | Card open target, chain resolution, throughput dedup key |
| `childCount` | Host layout `parent_call_id` count for the call | Card/dock counts, "has children" without rows |
| `hasRunFacts` | Host row facts (content/thinking/error/tool presence, the `delegateRowHasRunFacts` rule) | Handle-less legacy openability (`canOpen`) |
| `firstAgentName` (implemented name for the proposed `agentName`) | Host: first attributed child row's `agentName`, in session order | Card title/role fallback |
| `inlineItemCount`, `hasInlineItems` | Host count of rows `delegateRunItems` would render (tool / answer / thinking / steering-user) | Expanded-inline count and affordance before hydration |
| `nestedTaskCallIds` | Host layout: delegation-start child calls under this call (bare-name rule + structured `delegationId`, as §11 preserves them today) | Nested-card existence, per-chain report dedup before hydration |
| `latestUsage` (implemented name for the proposed `latestChildUsage`, optional) | Host latest valid child assistant usage (the `isValidChildAssistant` rule) incl. `operationId`/`operations[]` identities | Snapshotless spend + `child`-provenance occupancy fallback in `foldChain` |
| `firstChildIndex` / ranks (already on `historyRuns`) | Host layout | Whether the retained window has reached the run |

Producers are all Host-side over the layout and rows the scoped read
already materializes (`get_session_scoped`, `redact_child_payloads`
precedent): no new read path, no database table, no persisted index, and
no new semantic ids. `callId`/`delegationId` are the identities the rows
already carry; canonical delegation resolution (root dispatch id, any
resume-run id, or legacy call id → one chain) is ADR 0335 §3's, unchanged.

An honest bound, stated once: scalar fields above are fixed-size per call,
so fact metadata is O(calls), not O(rows). **`latestChildUsage.operations[]`
is explicitly not bounded by this contract.** Exact spend dedup is
operation-identity based (`addUsage` ledger); trimming operation lists
before their necessity and safety are proven would change totals. This
record therefore claims **no byte upper bound** for a page carrying usage
facts, and no trimming is proposed until measurement proves a safe form.

### 3. A typed fence, stronger than redaction

Omitting rows is stronger than ADR 0335 §11's redaction, so the fence is
response-level, not row-level: a detail served under this opt-in is marked
as a display projection (the `childPayloadProjected` precedent in the
renderer store types), and such a read must never be fed to a mutating,
model-context, or fork path **as complete history**. The existing fences
carry this class today — RPC writers reject `childPayloadSummary`-marked
rows before persisting (`reject_child_payload_marked`), canonical actions
re-read the full transcript before using projected rows as input, and
model/fork callers use the unscoped path — and the omission marker joins
that fence: any path that needs complete history must re-read without the
opt-in. Absent rows are not silently treated as deleted rows anywhere:
search, edit, retry, revision restore, and deletion keep reading canonical
rows through their existing paths.

### 4. Body on demand, through the existing delegation surface

Expanded inline rows and the delegation tab keep reading through the
existing scoped `delegation` surface: `ensureSubagentHistory` for the tab,
the same per-chain entry and its explicit paging (`loadOlderSubagentHistory`
/ `loadNewerSubagentHistory` / latest re-read) for content, addressed by
the same tab/call alias and canonical chain resolution as today. The MAIN
facts above are a menu, not the meal: expansion hydrates the chain entry
and renders from it; the renderer's active MAIN messages never absorb the
hydrated body as main-transcript rows. Paging is explicit and cursor-based
exactly as ADR 0335 §10 defines it; loading a first bounded slice and
presenting it as the whole chain is not an equivalent, and no surface may
claim it is. When hydration completes, facts retire in favour of the
entity they described (see §5).

### 5. One owner at a time: live deltas vs frozen baseline facts

Facts in a MAIN response are a **frozen baseline** read at that response's
revision. Live rows are owned by the renderer live stream (`applySubagentLiveRows`
into the per-chain entry) until a durable read finalizes the chain. The
replacement rule that prevents double-counting:

- Before the chain's first durable read finalizes it, live-derived figures
  are the owner card and index surfaces read.
- The durable read's baseline **replaces** live-derived spend/throughput
  for that chain; it is never added to it. Spend then dedups by operation
  identity through the shared ledger, and throughput by latest totals per
  `delegationId` — the folds that exist today, now reading baseline facts
  where they previously read cold rows.
- A live row arriving after finalization marks the entry stale and is
  answered by the existing latest-read refresh, not by merging figures.

### 6. Fallback is the old mode, named as such

An older Host ignores the unknown opt-in and answers with the full span
(ADR 0335 §11 rollback, both directions). Remote and native transports
drop the field before the request leaves Electron main, as they do today.
The renderer detects the fallback by the absence of the omission marker
on an opted-in read and keeps the legacy behaviour — including reporting
**no bounded guarantee** for that mode. Nothing in this record purports to
bound a fallback response.

### 7. Stage-one limitation, stated plainly

Stage one bounds the **wire and the renderer working set only**. The Host
currently validates the physical span against the layout and may still
parse full child rows while deriving facts (`read_transcript_indices_with_layout`
+ per-row display conversion). Host-side span skipping is a separate,
measured question and is not planned by default here; no new DB truth or
index persistence is proposed to chase it. (Pre-pack planning update:
eligible rows on this one read may now be omitted from a compact hint
stamped on their existing `child_ref` line at pack time, without
deserializing their pack frames; every omitted frame is still read and
SHA-256 + id + hint-bind verified fail-closed on that read (planning
does no pack IO; verification reads each omitted frame but
deserializes zero packed records for eligible rows), and every row the hint
cannot prove still parses full. The hint is a derived display fact on
the existing ref line — no DB truth, index, or persisted copy of facts
is introduced, and no retained row's parsing is skipped.)

## Completion criteria (testable, for any implementation)

Fixtures: a fixed page of 100 top-level MAIN rows with 100, 1,000, and
10,000 child rows distributed across its `Task` calls (uniform and skewed
shapes), plus nested and legacy variants.

1. **Bound shape.** At 100 / 1,000 / 10,000 children the opted-in response
   contains exactly the 100 counted rows, zero child rows, and fact
   metadata whose scalar portion does not grow with child count; usage
   operation lists may grow and are reported, never claimed bounded.
   Coordinates, cursors, and `hasMore*` match the non-opted-in page.
2. **Parity oracle.** Cards, dock rows, and chain metrics rendered from
   facts are identical to the full-read oracle: titles, agent names,
   counts, turns/toolCalls, occupancy + provenance, spend, throughput,
   openability (incl. handle-less legacy), and inline item counts.
3. **Identity.** Nested, legacy-call-id, resume-run-id, and unknown-id
   cases resolve to the same canonical chain and tab/call alias as the
   full read; an unresolvable id behaves as ADR 0335 §3 specifies.
4. **On-demand body.** Inline expansion and tab open hydrate the complete
   chain content through explicit paging; a partial slice is never
   presented as complete; MAIN active messages do not absorb hydrated body.
5. **Lifecycle.** Session switching away/back, rebuild, edit, delete, and
   fork behave as on the full read; a display-projection read fed to any
   of those paths is fenced and re-reads canonical history.
6. **Live/frozen.** A chain finalized while live rows stream converges to
   the durable figures exactly once — no double spend, no regressed gauge.
7. **Fallback.** Against an old-Host-shaped stub (marker absent), behaviour
   is the legacy full-span mode and no bound is claimed in its reporting.

## Consequences

- A latest MAIN page's size becomes a function of the 100 counted rows plus
  per-call metadata, instead of the largest delegation inside the span —
  at the honest price of §2's usage caveat and §7's Host-parse limitation.
- Cold-open correctness no longer depends on physical span luck: facts are
  present because the call is on the page, not because its children fit.
- Every non-display consumer keeps reading canonical full history; the
  fence makes the display read unusable as a shortcut by construction.
- Rollback stays additive both ways: older Hosts ignore the field, older
  renderers never send it, and no migration or protocol version bump is
  involved.

## Alternatives considered

- **Keep ADR 0335 §11 redaction only.** Rejected as the end state: markers
  still ship one object per child row (ids, order, usage, flags), so the
  renderer working set still grows with span size even when text does not.
- **Cap the MAIN span return set.** Rejected: capping is what reintroduces
  the cold-open missing-child failure `main_return_indices` was widened to
  fix, and it breaks counts a card must state.
- **Persist a per-chain summary (DB truth or sidecar index).** Deferred,
  not adopted: the Host already parses these rows per read, facts are
  derivable from layout + rows, and a persisted copy would need migration,
  invalidation, and orphan rules for facts that are a read projection.
- **Trim `operations[]` to bound bytes now.** Rejected until proven safe:
  exact dedup is the correctness property, and no measurement yet shows a
  trimmed form that preserves it.

## Open issues (remaining; carrier resolved by the implementation)

- Carrier — **resolved**: facts ride as `childRunFacts` on the retained
  structural `Task` row, not on `historyRuns` entries or a sibling detail
  struct (see §2). `historyRuns` keeps its scoped-delegation role.
- Whether `inlineItemCount` needs kind-level counts, or count + existence
  suffices for every expansion affordance.
- `nestedTaskCallIds` cardinality: bounded by delegations, not rows, but
  no numeric cap is proposed here; measure on pathological chains first.
- Coherence window: facts are read against the snapshot overlay while a
  chain may settle concurrently; whether a revision pin is needed for the
  facts (vs. today's row read) must be decided with the implementation.
- Announce-ordered MAIN pages stay excluded in stage one (as §11 excludes
  them); whether they ever join is a separate decision.
- `contentLimit` interplay: fact derivation reads display-converted rows
  today; whether usage facts must be taken pre-cap is unmeasured.

## Implementation status in the candidate (2026-12-24)

Accepted and implemented in the candidate tree; not shipped. The
`projectChildFacts` opt-in, the `childRunFacts` carrier on retained `Task`
rows, the `mainDisplayProjection: "childRunFacts"` echo, and the
display-only fencing (projected rows are rejected before persistence and
must be re-read canonically for mutation/model/fork use) are in the
candidate. An audit of that surface (`4139d26a`) passed within the
`childRunFacts` / `projectChildFacts` display-only fencing scope, with no
material production discrepancy found. That audit's exclusions stand: it
did not rerun tests, and it did not review the rest of the candidate's
dirty tree.

Limitations unchanged by this status: integration and performance
acceptance are pending (the remaining "Open issues" above are not closed
by implementation alone), operations/capacity validation is pending and
not passing, §2's `latestUsage.operations[]` carries no byte bound, and
§7's Host-parse limitation still applies as qualified there — stage one
bounds the wire and the renderer working set; only deserialization of
verified, hint-proven omitted rows is skipped, never retained-row
parsing. Closing the fork and
capture-scene test blockers recorded in the performance docs changed no
production files. Final operation/capacity results, when the concurrent
validation completes, belong in those docs — not retroactively here.
