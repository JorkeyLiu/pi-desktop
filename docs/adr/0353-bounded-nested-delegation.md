# ADR 0353: Bounded nested delegation — a delegating child may spawn leaves only

- Status: Accepted for implementation; **partially superseded by ADR 0354**
  (2026, unified agent definitions): the `canDelegate` opt-in flag, the
  numeric depth-2/leaf-only rule, and per-definition permission scope below
  no longer describe the contract. Delegation candidacy now derives from
  the separate single-parent `AgentOrganization` forest, permissions are
  the environment's effective session value only, and there is no numeric
  depth parameter. The ownership/report-consumption/worktree-lineage/
  crash-settlement/direct-input mechanics in this ADR remain in force
  unless a later ADR replaces them. The text below is retained as the
  record of the bounded model it decided.
- Date: 2026-12-21
- Deciders: PI-Desktop core
- Related: ADR 0062 (bounded subagents), ADR 0089 (background delegation),
  ADR 0166 (parent-judged lifetime), ADR 0246 (tools inherit), ADR 0279
  (resumable delegations), ADR 0337 (TaskSteer model tool),
  ADR 0350/0351 (child read of parent conversation),
  `03-runtime/02-agent-runtime.md` §5f, `03-runtime/01-ipc-protocol.md` §Sessions

## Context

Ordinary delegation is one edge deep: root spawns a leaf, waits, reads the
report. Coordinators that need to fan work out further (for example a
user-defined `nexus` that plans, delegates slices to leaves, and synthesizes)
had to either do the leaf work
themselves or grow an unbounded recursion. The product contract requires a
bounded, authorized middle tier: exactly one extra edge, leaf-only below it,
with the same session-wide safety rails (shared concurrency cap, permission
ceiling, worktree ownership) and no parallel spawn path.

## Decision

- **Opt-in flag.** A subagent definition may declare `canDelegate: boolean`
  (default `false`). Only a `canDelegate` delegate receives the delegation
  tools (`Task`, `TaskWait`, `TaskList`, `TaskStop`, `TaskSteer`). No builtin
  ships with delegation: the only shipped builtin subagent is `general`
  (leaf, no delegation tools). A delegating coordinator such as `nexus` is a
  user-defined definition (for example a global `~/.agents/subagents` document
  declaring `canDelegate: true`); likewise the only shipped builtin primary
  Agent is `default`, and a `main` primary persona exists only when the user
  defines one. Tests inject such a user definition through test assembly.
- **Depth rule.** The root may spawn a delegating definition or a leaf. A delegating child may
  spawn **leaf definitions only** — hard maximum depth 2 edges. The rule is
  enforced at spawn and on `resume` (a delegating caller resuming a
  delegate-capable definition is rejected), and a stale/unknown caller record
  fails closed.
- **Ownership metadata.** Every `Task` result/details/list/status entry carries
  `parentDelegationId?: string` (undefined for root-spawned) plus the chain id.
  Emitted child messages use the *immediate spawning `Task`* as
  `parentToolCallId`: recursive chain is outer `Task` → nexus `Task` row →
  leaf rows. `nestedParentToolCallId` is not repurposed; it keeps its
  independent tool-nesting meaning.
- **Scoping.** A delegating caller's `TaskWait`/`TaskList`/`TaskStop`/`TaskSteer`
  see only its direct children; the root's wait/list see only root children.
  Nested results stay with their `nexus` owner (delivered into its loop);
  they do not surface unsolicited at the root. Stops cascade down the chain;
  a child failure or disposal never leaves an orphan.
- **Report consumption.** Explicit `TaskWait` and implicit finalization
  (a delegating child ending its turn without waiting) must both actually
  cause the owning parent model to consume each child report once, in a
  later model request. An implicit return re-enters the delegating child
  with the settled leaf reports so it synthesizes; its preliminary text is
  never delivered upward as the report.
- **Resource authority.** The whole-session concurrency cap (10) is shared
  across depths. A child's effective permission scope is the minimum of the
  caller's and the definition's — children cannot exceed caller authority.
- **Worktree ownership.** A nested leaf worktree branches from, and merges
  back into, its *actual owning* worktree (the nexus delegate's worktree)
  before the owner merges upward, behind the existing
  `worktree.delegate.create`/`worktree.delegate.settle` RPCs (no new RPC
  surface). The host records durable verified merge lineage for settled
  delegates so a post-parent-cleanup continuation branches from that lineage;
  a missing owner row fails closed rather than blindly falling back to the
  session root worktree.
- **Sidecar proxy surface.** The production sidecar reverse-proxy allowlist
  admits `worktree.delegate.create`/`settle` (above) and a read-only
  `settings.get` used solely to resolve an `inherit` session's permission
  ceiling at subagent admission. That method is a sidecar-specific
  contract: the host-side proxy forwards the call internally but projects
  the result to `{ defaultPermissionMode }` only, so the full settings
  blob (e.g. network proxy URL) never enters the sidecar process. No
  settings write and no secrets method is admitted. The sidecar remains a
  trusted runtime reached only through the model's restricted tool
  surface; Host-side worktree owner/path/session checks stay authoritative.
- **Sidecar-crash settlement.** An unexpected sidecar exit settles more than
  root turns: Electron main tracks the runtime-authoritative executing
  delegation set per session from `status` events and, on an unexpected
  exit, resets each tracked session to the authoritative empty status —
  including sessions whose only live work was an independent user
  continuation with no root turn to abort. No turn is forged for an idle
  root, no ancestor is auto-woken, and unsettled delegate worktrees and
  transcripts are left exactly as the Host recorded them (interrupted,
  never merged or deleted by the crash path). Frames from a superseded
  sidecar instance are dropped so a dead leaf cannot be resurrected as
  executing by late events. The renderer derives the interrupted
  history from that empty authority — a persisted `running` marker
  resolves to `aborted` — so no new persisted state is required.
- **Direct-parent reads.** `ReadParentConversation` for a nested delegate reads
  its direct parent's visible conversation (the nexus's visible entries), not
  the root transcript.
- **User-direct input.** The user may target any chain depth directly:
  `agentSteerSubagent` queues text into a still-running delegation;
  `agentContinueSubagent` continues a settled chain reusing the spawn/seed
  lifecycle (it does not awaken an ended parent). Both carry the shared
  Composer payload — text plus optional `attachments?: AgentPromptAttachment[]`
  (image pick/paste/preview included) — dedupe by caller `messageId`, reject
  stale session/turn (`expectedTurnId`) and parallel live chains, and share
  stop's local/native/remote gates. A user continuation of a leaf under
  completed ancestors runs independently: it preserves the leaf's logical
  parent context and permission scope and never auto-wakes the root or the
  `nexus` owner.
  A user intervention is persisted on the target and surfaced in the next
  owner-facing completion/wait/list metadata so the responsible `nexus` can
  see its instructions changed — without unsolicited root wake-up.
  This supersedes ADR 0337's "no user-direct child control" only for
  steer/continue/stop text-and-stop control; model-owned paths are unchanged.
- **Clarification (immediate-steer `TaskWait` interruption).** A successful
  user-direct steer (`agentSteerSubagent`) is immediate steering into the
  addressed instance only: that instance's active `TaskWait` executions
  return `interrupted` per `02-agent-runtime.md` §4.0 (including a wait
  registered after enqueue while the steering is still unconsumed),
  without cancelling the delegates it waits on and without consuming any
  report. This is the addressed instance's own tool return, not an
  unsolicited wake of the root or another ancestor; non-immediate
  follow-ups, internal messages, completion/programme wakes, and
  cancellation keep the semantics above.

## Consequences

- The runtime keeps one spawn path; nested spawns reuse it with caller
  resolution, so depth/permission/cap checks cannot be bypassed by a second
  entry point. The `runtime.ts` hotspot stays at its pre-change size
  (9931 lines): the new orchestration responsibility moved into cohesive
  existing-seam modules — `delegation-user-input.ts` (model/user steering,
  child-report delivery), `delegation-taskwait.ts` (scoped TaskWait
  execution), and `delegation-ownership.ts` (parent/permission/depth
  scoping, scoped list/stop, activity capture) — each under the module
  size guidance, with only thin host-seam wrappers left in `runtime.ts`.
- History/resume chains preserve parent fields through details, so recovered
  views after restart keep nested ownership. Legacy rows without the fields
  recover as root-owned.
- Crash/reload safety: `AgentStatus.executingDelegationIds` is the live
  truth the renderer restores on session open. A user-origin continuation
  runs while the parent is idle, so a persisted `running` marker is
  genuine only while the owning process names it there; a marker left by
  a dead process (restart before settlement) is pruned from the Dock
  instead of spinning forever, while a genuine live continuation in the
  same process stays listed. Absent field (legacy/native status) keeps
  snapshot behavior.
- ~~Accepted simplification: nested `TaskWait` delivery is marked when the tool
  returns into the nexus loop (the root path keeps its message-acceptance
  receipt semantics); queued-retry/resume still route through the same
  undelivered-report assembly.~~ Superseded: nested delivery uses the
  same acceptance-receipt and chain-report supersession semantics as the
  root path (ADR 0279 §16) — assembly or a tool return alone never
  consumes a report, a replaced or cancelled result leaves it pending,
  and only a truly accepted successful descendant supersedes its
  unconsumed ancestors, scoped to the direct owner.
- Addendum (admission read): the current-session permission ceiling is read
  at every spawn/continuation through the narrow `session.getPermissionMode`
  host RPC (one persisted index column) instead of the full `session.get`
  transcript read. The authority semantics are unchanged — concrete mode
  wins, `inherit` resolves the global default, ancestor intersection and
  isolated-worktree preparation happen only after admission succeeds — but
  an unknown session or a failed/malformed read now rejects admission
  outright rather than falling back to the global default. The sidecar
  proxy allowlists the narrow method and projects it to
  `{ permissionMode }` only (spec 03 §06).
