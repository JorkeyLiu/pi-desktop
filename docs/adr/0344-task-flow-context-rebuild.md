# ADR 0344: A manual task-flow rebuild reprojects the transcript instead of summarizing it

- Status: Accepted (amended 2026-11-30 by D672: undo rebuild and a
  compaction-bounded baseline; amended 2026-12-01 by D675: one effective
  boundary metric and an image-free prefix; amended 2026-12-06 by D678: a
  second message-flow projection mode; amended 2026-12-24 by D683: a queued
  non-anchored rebuild freezes its safe prefix at acceptance)
- Date: 2026-11-30
- Related: ADR 0030 · ADR 0049 · ADR 0061 · ADR 0064 · ADR 0282 · ADR 0302 ·
  ADR 0106 (the builtin catalog it extends) · ADR 0121 · ADR 0184 · ADR 0223 ·
  [D671](../spec/08-meta/decisions-log.md) ·
  [D672](../spec/08-meta/decisions-log.md) ·
  [D675](../spec/08-meta/decisions-log.md) ·
  [D678](../spec/08-meta/decisions-log.md) ·
  [02-agent-runtime §5.1a/§5.1b](../spec/03-runtime/02-agent-runtime.md) ·
  [01-ipc-protocol §5.4a/§5.4b](../spec/03-runtime/01-ipc-protocol.md) ·
  [19-remote-agent-control-protocol §6.2](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [04-builtin-commands](../spec/04-ux/04-builtin-commands.md) ·
  [E2E task-flow scenario](../spec/06-delivery/04-e2e-test-plan.md)

### Amendment: undo rebuild and a compaction-bounded baseline (D672, 2026-11-30)

This amendment supersedes Decision 2's "original transcript, ignores every
earlier checkpoint" independence and Decision 8's "a further rebuild adds a
row", and extends Decisions 5, 6, and 9 to the inverse operation.

The rebuild baseline is the most recent **actual compaction** checkpoint — a
`summary`, `fresh_window`, or retained-tail fallback record — carried forward
as its summary/window, plus the raw transcript rows after that boundary. With
no actual compaction, the baseline is the full raw transcript. Earlier
`task_flow` and `context_restore` records are never a source, so a rebuild after
a compaction never resurrects raw rows from before that boundary, however many
rebuilds ran before.

Exactly one logical rebuild line exists. A rebuild moves that line to its new
checkpoint; it never creates a stack or a second active row.

Undo is manual too: `builtin.agent.undoContextRebuild` / `/undo-rebuild` and
one Undo rebuild control in the context inspector's action footer. It inverts
the one active rebuild in a single step by appending one `context_restore`
checkpoint whose replayable tail is the current baseline plus every raw
transcript row recorded after that baseline through the undo. It never
restores an older rebuild projection: after two rebuilds, one undo returns the
baseline, not the first rebuild. It deletes no transcript row or checkpoint
and rolls back no tool or workspace effect; the original transcript stays
readable. A second undo is unavailable until a new rebuild exists.

The whole inverse projection is budget-checked before persistence and install.
An inverse that would immediately recompact is refused; an oversized projection
or a persistence failure leaves the active context, the checkpoint chain, the
transcript, and undo availability exactly as they were, with no summary
fallback.

A successful actual compaction — `summary`, `fresh_window`, or retained-tail
fallback — clears the one active rebuild and its undo availability; the
compaction is the effective view and pre-compaction raw rows are not restored.
A failed or cancelled compaction leaves both untouched. A rebuild after a
compaction starts from that compaction's summary/window plus later raw rows.

Both operations share the safe boundary and event pair Decision 5 defines: an
active turn is accepted and queued, an idle request starts at once, and the
installed operation reports `compaction_start` / `compaction_end` with
`strategy: "task_flow"` or `strategy: "context_restore"` respectively. The
renderer keeps both controls in one action footer outside the chat stream, reads
their availability from one lifecycle source restored on startup, and draws at
most the one active rebuild row; an inverse checkpoint draws no rebuild row and
does not enter the ordinary compaction history. When a compaction removes undo,
the UI explains it. The host keeps every appended record: checkpoint history is
storage, not a user-visible undo stack. Exact `context_restore` detail keys are
runtime-owned; they identify the single rebuild being inverted and carry no
older task-flow restore target.

### Amendment: one effective boundary metric and an image-free prefix (D675, 2026-12-01)

This amendment extends Decision 3's retention rule and replaces Decision 8's
meaning of the recorded before/after pair.

Exactly one rebuild is in force at a time, so the displayed figure is the overall
saving at the current boundary — never a second-order delta. "Before" is the
latest actual compaction's own view plus every replayable raw row through the
current boundary, with no task-flow projection applied: the context a restore
would install. "After" is the candidate projection. Both readings come from the
same estimator over the same frame — the installed system journal, the runtime
system prompt, and the declared tools — so the pair is comparable. A rebuild
with no new transcript content therefore records the identical figure again, and
a rebuild after new raw content prices the whole boundary, that content
included, so the absolute saving survives while the context grows. The
`context_restore` (undo) checkpoint keeps its existing restore measurement: its
"before" is the view it replaces and its "after" is the restored view.

The projected prefix keeps no original image bytes — in user and assistant
messages and in the retained `Skill` / `asktool` result content alike. Every
text block, role, and order is kept exactly as recorded, so a path or link the
message itself carried stays; nothing is invented, captioned, or summarized.
Where the message recorded the placement its image block replaced — the `@path`
text the prompt carried — that recorded reference is put back at the position
the block occupied, once per image and never duplicated, and never derived from
the image bytes or from a path the message did not record; the fixed marker is
for a block with no recorded reference.
An image-only message keeps its place and role as that recorded reference, or
behind that marker when no reference was recorded, instead of disappearing or
becoming an empty message a provider rejects. Messages recorded after the
boundary are the full raw
transcript, images included; the visible transcript is untouched, and undo
replays the raw rows with their images subject to the existing attachment
limits.

Decision 10 and the existing `new_context`, automatic threshold, budget, and
storage contracts are otherwise unchanged.

### Amendment: rewritten views are priced from their content (D676, 2026-12-01)

This amendment narrows D675's measurement source to what the installed view
actually contains.

A `task_flow` or `context_restore` checkpoint is replayed as content. Every
assistant row inside its `retainedTail` reaches the model context, the
`contextUsage` measurement, and the next request's budget without the provider
`usage` it recorded, because that number described a context this view does not
contain: the raw rows a rebuild drops, or rows that were sent behind the
projection an undo removes. Anchoring on it reported the tokens the rebuild had
just removed (an estimated jump instead of a saving), priced a restored payload
at the shrunken view's cost, and let the next automatic boundary compact from
the same stale anchor.

The rule applies when the projection is replayed, not when it is stored: the
persisted `retainedTail` keeps its recorded usage byte-identical, the visible
transcript is never touched, and ordinary rows after the boundary are unaffected.
Provider usage is therefore not disabled — an assistant reported after the
boundary keeps its usage and re-anchors the following request from the provider's
own number, exactly as a normal continuation does. System prompt, system
journal, declared tools, and the boundary notice are charged identically on both
sides of the comparison, and Decision 4's budget, threshold, and overflow policy
is unchanged.

### Amendment: a second message-flow projection mode (D678, 2026-12-06)

This amendment adds one optional projection mode to Decision 1's operation and
extends Decisions 2, 3, 5, 6, 8, and 9. The task-flow projection stays the default
and keeps every clause above unchanged: nothing replaces it, no third
checkpoint strategy is introduced, and there is still exactly one rebuild line
and one undo.

**One operation, one mode field.** `pi-desktop/agent/rebuildContext`, the
sidecar's `agent.rebuildContext`, and RACP `session/rebuildContext` accept an
optional `mode` of `"task_flow"` or `"message_flow"`. An absent field — every
request written before this amendment — means `task_flow`, and an unknown
value is refused as an invalid argument instead of being silently defaulted.
`/rebuild` always requests `task_flow` and gains no slash argument; the mode is
chosen in the context inspector, whose action footer carries one shared mode
control beside the Rebuild action.

**The checkpoint family is unchanged.** A rebuild in either mode still appends
an ordinary checkpoint whose `details.strategy` is `task_flow`, with the
`retainedTailShape: "task_flow_v1"` replay shape, the projection counts, and
the one boundary estimate. The mode is recorded additively:
`details.rebuildMode` names the projection that was installed,
`compaction_end.mark.rebuildMode` mirrors it, the projection counts describe
whichever projection ran under the existing `taskFlow` field names, and an
absent value reads as `task_flow` on a record written before this amendment.
The `context_restore`, `summary`, and `fresh_window` families carry none of
it: an undo record keeps the `undoOf` id of the rebuild it inverts as its
identity metadata and records no mode. The host stays opaque to the field and
no storage schema version moves.

**What `message_flow` keeps.** It reads the same baseline and raw rows (the
latest actual compaction checkpoint plus the rows after its boundary, or the
full raw transcript when none) and projects a conversation-only view: every
original user message text is kept verbatim, in transcript order and with its
own role, under Decision 3's image rule — no original image bytes, the recorded
`@path` placement put back where its block sat, and the fixed omission marker
only for a block with no recorded reference. Each assistant turn folds into one
reply message carrying that turn's answer text, including the error text or
partial text the turn recorded when it failed, was aborted, or ended
mid-answer, so a failed or interrupted reply stays readable instead of
disappearing. The fold obeys Decision 3's provider validity: no empty
message, no assistant message that carries a call without its result, and no
orphan tool result.

**What `message_flow` leaves out.** Reasoning, process chatter — the
intermediate status narration a turn emits while it works, which is not that
turn's reply — historical ordinary tool calls and results, hosted-search
rounds, delegation instructions and reports, and the `TodoWrite` checklist
payload are dropped rather than folded into receipts. A successful `Skill` load
is an exception kept as instruction rather than execution noise: its complete
call/result pair stays, with no original image bytes in the result, while a
failed or skipped one is dropped. Another exception is kept as user semantics:
a successful
`asktool` question with the answer the user actually gave. The system journal's
declarations and tool activation state, and whatever a running turn is currently
using, stay the runtime's own frame on both modes; the projection neither
rewrites nor summarizes them, so the next request keeps the effective tool set
and the runtime keeps its own live resources.

**The notice names the mode.** Decision 3's one fixed boundary notice states
which projection built the earlier range. For `task_flow` it keeps its current
text; for `message_flow` it says the earlier conversation was rebuilt from the
message flow, that assistant answers are kept as one reply per turn, and that
process chatter, tool receipts, and checklist payloads were omitted while a
successful Skill pair was kept. It
is still one literal at the end of the replayed tail, still carries no
conversation content, and adds no detail key.

**One line, switched in place.** The mode belongs to the one active rebuild,
not to a second line or a second undo stack. A rebuild in the other mode
reprojects the raw baseline — the latest actual compaction plus later raw
rows — never the projection currently in force, so switching modes is not a
delta between two projections and repeated rebuilds of the same mode converge
on the same view. A rebuild of either mode moves the one rebuild row and
replaces the previous projection; an undo inverts whichever mode is in force
by restoring the raw baseline, and a successful actual compaction invalidates
the rebuild whatever mode installed it, clearing the line, its undo
availability, and its recorded mode.

**The figure keeps Decision 8's meaning.** "Before" is the complete view at
the current boundary — the latest actual compaction's view plus every
replayable raw row through it, with no projection applied — and "after" is the
candidate projection, both read by the same estimator over the same system
journal, system prompt, and declared tools. The rounded percentage is
therefore the overall saving at that boundary for either mode, and a mode switch
prices the same complete view again instead of comparing the two projections.

**The marker names the mode.** The one rebuild row keeps its single centred
static label. `task_flow` keeps its current copy unchanged; `message_flow` adds
one mode segment — the shipped zh-CN copy is
`上下文已重建 · 消息流 · 精简约 {{percent}}%` — and the English copy names the
message-flow projection in the same segment order. The percentage rule, the
plain label for a record without a usable metric, and the no-disclosure shape
are unchanged.

Failure, queueing, transport, and undo semantics are untouched: a refused,
oversized, or unpersisted projection of either mode installs nothing, and a
queued request is admitted and drained at the same safe boundary.

### Amendment: a queued non-anchored rebuild freezes its safe prefix at acceptance (D683, 2026-12-24)

This amendment narrows Decision 5's queueing rule for one case only: a manual
rebuild without `anchorMessageId` that is accepted while a turn is running.
At acceptance the runtime freezes the nearest safe prefix — the last closed
point before the batch then in flight — and the queued rebuild installs
against that frozen prefix at the next safe boundary. Rows recorded between
acceptance and install do not move the boundary.

Inside the frozen prefix, `task_flow` projects the batches that had already
closed. In `message_flow` the prefix is cut at the frozen start of the
click-current UI turn: ended turns before it fold as message flow, while
that turn's closed slice (frozen start through the frozen cut) keeps
`task_flow` retention, because an unfinished turn has no foldable reply.
The frozen cut is the *projection* boundary only. The checkpoint is
physically filed at the drain capture's own boundary, and rows after the
frozen cut — the batch in flight at acceptance once it settles, including
a `TaskWait` report it produces, which the rebuild neither re-projects nor
consumes — ride inside the checkpoint as a normalized raw suffix in its
`retainedTail` behind the boundary notice, not as entries after a
checkpoint filed at the logical cut.

Everything else is unchanged: an idle rebuild still projects through the
tail at request time, an explicit anchor still ends inclusively at its
message, undo keeps its restore target and drain, and no new projection mode,
checkpoint strategy, or request field is introduced. The reply still reports
admission only, and the installed checkpoint still arrives as the
`compaction_start` / `compaction_end` pair naming the projection that ran.

## Context

The shipped context path has one projection: a checkpoint that carries a
model-generated summary plus a bounded retained tail (ADR 0030 / 0049 / 0064,
amended by ADR 0282 / 0302). It is the right answer for an unattended budget
boundary, but it is not the only answer a user may want. A finished
conversation often already has the shape a task needs: what the user asked, what
the assistant answered, which skills were loaded, which questions were answered,
and what the session checklist said. Summarizing that again costs a provider
request, is non-deterministic, and can lose exactly the user wording a
continuation depends on.

The user's control was narrow. `/compact` always summarized; automatic
compaction and `new_context` were not user-triggered at all; and nothing in the
product could rebuild the model context from the transcript the transcript
already holds. Adding a *second* automatic projection would be another hidden
policy on top of a budget already tuned against one number, so the missing
capability belongs to the user, not to a new trigger.

## Decision

1. **The rebuild is manual and user-invoked.** Two entry points exist and
   nothing else: the builtin command `builtin.agent.rebuildContext` with its
   composer alias `/rebuild` (ADR 0106 catalog), and one Rebuild action in the
   context usage inspector. There is no automatic trigger, no threshold, no
   setting, no scheduled rebuild, and no model tool that requests one.
   *(D672 adds only the inverse entry points: the builtin command
   `builtin.agent.undoContextRebuild` with its alias `/undo-rebuild`, and one
   Undo rebuild control beside the Rebuild control in the same action footer;
   there is no undo trigger, threshold, setting, schedule, or model tool
   either.)*

   *(Amendment, 2026-12-21: a third entry point now exists — a per-message
   anchored rebuild on a completed assistant turn's action bar, offering the
   same two modes from a menu. Its request carries `anchorMessageId`, the
   turn's last durable message id, as an inclusive end: the head through the
   anchor is projected and everything after it stays verbatim raw; an absent
   anchor still means a tail rebuild. This amends the "two entry points"
   count above; the no-automatic-trigger rule is unchanged.)*
2. **The projection is deterministic and read from the baseline.**
   A rebuild reprojects the session's raw transcript and ignores every earlier
   checkpoint, including earlier rebuilds, so repeated rebuilds converge on the
   same projection instead of layering projections. *(D672 narrows this: the
   baseline is the most recent actual compaction plus raw rows after it; only
   task-flow and context-restore records are ignored.)*
3. **Retention is explicit and ordered.** Every original user message and every
   parent assistant text message is retained as itself, in transcript order and
   with its own role. Historical thinking, and ordinary tool calls and results —
   arguments and results, including a subagent `Task` instruction and its
   report — collapse into a short execution record that names the tool and its
   outcome. Only the latest successful session checklist (`TodoWrite`) state is
   retained. A successful `Skill` load and a successful `asktool` question are
   retained as complete call/result pairs, because the loaded body and the
   user's answer are instruction, not execution noise. The chronological system
   journal keeps its declarations and tool activation/removal state, so the next
   request keeps the effective tool set without inventing historical
   instructions.

   At the end of that projection, and before the first message recorded after
   the rebuild boundary, the model reads one fixed notice. It is a literal, not
   model output, and it states how to read the earlier range: those messages
   were rebuilt into historical records, so earlier tool calls and results
   appear as receipts for completed calls — not as calls awaiting action —
   earlier reasoning was not retained, and the messages after the notice are
   the full raw transcript. Repeated rebuilds move that one notice to the
   newest boundary; undo restores raw rows and carries none, and an actual
   compaction that replaces the rebuild view drops it with the replayed tail.
   The notice is the last message of that replayed tail, so the existing record
   carries it and no new detail key is introduced.
   *(D675 adds the image rule: the projected prefix keeps no original image
   bytes, in user and assistant messages and in the retained `Skill` /
   `asktool` result content alike. Text, roles, order, and any path or link the
   message itself carried stay verbatim; nothing is invented, captioned, or
   summarized. A recorded placement — the `@path` its image block replaced — is
   put back where that block sat, once per image; the one fixed omission marker
   covers a block with no recorded reference, so an image-only message keeps its
   place and role. The notice states this rule, and undo replays the raw rows
   with their images.)*
4. **No summary request is made, and the summary hooks do not fire.** A rebuild
   issues no provider request, creates no task database or graph, and derives
   nothing that the transcript does not already contain. It applies through its
   own deterministic path, so the summary family's trusted-extension hooks —
   `session_before_compact` and `session_compact` — are never emitted for it.
   Private conversation content therefore never leaves the machine through this
   path.
5. **A streaming session queues instead of refusing.** A rebuild requested
   during an active turn is accepted (the reply reports admission only) and runs
   at the next safe boundary — after the running assistant turn and its tool
   results settle, before the next provider request — the boundary automatic
   compaction already uses. No mid-stream context swap happens and an idle
   request runs immediately. The outcome is reported as a compaction event pair:
   `compaction_start` with `reason: "manual"` and `strategy: "task_flow"` is
   emitted only when the rebuild actually applies at that boundary, never while
   the request is queued; the pair ends with `compaction_end` carrying the same
   strategy, `ok: true` and the installed mark, or `ok: false` with an `error`.
   There is no separate failure event type. A queued rebuild cleared by abort or
   dispose settles as `compaction_end` `ok: false` with the `TURN_ABORTED` code,
   so no pending request outlives its turn.
6. **The result is an ordinary checkpoint with a named strategy.** The rebuilt
   projection is appended through host-core as a normal checkpoint whose opaque
   `details` carry `strategy: "task_flow"`, `retainedTailShape:
   "task_flow_v1"` beside the `retainedTail` the rebuild replayed — a restore
   therefore replays the whole projection verbatim instead of narrowing it — and
   the `taskFlow` projection statistics. Those statistics are a `version: 1` and
   counts only: how many messages the raw transcript contributed and the
   projection produced, how many user and assistant messages were preserved, and
   how much thinking, ordinary tool traffic, hosted-search rounds, delegation
   calls, successful `Skill` / `asktool` pairs, checklist writes, dead messages,
   and shortened receipt labels were folded, kept, or dropped — the exact field
   names in [runtime §5.1a](../spec/03-runtime/02-agent-runtime.md). They never
   carry conversation text, and shortened receipts never shorten an original
   user or assistant message. The host stays opaque to every detail, exactly as
   it is for the compaction family; a record without the marker still reads as
   the `summary` family.
7. **Failure installs nothing.** An oversized projection or a failed host
   append leaves the active context exactly as it was: there is no in-memory
   switch, no summary fallback, no partial checkpoint, and no fabricated
   success. The failure is reported as the `compaction_end` failure above and the
   transcript is untouched. A restart replays the last successfully appended
   checkpoint, which is the previous context when the rebuild failed.
8. **The transcript is never rewritten.** The visible transcript keeps every row
   it had, the durable checkpoint chain keeps every record, and no earlier
   compaction is deleted or edited by a rebuild. The renderer draws one rebuild
   row for the newest active rebuild only, as one centred static label between
   the rows it separates. Its `details.contextUsage` estimate is the same
   runtime estimator over the before and after request input, including the
   system prompt and tool definitions; when that estimate records a reduction,
   the label adds the rounded percentage saved, and an older or metric-less
   checkpoint keeps the plain label instead of inventing a figure. The row
   carries no disclosure, caret, expanded statistics, or checkpoint generation
   number; earlier ordinary compaction rows keep their existing presentation.
   *(D672 supersedes "a further rebuild adds a row": the one row moves to the
   newer checkpoint, undo removes it, and no older rebuild row resurfaces.)*
   *(D675 replaces the before/after meaning: the rebuild's "before" is the
   latest actual compaction's view plus every replayable raw row through the
   current boundary, with no projection applied, so the label's percentage is
   the overall saving at that boundary — never a comparison against the
   projection already installed. Both readings share the same estimator, system
   prompt, and tool frame, and a rebuild with no new content records the same
   figure again. Undo keeps its restore measurement.)*
9. **Every transport names the same operation.** The renderer reaches it through
   `pi-desktop/agent/rebuildContext`, the sidecar exposes `agent.rebuildContext`,
   the host reconciles an uncertain transport deadline against a landed
   task-flow checkpoint the way it does for a manual compaction, and remote
   clients use RACP `session/rebuildContext` under the `controller` role. The
   remote catalog advertises the operation, and a Host whose operations object
   does not provide the rebuild hook answers `CAPABILITY_UNAVAILABLE` rather
   than pretending to queue it; the `pi-host` Host provides the hook, so its
   remote callers queue normally.
10. **Everything that existed keeps its contract.** `/compact` keeps its
    fail-fast summary behavior, automatic compaction keeps its 90 % trigger and
    retained-tail fallback, `new_context` keeps its boundary semantics, the
    budget formulas and settings are unchanged, session-scoped compaction
    counts and the checkpoint chain are unchanged, and no storage schema version
    moves because `details` is open-ended JSON.

## Consequences

- A user who wants the conversation itself as the context pays no provider
  request, gets the same projection every time, and keeps their own wording.
- The transcript remains the single source of truth: a rebuild adds a
  projection, never a second durable description of the same work.
- The projected context is smaller than the transcript but can drop detail a
  summary would have paraphrased. That is the user's explicit choice; the
  original transcript stays readable, and `/compact` remains available.
- Automatic compaction still applies to whatever a rebuild installed, because
  the rebuild is a checkpoint like any other. A session that is large enough to
  cross the threshold can therefore be summarized immediately after a rebuild;
  the rebuild does not disable or reorder that guard.
- The renderer distinguishes the newest rebuild from older compaction rows, so
  the row a user sees describes the context actually in force, and its one-line
  label states either the rounded estimated reduction that checkpoint recorded
  or the plain rebuild label when it has no usable metric.
- A queued rebuild is a user action awaiting a boundary, not a running turn: it
  stays visible as queued and never reports `AGENT_BUSY` for an active turn.
- A Host that does not implement the operation is distinguishable from a Host
  that queued it: the remote caller sees `CAPABILITY_UNAVAILABLE`, not a silent
  no-op.

## Alternatives

- **Reuse `/compact` with a strategy switch.** A setting or hidden default would
  silently turn a summary request into a deterministic projection (or the
  reverse) while both share one command, one deadline, and one failure contract.
  A separate command keeps each contract honest.
- **Rebuild automatically at a threshold or in the background.** A second
  automatic projection is another hidden policy on the same budget, and it would
  change behavior for users who never asked for it.
- **Store a task graph or task database.** A rebuild would then have two sources
  of truth to reconcile after every transcript rewrite, regeneration, and
  restore. Projecting on demand from the transcript has no drift to reconcile.
- **Reuse the retained-tail fallback.** That path exists to keep a session alive
  after a failed summary, and it records failure semantics (`details.fallback`,
  `details.failureReason`). A user-invoked projection is not a degradation, so it
  stamps its own `strategy` instead.

## Verification

The E2E scenario `E2E-REBUILD-task-flow-user-path` records the real user path,
repeated rebuilds, a queued trigger during streaming, restart/restore, the
retained Skill / asktool / checklist / chain-access content, tool-pair and
provider safety, the statistics and event contract above, the fixed
model-visible boundary notice, the `CAPABILITY_UNAVAILABLE` remote answer, the
"no raw data lost" transcript check, and the unchanged automatic-compaction
behavior. Its run record in the E2E plan
is the evidence of record; the journey passed, and a queued rebuild installs at
the request boundary described in §5.1a for both an ordinary completed turn and
a keep-open steering continuation. The static-label and checkpoint-estimate
revision is specified in the same scenario; its run result is pending the UI
and validation execution, and the existing PASS records describe the earlier
expanded-count presentation.

The D675 revision changes the runtime measurement source and the projection's
image rule, not the rendered label logic. Its evidence of record is the focused
runtime suite (`runtime-context-rebuild.test.ts`, `runtime-context-undo.test.ts`,
`task-flow-projection.test.ts`): repeated rebuilds recording an identical
figure, a boundary priced with the whole raw tail, the shared system/tool frame,
the image-free prefix with its text and image-only cases, the retained
`Skill` / `asktool` result content, the untouched tail, and undo restoring the
replayable images. The E2E scenario run for this revision is `PASS`: both
`scripts/e2e-taskflow-rebuild.mjs` and `scripts/e2e-taskflow-undo.mjs` passed on
the dirty worktree at base `2f6b5c1297` with `PI_TASKFLOW_BASE_REF=2f6b5c129`
(tracked diff `sha256 68c623d3`, node 24.12 darwin-arm64, the worktree's own
Electron and host-core, isolated profile, data, and project directories, a
loopback SSE fixture, and no `verify:ui:*` run). Neither runner carries an image
payload fixture, so the prefix image rule rests on the runtime suite above.
