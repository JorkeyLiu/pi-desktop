# ADR 0337: TaskSteer model steering tool

- Status: Accepted for implementation (uncommitted feature branch
  `jorkey/feature/task-steer`: agent-runtime `subagent-steer.ts`,
  `runtime.ts` model entry, shared inherit-deny list, renderer
  tool-identity mapping, 9-locale strings; suites
  `subagent-steer` + `task-steer-loop` green)
- Date: 2026-11-21
- Deciders: PI-Desktop core
 - Related: [ADR 0062](0062-bounded-subagents-behind-a-task-tool.md) ·
   [ADR 0279](0279-resumable-subagent-delegations.md) ·
  `03-runtime/02-agent-runtime.md` Task tooling ·
  `03-runtime/03-tools-and-permissions.md` delegation tool scope ·
  `04-ux/08-component-spec.md` delegation rows
- Supersedes: nothing. At the time of this decision the user steer channel
  (`agent.steerSubagent`, transcript-tab sidecar path) existed beside this
  one; it was removed afterwards, leaving `TaskSteer` the only steer
  surface (see Update).

## Context

The user can steer a live child from its transcript tab through
`runtime.steerSubagent`. The parent model had no equivalent: `Task(resume)`
refuses a still-running delegation, so a model that spotted a problem
mid-run could only misuse `Task(resume)` against a live run. The shared
liveness machinery the user channel already uses (`validateSubagentSteer` /
`applyValidatedSteer` in `packages/agent-runtime/src/subagent-control.ts`)
decides whether a child loop can receive a message, but no model-facing
tool reached it.

## Decision

Add one Agent-mode tool, `TaskSteer({ delegationId, message })`, owned end
to end as follows:

- **One entry point, no payload or storage change.** The model calls the
  existing sequential `TaskSteer` declaration in the runtime's core tool
  set (`runtime.ts` `buildSubagentSteerTool`, executed via
  `executeModelSteer`). Authorization and queueing live in the new
  `subagent-steer.ts` (`validateModelSteer` + `applyModelSteer`), which
  are thin wrappers over the existing `validateSubagentSteer` /
  `applyValidatedSteer` control channel — no second steer path. The queued
  row keeps the existing `user` role and the existing steering table; the
  model provenance rides the tool-result receipt (`source: "model"`), never
  the persisted row. No migration, no schema version bump.
- **Permission is the entry, not the payload.** `TaskSteer` is Agent-only
  (Plan/Goal reject it without execution, same retained-declaration rule
  as `Task` / `TaskWait` / `TaskList` / `TaskStop`), parent-model only,
  current-runtime only, live-only. The lookup searches only this session's
  own registry: unknown, settled, stopping, loop-less, delegate-called, or
  user-owned target (`userOrigin` at the time; the flag itself no longer
  exists, see Update) fails with a coded tool error and no side effect.
  `expectedTurnId` is never consulted; a delegate's call is classified by
  its tool-call ownership and is never authorized, and the inherit-deny
  list keeps `TaskSteer` out of every delegate catalog so nested steering
  stays impossible by construction.
- **Receipt confirms queueing, never consumption.** A successful call
  returns `status: "queued"`, `delivery: "next_turn"`, `source: "model"`:
  the message reaches the child at its next turn boundary without
  interrupting its current tool batch. A run that settles in the race
  reads as `DELEGATION_NOT_RUNNING` with `Task(resume)` guidance, never
  as a silent drop. `Task(resume)` stays the settled-chain path and is
  never issued from here.
- **Renderer is unchanged.** `TaskSteer` shares the delegation presentation
  (`delegate` action) with its own fixed identity (`Task steer`,
  `chat.toolIdentityTaskSteer` in all 9 locales) but is deliberately not a
  lifecycle kind: lifecycle rows roll up rosters and chain state, while a
  steer row is one queued message into one live run.

## Consequences

- The parent model can redirect a running delegation it started itself
  without aborting the batch, misusing `Task(resume)`, or touching user
  state. Foreign, user-controlled, settled, and delegate-issued calls all
  fail closed with a correctable error.
- History, recovery, delivery receipts, and accounting are untouched: the
  receipt carries the only new structured fields, and readers intersect
  them the same way as other delegation metadata.
- This ADR records one additive Agent-mode tool over the existing steer
  control. It changes no frozen architecture (renderer / main / host-core /
  agent-runtime ownership untouched), no persisted format, and no plugin
  or protocol contract beyond the new tool declaration that old readers
  never see.

## Update: user-direct child control removed, then narrowed to an emergency stop

The user-side steer, continue, and stop channels for one child
(`agent.steerSubagent`, `agent.continueSubagent`, and `agent.stopSubagents`)
were removed after this ADR landed. That changed the surrounding facts, not
the decision above:

- `TaskSteer` is the only steer surface. There is no second user channel to
  authorize, so the `userOrigin`-based rejection inside `subagent-steer.ts`
  no longer exists: every steerable target is one this parent model started,
  and the live-run check alone decides.
- The transcript tab is read-only, so no renderer path sends text to or
  continues a child. A settled chain continues through `Task(resume)`; a
  running one is steered through `TaskSteer`; one child is cancelled through
  `TaskStop` (which still calls the runtime's shared `stopSubagents`
  kernel). Parent-level abort continues to cascade to the children.
- The queued row keeps the persisted `user` role and steering table; the
  model provenance still rides only the tool-result receipt.

The per-child stop channel was then restored, alone, as an emergency
containment exception to coordinator ownership. Rationale: a child's output
can run out of control while the parent model is elsewhere, and the user who
can see it must be able to stop that one child immediately rather than wait
for the parent to notice and call `TaskStop` — or abort the whole parent
turn. The restored surface is deliberately narrower than the channel that
was removed:

- The stop handle (`SubagentStopButton`, an icon-only `TooltipButton`)
  appears in exactly three historical placements: as a sibling of the
  running child's own task card in the parent transcript (non-compact);
  at the right end of that child's transcript-tab footer — the former
  composer stop slot, compact, carrying the chain-latest delegation id,
  stop-only, with no composer/input restored; and as a compact sibling
  of each running child's dock row. It renders only for a running, local
  child — never for a settled or still-creating child, a remote session,
  or a native-Pi session — and never nested inside the card/dock button.
- The route (`agentStopSubagents` IPC → `agent.stopSubagents` sidecar) is
  exactly-one-id end to end: main and the sidecar reject an omitted, empty,
  or multi-id list, so there is no stop-all form anywhere. Main also rejects
  native-Pi sessions before dispatch, and the renderer refuses remote
  sessions through the local-only IPC guard. The shared `stopSubagents`
  kernel still stops only records that are still running.
- Nothing else returned: no user send or steer into a running child, no
  resume/continue of a settled one, and no composer/input in the
  transcript tab. Those remain model-owned through `TaskSteer`,
  `Task(resume)`, and `TaskStop`, and parent abort still cascades.

Clarification — target-instance `TaskWait` interruption: a successful
`TaskSteer` enqueue is immediate steering into the addressed child
instance. If that instance is currently inside `TaskWait`, its wait
returns `interrupted` (`03-runtime/02-agent-runtime.md` §4.0) so the
child can act on the guidance; the child's already-started ordinary
tool batch still finishes (the decision above is unchanged), the
delegates the child waits on are not cancelled, and the interruption
consumes no child report. The same target-instance rule applies to a
panel `agentSteerSubagent` enqueue (ADR 0353); ancestors are not woken
unsolicited.
